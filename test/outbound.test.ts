import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import {
  DELETE_FAILED_PREFIX,
  DELETE_FAILURE_REASONS,
  DELETE_NO_MAPPING,
  FAILURE_REASONS,
  MAX_TEXT_LENGTH,
  TYPING_THROTTLE_MS,
  createOutboundPipeline,
  padQuotes,
  planMessages,
  sentMidsKey,
  splitText,
} from '../src/core/outbound.js';
import { MAX_RETRY_AFTER_MS, RETRY_DELAYS_MS } from '../src/core/retry.js';
import {
  MaxApiError,
  MaxNetworkError,
  type OutMessage,
  type UploadType,
} from '../src/max/client.js';
import type { NormalizedAttachment, OutboundEvent, OutgoingMessage } from '../src/types.js';
import { DownloadError } from '../src/util/download.js';
import { FakeChatwoot } from './helpers/fake-chatwoot.js';

afterEach(() => {
  vi.useRealTimers();
});

type Outcome = Error | (() => Promise<void>);

/** Fake MAX: each call takes the next scripted outcome for its recipient (none → success). */
class FakeMax {
  calls: Array<{ userId: string; text?: string; format?: string; at: number }> = [];
  sent: Array<{ userId: string; text?: string; format?: string; attachments?: unknown[] }> = [];
  uploads: Array<{ type: string; filename: string; contentType?: string }> = [];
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
    this.sent.push({
      userId,
      text: body.text,
      format: body.format,
      ...(body.attachments ? { attachments: body.attachments } : {}),
    });
    return { mid: `mid.${++this.n}` };
  }

  /** Answers as observed live (VERIFIED.md item 8); audio is assumed to behave like video. */
  async getUploadUrl(type: UploadType) {
    const url = `https://upload.invalid/${type}`;
    return type === 'video' || type === 'audio' ? { url, token: `${type}-token` } : { url };
  }

  /** MAX deletes: each call takes the next outcome of `deleteScript` (none → success). */
  deleteCalls: Array<{ mid: string; at: number }> = [];
  deleted: string[] = [];
  deleteScript: Outcome[] = [];

  async deleteMessage(mid: string) {
    this.deleteCalls.push({ mid, at: Date.now() });
    const next = this.deleteScript.shift();
    if (next instanceof Error) throw next;
    if (next) await next();
    this.deleted.push(mid);
  }

  /** `typing_on` calls; `actionOutcome` (when set) runs first and may throw or hang. */
  actions: Array<{ chatId: string; action: string }> = [];
  actionOutcome?: () => Promise<void>;

  async sendAction(chatId: string, action: string) {
    this.actions.push({ chatId, action });
    await this.actionOutcome?.();
  }

  async uploadFile(url: string, file: { data: Buffer; filename: string; contentType?: string }) {
    const type = url.split('/').pop() ?? '';
    this.uploads.push({ type, filename: file.filename, contentType: file.contentType });
    if (type === 'image') return { photos: { p1: { token: `photo:${file.filename}` } } };
    if (type === 'file') return { token: `file:${file.filename}`, fileId: 1 };
    return {};
  }
}

const apiError = (status: number, code?: string, retryAfterMs?: number) =>
  new MaxApiError(`MAX POST /messages failed: HTTP ${status}`, status, code, retryAfterMs);

const USER = '9223372036854775807';
const LIMIT = 1024 * 1024;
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
  const chatIds = new Map<string, string>();
  const pipeline = createOutboundPipeline({
    max,
    chatwoot,
    attachmentLimitBytes: LIMIT,
    dedup,
    chatIdFor: (userId) => chatIds.get(userId),
    logger,
    signal: stop.signal,
  });
  return { max, chatwoot, dedup, stop, pipeline, logs, chatIds };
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
    expect(logs).toContain('"messages":1');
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

