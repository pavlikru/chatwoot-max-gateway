import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseMaxJson } from '../src/max/json.js';
import { FORWARD_PREFIX, normalizeUpdate } from '../src/max/normalize.js';

const fixture = (name: string): Record<string, unknown> =>
  parseMaxJson(
    readFileSync(new URL(`./fixtures/max/${name}.json`, import.meta.url), 'utf8'),
  ) as Record<string, unknown>;

const BOT = '2000002';
const message = (name: string) => {
  const e = normalizeUpdate(fixture(name), BOT);
  if (e.kind !== 'message') throw new Error(`expected a message, got ${JSON.stringify(e)}`);
  return e.message;
};

describe('normalizeUpdate: message_created', () => {
  it('text', () => {
    expect(message('message_text')).toEqual({
      mid: 'mid.00000000000000000000000000000001',
      userId: '1000001',
      chatId: '3000003',
      text: 'Привет',
      attachments: [],
      firstName: 'Иван',
      lastName: 'Тестов',
      name: 'Иван Тестов',
      username: undefined,
      timestamp: 1796760237391,
    });
  });

  it('reply keeps only its own text (quoting is backlog)', () => {
    const m = message('message_reply');
    expect(m.text).toBe('Ответ');
    expect(m.attachments).toEqual([]);
  });

  it('forward: prefix on its own line, then the forwarded text', () => {
    expect(message('message_forward').text).toBe(`${FORWARD_PREFIX}\nИсходное сообщение`);
  });

  it('forward with own text keeps the body text after the forwarded block', () => {
    const u = fixture('message_forward');
    const msg = u.message as { body: { text: string } };
    msg.body.text = 'Посмотрите';
    const e = normalizeUpdate(u, BOT);
    expect(e.kind === 'message' && e.message.text).toBe(
      `${FORWARD_PREFIX}\nИсходное сообщение\nПосмотрите`,
    );
  });

  it('forwarded attachments are kept', () => {
    const u = fixture('message_forward');
    const link = (u.message as { link: { message: Record<string, unknown> } }).link;
    link.message.text = '';
    link.message.attachments = (
      fixture('message_image').message as { body: { attachments: unknown[] } }
    ).body.attachments;
    const e = normalizeUpdate(u, BOT);
    expect(e.kind === 'message' && e.message).toMatchObject({
      text: FORWARD_PREFIX,
      attachments: [{ kind: 'image', url: 'https://i.oneme.ru/i?r=FAKE' }],
    });
  });

  it.each([
    ['message_image', { kind: 'image', url: 'https://i.oneme.ru/i?r=FAKE' }],
    [
      'message_file',
      {
        kind: 'file',
        url: 'https://fd.oneme.ru/getfile?rq=FAKE&expires=1796764800',
        filename: 'document.pdf',
        size: 592,
      },
    ],
    ['message_video', { kind: 'video', url: expect.stringContaining('okcdn.ru/?expires=') }],
    [
      'message_sticker',
      { kind: 'sticker', url: 'https://i.oneme.ru/getSmile?smileId=FAKE&smileType=FAKE' },
    ],
  ])('%s → downloadable attachment with its URL, empty text', (name, attachment) => {
    const m = message(name);
    expect(m.text).toBe('');
    expect(m.attachments).toEqual([attachment]);
  });

  it('location 0,0 (what MAX sent for a real phone location) gets no map link', () => {
    const u = fixture('message_text');
    (u.message as { body: Record<string, unknown> }).body.attachments = [
      { type: 'location', latitude: 0, longitude: 0 },
    ];
    const e = normalizeUpdate(u, BOT);
    expect(e.kind === 'message' && e.message.attachments).toEqual([
      { kind: 'location', text: 'Геопозиция (MAX не передал координаты)' },
    ]);
  });

  it('contact, location and share become text; keyboards drop; unknown types are marked', () => {
    const u = fixture('message_text');
    (u.message as { body: Record<string, unknown> }).body.attachments = [
      {
        type: 'contact',
        payload: {
          vcf_info:
            'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Пётр\r\nTEL;TYPE=cell:+79990000000\r\nEND:VCARD',
        },
      },
      {
        type: 'contact',
        payload: { max_info: { user_id: 5, first_name: 'Анна', last_name: 'К' } },
      },
      { type: 'contact', payload: {} },
      { type: 'location', latitude: 55.75, longitude: 37.62 },
      { type: 'share', payload: { url: 'https://example.com/a' }, title: 'Статья' },
      { type: 'share', payload: { url: 'https://example.com/b' } },
      { type: 'inline_keyboard', payload: { buttons: [] } },
      { type: 'poll', payload: {} },
      { type: 'image', payload: { photo_id: 1 } },
    ];
    expect(message('message_text').attachments).toEqual([]); // fixture itself untouched
    const e = normalizeUpdate(u, BOT);
    expect(e.kind === 'message' && e.message.attachments).toEqual([
      { kind: 'contact', text: 'Контакт: Пётр, +79990000000' },
      { kind: 'contact', text: 'Контакт: Анна К' },
      { kind: 'contact', text: 'Контакт' },
      { kind: 'location', text: 'Геопозиция: https://yandex.ru/maps/?pt=37.62,55.75&z=16' },
      { kind: 'link', text: 'Статья\nhttps://example.com/a' },
      { kind: 'link', text: 'https://example.com/b' },
      { kind: 'unknown', text: '[вложение: poll]' },
      { kind: 'unknown', text: '[вложение: image]', malformed: true },
    ]);
  });

  it('keeps int64 ids exact', () => {
    const raw = readFileSync(new URL('./fixtures/max/message_text.json', import.meta.url), 'utf8')
      .replace('"user_id": 1000001', '"user_id": 9007199254740993')
      .replace('"chat_id": 3000003', '"chat_id": -9007199254740995');
    const e = normalizeUpdate(parseMaxJson(raw), BOT);
    expect(e.kind === 'message' && [e.message.userId, e.message.chatId]).toEqual([
      '9007199254740993',
      '-9007199254740995',
    ]);
  });
});

