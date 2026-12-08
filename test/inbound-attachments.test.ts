import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import {
  ATTACHMENT_BUDGET_MS,
  DeadlineExceededError,
  EVENT_DEADLINE_MS,
  createInboundPipeline,
  sanitizeFilename,
} from '../src/core/inbound.js';
import { parseMaxJson } from '../src/max/json.js';
import { FORWARD_PREFIX, normalizeUpdate } from '../src/max/normalize.js';
import { DownloadError } from '../src/util/download.js';
import { FakeChatwoot } from './helpers/fake-chatwoot.js';

afterEach(() => {
  vi.useRealTimers();
});

const MID = 'mid.00000000000000000000000000000001';
const LIMIT = 1024 * 1024;
const IMAGE_URL = 'https://i.oneme.ru/i?r=FAKE';
const FILE_URL = 'https://fd.oneme.ru/getfile?rq=FAKE&expires=1796764800';
const STICKER_URL = 'https://i.oneme.ru/getSmile?smileId=FAKE&smileType=FAKE';

type Served = { mimeType: string; bytes: Buffer } | Error | 'hang';

/** Fake MAX CDN: files by URL; `hang` waits for the caller's signal. */
class FakeMaxCdn {
  files = new Map<string, Served>();
  calls: string[] = [];

  serve(url: string, mimeType: string, size = 10): this {
    this.files.set(url, { mimeType, bytes: Buffer.alloc(size) });
    return this;
  }

  async download(url: string, opts: { maxBytes: number; signal?: AbortSignal }) {
    opts.signal?.throwIfAborted();
    this.calls.push(url);
    const f = this.files.get(url);
    if (f === 'hang') {
      return new Promise<never>((_, reject) =>
        opts.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true }),
      );
    }
    if (f instanceof Error) throw f;
    if (!f) throw new DownloadError('not_found', 'MAX GET host/path failed: HTTP 404');
    if (f.bytes.byteLength > opts.maxBytes) throw new DownloadError('too_large', 'too large');
    return { filename: 'from-url', ...f };
  }
}

const fixture = (name: string): Record<string, unknown> =>
  parseMaxJson(
    readFileSync(new URL(`./fixtures/max/${name}.json`, import.meta.url), 'utf8'),
  ) as Record<string, unknown>;

const body = (u: Record<string, unknown>) =>
  (u.message as { body: Record<string, unknown> }).body as {
    text: string;
    attachments: Array<Record<string, unknown>>;
  };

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
  const chatwoot = new FakeChatwoot();
  const cdn = new FakeMaxCdn();
  const dedup = new InMemoryDedupStore();
  const inbound = createInboundPipeline({
    chatwoot,
    max: cdn,
    attachmentLimitBytes: LIMIT,
    dedup,
    inboxId: 7,
    logger,
  });
  const send = (u: Record<string, unknown>) => inbound.handle(normalizeUpdate(u, '2000002'));
  return { chatwoot, cdn, dedup, send, logs };
}

describe('MAX → Chatwoot files (real fixtures)', () => {
  it.each([
    ['message_image', IMAGE_URL, 'image/webp', 'image-1.webp'],
    ['message_file', FILE_URL, 'application/octet-stream', 'document.pdf'],
    ['message_sticker', STICKER_URL, 'image/png', 'sticker-1.png'],
  ])('%s reaches Chatwoot as a file named from the right source', async (name, url, mime, file) => {
    const f = setup();
    f.cdn.serve(url, mime, 592);
    await f.send(fixture(name));
    expect(f.chatwoot.messages).toEqual([
      {
        id: expect.any(Number),
        conversationId: f.chatwoot.conversations[0]?.id,
        content: '',
        sourceId: MID,
        files: [{ filename: file, mimeType: mime, size: 592 }],
      },
    ]);
    expect(await f.dedup.claim(`in:${MID}`)).toBe('done');
  });

  it('message_video is downloaded straight from payload.url as mp4', async () => {
    const f = setup();
    const u = fixture('message_video');
    const url = body(u).attachments[0]?.payload as { url: string };
    f.cdn.serve(url.url, 'video/mp4');
    await f.send(u);
    expect(f.chatwoot.messages[0]?.files).toEqual([
      { filename: 'video-1.mp4', mimeType: 'video/mp4', size: 10 },
    ]);
  });

  it('keeps the text next to the files', async () => {
    const f = setup();
    const u = fixture('message_image');
    body(u).text = 'Смотри';
    f.cdn.serve(IMAGE_URL, 'image/webp');
    await f.send(u);
    expect(f.chatwoot.messages[0]).toMatchObject({ content: 'Смотри', sourceId: MID });
    expect(f.chatwoot.messages[0]?.files).toHaveLength(1);
  });

  it('forward with attachments: prefix and forwarded text, forwarded files attached', async () => {
    const f = setup();
    const u = fixture('message_forward');
    const link = (u.message as { link: { message: Record<string, unknown> } }).link;
    link.message.attachments = body(fixture('message_image')).attachments;
    f.cdn.serve(IMAGE_URL, 'image/webp');
    await f.send(u);
    expect(f.chatwoot.messages[0]).toMatchObject({
      content: `${FORWARD_PREFIX}\nИсходное сообщение`,
      files: [{ filename: 'image-1.webp' }],
    });
  });

  it('several files are downloaded concurrently and numbered by position', async () => {
    const f = setup();
    const u = fixture('message_image');
    body(u).attachments = [
      ...body(fixture('message_image')).attachments,
      ...body(fixture('message_sticker')).attachments,
    ];
    f.cdn.serve(IMAGE_URL, 'image/jpeg').serve(STICKER_URL, 'image/png');
    await f.send(u);
    expect(f.chatwoot.messages[0]?.files?.map((x) => x.filename)).toEqual([
      'image-1.jpg',
      'sticker-2.png',
    ]);
  });
});

