import { describe, expect, it, vi } from 'vitest';
import { ensureNoWebhook, runLongPolling } from '../src/max/updates.js';
import { silentLogger } from './helpers/fake-chatwoot.js';

type Batch = { updates: unknown[]; marker: string | null };

/** getUpdates that serves the given answers, then waits for abort. */
function fakeMax(answers: Array<Batch | Error>) {
  const markers: Array<string | undefined> = [];
  const getUpdates = vi.fn(async (params: { marker?: string }, signal?: AbortSignal) => {
    markers.push(params.marker);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    return new Promise<Batch>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  return { getUpdates, markers };
}

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(cond()).toBe(true);
};

describe('runLongPolling', () => {
  it('processes updates in order, isolates failures and advances the marker', async () => {
    const max = fakeMax([
      { updates: ['u1', 'bad', 'u2'], marker: '9007199254740993' },
      { updates: [], marker: null },
      { updates: ['u3'], marker: '11' },
    ]);
    const seen: unknown[] = [];
    const handle = vi.fn(async (u: unknown) => {
      seen.push(u);
      if (u === 'bad') throw new Error('boom');
    });
    const ac = new AbortController();
    const loop = runLongPolling({ max, handle, logger: silentLogger, signal: ac.signal });
    await waitFor(() => max.markers.length === 4);
    ac.abort();
    await loop;
    expect(seen).toEqual(['u1', 'bad', 'u2', 'u3']);
    // A null marker keeps the previous one.
    expect(max.markers).toEqual([undefined, '9007199254740993', '9007199254740993', '11']);
  });

  it('backs off on errors and keeps going', async () => {
    const max = fakeMax([new Error('net'), new Error('net'), { updates: ['u1'], marker: '1' }]);
    const handle = vi.fn(async () => undefined);
    const ac = new AbortController();
    const loop = runLongPolling({
      max,
      handle,
      logger: silentLogger,
      signal: ac.signal,
      backoffMs: 1,
    });
    await waitFor(() => handle.mock.calls.length === 1);
    ac.abort();
    await loop;
    expect(max.getUpdates).toHaveBeenCalledTimes(4);
  });

  it('stops promptly on abort, also during backoff', async () => {
    const max = fakeMax([new Error('net')]);
    const ac = new AbortController();
    const loop = runLongPolling({
      max,
      handle: vi.fn(),
      logger: silentLogger,
      signal: ac.signal,
      backoffMs: 60_000,
    });
    await waitFor(() => max.getUpdates.mock.calls.length === 1);
    const started = Date.now();
    ac.abort();
    await loop;
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('finishes a batch it already holds after abort', async () => {
    const ac = new AbortController();
    const max = fakeMax([{ updates: ['u1', 'u2'], marker: '1' }]);
    const seen: unknown[] = [];
    const loop = runLongPolling({
      max,
      handle: async (u) => {
        seen.push(u);
        ac.abort();
      },
      logger: silentLogger,
      signal: ac.signal,
    });
    await loop;
    expect(seen).toEqual(['u1', 'u2']);
    expect(max.getUpdates).toHaveBeenCalledTimes(1);
  });
});

describe('ensureNoWebhook', () => {
  it('refuses when a subscription exists and never unsubscribes', async () => {
    const max = {
      getSubscriptions: vi.fn(async () => [{ url: 'https://prod.example.invalid/max/webhook' }]),
      unsubscribe: vi.fn(),
    };
    await expect(ensureNoWebhook(max, silentLogger)).rejects.toThrow(/active MAX webhook/);
    expect(max.unsubscribe).not.toHaveBeenCalled();
  });

  it('passes when there are no subscriptions', async () => {
    await expect(
      ensureNoWebhook({ getSubscriptions: async () => [] }, silentLogger),
    ).resolves.toBeUndefined();
  });
});