describe('normalizeUpdate: skipped', () => {
  const kindOf = (u: unknown, bot?: string) => {
    const e = normalizeUpdate(u, bot);
    return 'reason' in e ? `${e.kind}: ${e.reason}` : e.kind;
  };

  it('message_created without message is unprocessable', () => {
    expect(kindOf({ update_type: 'message_created', timestamp: 1 })).toBe(
      'unprocessable: message_created without message',
    );
  });

  it('ignores non-dialog chats', () => {
    const u = fixture('message_text');
    (u.message as { recipient: { chat_type: string } }).recipient.chat_type = 'chat';
    expect(kindOf(u, BOT)).toBe('ignored: chat_type chat');
  });

  it('ignores bots and the bot itself', () => {
    const u = fixture('message_text');
    const sender = (u.message as { sender: { is_bot: boolean; user_id: unknown } }).sender;
    sender.is_bot = true;
    expect(kindOf(u, BOT)).toBe('ignored: sent by a bot');
    sender.is_bot = false;
    sender.user_id = 2000002;
    expect(kindOf(u, BOT)).toBe('ignored: sent by a bot');
  });

  it('ignores an empty message', () => {
    const u = fixture('message_text');
    (u.message as { body: { text: string } }).body.text = '  ';
    expect(kindOf(u, BOT)).toBe('ignored: empty message');
  });

  it('dialog_removed is recognized and ignored', () => {
    expect(normalizeUpdate(fixture('dialog_removed'), BOT)).toMatchObject({
      kind: 'ignored',
      updateType: 'dialog_removed',
    });
  });

  it.each([
    ['bot_started', 1796760230710],
    ['bot_stopped', 1796760570764],
  ])('%s → event with the user and the update timestamp (D10)', (name, timestamp) => {
    expect(normalizeUpdate(fixture(name), BOT)).toEqual({
      kind: name,
      userId: '1000001',
      timestamp,
    });
  });

  it('bot_started of the bot itself or of a bot user is ignored', () => {
    const u = fixture('bot_started');
    (u.user as { user_id: number }).user_id = Number(BOT);
    expect(kindOf(u, BOT)).toBe('ignored: a bot');
    (u.user as { user_id: number; is_bot: boolean }).is_bot = true;
    (u.user as { user_id: number }).user_id = 1000001;
    expect(kindOf(u, BOT)).toBe('ignored: a bot');
  });

  it('a malformed subscribed update is unprocessable, without echoing content', () => {
    const e = normalizeUpdate({ update_type: 'message_edited', timestamp: 1, message: 'secret' });
    expect(e).toMatchObject({ kind: 'unprocessable', updateType: 'message_edited' });
    expect(JSON.stringify(e)).not.toContain('secret');
  });
});

describe('normalizeUpdate: message_edited / message_removed (D7)', () => {
  it('an edit carries mid, user, chat, new text and the update timestamp', () => {
    expect(normalizeUpdate(fixture('message_edited'), BOT)).toEqual({
      kind: 'edit',
      editedAt: 1796760518872,
      message: {
        mid: 'mid.00000000000000000000000000000001',
        userId: '1000001',
        chatId: '3000003',
        text: 'Привет, исправлено',
        attachments: [],
        firstName: 'Иван',
        lastName: 'Тестов',
        name: 'Иван Тестов',
        username: undefined,
        timestamp: 1796760495170,
      },
    });
  });

  it('an edit to empty text is still an edit; attachments and forwards follow message rules', () => {
    const u = fixture('message_edited');
    const m = u.message as { body: Record<string, unknown>; link?: unknown };
    m.body.text = '';
    m.body.attachments = [{ type: 'image', payload: { url: 'https://i.invalid/x', token: 't' } }];
    m.link = { type: 'forward', message: { mid: 'mid.fwd', text: 'исходный' } };
    const e = normalizeUpdate(u, BOT);
    expect(e).toMatchObject({
      kind: 'edit',
      message: { text: `${FORWARD_PREFIX}\nисходный`, attachments: [] },
    });
    m.link = undefined;
    expect(normalizeUpdate(u, BOT)).toMatchObject({ kind: 'edit', message: { text: '' } });
  });

  it('edits in non-dialog chats and by bots are ignored', () => {
    const group = fixture('message_edited');
    (group.message as { recipient: { chat_type: string } }).recipient.chat_type = 'chat';
    expect(normalizeUpdate(group, BOT)).toMatchObject({ kind: 'ignored' });
    const bot = fixture('message_edited');
    (bot.message as { sender: { is_bot: boolean } }).sender.is_bot = true;
    expect(normalizeUpdate(bot, BOT)).toMatchObject({ kind: 'ignored', reason: 'sent by a bot' });
  });

  it('a removal carries mid, user and chat as strings', () => {
    expect(normalizeUpdate(fixture('message_removed'), BOT)).toEqual({
      kind: 'delete',
      mid: 'mid.00000000000000000000000000000001',
      userId: '1000001',
      chatId: '3000003',
      timestamp: 1796760547482,
    });
  });

  it("a removal by the bot's own user id is ignored", () => {
    const u = fixture('message_removed');
    u.user_id = BOT;
    expect(normalizeUpdate(u, BOT)).toMatchObject({
      kind: 'ignored',
      reason: 'removed by the bot',
    });
    expect(normalizeUpdate(u).kind).toBe('delete'); // bot id unknown
  });
});