describe('attachments (D8)', () => {
  const CW = 'https://chatwoot.example';
  const SECRET = 'SIGNEDBLOBID';
  const att = (kind: NormalizedAttachment['kind'], name: string): NormalizedAttachment => ({
    kind,
    url: `${CW}/rails/active_storage/blobs/redirect/${SECRET}/${name}?disposition=QUERYSECRET`,
    filename: name,
  });
  const serve = (f: ReturnType<typeof setup>, a: NormalizedAttachment, mime = 'image/jpeg') =>
    f.chatwoot.files.set(a.url ?? '', { filename: 'file', mimeType: mime, bytes: Buffer.alloc(8) });
  const withFiles = (
    f: ReturnType<typeof setup>,
    text: string,
    ...list: NormalizedAttachment[]
  ) => {
    for (const a of list) serve(f, a);
    return message(1, { text, attachments: list });
  };
  const notReady = () => apiError(400, 'attachment.not.ready');

  it('text + 2 images → one message, last text part as caption, photos payload', async () => {
    const f = setup();
    await f.pipeline.handle(withFiles(f, TEXT, att('image', 'a.jpg'), att('image', 'b.png')));
    expect(f.max.sent).toEqual([
      {
        userId: USER,
        text: TEXT,
        format: 'markdown',
        attachments: [
          { type: 'image', payload: { photos: { p1: { token: 'photo:a.jpg' } } } },
          { type: 'image', payload: { photos: { p1: { token: 'photo:b.png' } } } },
        ],
      },
    ]);
    expect(f.max.uploads.map((u) => [u.type, u.filename, u.contentType])).toEqual([
      ['image', 'a.jpg', 'image/jpeg'],
      ['image', 'b.png', 'image/jpeg'],
    ]);
    expect(JSON.parse((await f.dedup.get(sentMidsKey(1))) ?? '[]')).toEqual(['mid.1']);
  });

  it('long text + video: earlier parts alone, the last part captions the video', async () => {
    const f = setup();
    const text = 'a'.repeat(MAX_TEXT_LENGTH) + '\n\nlast';
    await f.pipeline.handle(withFiles(f, text, att('video', 'v.mp4')));
    expect(f.max.sent.map((s) => [s.text?.length, s.attachments])).toEqual([
      [MAX_TEXT_LENGTH, undefined],
      [4, [{ type: 'video', payload: { token: 'video-token' } }]],
    ]);
  });

  it('text + file → two messages; the file has no text and no format', async () => {
    const f = setup();
    await f.pipeline.handle(withFiles(f, TEXT, att('file', 'a.pdf')));
    expect(f.max.sent).toEqual([
      { userId: USER, text: TEXT, format: 'markdown' },
      { userId: USER, attachments: [{ type: 'file', payload: { token: 'file:a.pdf' } }] },
    ]);
    expect(JSON.parse((await f.dedup.get(sentMidsKey(1))) ?? '[]')).toEqual(['mid.1', 'mid.2']);
  });

  it('file + image + audio (no text): media first, then file and audio in order', async () => {
    const f = setup();
    await f.pipeline.handle(
      withFiles(f, '', att('file', 'a.pdf'), att('image', 'b.jpg'), att('audio', 'c.mp3')),
    );
    expect(f.max.sent.map((s) => s.attachments)).toEqual([
      [{ type: 'image', payload: { photos: { p1: { token: 'photo:b.jpg' } } } }],
      [{ type: 'file', payload: { token: 'file:a.pdf' } }],
      [{ type: 'audio', payload: { token: 'audio-token' } }],
    ]);
    expect(f.max.sent.every((s) => s.text === undefined && s.format === undefined)).toBe(true);
  });

  it('Chatwoot 404 right after the webhook is retried at 0.5, 1, 2, 3 s', async () => {
    vi.useFakeTimers();
    const f = setup();
    const a = att('image', 'a.jpg');
    const at: number[] = [];
    const download = f.chatwoot.downloadAttachment.bind(f.chatwoot);
    f.chatwoot.downloadAttachment = async (url, opts) => {
      at.push(Date.now());
      if (at.length === 3) serve(f, a);
      return download(url, opts);
    };
    const start = Date.now();
    await settle(f.pipeline.handle(message(1, { text: '', attachments: [a] })));
    expect(at.map((t) => t - start)).toEqual([0, 500, 1500]);
    expect(f.max.sent).toHaveLength(1);
  });

  it('a file that never appears → failed after 4 retries; partial delivery and mids kept', async () => {
    vi.useFakeTimers();
    const f = setup();
    const a = att('file', 'a.pdf');
    await settle(f.pipeline.handle(message(1, { attachments: [a] })));
    expect(f.chatwoot.downloads).toHaveLength(5);
    expect(f.max.sent.map((s) => s.text)).toEqual([TEXT]);
    expect(f.chatwoot.failedMarks).toEqual([
      {
        conversationId: 12,
        messageId: 1,
        reason:
          'Доставлено частично (1 из 2). Вложение не доставлено: a.pdf (файл недоступен в Chatwoot)',
      },
    ]);
    expect(JSON.parse((await f.dedup.get(sentMidsKey(1))) ?? '[]')).toEqual(['mid.1']);
    expect(await f.dedup.claim('out:1')).toBe('owned'); // released for a manual resend
    const logs = f.logs.join('');
    expect(logs).not.toContain(SECRET);
    expect(logs).not.toContain('QUERYSECRET');
    expect(logs).not.toContain(CW);
  });

  it.each([
    [new DownloadError('forbidden', 'x'), 'недопустимый адрес файла'],
    [new DownloadError('too_large', 'x'), 'больше 1 МБ'],
    [new DownloadError('timeout', 'x'), 'файл недоступен в Chatwoot'],
  ])('download failure %# → failed with the file name, nothing sent', async (err, why) => {
    const f = setup();
    f.chatwoot.downloadAttachment = () => Promise.reject(err);
    await f.pipeline.handle(message(1, { text: '', attachments: [att('image', 'a.jpg')] }));
    expect(f.max.calls).toEqual([]);
    expect(f.chatwoot.failedMarks[0]?.reason).toBe(`Вложение не доставлено: a.jpg (${why})`);
    expect(await f.dedup.get(sentMidsKey(1))).toBeUndefined();
  });

  it('attachment.not.ready is retried on the schedule, then succeeds', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, notReady(), notReady());
    const start = Date.now();
    await settle(f.pipeline.handle(withFiles(f, TEXT, att('image', 'a.jpg'))));
    expect(f.max.calls.map((c) => c.at - start)).toEqual([0, 1000, 3000]);
    expect(f.max.calls.every((c) => c.format === 'markdown')).toBe(true);
    expect(f.max.sent).toHaveLength(1);
    expect(f.max.uploads).toHaveLength(1); // not uploaded again
    expect(f.chatwoot.failedMarks).toEqual([]);
  });

  it('attachment.not.ready exhausted → failed with the file name; no plain-text fallback', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.max.on(USER, ...Array.from({ length: 6 }, notReady));
    await settle(f.pipeline.handle(withFiles(f, TEXT, att('image', 'a.jpg'))));
    expect(f.max.calls).toHaveLength(6);
    expect(f.max.calls.every((c) => c.format === 'markdown')).toBe(true);
    expect(f.chatwoot.failedMarks[0]?.reason).toBe(
      'Вложение не доставлено: a.jpg (MAX отклонил сообщение (attachment.not.ready))',
    );
    expect(f.logs.join('')).not.toContain('sent as plain text');
  });

  it('a text-only part does not retry attachment.not.ready (M4 behaviour kept)', async () => {
    const f = setup();
    f.max.on(USER, notReady(), notReady());
    await f.pipeline.handle(message(1));
    expect(f.max.calls.map((c) => c.format)).toEqual(['markdown', undefined]);
    expect(f.chatwoot.failedMarks[0]?.reason).toBe('MAX отклонил сообщение (attachment.not.ready)');
  });

  it('caption rejected as markdown → resent as plain text with the same attachments', async () => {
    const f = setup();
    f.max.on(USER, apiError(400, 'proto.payload'));
    await f.pipeline.handle(withFiles(f, TEXT, att('image', 'a.jpg')));
    expect(f.max.calls.map((c) => c.format)).toEqual(['markdown', undefined]);
    expect(f.max.sent[0]?.attachments).toHaveLength(1);
    expect(f.max.uploads).toHaveLength(1);
  });

  it('a file without data_url fails as unavailable; name falls back to its position', async () => {
    const f = setup();
    await f.pipeline.handle(message(1, { text: '', attachments: [{ kind: 'file' }] }));
    expect(f.chatwoot.failedMarks[0]?.reason).toBe(
      'Вложение не доставлено: file-1 (файл недоступен в Chatwoot)',
    );
  });
});

