import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import {
  FAILURE_REASONS,
  MAX_TEXT_LENGTH,
  createOutboundPipeline,
  padQuotes,
  sentMidsKey,
  splitText,
} from '../src/core/outbound.js';
import { MAX_RETRY_AFTER_MS, RETRY_DELAYS_MS } from '../src/core/retry.js';
import { MaxApiError, MaxNetworkError, type OutMessage } from '../src/max/client.js';
import type { OutboundEvent, OutgoingMessage } from '../src/types.js';
import { FakeChatwoot } from './helpers/fake-chatwoot.js';

afterEach(() => {
  vi.useRealTimers();
});

type Outcome = Error | (() => Promise<void>);

/** Fake MAX: each call takes the next scripted outcome for its recipient (none → success). */
class FakeMax {
  calls: Array<{ userId: string; text?: string; format?: string; at: number }> = [];
  sent: Array<{ userId: string; text?: string; format?: string }> = [];
  script = new Map<string, Outcome[]>();
  private n = 0;

  on(userId: string, ...outcomes: Outcome[]): this {
    this.script.set(userId, [...(this.script.get(userId) ?? []), ...outcomes]);
    return this;
  }

  async sendMessage(to: { userId: string } | { chatId: string }, body: OutMessage) {
    const userId = 'userId' in to ? to.userId : to.chatId;
    this.calls.push({ userId, text: body.text, format: body.format, at: Date.now() });
    const next = this.script.get(userId)?.shift();
    if (next instanceof Error) throw next;
    if (next) await next();
    this.sent.push({ userId, text: body.text, format: body.format });
    return { mid: `mid.${++this.n}` };
  }
}

const apiError = (status: number, code?: string, retryAfterMs?: number) =>
  new MaxApiError(`MAX POST /messages failed: HTTP ${status}`, status, code, retryAfterMs);

const USER = '9223372036854775807';
const TEXT = 'SYNTHETIC_OUTBOUND_TEXT_7f2a';

function message(messageId: number, over: Partial<OutgoingMessage> = {}): OutboundEvent {
  return {
    kind: 'message',
    message: { messageId, conversationId: 12, userId: USER, text: TEXT, attachments: [], ...over },
  };
}

function setup() {
  const logs: string[] = [];
  const logger = pino(
    { level: 'debug' },
    new Writable({
      write(chunk, _enc, done) {
        logs.push(String(chunk));
        done();
      },
    }),
  );
  const max = new FakeMax();
  const chatwoot = new FakeChatwoot();
  const dedup = new InMemoryDedupStore();
  const stop = new AbortController();
  const pipeline = createOutboundPipeline({ max, chatwoot, dedup, logger, signal: stop.signal });
  return { max, chatwoot, dedup, stop, pipeline, logs };
}

/** Run `handle` to completion under fake timers. */
async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}

describe('delivery', () => {
  it('sends markdown, stores the mids, commits dedup; logs no text or recipient', async () => {
    const f = setup();
    await f.pipeline.handle(message(1));
    expect(f.max.sent).toEqual([{ userId: USER, text: TEXT, format: 'markdown' }]);
    expect(JSON.parse((await f.dedup.get(sentMidsKey(1))) ?? 'null')).toEqual(['mid.1']);
    expect(await f.dedup.claim('out:1')).toBe('done');
    expect(f.chatwoot.failedMarks).toEqual([]);
    const logs = f.logs.join('');
    expect(logs).toContain('relayed Chatwoot -> MAX');
    expect(logs).toContain('"parts":1');
    expect(logs).not.toContain(TEXT);
    expect(logs).not.toContain(USER);
  });

  it('delivers two identical texts with different ids (dedup is by id)', async () => {
    const f = setup();
    await Promise.all([f.pipeline.handle(message(1)), f.pipeline.handle(message(2))]);
    expect(f.max.sent).toHaveLength(2);
  });

  it('sends the same message id only once', async () => {
    const f = setup();
    await Promise.all([f.pipeline.handle(message(1)), f.pipeline.handle(message(1))]);
    await f.pipeline.handle(message(1));
    expect(f.max.sent).toHaveLength(1);
  });

  it('skips ignored and unprocessable events', async () => {
    const f = setup();
    await f.pipeline.handle({ kind: 'ignored', event: 'message_created', reason: 'private note' });
    await f.pipeline.handle({ kind: 'unprocessable', event: 'message_created', reason: 'x' });
    expect(f.max.calls).toEqual([]);
    expect(f.logs.join('')).toContain('Chatwoot event not relayed');
  });

  it('splits a long text into consecutive messages', async () => {
    const f = setup();
    const text = 'a'.repeat(MAX_TEXT_LENGTH) + '\n\n' + 'b'.repeat(10);
    await f.pipeline.handle(message(1, { text }));
    expect(f.max.sent.map((s) => s.text)).toEqual(['a'.repeat(MAX_TEXT_LENGTH), 'b'.repeat(10)]);
    expect(JSON.parse((await f.dedup.get(sentMidsKey(1))) ?? '[]')).toEqual(['mid.1', 'mid.2']);
  });

  it('pads quotes before sending', async () => {
    const f = setup();
    await f.pipeline.handle(message(1, { text: '> q\nafter' }));
    expect(f.max.sent[0]?.text).toBe('> q\n\nafter');
  });

  it('sends the text of a message with attachments and warns that attachments were skipped', async () => {
    const f = setup();
    await f.pipeline.handle(
      message(1, { attachments: [{ kind: 'image', url: 'https://c/a' }, { kind: 'file' }] }),
    );
    expect(f.max.sent).toHaveLength(1);
    expect(f.logs.join('').match(/attachments not relayed yet/g)).toHaveLength(1);
  });
});

