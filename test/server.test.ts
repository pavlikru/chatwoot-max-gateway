import { createHmac } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const marker = 'SYNTHETIC_PRIVATE_BODY_9d43';
const secret = 'SYNTHETIC_HMAC_SECRET_82c1';
const timestamp = String(Math.floor(Date.now() / 1000));
const url = '/chatwoot/webhook';
const apps: ReturnType<typeof buildServer>[] = [];

function fixture() {
  const logs: string[] = [];
  const logger = pino(
    new Writable({
      write(chunk, _encoding, done) {
        logs.push(String(chunk));
        done();
      },
    }),
  );
  const config = loadConfig({
    MAX_TOKEN: 'synthetic-max-token',
    CHATWOOT_URL: 'https://chatwoot.example.invalid',
    CHATWOOT_ACCOUNT_ID: '1',
    CHATWOOT_TOKEN: 'synthetic-chatwoot-token',
    CHATWOOT_INBOX_ID: '7',
    CHATWOOT_WEBHOOK_SECRET: secret,
  });
  const onChatwootWebhook = vi
    .fn<Parameters<typeof buildServer>[0]['onChatwootWebhook']>()
    .mockResolvedValue();
  const app = buildServer({ config, logger, onChatwootWebhook });
  apps.push(app);
  return { app, logs, onChatwootWebhook };
}

function signature(body: string | Buffer) {
  return (
    'sha256=' +
    createHmac('sha256', secret)
      .update(timestamp + '.')
      .update(body)
      .digest('hex')
  );
}

function signedPost(f: ReturnType<typeof fixture>, payload: object) {
  const raw = Buffer.from(JSON.stringify(payload));
  return f.app.inject({
    method: 'POST',
    url,
    headers: {
      'content-type': 'application/json',
      'x-chatwoot-timestamp': timestamp,
      'x-chatwoot-signature': signature(raw),
    },
    payload: raw,
  });
}

function expectNoCalls(f: ReturnType<typeof fixture>) {
  expect(f.onChatwootWebhook).not.toHaveBeenCalled();
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('/chatwoot/webhook request boundaries', () => {
  it.each([`{"private":"${marker}",`, `{"token":"${marker}" BROKEN}`])(
    'rejects malformed JSON before handlers',
    async (payload) => {
      const f = fixture();
      const res = await f.app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expectNoCalls(f);
      expect(res.body + f.logs.join('')).not.toContain(marker);
      expect(res.body + f.logs.join('')).not.toContain('SyntaxError');
    },
  );

  it.each(['', ' ', 'null', '[]', '[{}]', '42', 'true', `"${marker}"`])(
    'rejects a non-object body: %s',
    async (payload) => {
      const f = fixture();
      const res = await f.app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expectNoCalls(f);
      expect(res.body + f.logs.join('')).not.toContain(marker);
    },
  );

  it('rejects a missing body', async () => {
    const f = fixture();
    const res = await f.app.inject({ method: 'POST', url });
    expect(res.statusCode).toBe(400);
    expectNoCalls(f);
  });

  it.each(['text/plain', 'application/xml', 'application/octet-stream'])(
    'rejects unsupported %s',
    async (contentType) => {
      const f = fixture();
      const res = await f.app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': contentType },
        payload: marker,
      });
      expect(res.statusCode).toBe(415);
      expectNoCalls(f);
      expect(res.body + f.logs.join('')).not.toContain(marker);
    },
  );

  it('preserves the 25 MiB limit with a bounded stream', async () => {
    const f = fixture();
    const chunk = Buffer.alloc(64 * 1024, ' ');
    const payload = Readable.from(
      (function* () {
        for (let i = 0; i < 401; i++) yield chunk;
      })(),
    );
    const res = await f.app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload,
    });
    expect(res.statusCode).toBe(413);
    expectNoCalls(f);
  });
});

