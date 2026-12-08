import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseMaxJson } from '../src/max/json.js';
import { chatSchema, messageSchema, updateSchema } from '../src/max/types.js';

// Shapes follow the OpenAPI schema (max-messenger/api-schema v0.0.34); values are synthetic.
// Real payloads: see the "real fixtures" block at the end.
const user = { user_id: 1234567890, first_name: 'Boris', username: 'borisd84', is_bot: false };
const message = (extra: object = {}) => ({
  sender: user,
  recipient: { chat_id: 987654321, chat_type: 'dialog', user_id: 1111 },
  timestamp: 1573226679188,
  body: { mid: 'mid.0000000000000001', seq: 112233, text: 'hello', attachments: null },
  ...extra,
});

describe('MAX update schemas', () => {
  it('parses message_created', () => {
    const u = updateSchema.parse({
      update_type: 'message_created',
      timestamp: 1573226679188,
      message: message(),
      user_locale: 'ru',
    });
    expect(u.update_type).toBe('message_created');
    if (u.update_type !== 'message_created') return;
    expect(u.message?.sender?.user_id).toBe('1234567890');
    expect(u.message?.recipient.chat_id).toBe('987654321');
    expect(u.message?.body?.mid).toBe('mid.0000000000000001');
    expect(u.message?.body?.seq).toBe('112233');
  });

  it('accepts message_created without message (known MAX defect)', () => {
    const u = updateSchema.parse({ update_type: 'message_created', timestamp: 1 });
    expect(u).toEqual({ update_type: 'message_created', timestamp: 1 });
  });

  it('parses message_edited, message_removed and bot_started', () => {
    expect(
      updateSchema.parse({ update_type: 'message_edited', timestamp: 2, message: message() })
        .update_type,
    ).toBe('message_edited');
    expect(
      updateSchema.parse({
        update_type: 'message_removed',
        timestamp: 3,
        message_id: 'mid.x',
        chat_id: 5,
        user_id: 6,
      }),
    ).toMatchObject({ message_id: 'mid.x', chat_id: '5', user_id: '6' });
    // Example from the schema description (uses `name`, not `first_name`).
    expect(
      updateSchema.parse({
        update_type: 'bot_started',
        timestamp: 1573226679188,
        chat_id: 1234567890,
        user: { user_id: 1234567890, name: 'Boris', username: 'borisd84' },
        payload: 'any data meaningful to bot',
      }),
    ).toMatchObject({ chat_id: '1234567890', user: { name: 'Boris' } });
  });

  it('tolerates unknown update types', () => {
    expect(
      updateSchema.parse({ update_type: 'message_callback', timestamp: 4, callback: {} }),
    ).toEqual({ update_type: 'unknown', raw_update_type: 'message_callback', timestamp: 4 });
  });

  it('still rejects a malformed subscribed update', () => {
    expect(updateSchema.safeParse({ update_type: 'message_removed', timestamp: 1 }).success).toBe(
      false,
    );
  });

  it('keeps int64 ids beyond 2^53 exact', () => {
    const raw = parseMaxJson(
      '{"update_type":"bot_started","timestamp":1,"chat_id":-9223372036854775807,"user":{"user_id":9007199254740993,"first_name":"A","is_bot":false}}',
    );
    expect(updateSchema.parse(raw)).toMatchObject({
      chat_id: '-9223372036854775807',
      user: { user_id: '9007199254740993' },
    });
  });
});

