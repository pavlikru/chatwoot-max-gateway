import type { Config } from '../config.js';
import type { Logger } from '../logger.js';

/** D6.2: a claim lives 60 s unless committed, so a crash mid-delivery never blocks MAX's retry. */
export const PENDING_TTL_MS = 60_000;
/** D6.2: longer than MAX's ~8 h retry window. */
export const DONE_TTL_MS = 12 * 60 * 60 * 1000;

/** `owned`: the caller processes the event; `pending`: someone else is on it; `done`: delivered. */
export type ClaimResult = 'owned' | 'pending' | 'done';

/**
 * Two-state event dedup KV (D6.2): `claim` → `pending` (60 s unless `pendingTtlMs` is given),
 * `commit` → `done` (12 h), `release` deletes. Plus plain `set`/`get` values with a TTL (e.g. the
 * Chatwoot id → MAX `mid` map, D6). In memory by default; Redis when REDIS_URL is set.
 */
export interface DedupStore {
  claim(key: string, pendingTtlMs?: number): Promise<ClaimResult>;
  commit(key: string): Promise<void>;
  release(key: string): Promise<void>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  get(key: string): Promise<string | undefined>;
}

export interface ManagedDedupStore extends DedupStore {
  close(): Promise<void>;
}

const SWEEP_INTERVAL_MS = 60_000;

export class InMemoryDedupStore implements ManagedDedupStore {
  private readonly entries = new Map<string, { state: 'pending' | 'done'; expiresAt: number }>();
  private readonly values = new Map<string, { value: string; expiresAt: number }>();
  private nextSweepAt = 0;

  async claim(key: string, pendingTtlMs = PENDING_TTL_MS): Promise<ClaimResult> {
    const now = Date.now();
    // Expired keys are dropped lazily on lookup; the full scan runs at most once a minute.
    if (now >= this.nextSweepAt) this.sweep(now);
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt > now) return entry.state;
    this.entries.set(key, { state: 'pending', expiresAt: now + pendingTtlMs });
    return 'owned';
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    const now = Date.now();
    if (now >= this.nextSweepAt) this.sweep(now);
    this.values.set(key, { value, expiresAt: now + ttlMs });
  }

  async get(key: string): Promise<string | undefined> {
    const entry = this.values.get(key);
    return entry && entry.expiresAt > Date.now() ? entry.value : undefined;
  }

  async commit(key: string): Promise<void> {
    this.entries.set(key, { state: 'done', expiresAt: Date.now() + DONE_TTL_MS });
  }

  async release(key: string): Promise<void> {
    this.entries.delete(key);
  }

  private sweep(now: number): void {
    this.nextSweepAt = now + SWEEP_INTERVAL_MS;
    for (const map of [this.entries, this.values]) {
      for (const [key, entry] of map) {
        if (entry.expiresAt <= now) map.delete(key);
      }
    }
  }

  async close(): Promise<void> {}
}

export interface RedisSetOptions {
  expiration: {
    type: 'PX';
    value: number;
  };
  condition?: 'NX';
}

export interface RedisDedupClient {
  set(key: string, value: string, options: RedisSetOptions): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  close(): Promise<void>;
}

interface RedisRuntimeClient {
  isOpen: boolean;
  set(key: string, value: string, options: RedisSetOptions): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  on(event: 'error', listener: (err: Error) => void): void;
  connect(): Promise<RedisRuntimeClient>;
  quit(): Promise<string>;
}

interface RedisRuntimeModule {
  createClient(options: { url: string; socket: { reconnectStrategy: false } }): RedisRuntimeClient;
}

export class RedisDedupStore implements ManagedDedupStore {
  private readonly prefix = 'chatwoot-max-gateway:dedup:';

  constructor(private readonly client: RedisDedupClient) {}

  async claim(key: string, pendingTtlMs = PENDING_TTL_MS): Promise<ClaimResult> {
    const k = `${this.prefix}${key}`;
    const set = await this.client.set(k, 'pending', {
      expiration: { type: 'PX', value: pendingTtlMs },
      condition: 'NX',
    });
    if (set !== null) return 'owned';
    // Vanished between SET and GET (released or expired): someone was on it, let MAX retry.
    return (await this.client.get(k)) === 'done' ? 'done' : 'pending';
  }

  async commit(key: string): Promise<void> {
    await this.client.set(`${this.prefix}${key}`, 'done', {
      expiration: { type: 'PX', value: DONE_TTL_MS },
    });
  }

  async release(key: string): Promise<void> {
    await this.client.del(`${this.prefix}${key}`);
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    await this.client.set(`${this.prefix}${key}`, value, {
      expiration: { type: 'PX', value: ttlMs },
    });
  }

  async get(key: string): Promise<string | undefined> {
    return (await this.client.get(`${this.prefix}${key}`)) ?? undefined;
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export async function createDedupStore(config: Config, logger: Logger): Promise<ManagedDedupStore> {
  if (!config.redisUrl) {
    logger.info('using in-memory dedup store');
    return new InMemoryDedupStore();
  }

  let redisModule: RedisRuntimeModule;
  try {
    redisModule = (await import('redis')) as RedisRuntimeModule;
  } catch (err) {
    throw new Error(
      "REDIS_URL is set but optional package 'redis' is not installed. " +
        'Install optional dependencies or unset REDIS_URL to use the in-memory dedup store.',
      { cause: err },
    );
  }

  const redis = redisModule.createClient({
    url: config.redisUrl,
    socket: { reconnectStrategy: false },
  });
  redis.on('error', (err: Error) => logger.error({ err }, 'redis dedup client error'));
  await redis.connect();
  logger.info('using Redis dedup store');

  return new RedisDedupStore({
    set: async (key, value, options) => {
      const result = await redis.set(key, value, options);
      return result === null ? null : String(result);
    },
    get: (key) => redis.get(key),
    del: (key) => redis.del(key),
    close: async () => {
      if (redis.isOpen) await redis.quit();
    },
  });
}