describe('MAX → Chatwoot fallbacks: never dropped silently', () => {
  it('declared size over the limit: not downloaded, link line instead', async () => {
    const f = setup();
    const u = fixture('message_file');
    body(u).attachments[0]!.size = 2 * LIMIT;
    await f.send(u);
    expect(f.cdn.calls).toEqual([]);
    expect(f.chatwoot.messages).toEqual([
      expect.objectContaining({
        content: `[файл не загружен: больше 1 МБ] ${FILE_URL}`,
        sourceId: MID,
      }),
    ]);
    expect(f.chatwoot.calls).not.toContain('createMessageWithAttachments');
  });

  it.each([
    [new DownloadError('error', 'MAX GET i.oneme.ru/i failed: HTTP 500'), 'ошибка загрузки'],
    [new DownloadError('timeout', 'MAX GET i.oneme.ru/i: timeout'), 'не успел загрузиться'],
    [new DownloadError('too_large', 'MAX GET i.oneme.ru/i: file too large'), 'больше 1 МБ'],
  ])('download failure → line with reason and URL, message delivered (%#)', async (err, why) => {
    const f = setup();
    f.cdn.files.set(IMAGE_URL, err);
    await f.send(fixture('message_image'));
    expect(f.chatwoot.messages[0]?.content).toBe(`[фото не загружен: ${why}] ${IMAGE_URL}`);
    expect(await f.dedup.claim(`in:${MID}`)).toBe('done');
    const logs = f.logs.join('');
    expect(logs).toContain('MAX attachment not downloaded');
    expect(logs).not.toContain('r=FAKE');
  });

  it('total budget: what is not in by 15 s becomes a line, the rest is relayed', async () => {
    vi.useFakeTimers();
    const f = setup();
    const u = fixture('message_image');
    body(u).attachments.push(...body(fixture('message_sticker')).attachments);
    f.cdn.serve(IMAGE_URL, 'image/webp');
    f.cdn.files.set(STICKER_URL, 'hang');
    const done = f.send(u);
    await vi.advanceTimersByTimeAsync(ATTACHMENT_BUDGET_MS + 100);
    await done;
    expect(f.chatwoot.messages[0]).toMatchObject({
      content: `[стикер не загружен: не успел загрузиться] ${STICKER_URL}`,
      files: [{ filename: 'image-1.webp' }],
    });
  });

  it('event deadline during downloads: event fails, nothing written, dedup released', async () => {
    vi.useFakeTimers();
    const f = setup();
    // Contact lookup takes 11 s, so the 25 s deadline fires before the 15 s budget.
    const search = f.chatwoot.searchContacts.bind(f.chatwoot);
    f.chatwoot.searchContacts = async (q, signal) => {
      await new Promise((r) => setTimeout(r, 11_000));
      return search(q, signal);
    };
    f.cdn.files.set(IMAGE_URL, 'hang');
    const done = f.send(fixture('message_image'));
    const outcome = expect(done).rejects.toBeInstanceOf(DeadlineExceededError);
    await vi.advanceTimersByTimeAsync(EVENT_DEADLINE_MS + 100);
    await outcome;
    expect(f.chatwoot.messages).toEqual([]);
    expect(await f.dedup.claim(`in:${MID}`)).toBe('owned');
  });

  it('multipart create fails → the event fails and the dedup record is released', async () => {
    const f = setup();
    f.cdn.serve(IMAGE_URL, 'image/webp');
    f.chatwoot.failures.set('createMessageWithAttachments', { status: 500, times: 1 });
    await expect(f.send(fixture('message_image'))).rejects.toMatchObject({ status: 500 });
    expect(await f.dedup.claim(`in:${MID}`)).toBe('owned');
    await f.dedup.release(`in:${MID}`);
    await f.send(fixture('message_image')); // MAX retry
    expect(f.chatwoot.messages).toHaveLength(1);
  });
});

describe('MAX → Chatwoot text-only attachments', () => {
  it('contact, location, share and unknown types become lines; malformed known types warn', async () => {
    const f = setup();
    const u = fixture('message_text');
    body(u).text = '';
    body(u).attachments = [
      {
        type: 'contact',
        payload: { vcf_info: 'BEGIN:VCARD\nFN:Пётр\nTEL:+79990000000\nEND:VCARD' },
      },
      { type: 'location', latitude: 55.75, longitude: 37.62 },
      { type: 'share', payload: { url: 'https://example.com/a' }, title: 'Статья' },
      { type: 'poll' },
      { type: 'file', payload: { nope: 1 } },
    ];
    await f.send(u);
    expect(f.chatwoot.messages[0]?.content).toBe(
      [
        'Контакт: Пётр, +79990000000',
        'Геопозиция: https://yandex.ru/maps/?pt=37.62,55.75&z=16',
        'Статья\nhttps://example.com/a',
        '[вложение: poll]',
        '[вложение: file]',
      ].join('\n'),
    );
    expect(f.cdn.calls).toEqual([]);
    expect(f.logs.join('').match(/MAX attachment failed validation/g)).toHaveLength(1);
  });
});

describe('sanitizeFilename', () => {
  it('drops path parts, control characters and leading dots; caps length keeping the extension', () => {
    expect(sanitizeFilename('../../etc/pa\u0000ss.txt')).toBe('pass.txt');
    expect(sanitizeFilename('C:\\Users\\x\\отчёт.pdf')).toBe('отчёт.pdf');
    expect(sanitizeFilename('..')).toBe('');
    const long = sanitizeFilename(`${'я'.repeat(300)}.docx`);
    expect([...long]).toHaveLength(120);
    expect(long.endsWith('я.docx')).toBe(true);
  });
});
