import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import {
  AVATAR_TIMEOUT_MS,
  BOT_STARTED_NOTE,
  BOT_STOPPED_NOTE,
  createInboundPipeline,
} from '../src/core/inbound.js';
import { parseMaxJson } from '../src/max/json.js';
import { normalizeUpdate } from '../src/max/normalize.js';
import { FakeChatwoot } from './helpers/fake-chatwoot.js';

const BOT = '2000002';
const USER = '1000001';
const AVATAR = 'https://i.oneme.ru/i?r=FAKE';

afterEach(() => {
  vi.useRealTimers();
});

const fixture = (name: string): Record<string, unknown> =>
  parseMaxJson(
    readFileSync(new URL(`./fixtures/max/${name}.json`, import.meta.url), 'utf8'),
  ) as Record<string, unknown>;

type AvatarFor = (chatId: string, signal: AbortSignal) => Promise<string | null | undefined>;

function setup(avatarUrlFor?: AvatarFor) {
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
  const dedup = new InMemoryDedupStore();
  const inbound = createInboundPipeline({
    chatwoot,
    max: { download: () => Promise.reject(new Error('no downloads')) },
    attachmentLimitBytes: 1024,
    dedup,
    inboxId: 7,
    logger,
    avatarUrlFor,
  });
  const update = (raw: unknown) => inbound.handle(normalizeUpdate(raw, BOT));
  const levels = () => logs.map((l) => (JSON.parse(l) as { level: number }).level);
  return { chatwoot, dedup, update, logs, levels };
}