describe('planMessages', () => {
  const m = (text: string, kinds: NormalizedAttachment['kind'][]): OutgoingMessage => ({
    messageId: 1,
    conversationId: 1,
    userId: '1',
    text,
    attachments: kinds.map((kind) => ({ kind })),
  });
  const shape = (o: OutgoingMessage) =>
    planMessages(o).map((p) => [p.text ?? null, p.files.map((f) => f.attachment.kind)]);

  it('composes per D8', () => {
    expect(shape(m('t', []))).toEqual([['t', []]]);
    expect(shape(m('t', ['image', 'video']))).toEqual([['t', ['image', 'video']]]);
    expect(shape(m('', ['image']))).toEqual([[null, ['image']]]);
    expect(shape(m('t', ['file', 'audio']))).toEqual([
      ['t', []],
      [null, ['file']],
      [null, ['audio']],
    ]);
    expect(shape(m('', ['audio', 'image', 'file']))).toEqual([
      [null, ['image']],
      [null, ['audio']],
      [null, ['file']],
    ]);
  });
});

describe('operator delete (D7)', () => {
  const del = (messageId: number): OutboundEvent => ({
    kind: 'delete',
    delete: { messageId, conversationId: 12, userId: USER },
  });
  const storeMids = (f: ReturnType<typeof setup>, id: number, mids: string[]) =>
    f.dedup.set(sentMidsKey(id), JSON.stringify(mids), 60_000);

  it('deletes every stored mid in order, marks each del:<mid> done, no note', async () => {
    const f = setup();
    await storeMids(f, 1, ['mid.a', 'mid.b']);
    await f.pipeline.handle(del(1));
    expect(f.max.deleted).toEqual(['mid.a', 'mid.b']);
    expect(f.chatwoot.notes).toEqual([]);
    expect(await f.dedup.claim('outdel:1')).toBe('done');
    expect(await f.dedup.claim('del:mid.a')).toBe('done');
    expect(await f.dedup.claim('del:mid.b')).toBe('done');
    expect(f.logs.join('')).toContain('deleted in MAX');
  });

  it('no stored mids → private note, nothing deleted', async () => {
    const f = setup();
    await f.pipeline.handle(del(1));
    expect(f.max.deleteCalls).toEqual([]);
    expect(f.chatwoot.notes).toEqual([
      { conversationId: 12, content: DELETE_FAILED_PREFIX + DELETE_NO_MAPPING },
    ]);
  });

  it('MAX 403 chat.denied → no retry, note with the reason, both keys released', async () => {
    const f = setup();
    await storeMids(f, 1, ['mid.a']);
    f.max.deleteScript.push(apiError(403, 'chat.denied'));
    await f.pipeline.handle(del(1));
    expect(f.max.deleteCalls).toHaveLength(1);
    expect(f.chatwoot.notes.map((n) => n.content)).toEqual([
      '⚠️ Не удалось удалить сообщение в MAX: клиент остановил бота',
    ]);
    expect(await f.dedup.claim('del:mid.a')).toBe('owned'); // echo guard released
    expect(await f.dedup.claim('outdel:1')).toBe('owned');
  });

  it('retries a 5xx on the standard schedule, then succeeds', async () => {
    vi.useFakeTimers();
    const f = setup();
    await storeMids(f, 1, ['mid.a']);
    f.max.deleteScript.push(apiError(503), apiError(502));
    const start = Date.now();
    await settle(f.pipeline.handle(del(1)));
    expect(f.max.deleteCalls.map((c) => c.at - start)).toEqual([0, 1000, 3000]);
    expect(f.max.deleted).toEqual(['mid.a']);
    expect(f.chatwoot.notes).toEqual([]);
  });

  it('partial: stops at the first failure and says how many were deleted', async () => {
    const f = setup();
    await storeMids(f, 1, ['mid.a', 'mid.b', 'mid.c']);
    f.max.deleteScript.push(async () => undefined, apiError(400, 'not.found'));
    await f.pipeline.handle(del(1));
    expect(f.max.deleted).toEqual(['mid.a']);
    expect(f.max.deleteCalls.map((c) => c.mid)).toEqual(['mid.a', 'mid.b']);
    expect(f.chatwoot.notes.map((n) => n.content)).toEqual([
      '⚠️ Не удалось удалить сообщение в MAX: удалено частично (1 из 3). MAX отклонил запрос (not.found)',
    ]);
    expect(await f.dedup.claim('del:mid.a')).toBe('done');
    expect(await f.dedup.claim('del:mid.b')).toBe('owned');
  });

  it('waits behind a still-running send of the same message, then deletes what it sent', async () => {
    const f = setup();
    let release!: () => void;
    f.max.on(USER, () => new Promise<void>((r) => (release = r)));
    const send = f.pipeline.handle(message(1));
    const remove = f.pipeline.handle(del(1));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await new Promise((r) => setTimeout(r, 20));
    expect(f.max.deleteCalls).toEqual([]);
    release();
    await Promise.all([send, remove]);
    expect(f.max.deleted).toEqual(['mid.1']);
    expect(f.chatwoot.notes).toEqual([]);
  });

  it('a redelivered delete webhook is handled once', async () => {
    const f = setup();
    await storeMids(f, 1, ['mid.a']);
    await Promise.all([f.pipeline.handle(del(1)), f.pipeline.handle(del(1))]);
    await f.pipeline.handle(del(1));
    expect(f.max.deleteCalls).toHaveLength(1);
  });

  it('shutdown during a retry wait → stops and notes the shutdown reason', async () => {
    vi.useFakeTimers();
    const f = setup();
    await storeMids(f, 1, ['mid.a']);
    f.max.deleteScript.push(apiError(503));
    const run = f.pipeline.handle(del(1));
    await vi.advanceTimersByTimeAsync(10);
    f.stop.abort(new Error('gateway shutting down'));
    await vi.advanceTimersByTimeAsync(10);
    await run;
    expect(f.max.deleteCalls).toHaveLength(1);
    expect(f.chatwoot.notes.map((n) => n.content)).toEqual([
      DELETE_FAILED_PREFIX + DELETE_FAILURE_REASONS.shutdown,
    ]);
  });

  it.each([
    [apiError(429), 'превышен лимит запросов MAX'],
    [apiError(503), 'MAX недоступен'],
    [apiError(400), 'MAX отклонил запрос (HTTP 400)'],
    [new Error('boom'), 'ошибка шлюза'],
  ])('failure %# → «%s»', async (err, reason) => {
    vi.useFakeTimers();
    const f = setup();
    await storeMids(f, 1, ['mid.a']);
    f.max.deleteScript.push(err, err, err, err, err, err);
    await settle(f.pipeline.handle(del(1)));
    expect(f.chatwoot.notes.map((n) => n.content)).toEqual([DELETE_FAILED_PREFIX + reason]);
  });

  it('a failed note is logged as an error and never thrown', async () => {
    const f = setup();
    f.chatwoot.failures.set('createPrivateNote', { status: 500, times: 1 });
    await expect(f.pipeline.handle(del(1))).resolves.toBeUndefined();
    expect(f.logs.join('')).toContain('failed to report a failed MAX delete');
  });
});

