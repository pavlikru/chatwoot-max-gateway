import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ChatwootClient } from '../src/chatwoot/client.js';
import { loadConfig } from '../src/config.js';
import { DownloadError } from '../src/util/download.js';
import { silentLogger } from './helpers/fake-chatwoot.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** Two local servers: «Chatwoot» (the allowed origin) and «storage» (a redirect target). */
let chatwootHandler: Handler;
let storageHandler: Handler;
const seen: IncomingMessage[] = [];
let chatwootSrv: Server;
let storageSrv: Server;
let cw: string;
let storage: string;
let client: ChatwootClient;

async function listen(handler: () => Handler): Promise<[Server, string]> {
  const srv = createServer((req, res) => {
    seen.push(req);
    handler()(req, res);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return [srv, `http://127.0.0.1:${(srv.address() as AddressInfo).port}`];
}

beforeAll(async () => {
  [chatwootSrv, cw] = await listen(() => chatwootHandler);
  [storageSrv, storage] = await listen(() => storageHandler);
  const config = loadConfig({
    MAX_TOKEN: 'synthetic-max-token',
    CHATWOOT_URL: cw,
    CHATWOOT_ACCOUNT_ID: '1',
    CHATWOOT_TOKEN: 'synthetic-chatwoot-token',
    CHATWOOT_INBOX_ID: '7',
    CHATWOOT_WEBHOOK_SECRET: 'synthetic-cw-secret',
  });
  client = new ChatwootClient(config, silentLogger);
});

afterAll(async () => {
  chatwootSrv.closeAllConnections();
  storageSrv.closeAllConnections();
  await Promise.all([chatwootSrv, storageSrv].map((s) => new Promise((r) => s.close(r))));
});

beforeEach(() => {
  seen.length = 0;
});

const PATH = '/rails/active_storage/blobs/redirect/SIGNEDBLOB/a.jpg?sig=QSECRET';
const get = (url: string, maxBytes = 100) =>
  client.downloadAttachment(url, { maxBytes, timeoutMs: 2_000 });
const failure = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DownloadError);
  const e = err as DownloadError;
  for (const leak of ['SIGNEDBLOB', 'QSECRET', '127.0.0.1']) expect(e.message).not.toContain(leak);
  return e.failure;
};

describe('ChatwootClient.downloadAttachment', () => {
  it('follows a redirect to storage; sends no api-access-token anywhere', async () => {
    chatwootHandler = (_req, res) => {
      res.writeHead(302, { location: `${storage}/bucket/a.jpg?X-Amz-Signature=s` });
      res.end();
    };
    storageHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg; charset=binary' });
      res.end(Buffer.alloc(100));
    };
    const f = await get(cw + PATH);
    expect(f.mimeType).toBe('image/jpeg');
    expect(f.bytes.byteLength).toBe(100);
    expect(seen).toHaveLength(2);
    expect(seen.every((r) => r.headers['api-access-token'] === undefined)).toBe(true);
  });

  it('refuses another origin without a request', async () => {
    expect(await failure(get(storage + PATH))).toBe('forbidden');
    expect(await failure(get(cw.replace('127.0.0.1', 'localhost') + PATH))).toBe('forbidden');
    expect(await failure(get('not a url'))).toBe('forbidden');
    expect(seen).toEqual([]);
  });

  it('404 → not_found, 500 → error', async () => {
    chatwootHandler = (_req, res) => {
      res.writeHead(404);
      res.end('missing');
    };
    expect(await failure(get(cw + PATH))).toBe('not_found');
    chatwootHandler = (_req, res) => {
      res.writeHead(500);
      res.end();
    };
    expect(await failure(get(cw + PATH))).toBe('error');
  });

  it('enforces the size cap by Content-Length and while streaming', async () => {
    chatwootHandler = (_req, res) => {
      res.writeHead(200, { 'content-length': '101' });
      res.end(Buffer.alloc(101));
    };
    expect(await failure(get(cw + PATH))).toBe('too_large');
    chatwootHandler = (_req, res) => {
      res.writeHead(200); // chunked: no Content-Length
      res.write(Buffer.alloc(60));
      res.end(Buffer.alloc(60));
    };
    expect(await failure(get(cw + PATH))).toBe('too_large');
  });

  it('times out', async () => {
    chatwootHandler = () => undefined; // never answers
    const p = client.downloadAttachment(cw + PATH, { maxBytes: 100, timeoutMs: 100 });
    expect(await failure(p)).toBe('timeout');
  });
});

describe('messages API (D7)', () => {
  const requests: Array<{ url?: string; method?: string; body: string }> = [];
  beforeEach(() => {
    requests.length = 0;
    chatwootHandler = (req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => (body += c));
      req.on('end', () => {
        requests.push({ url: req.url, method: req.method, body });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ payload: [{ id: 3, source_id: 'mid.1' }] }));
      });
    };
  });

  it('lists the newest page and the page before an id', async () => {
    expect(await client.listMessages(5)).toEqual([{ id: 3, source_id: 'mid.1' }]);
    await client.listMessages(5, { before: 40 });
    expect(requests.map((r) => r.url)).toEqual([
      '/api/v1/accounts/1/conversations/5/messages',
      '/api/v1/accounts/1/conversations/5/messages?before=40',
    ]);
  });

  it('sends in_reply_to in content_attributes only when given', async () => {
    await client.createTextMessage(5, 'x', { sourceId: 'mid.1#edit-2', inReplyTo: 3 });
    await client.createPrivateNote(5, 'n', { inReplyTo: 3 });
    await client.createPrivateNote(5, 'n');
    expect(requests.map((r) => JSON.parse(r.body) as unknown)).toEqual([
      {
        content: 'x',
        message_type: 'incoming',
        source_id: 'mid.1#edit-2',
        content_attributes: { in_reply_to: 3 },
      },
      {
        content: 'n',
        message_type: 'outgoing',
        private: true,
        content_attributes: { in_reply_to: 3 },
      },
      { content: 'n', message_type: 'outgoing', private: true },
    ]);
  });
});
