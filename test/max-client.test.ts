import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createMaxClient,
  MaxApiError,
  MaxNetworkError,
  type MaxClient,
} from '../src/max/client.js';

const TOKEN = 'SYNTHETIC_MAX_TOKEN_5f1e';
const TEXT = 'SYNTHETIC_PRIVATE_TEXT_77ab';

interface Seen {
  method: string;
  url: URL;
  headers: IncomingMessage['headers'];
  body: Buffer;
}
type Handler = (req: Seen, res: ServerResponse) => void;

let server: Server;
let base: string;
let handler: Handler;
let seen: Seen[];
let logs: string[];
let client: MaxClient;

const json = (res: ServerResponse, status: number, body: string, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body);
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = {
        method: req.method ?? '',
        url: new URL(req.url ?? '/', 'http://stub'),
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  seen = [];
  logs = [];
  handler = (_req, res) => json(res, 200, '{}');
  const logger = pino(
    { level: 'trace' },
    new Writable({
      write(chunk, _enc, done) {
        logs.push(String(chunk));
        done();
      },
    }),
  );
  client = createMaxClient({ apiUrl: base, token: TOKEN, logger, timeoutMs: 1000 });
  return () => client.close();
});

/** Run `fn`, expect it to reject, and check nothing secret leaked into the error or logs. */
async function rejection(fn: () => Promise<unknown>): Promise<Error> {
  const err = await fn().then(
    () => expect.fail('expected rejection'),
    (e: unknown) => e as Error,
  );
  for (const text of [
    err.message,
    String(err.stack),
    JSON.stringify(pino.stdSerializers.err(err)),
    ...logs,
  ]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TEXT);
  }
  return err;
}

