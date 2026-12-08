import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import { EVENT_DEADLINE_MS, createInboundPipeline } from '../src/core/inbound.js';
import { normalizeUpdate } from '../src/max/normalize.js';
import { buildServer } from '../src/server.js';
import { FakeChatwoot, silentLogger } from './helpers/fake-chatwoot.js';

// The same glue as src/index.ts: route → normalize → inbound pipeline, with a fake Chatwoot.
const secret = 'synthetic_max_secret_1';
const body = readFileSync(new URL('./fixtures/max/message_text.json', import.meta.url), 'utf8');
const apps: ReturnType<typeof buildServer>[] = [];

function setup() {
  const config = loadConfig({
    MAX_MODE: 'webhook',
    MAX_TOKEN: 'synthetic-max-token',
    MAX_WEBHOOK_SECRET: secret,
    PUBLIC_URL: 'https://gw.example.invalid',
    CHATWOOT_URL: 'https://chatwoot.example.invalid',
    CHATWOOT_ACCOUNT_ID: '1',
    CHATWOOT_TOKEN: 'synthetic-chatwoot-token',
    CHATWOOT_INBOX_ID: '7',
    CHATWOOT_WEBHOOK_SECRET: 'synthetic-cw-secret',
  });
  const chatwoot = new FakeChatwoot(7);
  const dedup = new InMemoryDedupStore();
  const inbound = createInboundPipeline({
    chatwoot,
    max: { download: () => Promise.reject(new Error('not used')) },
    attachmentLimitBytes: 1024,
    dedup,
    inboxId: 7,
    logger: silentLogger,
  });
  const app = buildServer({
    config,
    logger: silentLogger,
    onChatwootWebhook: vi.fn(),
    onMaxUpdate: (raw) => inbound.handle(normalizeUpdate(raw, '2000002')),
  });
  apps.push(app);
  const post = (payload = body) =>
    app.inject({
      method: 'POST',
      url: '/max/webhook',
      headers: { 'content-type': 'application/json', 'x-max-bot-api-secret': secret },
      payload,
    });
  return { chatwoot, dedup, post };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

it('a redelivery while the first is in flight gets 503; after commit it gets 200', async () => {
  const { chatwoot, post } = setup();
  let release!: () => void;
  const create = chatwoot.createTextMessage.bind(chatwoot);
  chatwoot.createTextMessage = async (...args) => {
    await new Promise<void>((r) => (release = r));
    return create(...args);
  };
  const first = post();
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect((await post()).statusCode).toBe(503);
  release();
  expect((await first).statusCode).toBe(200);
  expect((await post()).statusCode).toBe(200);
  expect(chatwoot.messages).toEqual([
    expect.objectContaining({
      content: 'Привет',
      sourceId: 'mid.00000000000000000000000000000001',
    }),
  ]);
});

/** Under fake timers: step the clock 1 ms at a time until `p` settles. */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 1000 && !done; i++) await vi.advanceTimersByTimeAsync(1);
  return p;
}

it('a hung Chatwoot call hits the 25 s deadline → 500, and the retry succeeds', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const { chatwoot, post } = setup();
    chatwoot.hangs.add('createTextMessage');
    const first = post();
    // Let the request reach the hung call before moving the clock.
    for (let i = 0; i < 100 && !chatwoot.calls.includes('createTextMessage'); i++) {
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(EVENT_DEADLINE_MS - 100);
    expect(chatwoot.aborted).toEqual([]);
    expect((await settle(first)).statusCode).toBe(500);
    expect(chatwoot.aborted).toEqual(['createTextMessage']);
    expect((await settle(post())).statusCode).toBe(200);
    expect(chatwoot.messages).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it('a failed commit after the write still answers 200', async () => {
  const { chatwoot, dedup, post } = setup();
  dedup.commit = async () => {
    throw new Error('redis down');
  };
  expect((await post()).statusCode).toBe(200);
  expect(chatwoot.messages).toHaveLength(1);
});

it('a Chatwoot failure gives 500; the retry gives 200 and exactly one message', async () => {
  const { chatwoot, post } = setup();
  chatwoot.failures.set('createTextMessage', { status: 502, times: 1 });
  expect((await post()).statusCode).toBe(500);
  expect((await post()).statusCode).toBe(200);
  expect((await post()).statusCode).toBe(200);
  expect(chatwoot.messages).toHaveLength(1);
});

it('message_created without message gets 200 and no Chatwoot calls', async () => {
  const { chatwoot, post } = setup();
  expect((await post('{"update_type":"message_created","timestamp":1}')).statusCode).toBe(200);
  expect(chatwoot.calls).toEqual([]);
});
