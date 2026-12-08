import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DONE_TTL_MS,
  InMemoryDedupStore,
  PENDING_TTL_MS,
  RedisDedupStore,
  type DedupStore,
  type RedisDedupClient,
  type RedisSetOptions,
} from '../src/core/dedup.js';

afterEach(() => {
  vi.useRealTimers();
});

/** In-memory Redis with PX expiry on the (fake) clock. */
class FakeRedisDedupClient implements RedisDedupClient {
  readonly ops: string[] = [];
  closed = false;
  readonly entries = new Map<string, { value: string; expiresAt: number }>();
  /** Simulate the key vanishing between a failed SET NX and the GET. */
  vanishBeforeGet = false;

  private live(key: string) {
    const e = this.entries.get(key);
    if (e && e.expiresAt <= Date.now()) this.entries.delete(key);
    return this.entries.get(key);
  }

  async set(key: string, value: string, o: RedisSetOptions): Promise<string | null> {
    this.ops.push(`SET ${key} ${value}${o.condition ? ' NX' : ''} PX ${o.expiration.value}`);
    if (o.condition === 'NX' && this.live(key)) return null;
    this.entries.set(key, { value, expiresAt: Date.now() + o.expiration.value });
    return 'OK';
  }

  async get(key: string): Promise<string | null> {
    this.ops.push(`GET ${key}`);
    if (this.vanishBeforeGet) this.entries.delete(key);
    return this.live(key)?.value ?? null;
  }

  async del(key: string): Promise<number> {
    this.ops.push(`DEL ${key}`);
    return this.entries.delete(key) ? 1 : 0;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

const stores: Array<[string, () => DedupStore]> = [
  ['InMemoryDedupStore', () => new InMemoryDedupStore()],
  ['RedisDedupStore', () => new RedisDedupStore(new FakeRedisDedupClient())],
];

describe.each(stores)('%s', (_name, make) => {
  it('owned → pending for a second claimer → done after commit', async () => {
    const store = make();
    expect(await store.claim('a')).toBe('owned');
    expect(await store.claim('a')).toBe('pending');
    await store.commit('a');
    expect(await store.claim('a')).toBe('done');
    expect(await store.claim('b')).toBe('owned');
  });

  it('release frees the key', async () => {
    const store = make();
    await store.claim('a');
    await store.release('a');
    expect(await store.claim('a')).toBe('owned');
  });

  it('pending expires after its TTL; done lasts 12 h', async () => {
    vi.useFakeTimers();
    const store = make();
    await store.claim('a');
    vi.advanceTimersByTime(PENDING_TTL_MS - 1);
    expect(await store.claim('a')).toBe('pending');
    vi.advanceTimersByTime(1);
    expect(await store.claim('a')).toBe('owned');
    await store.commit('a');
    vi.advanceTimersByTime(DONE_TTL_MS - 1);
    expect(await store.claim('a')).toBe('done');
    vi.advanceTimersByTime(1);
    expect(await store.claim('a')).toBe('owned');
  });

  it('honours a per-claim pending TTL', async () => {
    vi.useFakeTimers();
    const store = make();
    await store.claim('out:1', 5 * 60_000);
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(await store.claim('out:1')).toBe('pending');
    vi.advanceTimersByTime(1);
    expect(await store.claim('out:1')).toBe('owned');
  });

  it('stores plain values with a TTL', async () => {
    vi.useFakeTimers();
    const store = make();
    expect(await store.get('cwmsg:1')).toBeUndefined();
    await store.set('cwmsg:1', '["m1"]', 1000);
    expect(await store.get('cwmsg:1')).toBe('["m1"]');
    vi.advanceTimersByTime(1000);
    expect(await store.get('cwmsg:1')).toBeUndefined();
  });
});

describe('InMemoryDedupStore', () => {
  it('sweeps expired keys at most once a minute', async () => {
    vi.useFakeTimers();
    const store = new InMemoryDedupStore();
    const entries = (store as unknown as { entries: Map<string, unknown> }).entries;
    await store.claim('old');
    vi.advanceTimersByTime(PENDING_TTL_MS);
    await store.claim('x');
    expect(entries.has('old')).toBe(false); // first sweep due
    vi.advanceTimersByTime(PENDING_TTL_MS - 1);
    await store.claim('y');
    expect(entries.has('x')).toBe(true); // within the minute: no scan
  });
});

describe('RedisDedupStore', () => {
  it('uses SET NX PX, GET after a failed SET, SET PX on commit and DEL on release', async () => {
    const client = new FakeRedisDedupClient();
    const store = new RedisDedupStore(client);
    const k = 'chatwoot-max-gateway:dedup:in:mid.1';
    await store.claim('in:mid.1');
    await store.claim('in:mid.1');
    await store.commit('in:mid.1');
    await store.release('in:mid.1');
    expect(client.ops).toEqual([
      `SET ${k} pending NX PX 60000`,
      `SET ${k} pending NX PX 60000`,
      `GET ${k}`,
      `SET ${k} done PX 43200000`,
      `DEL ${k}`,
    ]);
  });

  it('a key that vanished between SET and GET counts as pending', async () => {
    const client = new FakeRedisDedupClient();
    const store = new RedisDedupStore(client);
    await store.claim('a');
    client.vanishBeforeGet = true;
    expect(await store.claim('a')).toBe('pending');
  });

  it('closes the Redis client', async () => {
    const client = new FakeRedisDedupClient();
    await new RedisDedupStore(client).close();
    expect(client.closed).toBe(true);
  });
});
