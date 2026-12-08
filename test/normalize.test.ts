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
      attachments: [{ kind: 'image' }],
    });
  });

  it.each([
    ['message_image', 'image'],
    ['message_file', 'file'],
    ['message_video', 'video'],
    ['message_sticker', 'sticker'],
  ])('%s → attachment %s with empty text', (name, kind) => {
    const m = message(name);
    expect(m.text).toBe('');
    expect(m.attachments).toEqual([{ kind }]);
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
    return e.kind === 'message' ? 'message' : `${e.kind}: ${e.reason}`;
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

  it.each(['message_edited', 'message_removed', 'bot_started', 'bot_stopped', 'dialog_removed'])(
    '%s is recognized and ignored for now',
    (name) => {
      const e = normalizeUpdate(fixture(name), BOT);
      expect(e).toMatchObject({ kind: 'ignored', updateType: name });
    },
  );

  it('a malformed subscribed update is unprocessable, without echoing content', () => {
    const e = normalizeUpdate({ update_type: 'message_edited', timestamp: 1, message: 'secret' });
    expect(e).toMatchObject({ kind: 'unprocessable', updateType: 'message_edited' });
    expect(JSON.stringify(e)).not.toContain('secret');
  });
});
