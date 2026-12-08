import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { InMemoryDedupStore } from '../src/core/dedup.js';
import { DELETE_NOTE, createInboundPipeline } from '../src/core/inbound.js';
import { createOutboundPipeline, sentMidsKey } from '../src/core/outbound.js';
import { parseMaxJson } from '../src/max/json.js';
import { normalizeUpdate } from '../src/max/normalize.js';
import type { IncomingMessage } from '../src/types.js';
import { FakeChatwoot, silentLogger } from './helpers/fake-chatwoot.js';

const BOT = '2000002';
const USER = '1000001';
const MID = 'mid.00000000000000000000000000000001';
const EDITED_AT = 1796760518872;

const fixture = (name: string): Record<string, unknown> =>
  parseMaxJson(
    readFileSync(new URL(`./fixtures/max/${name}.json`, import.meta.url), 'utf8'),
  ) as Record<string, unknown>;

const msg = (mid: string): IncomingMessage => ({
  mid,
  userId: USER,
  chatId: '3000003',
  text: `text ${mid}`,
  attachments: [],
  firstName: 'Иван',
  timestamp: 1,
});

function setup() {
  const chatwoot = new FakeChatwoot();
  const dedup = new InMemoryDedupStore();
  const inbound = createInboundPipeline({
    chatwoot,
    max: { download: () => Promise.reject(new Error('no downloads')) },
    attachmentLimitBytes: 1024,
    dedup,
    inboxId: 7,
    logger: silentLogger,
  });
  const update = (raw: unknown) => inbound.handle(normalizeUpdate(raw, BOT));
  const send = (mid: string) => inbound.handle({ kind: 'message', message: msg(mid) });
  /** The original (real fixture) followed by `after` other messages. */
  const seed = async (after: number) => {
    await update(fixture('message_text'));
    for (let i = 0; i < after; i++) await send(`mid.other.${i}`);
    return chatwoot.messages[0]!.id;
  };
  const edited = (patch: { text?: string; timestamp?: number } = {}) => {
    const u = fixture('message_edited');
    if (patch.text !== undefined) (u.message as { body: { text: string } }).body.text = patch.text;
    if (patch.timestamp !== undefined) u.timestamp = patch.timestamp;
    return u;
  };
  const last = () => chatwoot.messages.at(-1);
  const lists = () => chatwoot.calls.filter((c) => c === 'listMessages').length;
  return { chatwoot, dedup, inbound, update, send, seed, edited, last, lists };
}

describe('customer edit (message_edited)', () => {
  it('original on the newest page → incoming reply to it, own source_id, dedup committed', async () => {
    const f = setup();
    const original = await f.seed(3);
    await f.update(f.edited());
    expect(f.last()).toMatchObject({
      content: '✏️ Изменено: Привет, исправлено',
      sourceId: `${MID}#edit-${EDITED_AT}`,
      inReplyTo: original,
    });
    expect(f.lists()).toBe(1);
    expect(f.chatwoot.contacts).toHaveLength(1);
    expect(f.chatwoot.conversations).toHaveLength(1);
    expect(await f.dedup.claim(`edit:${MID}:${EDITED_AT}`)).toBe('done');
  });

  it('original on the second page is found via before=<oldest id of the first>', async () => {
    const f = setup();
    const original = await f.seed(25);
    await f.update(f.edited());
    expect(f.last()?.inReplyTo).toBe(original);
    expect(f.lists()).toBe(2);
  });

  it('original older than two pages → same notice without a reply link', async () => {
    const f = setup();
    await f.seed(45);
    await f.update(f.edited());
    expect(f.last()).toMatchObject({ content: '✏️ Изменено: Привет, исправлено' });
    expect(f.last()?.inReplyTo).toBeUndefined();
    expect(f.lists()).toBe(2);
  });

  it('empty new text → «(без текста)»', async () => {
    const f = setup();
    await f.seed(0);
    await f.update(f.edited({ text: '' }));
    expect(f.last()?.content).toBe('✏️ Изменено: (без текста)');
  });

  it('a second edit replies to the original again, not to the first notice', async () => {
    const f = setup();
    const original = await f.seed(0);
    await f.update(f.edited());
    await f.update(f.edited({ text: 'ещё раз', timestamp: EDITED_AT + 1000 }));
    expect(f.chatwoot.messages.slice(1).map((m) => [m.content, m.inReplyTo])).toEqual([
      ['✏️ Изменено: Привет, исправлено', original],
      ['✏️ Изменено: ещё раз', original],
    ]);
  });

  it('an edit of a message never seen creates contact and conversation', async () => {
    const f = setup();
    await f.update(f.edited());
    expect(f.chatwoot.contacts.map((c) => c.identifier)).toEqual([`max:${USER}`]);
    expect(f.chatwoot.conversations).toHaveLength(1);
    expect(f.chatwoot.messages).toEqual([
      expect.objectContaining({ sourceId: `${MID}#edit-${EDITED_AT}`, inReplyTo: undefined }),
    ]);
    expect(f.inbound.chatIdFor(USER)).toBe('3000003');
  });

  it('a redelivered edit is relayed once', async () => {
    const f = setup();
    await f.seed(0);
    await f.update(f.edited());
    await f.update(f.edited());
    expect(f.chatwoot.messages).toHaveLength(2);
  });

  it('a Chatwoot failure releases the key; the retry relays it exactly once', async () => {
    const f = setup();
    await f.seed(0);
    f.chatwoot.failures.set('createTextMessage', { status: 502, times: 1 });
    await expect(f.update(f.edited())).rejects.toMatchObject({ status: 502 });
    expect(f.chatwoot.messages).toHaveLength(1);
    await f.update(f.edited());
    await f.update(f.edited());
    expect(f.chatwoot.messages.map((m) => m.sourceId)).toEqual([MID, `${MID}#edit-${EDITED_AT}`]);
  });
});