describe('Chatwoot authentication and acknowledgement', () => {
  const raw = Buffer.from(
    ' { "event" : "message_created", "content" : "Привет 😀 é", "future_field": true }\r\n',
  );
  it('verifies exact whitespace, UTF-8 and trailing newline bytes; allows unknown fields', async () => {
    const f = fixture();
    const res = await f.app.inject({
      method: 'POST',
      url: url,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-chatwoot-timestamp': timestamp,
        'x-chatwoot-signature': signature(raw),
      },
      payload: raw,
    });
    expect(res.statusCode).toBe(200);
    expect(f.onChatwootWebhook).toHaveBeenCalledWith(JSON.parse(raw.toString()));
  });

  it.each([
    { body: Buffer.concat([raw, Buffer.from(' ')]), ts: timestamp, sig: signature(raw) },
    { body: Buffer.from(raw.toString().normalize('NFC')), ts: timestamp, sig: signature(raw) },
    { body: raw, ts: undefined, sig: signature(raw) },
    { body: raw, ts: timestamp, sig: undefined },
    { body: raw, ts: timestamp, sig: 'sha256=' + '0'.repeat(64) },
    { body: raw, ts: timestamp, sig: signature(raw).slice(7) },
    { body: raw, ts: timestamp, sig: 'sha256=zz' },
  ])(
    'rejects changed bytes or invalid headers without logging sensitive values',
    async ({ body, ts, sig }) => {
      const f = fixture();
      const res = await f.app.inject({
        method: 'POST',
        url: url,
        headers: {
          'content-type': 'application/json',
          ...(ts ? { 'x-chatwoot-timestamp': ts } : {}),
          ...(sig ? { 'x-chatwoot-signature': sig } : {}),
        },
        payload: body,
      });
      expect(res.statusCode).toBe(401);
      expectNoCalls(f);
      expect(f.logs.join('')).toContain('invalid signature');
      for (const value of [secret, signature(raw), raw.toString()])
        expect(res.body + f.logs.join('')).not.toContain(value);
    },
  );

  it('acknowledges before webhook processing finishes', async () => {
    const f = fixture();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.onChatwootWebhook.mockReturnValue(pending);
    try {
      const res = await signedPost(f, { event: 'message_created' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
      expect(f.onChatwootWebhook).toHaveBeenCalledOnce();
    } finally {
      finish();
      await pending;
    }
  });

  it.each([
    ['stale', -301],
    ['future', 301],
    ['milliseconds', null],
  ])('rejects a correctly signed %s timestamp with 401', async (_name, skewSec) => {
    const f = fixture();
    const nowSec = Math.floor(Date.now() / 1000);
    const ts = skewSec === null ? String(Date.now()) : String(nowSec + skewSec);
    const sig =
      'sha256=' +
      createHmac('sha256', secret)
        .update(ts + '.')
        .update(raw)
        .digest('hex');
    const res = await f.app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        'x-chatwoot-timestamp': ts,
        'x-chatwoot-signature': sig,
      },
      payload: raw,
    });
    expect(res.statusCode).toBe(401);
    expectNoCalls(f);
    expect(f.logs.join('')).toContain('stale timestamp');
  });

  it('rejects an unsigned request (the secret is mandatory)', async () => {
    const f = fixture();
    const res = await f.app.inject({ method: 'POST', url, payload: { event: 'message_created' } });
    expect(res.statusCode).toBe(401);
    expectNoCalls(f);
  });
});

it('serves health and keeps internal errors as sanitized 500 responses', async () => {
  const f = fixture();
  expect((await f.app.inject({ method: 'GET', url: '/health' })).json()).toEqual({ status: 'ok' });
  // A throwing preValidation-independent failure: force the handler path to throw synchronously.
  f.onChatwootWebhook.mockImplementation(() => {
    throw new Error(marker);
  });
  const res = await signedPost(f, { event: 'message_created' });
  expect(res.statusCode).toBe(500);
  expect(res.body + f.logs.join('')).not.toContain(marker);
  expect(f.logs.join('')).toContain('500');
});

it('does not expose a VK or MAX route', async () => {
  const f = fixture();
  for (const route of ['/vk/callback', '/max/webhook'])
    expect((await f.app.inject({ method: 'POST', url: route, payload: {} })).statusCode).toBe(404);
  expectNoCalls(f);
});

it('logs asynchronous webhook failures without request data', async () => {
  const f = fixture();
  f.onChatwootWebhook.mockRejectedValue(new Error(marker));
  const res = await signedPost(f, { event: 'message_created', content: marker });
  expect(res.statusCode).toBe(200);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.logs.join('')).toContain('failed');
  expect(res.body + f.logs.join('')).not.toContain(marker);
});

it('registers outbound processing before sending a successful ACK', async () => {
  const f = fixture();
  const events: string[] = [];
  f.onChatwootWebhook.mockImplementation(async () => {
    events.push('registered');
  });
  f.app.addHook('onSend', async () => {
    events.push('ack');
  });
  const res = await signedPost(f, { event: 'message_created' });
  expect(res.statusCode).toBe(200);
  expect(events).toEqual(['registered', 'ack']);
});