describe('ordering', () => {
  it('keeps one recipient strictly ordered under retries; other recipients are independent', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, apiError(503));
    const a1 = f.pipeline.handle(message(1, { text: 'first' }));
    const a2 = f.pipeline.handle(message(2, { text: 'second' }));
    const b = f.pipeline.handle(message(3, { userId: '77', text: 'other' }));
    await b; // not blocked by USER's retry wait
    expect(f.max.sent.map((s) => s.text)).toEqual(['other']);
    await settle(Promise.all([a1, a2]));
    expect(f.max.sent.map((s) => s.text)).toEqual(['other', 'first', 'second']);
  });
});

describe('retries', () => {
  it('retries 5xx on 1, 2, 4, 8, 15 s, then marks the message failed', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, ...Array.from({ length: 6 }, () => apiError(502)));
    const start = Date.now();
    await settle(f.pipeline.handle(message(1)));
    const offsets = f.max.calls.map((c) => c.at - start);
    expect(offsets).toEqual([0, 1000, 3000, 7000, 15000, 30000]);
    expect(RETRY_DELAYS_MS).toEqual([1000, 2000, 4000, 8000, 15000]);
    expect(f.chatwoot.failedMarks).toEqual([
      { conversationId: 12, messageId: 1, reason: FAILURE_REASONS.unavailable },
    ]);
    expect(await f.dedup.claim('out:1')).toBe('owned'); // released
    expect(await f.dedup.get(sentMidsKey(1))).toBeUndefined();
  });

  it('retries network errors and then succeeds', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, new MaxNetworkError('MAX network error: ECONNRESET'));
    await settle(f.pipeline.handle(message(1)));
    expect(f.max.calls).toHaveLength(2);
    expect(f.max.sent).toHaveLength(1);
    expect(f.chatwoot.failedMarks).toEqual([]);
  });

  it('waits Retry-After instead of the schedule, capped at 30 s', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, apiError(429, 'too.many.requests', 500), apiError(429, undefined, 120_000));
    const start = Date.now();
    await settle(f.pipeline.handle(message(1)));
    expect(f.max.calls.map((c) => c.at - start)).toEqual([0, 500, 500 + MAX_RETRY_AFTER_MS]);
    expect(f.max.sent).toHaveLength(1);
  });

  it('exhausted 429 → rate-limit reason', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, ...Array.from({ length: 6 }, () => apiError(429)));
    await settle(f.pipeline.handle(message(1)));
    expect(f.chatwoot.failedMarks[0]?.reason).toBe(FAILURE_REASONS.rateLimited);
  });

  it('403 chat.denied: no retry, no plain-text fallback, marked failed', async () => {
    const f = setup();
    f.max.on(USER, apiError(403, 'chat.denied'));
    await f.pipeline.handle(message(1));
    expect(f.max.calls).toHaveLength(1);
    expect(f.chatwoot.failedMarks[0]?.reason).toBe('Клиент остановил бота в MAX');
  });

  it('markdown rejected with 400 → the same part is resent once as plain text', async () => {
    const f = setup();
    f.max.on(USER, apiError(400, 'proto.payload'));
    await f.pipeline.handle(message(1));
    expect(f.max.calls.map((c) => c.format)).toEqual(['markdown', undefined]);
    expect(f.max.sent).toEqual([{ userId: USER, text: TEXT, format: undefined }]);
    expect(f.chatwoot.failedMarks).toEqual([]);
    expect(f.logs.join('')).toContain('sent as plain text');
  });

  it('plain text rejected as well → final failure with the MAX code', async () => {
    const f = setup();
    f.max.on(USER, apiError(400, 'proto.payload'), apiError(400));
    await f.pipeline.handle(message(1));
    expect(f.max.calls).toHaveLength(2);
    expect(f.chatwoot.failedMarks[0]?.reason).toBe('MAX отклонил сообщение (HTTP 400)');
  });
});