describe('MaxClient requests', () => {
  it('sends the token as a raw Authorization header and never in the URL', async () => {
    handler = (_req, res) =>
      json(res, 200, '{"user_id":9007199254740993,"first_name":"Bot","is_bot":true}');
    const me = await client.getMe();
    expect(me.user_id).toBe('9007199254740993');
    expect(seen[0]?.headers.authorization).toBe(TOKEN);
    expect(seen[0]?.url.href).not.toContain(TOKEN);
    expect(logs.join('')).not.toContain(TOKEN);
  });

  it('sendMessage to a user uses user_id and keeps ids exact', async () => {
    handler = (_req, res) =>
      json(res, 200, '{"message":{"body":{"mid":"mid.abc","seq":9223372036854775807}}}');
    const r = await client.sendMessage(
      { userId: '9007199254740993' },
      { text: TEXT, format: 'markdown', replyToMid: 'mid.orig' },
    );
    expect(r).toEqual({ mid: 'mid.abc' });
    const req = seen[0]!;
    expect(req.method).toBe('POST');
    expect(req.url.pathname).toBe('/messages');
    expect(req.url.searchParams.get('user_id')).toBe('9007199254740993');
    expect(req.url.searchParams.has('chat_id')).toBe(false);
    expect(JSON.parse(req.body.toString())).toEqual({
      text: TEXT,
      format: 'markdown',
      link: { type: 'reply', mid: 'mid.orig' },
    });
    expect(logs.join('')).not.toContain(TEXT);
  });

  it('sendMessage to a chat uses chat_id', async () => {
    handler = (_req, res) => json(res, 200, '{"message":{"body":{"mid":"m2"}}}');
    await client.sendMessage({ chatId: '-9223372036854775807' }, { text: 'x' });
    expect(seen[0]?.url.searchParams.get('chat_id')).toBe('-9223372036854775807');
    expect(seen[0]?.url.searchParams.has('user_id')).toBe(false);
  });

  it('getUpdates returns raw updates and an exact int64 marker', async () => {
    handler = (_req, res) =>
      json(res, 200, '{"updates":[{"update_type":"x","timestamp":1}],"marker":9007199254740993}');
    const r = await client.getUpdates({
      marker: '9007199254740990',
      timeoutSec: 0,
      limit: 10,
      types: ['message_created', 'bot_started'],
    });
    expect(r).toEqual({
      updates: [{ update_type: 'x', timestamp: 1 }],
      marker: '9007199254740993',
    });
    const q = seen[0]!.url.searchParams;
    expect(q.get('marker')).toBe('9007199254740990');
    expect(q.get('timeout')).toBe('0');
    expect(q.get('limit')).toBe('10');
    expect(q.get('types')).toBe('message_created,bot_started');
  });

  it('getUpdates waits longer than the long-poll timeout', async () => {
    // Client timeout is 1 s; a 1-second long poll answered after 1.5 s must still succeed.
    handler = (_req, res) => setTimeout(() => json(res, 200, '{"updates":[],"marker":null}'), 1500);
    await expect(client.getUpdates({ timeoutSec: 1 })).resolves.toEqual({
      updates: [],
      marker: null,
    });
  });

  it('subscribe and unsubscribe send the documented shapes', async () => {
    handler = (_req, res) => json(res, 200, '{"success":true}');
    await client.subscribe({
      url: 'https://gw.example/max/webhook',
      updateTypes: ['message_created'],
      secret: 'sec_ret-1',
    });
    await client.unsubscribe('https://gw.example/max/webhook');
    expect(JSON.parse(seen[0]!.body.toString())).toEqual({
      url: 'https://gw.example/max/webhook',
      update_types: ['message_created'],
      secret: 'sec_ret-1',
    });
    expect(seen[1]?.method).toBe('DELETE');
    expect(seen[1]?.url.searchParams.get('url')).toBe('https://gw.example/max/webhook');
  });

  it('uploadFile posts multipart with field "data" and no Authorization', async () => {
    handler = (_req, res) => json(res, 200, '{"token":"ft"}');
    const r = await client.uploadFile(`${base}/upload.do?sig=abc`, {
      data: Buffer.from('hello'),
      filename: 'a.txt',
      contentType: 'text/plain',
    });
    expect(r).toEqual({ token: 'ft' });
    const req = seen[0]!;
    expect(req.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(req.headers.authorization).toBeUndefined();
    const body = req.body.toString();
    expect(body).toContain('name="data"; filename="a.txt"');
    expect(body).toContain('Content-Type: text/plain');
    expect(body).toContain('hello');
    expect(logs.join('')).not.toContain('sig=abc');
  });

  it('uploadFile tolerates a non-JSON success body', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/xml' });
      res.end('<retval>1</retval>');
    };
    await expect(
      client.uploadFile(`${base}/upload.do`, { data: Buffer.from('v'), filename: 'v.mp4' }),
    ).resolves.toEqual({});
  });

  it('download streams the file and enforces maxBytes', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png; x=y' });
      res.end(Buffer.alloc(100));
    };
    const f = await client.download(`${base}/files/pic.png?token=q`, {
      maxBytes: 100,
      timeoutMs: 1000,
    });
    expect(f).toMatchObject({ filename: 'pic.png', mimeType: 'image/png' });
    expect(f.bytes.byteLength).toBe(100);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    const err = await rejection(() =>
      client.download(`${base}/files/pic.png?token=q`, { maxBytes: 99, timeoutMs: 1000 }),
    );
    expect(err.message).toMatch(/too large/);
    expect(err.message).not.toContain('token=q');
  });

  it('download: 404 → not_found DownloadError; a caller abort rejects with its reason', async () => {
    handler = (_req, res) => {
      res.writeHead(404);
      res.end();
    };
    const err = await rejection(() =>
      client.download(`${base}/f?sig=q`, { maxBytes: 10, timeoutMs: 1000 }),
    );
    expect(err).toMatchObject({ name: 'DownloadError', failure: 'not_found' });
    expect(err.message).not.toContain('sig=q');
    handler = () => undefined; // never answers
    const ac = new AbortController();
    const p = client.download(`${base}/f`, { maxBytes: 10, timeoutMs: 5000, signal: ac.signal });
    const reason = new Error('budget exceeded');
    setTimeout(() => ac.abort(reason), 20);
    await expect(p).rejects.toBe(reason);
  });
});