describe('typing indicator (D10)', () => {
  const typing = (hint?: string): OutboundEvent => ({
    kind: 'typing',
    typing: { userId: USER, ...(hint ? { chatIdHint: hint } : {}) },
  });

  it('sends typing_on to the chat_id mapped from inbound', async () => {
    const f = setup();
    f.chatIds.set(USER, '555');
    await f.pipeline.handle(typing('999'));
    expect(f.max.actions).toEqual([{ chatId: '555', action: 'typing_on' }]);
  });

  it('uses the payload hint when nothing is mapped', async () => {
    const f = setup();
    await f.pipeline.handle(typing('999'));
    expect(f.max.actions).toEqual([{ chatId: '999', action: 'typing_on' }]);
  });

  it('nothing known → skipped, debug only', async () => {
    const f = setup();
    await f.pipeline.handle(typing());
    expect(f.max.actions).toEqual([]);
    expect(f.logs.join('')).toContain('typing skipped');
  });

  it('at most one action per user per throttle window', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.chatIds.set(USER, '555');
    await f.pipeline.handle(typing());
    await vi.advanceTimersByTimeAsync(TYPING_THROTTLE_MS - 1);
    await f.pipeline.handle(typing());
    expect(f.max.actions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await f.pipeline.handle(typing());
    expect(f.max.actions).toHaveLength(2);
  });

  it('the throttle is per user', async () => {
    const f = setup();
    f.chatIds.set(USER, '555').set('42', '666');
    await f.pipeline.handle(typing());
    await f.pipeline.handle({ kind: 'typing', typing: { userId: '42' } });
    expect(f.max.actions.map((a) => a.chatId)).toEqual(['555', '666']);
  });

  it('a failing sendAction neither rejects nor logs above debug; no retry', async () => {
    const f = setup();
    f.chatIds.set(USER, '555');
    f.max.actionOutcome = () => Promise.reject(apiError(503));
    await expect(f.pipeline.handle(typing())).resolves.toBeUndefined();
    expect(f.max.actions).toHaveLength(1);
    const levels = f.logs.map((l) => (JSON.parse(l) as { level: number }).level);
    expect(levels.length).toBeGreaterThan(0);
    expect(Math.max(...levels)).toBeLessThanOrEqual(20); // pino debug
  });

  it('is not queued behind a slow send to the same user', async () => {
    const f = setup();
    f.chatIds.set(USER, '555');
    let release!: () => void;
    f.max.on(USER, () => new Promise<void>((r) => (release = r)));
    const send = f.pipeline.handle(message(1));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await f.pipeline.handle(typing());
    expect(f.max.actions).toHaveLength(1);
    expect(f.max.sent).toEqual([]);
    release();
    await send;
  });
});