describe('failure reporting', () => {
  it('partial multi-part failure names how many parts arrived', async () => {
    const f = setup();
    const text = 'a'.repeat(MAX_TEXT_LENGTH) + ' ' + 'b'.repeat(MAX_TEXT_LENGTH) + ' c';
    f.max.on(USER, async () => undefined, apiError(403, 'chat.denied'));
    await f.pipeline.handle(message(1, { text }));
    expect(f.max.sent).toHaveLength(1);
    expect(f.chatwoot.failedMarks[0]?.reason).toBe(
      'Доставлено частично (1 из 3). Клиент остановил бота в MAX',
    );
  });

  it('attachments-only message → failed with the "not supported" reason, nothing sent', async () => {
    const f = setup();
    await f.pipeline.handle(message(1, { text: '', attachments: [{ kind: 'image' }] }));
    expect(f.max.calls).toEqual([]);
    expect(f.chatwoot.failedMarks[0]?.reason).toBe('Вложения пока не поддерживаются шлюзом');
  });

  it('PATCH fails → private note; both fail → error log, no throw', async () => {
    const f = setup();
    f.max.on(USER, apiError(403, 'chat.denied'), apiError(403, 'chat.denied'));
    f.chatwoot.failures.set('markMessageFailed', { status: 404, times: 2 });
    await f.pipeline.handle(message(1));
    expect(f.chatwoot.notes).toEqual([
      { conversationId: 12, content: '⚠️ Не доставлено в MAX: Клиент остановил бота в MAX' },
    ]);
    f.chatwoot.failures.set('createPrivateNote', { status: 500, times: 1 });
    await expect(f.pipeline.handle(message(2))).resolves.toBeUndefined();
    expect(f.chatwoot.notes).toHaveLength(1);
    expect(f.logs.join('')).toContain('failed to report undelivered message');
  });

  it('shutdown during a retry wait → marked failed at once; queued messages fail fast', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, apiError(503));
    const first = f.pipeline.handle(message(1));
    const second = f.pipeline.handle(message(2));
    await vi.advanceTimersByTimeAsync(10); // first is now in its 1 s retry wait
    expect(f.max.calls).toHaveLength(1);
    f.stop.abort(new Error('gateway shutting down'));
    await vi.advanceTimersByTimeAsync(10); // FakeChatwoot's own 1 ms steps
    await Promise.all([first, second]);
    expect(f.max.calls).toHaveLength(1);
    expect(f.chatwoot.failedMarks.map((m) => [m.messageId, m.reason])).toEqual([
      [1, FAILURE_REASONS.shutdown],
      [2, FAILURE_REASONS.shutdown],
    ]);
    expect(vi.getTimerCount()).toBe(0); // nothing left to keep the process alive
  });
});

describe('splitText', () => {
  const L = 10;
  it('keeps short text whole and never returns empty parts', () => {
    expect(splitText('hello', L)).toEqual(['hello']);
    expect(splitText('', L)).toEqual([]);
    expect(splitText(' \n\n ', L)).toEqual([]);
    expect(splitText('x'.repeat(L), L)).toEqual(['x'.repeat(L)]);
  });

  it('prefers the last blank line, then newline, then space, then a hard cut', () => {
    expect(splitText('aa\n\nbb\ncc dd', L)).toEqual(['aa', 'bb\ncc dd']);
    expect(splitText('aaa\nbbb cc dd', L)).toEqual(['aaa', 'bbb cc dd']);
    expect(splitText('aaa bbb cc dd', L)).toEqual(['aaa bbb cc', 'dd']);
    expect(splitText('abcdefghijklm', L)).toEqual(['abcdefghij', 'klm']);
  });

  it('cuts at exactly the limit when the separator follows it', () => {
    expect(splitText('abcdefghij klm', L)).toEqual(['abcdefghij', 'klm']);
    const big = 'a'.repeat(MAX_TEXT_LENGTH);
    expect(splitText(big + '\n' + big)).toEqual([big, big]);
    expect(splitText(big + 'b')).toEqual([big, 'b']);
  });

  it('does not split a surrogate pair', () => {
    const parts = splitText('a'.repeat(L - 1) + '😀' + 'b', L);
    expect(parts).toEqual(['a'.repeat(L - 1), '😀b']);
  });

  it('every part fits and nothing but separators is lost', () => {
    const text = Array.from({ length: 3000 }, (_, i) => `слово${i}`).join(' ');
    const parts = splitText(text);
    expect(parts.every((p) => p.length > 0 && p.length <= MAX_TEXT_LENGTH)).toBe(true);
    expect(parts.join(' ')).toBe(text);
  });
});

describe('padQuotes', () => {
  it('adds a blank line after each quote block', () => {
    expect(padQuotes('> a\n> b\nnext\n> c\nlast')).toBe('> a\n> b\n\nnext\n> c\n\nlast');
  });

  it('leaves quotes already followed by a blank line or at the end, and code blocks', () => {
    expect(padQuotes('> a\n\nnext')).toBe('> a\n\nnext');
    expect(padQuotes('text\n> a')).toBe('text\n> a');
    expect(padQuotes('```\n> not a quote\ncode\n```')).toBe('```\n> not a quote\ncode\n```');
  });
});
