import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import {
  DeadlineExceededError,
  DeliveryPendingError,
  EVENT_DEADLINE_MS,
  REORDER_WINDOW_MS,
  createInboundPipeline,
  editSourceId,
} from '../src/core/inbound.js';
import type { IncomingMessage } from '../src/types.js';
import { FakeChatwoot, silentLogger } from './helpers/fake-chatwoot.js';

const msg = (mid: string, timestamp: number, userId = '1000001'): IncomingMessage => ({
  mid,
  userId,
  chatId: `chat-${userId}`,
  text: `text ${mid}`,
  attachments: [],
  firstName: 'Иван',
  timestamp,
});

function setup(reorderWindowMs = REORDER_WINDOW_MS) {
  const chatwoot = new FakeChatwoot();
  const dedup = new InMemoryDedupStore();
  const inbound = createInboundPipeline({
    chatwoot,
    max: { download: () => Promise.reject(new Error('no downloads')) },
    attachmentLimitBytes: 1024,
    dedup,
    inboxId: 7,
    logger: silentLogger,
    reorderWindowMs,
  });
  const send = (m: IncomingMessage) => inbound.handle({ kind: 'message', message: m });
  const order = (conversationId?: number) =>
    chatwoot.messages
      .filter((m) => conversationId === undefined || m.conversationId === conversationId)
      .map((m) => m.sourceId);
  return { chatwoot, dedup, inbound, send, order };
}

describe('D6.3 reorder window', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('messages arriving as b, c, a within the window are written as a, b, c', async () => {
    const { send, order } = setup();
    const done = [send(msg('b', 2))];
    await vi.advanceTimersByTimeAsync(300);
    done.push(send(msg('c', 3)));
    await vi.advanceTimersByTimeAsync(400);
    done.push(send(msg('a', 1)));
    await vi.advanceTimersByTimeAsync(REORDER_WINDOW_MS + 100);
    await Promise.all(done);
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it("two users: each user's order is restored independently, neither waits past the window", async () => {
    const { chatwoot, send } = setup();
    const done = [send(msg('u1-b', 2, 'u1')), send(msg('u2-b', 2, 'u2'))];
    await vi.advanceTimersByTimeAsync(500);
    done.push(send(msg('u1-a', 1, 'u1')), send(msg('u2-a', 1, 'u2')));
    // Both users' first windows end at REORDER_WINDOW_MS; the later arrivals are let in then too.
    await vi.advanceTimersByTimeAsync(REORDER_WINDOW_MS - 500 + 50);
    expect(chatwoot.messages).toHaveLength(4);
    await Promise.all(done);
    const byUser = (u: string) =>
      chatwoot.messages.filter((m) => m.sourceId?.startsWith(u)).map((m) => m.sourceId);
    expect(byUser('u1')).toEqual(['u1-a', 'u1-b']);
    expect(byUser('u2')).toEqual(['u2-a', 'u2-b']);
  });

  it('an edit arriving before its original message is processed after it', async () => {
    const { chatwoot, inbound, send, order } = setup();
    const edit = inbound.handle({ kind: 'edit', message: msg('a', 1), editedAt: 5 });
    await vi.advanceTimersByTimeAsync(200);
    const original = send(msg('a', 1));
    await vi.advanceTimersByTimeAsync(REORDER_WINDOW_MS + 100);
    await Promise.all([edit, original]);
    expect(order()).toEqual(['a', editSourceId('a', 5)]);
    expect(chatwoot.messages[1]?.inReplyTo).toBe(chatwoot.messages[0]?.id);
  });

  it('an older event arriving after the window of a newer one ended is delivered late, once', async () => {
    const { send, order } = setup();
    const newer = send(msg('c', 3));
    await vi.advanceTimersByTimeAsync(REORDER_WINDOW_MS + 100);
    await newer;
    const older = send(msg('a', 1));
    await vi.advanceTimersByTimeAsync(REORDER_WINDOW_MS + 100);
    await older;
    expect(order()).toEqual(['c', 'a']);
  });

  it('with reorderWindowMs 0 nothing waits', async () => {
    const { send, order } = setup(0);
    const done = send(msg('a', 1));
    await vi.advanceTimersByTimeAsync(10); // only the fake Chatwoot's own 1 ms steps
    await done;
    expect(order()).toEqual(['a']);
  });

  it('a duplicate of a waiting event is pending (503) at once; after the commit it is ignored', async () => {
    const { send, order } = setup();
    const first = send(msg('a', 1));
    await expect(send(msg('a', 1))).rejects.toBeInstanceOf(DeliveryPendingError);
    await vi.advanceTimersByTimeAsync(REORDER_WINDOW_MS + 100);
    await first;
    const dup = send(msg('a', 1));
    await vi.advanceTimersByTimeAsync(REORDER_WINDOW_MS + 100);
    await dup;
    expect(order()).toEqual(['a']);
  });

  it('an event still waiting at its deadline fails then, never starts, and releases its key', async () => {
    const { chatwoot, dedup, send } = setup(EVENT_DEADLINE_MS + 5_000);
    const first = send(msg('a', 1));
    const outcome = expect(first).rejects.toBeInstanceOf(DeadlineExceededError);
    await vi.advanceTimersByTimeAsync(EVENT_DEADLINE_MS);
    await outcome;
    expect(await dedup.claim('in:a')).toBe('owned'); // released
    await dedup.release('in:a');
    await vi.advanceTimersByTimeAsync(10_000); // the window ends after the deadline
    expect(chatwoot.calls).toEqual([]);
  });

  it('an event queued behind a stuck one at its deadline fails then and never starts', async () => {
    const { chatwoot, dedup, send } = setup();
    let unblock!: () => void;
    const search = chatwoot.searchContacts.bind(chatwoot);
    chatwoot.searchContacts = async (q, signal) => {
      chatwoot.searchContacts = search;
      chatwoot.calls.push('searchContacts');
      await new Promise<void>((r) => (unblock = r));
      return search(q, signal);
    };
    const first = send(msg('a', 1));
    first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(100);
    const second = send(msg('b', 2));
    const outcome = expect(second).rejects.toBeInstanceOf(DeadlineExceededError);
    await vi.advanceTimersByTimeAsync(EVENT_DEADLINE_MS);
    await outcome;
    expect(await dedup.claim('in:b')).toBe('owned');
    await dedup.release('in:b');
    unblock();
    await vi.advanceTimersByTimeAsync(100);
    await first.catch(() => undefined);
    expect(chatwoot.messages).toEqual([]);
    expect(chatwoot.calls).toEqual(['searchContacts']);
  });
});