describe('customer delete (message_removed)', () => {
  it('original found → private note replying to it; the original is untouched', async () => {
    const f = setup();
    const original = await f.seed(2);
    const before = structuredClone(f.chatwoot.messages);
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.notes).toEqual([
      {
        conversationId: f.chatwoot.conversations[0]!.id,
        content: DELETE_NOTE,
        inReplyTo: original,
      },
    ]);
    expect(f.chatwoot.messages).toEqual(before);
    expect(await f.dedup.claim(`del:${MID}`)).toBe('done');
  });

  it('original not found → note says so, no reply link', async () => {
    const f = setup();
    await f.send('mid.unrelated');
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.notes).toEqual([
      {
        conversationId: f.chatwoot.conversations[0]!.id,
        content: '🗑 Клиент удалил сообщение в MAX (исходное сообщение не найдено)',
        inReplyTo: undefined,
      },
    ]);
  });

  it('unknown contact → acknowledged, nothing created', async () => {
    const f = setup();
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.calls).toEqual(['searchContacts']);
    expect(f.chatwoot.contacts).toEqual([]);
    expect(f.chatwoot.notes).toEqual([]);
  });

  it('contact without a conversation in our inbox → acknowledged, nothing created', async () => {
    const f = setup();
    f.chatwoot.contacts.push({ id: 1, identifier: `max:${USER}`, contact_inboxes: [] });
    f.chatwoot.conversations.push({ id: 2, inbox_id: 99, contact_id: 1 });
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.calls).toEqual(['searchContacts', 'listContactConversations']);
    expect(f.chatwoot.notes).toEqual([]);
    expect(f.chatwoot.conversations).toHaveLength(1);
  });

  it('a redelivered removal adds one note', async () => {
    const f = setup();
    await f.seed(0);
    await f.update(fixture('message_removed'));
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.notes).toHaveLength(1);
  });

  it("a removal reported with the bot's own user_id is ignored", async () => {
    const f = setup();
    await f.seed(0);
    const calls = f.chatwoot.calls.length;
    await f.update({ ...fixture('message_removed'), user_id: Number(BOT) });
    expect(f.chatwoot.calls).toHaveLength(calls);
    expect(f.chatwoot.notes).toEqual([]);
  });
});

describe('echo of an operator delete', () => {
  function both() {
    const f = setup();
    const deletes: string[] = [];
    let failDelete = false;
    const outbound = createOutboundPipeline({
      max: {
        sendMessage: () => Promise.reject(new Error('unused')),
        getUploadUrl: () => Promise.reject(new Error('unused')),
        uploadFile: () => Promise.reject(new Error('unused')),
        sendAction: () => Promise.reject(new Error('unused')),
        deleteMessage: async (mid) => {
          deletes.push(mid);
          if (failDelete) throw Object.assign(new Error('MAX 400'), { status: 400 });
        },
      },
      chatwoot: f.chatwoot,
      attachmentLimitBytes: 1024,
      dedup: f.dedup, // shared, as in index.ts
      chatIdFor: f.inbound.chatIdFor,
      logger: silentLogger,
      signal: new AbortController().signal,
    });
    const operatorDelete = async () => {
      await f.dedup.set(sentMidsKey(900), JSON.stringify([MID]), 60_000);
      const conversationId = f.chatwoot.conversations[0]!.id;
      await outbound.handle({
        kind: 'delete',
        delete: { messageId: 900, conversationId, userId: USER },
      });
    };
    return { ...f, deletes, operatorDelete, failDelete: () => (failDelete = true) };
  }

  it('MAX reporting our own delete back as message_removed adds no «client deleted» note', async () => {
    const f = both();
    await f.send('mid.earlier'); // contact and conversation exist, so path B really runs
    await f.operatorDelete();
    expect(f.deletes).toEqual([MID]);
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.notes).toEqual([]);
  });

  it('a failed operator delete releases del:<mid>, so a later removal is reported', async () => {
    const f = both();
    await f.send('mid.earlier');
    f.failDelete();
    await f.operatorDelete();
    expect(f.chatwoot.notes.map((n) => n.content)).toEqual([
      '⚠️ Не удалось удалить сообщение в MAX: MAX отклонил запрос (HTTP 400)',
    ]);
    await f.update(fixture('message_removed'));
    expect(f.chatwoot.notes.map((n) => n.content)).toContain(
      '🗑 Клиент удалил сообщение в MAX (исходное сообщение не найдено)',
    );
  });
});