describe('MaxClient errors', () => {
  it('400 with code → MaxApiError, not retryable', async () => {
    handler = (_req, res) =>
      json(res, 400, `{"code":"attachment.not.ready","message":"echo ${TEXT}"}`);
    const err = await rejection(() => client.sendMessage({ userId: '1' }, { text: TEXT }));
    expect(err).toBeInstanceOf(MaxApiError);
    expect(err).toMatchObject({ status: 400, code: 'attachment.not.ready', retryable: false });
    expect(err.message).not.toContain('user_id');
  });

  it('429 with Retry-After → retryable with retryAfterMs', async () => {
    handler = (_req, res) =>
      json(res, 429, '{"code":"too.many.requests","message":"slow down"}', { 'retry-after': '3' });
    const err = await rejection(() => client.getMe());
    expect(err).toMatchObject({ status: 429, retryable: true, retryAfterMs: 3000 });
  });

  it('MaxApiError lists response header names', async () => {
    handler = (_req, res) => json(res, 429, '{"code":"too.many.requests"}', { 'x-probe': '1' });
    const err = (await rejection(() => client.getMe())) as MaxApiError;
    expect(err.headerNames).toEqual(expect.arrayContaining(['content-type', 'x-probe']));
  });

  it('raw returns the unstripped int64-safe body and keeps the error model', async () => {
    handler = (_req, res) => json(res, 200, '{"chat_id":9007199254740993,"extra":{"a":1}}');
    expect(await client.raw('GET', '/chats/1')).toEqual({
      chat_id: '9007199254740993',
      extra: { a: 1 },
    });
    expect(seen[0]?.headers.authorization).toBe(TOKEN);
    handler = (_req, res) => json(res, 200, '{"success":false,"code":"x.y"}');
    expect(
      await rejection(() => client.raw('POST', '/chats/1/actions', { body: {} })),
    ).toMatchObject({ code: 'x.y' });
  });

  it('500 with a non-JSON body → retryable MaxApiError', async () => {
    handler = (_req, res) => {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<html>bad gateway</html>');
    };
    const err = await rejection(() => client.getMe());
    expect(err).toBeInstanceOf(MaxApiError);
    expect(err).toMatchObject({ status: 502, code: undefined, retryable: true });
  });

  it('HTTP 200 with success:false → MaxApiError carrying the code', async () => {
    handler = (_req, res) =>
      json(res, 200, '{"success":false,"code":"message.not.found","message":"nope"}');
    const err = await rejection(() => client.deleteMessage('mid.x'));
    expect(err).toBeInstanceOf(MaxApiError);
    expect(err).toMatchObject({ status: 200, code: 'message.not.found', retryable: false });
  });

  it('HTTP 200 with success:false and code:null → code undefined', async () => {
    handler = (_req, res) => json(res, 200, '{"success":false,"code":null}');
    const err = await rejection(() => client.sendAction('5', 'typing_on'));
    expect(err).toMatchObject({ status: 200, code: undefined });
  });

  it('timeout → MaxNetworkError, retryable', async () => {
    handler = () => undefined; // never answers
    const err = await rejection(() => client.sendMessage({ userId: '1' }, { text: TEXT }));
    expect(err).toBeInstanceOf(MaxNetworkError);
    expect(err).toMatchObject({ retryable: true });
    expect(err.message).toMatch(/timeout/);
  });

  it('caller abort is rethrown as-is, not as a retryable error', async () => {
    handler = () => undefined;
    const ac = new AbortController();
    const p = client.getUpdates({ timeoutSec: 30 }, ac.signal);
    setTimeout(() => ac.abort(new Error('shutdown')), 50);
    await expect(p).rejects.toThrow('shutdown');
  });

  it('connection refused → MaxNetworkError', async () => {
    const dead = createMaxClient({
      apiUrl: 'http://127.0.0.1:1',
      token: TOKEN,
      logger: pino({ level: 'silent' }),
    });
    const err = await rejection(() => dead.getMe());
    expect(err).toBeInstanceOf(MaxNetworkError);
    await dead.close();
  });
});