describe('avatar on contact creation (D10)', () => {
  it('is passed to Chatwoot when the contact is created, asked for the dialog chat', async () => {
    const asked: string[] = [];
    const f = setup(async (chatId) => (asked.push(chatId), AVATAR));
    await f.update(fixture('message_text'));
    expect(f.chatwoot.createdAvatars).toEqual([AVATAR]);
    expect(asked).toEqual(['3000003']);
    expect(f.chatwoot.messages).toHaveLength(1);
  });

  it('is not requested for an existing contact', async () => {
    const avatarUrlFor = vi.fn<AvatarFor>(async () => AVATAR);
    const f = setup(avatarUrlFor);
    f.chatwoot.contacts.push({
      id: 1,
      identifier: `max:${USER}`,
      contact_inboxes: [{ source_id: USER, inbox: { id: 7 } }],
    });
    await f.update(fixture('message_text'));
    expect(avatarUrlFor).not.toHaveBeenCalled();
    expect(f.chatwoot.createdAvatars).toEqual([]);
    expect(f.chatwoot.messages).toHaveLength(1);
  });

  it.each([
    ['getChat rejects', async () => Promise.reject(new Error('MAX down'))],
    ['no avatar', async () => undefined],
    ['null avatar', async () => null],
    ['empty avatar', async () => ''],
    ['http avatar', async () => 'http://i.oneme.ru/i?r=FAKE'],
    ['not a URL', async () => 'nonsense'],
    ['javascript: URL', async () => 'javascript:alert(1)'],
  ] satisfies Array<[string, AvatarFor]>)(
    '%s → contact created without it, message delivered, nothing above debug',
    async (_name, avatarUrlFor) => {
      const f = setup(avatarUrlFor);
      await f.update(fixture('message_text'));
      expect(f.chatwoot.createdAvatars).toEqual([undefined]);
      expect(f.chatwoot.messages).toHaveLength(1);
      expect(Math.max(...f.levels().filter((l) => l !== 30))).toBeLessThanOrEqual(20);
    },
  );

  it('a hanging getChat is cut after 3 s through its signal; the message is still delivered', async () => {
    vi.useFakeTimers();
    let seen!: AbortSignal;
    const f = setup((_chatId, signal) => {
      seen = signal;
      return new Promise<never>(() => undefined); // ignores the signal on purpose
    });
    const done = f.update(fixture('message_text'));
    await vi.advanceTimersByTimeAsync(AVATAR_TIMEOUT_MS - 100); // the search before it took 1 ms
    expect(seen.aborted).toBe(false);
    expect(f.chatwoot.contacts).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(seen.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(f.chatwoot.createdAvatars).toEqual([undefined]);
    expect(f.chatwoot.messages).toHaveLength(1);
  });

  it('no chat_id on the message → not requested', async () => {
    const avatarUrlFor = vi.fn<AvatarFor>(async () => AVATAR);
    const f = setup(avatarUrlFor);
    const u = fixture('message_text');
    (u.message as { recipient: { chat_id: unknown } }).recipient.chat_id = null;
    await f.update(u);
    expect(avatarUrlFor).not.toHaveBeenCalled();
    expect(f.chatwoot.messages).toHaveLength(1);
  });
});

describe('bot_stopped / bot_started notes (D10)', () => {
  const noteTexts = (f: ReturnType<typeof setup>) => f.chatwoot.notes.map((n) => n.content);

  it.each([
    ['bot_stopped', BOT_STOPPED_NOTE, `stop:${USER}:1796760570764`],
    ['bot_started', BOT_STARTED_NOTE, `start:${USER}:1796760230710`],
  ])(
    '%s with contact and conversation → one private note, nothing relayed',
    async (name, note, key) => {
      const f = setup();
      await f.update(fixture('message_text'));
      await f.update(fixture(name));
      expect(noteTexts(f)).toEqual([note]);
      expect(f.chatwoot.notes[0]?.conversationId).toBe(f.chatwoot.conversations[0]?.id);
      expect(f.chatwoot.messages).toHaveLength(1); // only the customer's text; the note is private
      expect(await f.dedup.claim(key)).toBe('done');
    },
  );

  it.each(['bot_stopped', 'bot_started'])(
    '%s for an unknown user → acknowledged, nothing created',
    async (name) => {
      const f = setup();
      await f.update(fixture(name));
      expect(f.chatwoot.calls).toEqual(['searchContacts']);
      expect(f.chatwoot.contacts).toEqual([]);
      expect(f.chatwoot.conversations).toEqual([]);
      expect(f.chatwoot.notes).toEqual([]);
    },
  );

  it.each(['bot_stopped', 'bot_started'])(
    '%s for a contact without a conversation in our inbox → nothing created',
    async (name) => {
      const f = setup();
      f.chatwoot.contacts.push({ id: 1, identifier: `max:${USER}`, contact_inboxes: [] });
      f.chatwoot.conversations.push({ id: 2, inbox_id: 99, contact_id: 1 });
      await f.update(fixture(name));
      expect(f.chatwoot.notes).toEqual([]);
      expect(f.chatwoot.conversations).toHaveLength(1);
    },
  );

  it('a redelivered event adds one note; a later stop (other timestamp) adds another', async () => {
    const f = setup();
    await f.update(fixture('message_text'));
    await f.update(fixture('bot_stopped'));
    await f.update(fixture('bot_stopped'));
    expect(f.chatwoot.notes).toHaveLength(1);
    await f.update({ ...fixture('bot_stopped'), timestamp: 1796760999999 });
    expect(f.chatwoot.notes).toHaveLength(2);
  });

  it('a Chatwoot failure is not acknowledged; the retry adds exactly one note', async () => {
    const f = setup();
    await f.update(fixture('message_text'));
    f.chatwoot.failures.set('createPrivateNote', { status: 502, times: 1 });
    await expect(f.update(fixture('bot_stopped'))).rejects.toMatchObject({ status: 502 });
    expect(f.chatwoot.notes).toEqual([]);
    await f.update(fixture('bot_stopped'));
    await f.update(fixture('bot_stopped'));
    expect(f.chatwoot.notes).toHaveLength(1);
  });
});

describe('customer delete from another chat (M6 follow-up)', () => {
  it('the contact’s known max_chat_id differs from the event’s chat_id → ignored, key done', async () => {
    const f = setup();
    await f.update(fixture('message_text')); // contact with max_chat_id 3000003
    const calls = f.chatwoot.calls.length;
    await f.update({ ...fixture('message_removed'), chat_id: 3000099 });
    expect(f.chatwoot.notes).toEqual([]);
    expect(f.chatwoot.calls.slice(calls)).toEqual(['searchContacts']);
    expect(await f.dedup.claim('del:mid.00000000000000000000000000000001')).toBe('done');
  });

  it('same chat_id → note as before', async () => {
    const f = setup();
    await f.update(fixture('message_text'));
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.notes).toHaveLength(1);
  });

  it('max_chat_id unknown on the contact → behaves as before', async () => {
    const f = setup();
    await f.update(fixture('message_text'));
    f.chatwoot.contacts[0]!.additional_attributes = {};
    await f.update({ ...fixture('message_removed'), chat_id: 3000099 });
    expect(f.chatwoot.notes).toHaveLength(1);
  });
});