describe('MAX attachment schema', () => {
  it('parses every known attachment type and tolerates unknown ones', () => {
    const attachments = [
      { type: 'image', payload: { photo_id: 1, token: 't', url: 'https://i.example/1.jpg' } },
      { type: 'video', payload: { url: 'https://v.example/1', token: 'vt' }, duration: 3 },
      { type: 'audio', payload: { url: 'https://a.example/1', token: 'at' } },
      {
        type: 'file',
        payload: { url: 'https://f.example/1', token: 'ft' },
        filename: 'a.pdf',
        size: 10,
      },
      { type: 'sticker', payload: { url: 'https://s.example/1', code: 'c' }, width: 1, height: 1 },
      { type: 'contact', payload: { vcf_info: 'BEGIN:VCARD', max_info: null } },
      { type: 'share', payload: { url: 'https://example.com' }, title: 'T' },
      { type: 'location', latitude: 55.7, longitude: 37.6 },
      { type: 'inline_keyboard', payload: { buttons: [] } },
      { type: 'brand_new_type', payload: { whatever: 1 } },
      { type: 'image', payload: {} }, // malformed known type: must not sink the message
    ];
    const m = messageSchema.parse(
      message({
        body: { mid: 'm', seq: 1, text: null, attachments },
        link: { type: 'reply', message: { mid: 'orig', seq: 0 } },
      }),
    );
    expect(m.body?.attachments?.map((a) => a.type)).toEqual([
      'image',
      'video',
      'audio',
      'file',
      'sticker',
      'contact',
      'share',
      'location',
      'inline_keyboard',
      'unknown',
      'unknown',
    ]);
    expect(m.body?.attachments?.[9]).toEqual({ type: 'unknown', raw_type: 'brand_new_type' });
    expect(m.link?.message.mid).toBe('orig');
  });
});

describe('MAX chat schema', () => {
  it('parses a dialog with dialog_with_user.avatar_url', () => {
    const c = chatSchema.parse({
      chat_id: 9007199254740993n.toString(),
      type: 'dialog',
      status: 'active',
      last_event_time: 1,
      participants_count: 2,
      is_public: false,
      dialog_with_user: { ...user, avatar_url: 'https://i.example/a.jpg' },
    });
    expect(c.chat_id).toBe('9007199254740993');
    expect(c.dialog_with_user?.avatar_url).toBe('https://i.example/a.jpg');
  });
});

// ─── Real payloads (sanitized, captured 2026-12-08), see test/fixtures/max/README.md ──────────

const fixture = (name: string) =>
  updateSchema.parse(
    parseMaxJson(readFileSync(new URL(`./fixtures/max/${name}.json`, import.meta.url), 'utf8')),
  );

describe('MAX real fixtures', () => {
  it('bot_started', () => {
    expect(fixture('bot_started')).toMatchObject({
      update_type: 'bot_started',
      chat_id: '3000003',
      user: { user_id: '1000001', first_name: 'Иван', is_bot: false },
    });
  });

  it.each(['message_text', 'message_edited'])('%s: dialog message with string ids', (name) => {
    const u = fixture(name);
    expect(u.update_type).toBe(name === 'message_text' ? 'message_created' : 'message_edited');
    if (u.update_type !== 'message_created' && u.update_type !== 'message_edited') return;
    expect(u.message?.sender?.user_id).toBe('1000001');
    expect(u.message?.recipient).toEqual({
      chat_type: 'dialog',
      chat_id: '3000003',
      user_id: '2000002',
    });
    expect(u.message?.body?.text).toBeTruthy();
  });

  it.each([
    ['message_image', 'image'],
    ['message_file', 'file'],
    ['message_video', 'video'],
    ['message_sticker', 'sticker'],
  ])('%s carries a %s attachment', (name, type) => {
    const u = fixture(name);
    if (u.update_type !== 'message_created') throw new Error('wrong variant');
    expect(u.message?.body?.attachments?.map((a) => a.type)).toEqual([type]);
  });

  it('reply and forward carry link.message', () => {
    for (const [name, type] of [
      ['message_reply', 'reply'],
      ['message_forward', 'forward'],
    ] as const) {
      const u = fixture(name);
      if (u.update_type !== 'message_created') throw new Error('wrong variant');
      expect(u.message?.link).toMatchObject({ type, chat_id: '3000003' });
      expect(u.message?.link?.message.text).toBeTruthy();
      expect(u.message?.link?.sender?.user_id).toBe('2000002');
    }
  });

  it('message_removed', () => {
    expect(fixture('message_removed')).toMatchObject({
      update_type: 'message_removed',
      chat_id: '3000003',
      user_id: '1000001',
    });
  });

  it('bot_stopped is parsed; dialog_removed (not subscribed) is tolerated as unknown', () => {
    expect(fixture('bot_stopped')).toMatchObject({
      update_type: 'bot_stopped',
      chat_id: '3000003',
      user: { user_id: '1000001' },
    });
    expect(fixture('dialog_removed')).toMatchObject({
      update_type: 'unknown',
      raw_update_type: 'dialog_removed',
    });
  });
});
