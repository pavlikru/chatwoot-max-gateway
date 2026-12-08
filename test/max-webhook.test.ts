import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';

const secret = 'synthetic_max_secret_1';
const url = '/max/webhook';
const apps: ReturnType<typeof buildServer>[] = [];

function setup(mode: 'webhook' | 'longpoll' = 'webhook') {
  const logs: string[] = [];
  const logger = pino(
    new Writable({
      write(chunk, _e, done) {
        logs.push(String(chunk));
        done();
      },
    }),
  );
  const config = loadConfig({
    MAX_MODE: mode,
    MAX_TOKEN: 'synthetic-max-token',
    MAX_WEBHOOK_SECRET: secret,
    PUBLIC_URL: 'https://gw.example.invalid',
    CHATWOOT_URL: 'https://chatwoot.example.invalid',
    CHATWOOT_ACCOUNT_ID: '1',
    CHATWOOT_TOKEN: 'synthetic-chatwoot-token',
    CHATWOOT_INBOX_ID: '7',
    CHATWOOT_WEBHOOK_SECRET: 'synthetic-cw-secret',
  });
  const onMaxUpdate = vi.fn<(raw: unknown) => Promise<void>>().mockResolvedValue();
  const app = buildServer({ config, logger, onChatwootWebhook: vi.fn(), onMaxUpdate });
  apps.push(app);
  const post = (
    payload: string,
    headers: Record<string, string> = { 'x-max-bot-api-secret': secret },
  ) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', ...headers },
      payload,
    });
  return { app, logs, onMaxUpdate, post };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('/max/webhook', () => {
  it.each<Record<string, string>>([
    {},
    { 'x-max-bot-api-secret': 'wrong' },
    { 'x-max-bot-api-secret': secret + 'x' },
  ])(
    'rejects a missing or wrong secret with 401, even with a garbage body: %o',
    async (headers) => {
      const f = setup();
      const res = await f.post('{not json', headers);
      expect(res.statusCode).toBe(401);
      expect(f.onMaxUpdate).not.toHaveBeenCalled();
      expect(f.logs.join('')).not.toContain(secret);
    },
  );

  it('keeps int64 ids exact', async () => {
    const f = setup();
    const res = await f.post(
      '{"update_type":"message_created","message":{"sender":{"user_id":9007199254740993}}}',
    );
    expect(res.statusCode).toBe(200);
    expect(f.onMaxUpdate).toHaveBeenCalledWith({
      update_type: 'message_created',
      message: { sender: { user_id: '9007199254740993' } },
    });
  });

  it('accepts any content type (parsed as MAX JSON)', async () => {
    const f = setup();
    const res = await f.post('{"a":1}', {
      'x-max-bot-api-secret': secret,
      'content-type': 'text/plain',
    });
    expect(res.statusCode).toBe(200);
  });

  it('answers 200 only after the pipeline finished', async () => {
    const f = setup();
    let finish!: () => void;
    f.onMaxUpdate.mockReturnValue(new Promise<void>((r) => (finish = r)));
    let answered = false;
    const res = f.post('{"a":1}').then((r) => {
      answered = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(f.onMaxUpdate).toHaveBeenCalledOnce();
    expect(answered).toBe(false);
    finish();
    expect((await res).statusCode).toBe(200);
  });

  it('answers 500 when the pipeline fails, without leaking the error', async () => {
    const f = setup();
    f.onMaxUpdate.mockRejectedValue(new Error('PRIVATE_DETAIL'));
    const res = await f.post('{"a":1}');
    expect(res.statusCode).toBe(500);
    expect(res.body + f.logs.join('')).not.toContain('PRIVATE_DETAIL');
  });

  it('answers 400 to invalid JSON and to non-objects', async () => {
    const f = setup();
    expect((await f.post('{broken')).statusCode).toBe(400);
    expect((await f.post('[1]')).statusCode).toBe(400);
    expect(f.onMaxUpdate).not.toHaveBeenCalled();
  });

  it('limits the body to 1 MiB', async () => {
    const f = setup();
    const res = await f.post(`{"a":"${'x'.repeat(1024 * 1024)}"}`);
    expect(res.statusCode).toBe(413);
  });

  it('does not exist in longpoll mode', async () => {
    const f = setup('longpoll');
    expect((await f.post('{"a":1}')).statusCode).toBe(404);
  });

  it('leaves /chatwoot/webhook on the default JSON parser', async () => {
    const f = setup();
    const res = await f.app.inject({
      method: 'POST',
      url: '/chatwoot/webhook',
      headers: { 'content-type': 'text/plain' },
      payload: 'x',
    });
    expect(res.statusCode).toBe(415);
  });
});
