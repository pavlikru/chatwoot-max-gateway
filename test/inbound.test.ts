import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import {
  DeadlineExceededError,
  DeliveryPendingError,
  EVENT_DEADLINE_MS,
  createInboundPipeline,
  renderContent,
} from '../src/core/inbound.js';
import type { IncomingMessage } from '../src/types.js';
import { FakeChatwoot, silentLogger } from './helpers/fake-chatwoot.js';

const msg = (mid: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  mid,
  userId: '1000001',
  chatId: '3000003',
  text: `text ${mid}`,
  attachments: [],
  firstName: 'Иван',
  timestamp: 1,
  ...extra,
});

function setup() {
  const chatwoot = new FakeChatwoot();
  const dedup = new InMemoryDedupStore();
  const inbound = createInboundPipeline({ chatwoot, dedup, inboxId: 7, logger: silentLogger });
  const send = (m: IncomingMessage) => inbound.handle({ kind: 'message', message: m });
  return { chatwoot, dedup, inbound, send };
}

describe('inbound pipeline', () => {
  it('creates contact, conversation and an incoming message with source_id = mid; keeps dedup', async () => {
    const { chatwoot, dedup, inbound, send } = setup();
    await send(msg('mid.1'));
    expect(chatwoot.messages).toEqual([
      { conversationId: chatwoot.conversations[0]?.id, content: 'text mid.1', sourceId: 'mid.1' },
    ]);
    expect(await dedup.claim('in:mid.1')).toBe('done');
    expect(inbound.chatIdFor('1000001')).toBe('3000003');
  });

  it('a redelivered message is created only once', async () => {
    const { chatwoot, send } = setup();
    await send(msg('mid.1'));
    await send(msg('mid.1'));
    expect(chatwoot.messages).toHaveLength(1);
  });

  it('a Chatwoot failure releases the claim; the retry then succeeds exactly once', async () => {
    const { chatwoot, send } = setup();
    chatwoot.failures.set('createTextMessage', { status: 502, times: 1 });
    await expect(send(msg('mid.1'))).rejects.toMatchObject({ status: 502 });
    expect(chatwoot.messages).toHaveLength(0);
    await send(msg('mid.1'));
    await send(msg('mid.1'));
    expect(chatwoot.messages.map((m) => m.sourceId)).toEqual(['mid.1']);
  });

  it('a duplicate of an in-flight message is rejected as pending (503) and not processed', async () => {
    const { chatwoot, send } = setup();
    const first = send(msg('mid.1'));
    await expect(send(msg('mid.1'))).rejects.toBeInstanceOf(DeliveryPendingError);
    expect(chatwoot.messages).toHaveLength(0);
    await first;
    await send(msg('mid.1')); // now done: acknowledged
    expect(chatwoot.messages).toHaveLength(1);
  });

  it('a failed commit after a successful write still succeeds', async () => {
    const { chatwoot, dedup, send } = setup();
    dedup.commit = async () => {
      throw new Error('redis down');
    };
    await expect(send(msg('mid.1'))).resolves.toBeUndefined();
    expect(chatwoot.messages).toHaveLength(1);
  });

  it('two concurrent first messages of one user → one contact, one conversation, in order', async () => {
    const { chatwoot, send } = setup();
    await Promise.all([send(msg('mid.1')), send(msg('mid.2')), send(msg('mid.3'))]);
    expect(chatwoot.contacts).toHaveLength(1);
    expect(chatwoot.conversations).toHaveLength(1);
    expect(chatwoot.messages.map((m) => m.sourceId)).toEqual(['mid.1', 'mid.2', 'mid.3']);
  });

  it('a failed message does not block the next one of the same user', async () => {
    const { chatwoot, send } = setup();
    chatwoot.failures.set('createTextMessage', { status: 500, times: 1 });
    const results = await Promise.allSettled([send(msg('mid.1')), send(msg('mid.2'))]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    expect(chatwoot.messages.map((m) => m.sourceId)).toEqual(['mid.2']);
  });

  it('reopens a resolved conversation only if Chatwoot did not', async () => {
    const { chatwoot, send } = setup();
    await send(msg('mid.1'));
    const conv = chatwoot.conversations[0]!;
    conv.status = 'resolved';
    await send(msg('mid.2'));
    expect(chatwoot.calls).not.toContain('setConversationStatus');

    conv.status = 'resolved';
    chatwoot.reopensOnIncoming = false;
    await send(msg('mid.3'));
    expect(chatwoot.calls).toContain('setConversationStatus');
    expect(conv.status).toBe('open');
  });

  it('a failed reopen does not fail the delivered message', async () => {
    const { chatwoot, dedup, send } = setup();
    await send(msg('mid.1'));
    chatwoot.conversations[0]!.status = 'resolved';
    chatwoot.failures.set('getConversation', { status: 500, times: 1 });
    await send(msg('mid.2'));
    expect(await dedup.claim('in:mid.2')).toBe('done');
  });

  it('skipped events resolve without Chatwoot calls', async () => {
    const { chatwoot, inbound } = setup();
    await inbound.handle({ kind: 'ignored', updateType: 'bot_started', reason: 'x' });
    await inbound.handle({ kind: 'unprocessable', updateType: 'message_created', reason: 'x' });
    expect(chatwoot.calls).toEqual([]);
  });
});

describe('event deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts a hung Chatwoot call at 25 s, releases the record; a retry then succeeds', async () => {
    vi.useFakeTimers();
    const { chatwoot, send } = setup();
    chatwoot.hangs.add('createTextMessage');
    const first = send(msg('mid.1'));
    const outcome = expect(first).rejects.toBeInstanceOf(DeadlineExceededError);
    await vi.advanceTimersByTimeAsync(EVENT_DEADLINE_MS - 100);
    expect(chatwoot.aborted).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    await outcome;
    expect(chatwoot.aborted).toEqual(['createTextMessage']);
    const retry = send(msg('mid.1')); // released: owned again, not pending
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    expect(chatwoot.messages.map((m) => m.sourceId)).toEqual(['mid.1']);
  });

  it('an event still queued at its deadline fails then and is never processed', async () => {
    vi.useFakeTimers();
    const { chatwoot, dedup, send } = setup();
    // The first event is stuck in a step that ignores its signal.
    let unblock!: () => void;
    const search = chatwoot.searchContacts.bind(chatwoot);
    chatwoot.searchContacts = async (q, signal) => {
      chatwoot.searchContacts = search;
      chatwoot.calls.push('searchContacts');
      await new Promise<void>((r) => (unblock = r));
      return search(q, signal);
    };
    const first = send(msg('mid.1'));
    first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);
    const second = send(msg('mid.2'));
    const secondOutcome = expect(second).rejects.toBeInstanceOf(DeadlineExceededError);
    await vi.advanceTimersByTimeAsync(EVENT_DEADLINE_MS);
    await secondOutcome; // answered at its own deadline while still queued
    expect(await dedup.claim('in:mid.2')).toBe('owned'); // released
    await dedup.release('in:mid.2');
    unblock();
    await vi.advanceTimersByTimeAsync(100);
    await first.catch(() => undefined);
    // The first continues past its deadline only to fail; the second never touches Chatwoot.
    expect(chatwoot.messages).toEqual([]);
    expect(chatwoot.calls).toEqual(['searchContacts']); // only the first one's stuck call
  });
});

it('renders one placeholder line per attachment', () => {
  expect(
    renderContent(msg('m', { text: 'see', attachments: [{ kind: 'image' }, { kind: 'file' }] })),
  ).toBe('see\n[вложение: image]\n[вложение: file]');
  expect(renderContent(msg('m', { text: '', attachments: [{ kind: 'sticker' }] }))).toBe(
    '[вложение: sticker]',
  );
});
