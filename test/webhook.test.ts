import { createHmac } from 'node:crypto';
import triggerFixture from './fixtures/chatwoot-4.18-trigger.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';
import {
  extractPeerId,
  isFreshTimestamp,
  normalizeChatwootEvent,
  verifySignature,
} from '../src/chatwoot/webhook.js';

describe('verifySignature', () => {
  const secret = 'shh';
  const body = '{"event":"message_created"}';
  const ts = '1700000000';

  it('accepts a correctly signed payload', () => {
    const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    expect(verifySignature(body, ts, sig, secret)).toBe(true);
  });

  it('rejects a tampered payload', () => {
    const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    expect(verifySignature('{"event":"x"}', ts, sig, secret)).toBe(false);
  });

  it('rejects a missing signature', () => {
    expect(verifySignature(body, ts, undefined, secret)).toBe(false);
  });

  it('rejects a missing timestamp', () => {
    const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    expect(verifySignature(body, undefined, sig, secret)).toBe(false);
  });

  it('rejects signatures without the Chatwoot sha256 prefix', () => {
    const sig = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    expect(verifySignature(body, ts, sig, secret)).toBe(false);
  });
});

const base = {
  event: 'message_created',
  id: 501,
  message_type: 'outgoing',
  content: 'Здравствуйте',
  content_type: 'text',
  private: false,
  inbox: { id: 7 },
  conversation: { id: 12, contact_inbox: { source_id: '9223372036854775807' } },
};

describe('normalizeChatwootEvent', () => {
  it('relays an agent reply on our inbox, keeping the int64 recipient exact', () => {
    expect(normalizeChatwootEvent(base, 7)).toEqual({
      kind: 'message',
      message: {
        messageId: 501,
        conversationId: 12,
        userId: '9223372036854775807',
        text: 'Здравствуйте',
        attachments: [],
      },
    });
  });

  it('relays template messages (auto-replies) and messages without content_type', () => {
    expect(normalizeChatwootEvent({ ...base, message_type: 'template' }, 7).kind).toBe('message');
    expect(normalizeChatwootEvent({ ...base, content_type: undefined }, 7).kind).toBe('message');
  });

  it.each([
    ['private note', { private: true }],
    ['incoming', { message_type: 'incoming' }],
    ['activity', { message_type: 'activity' }],
    ['other inbox', { inbox: { id: 99 } }],
    ['missing inbox', { inbox: undefined }],
    ['CSAT form', { message_type: 'template', content_type: 'input_csat' }],
    ['input_select', { content_type: 'input_select' }],
    ['empty text, no attachments', { content: '  \n ' }],
  ])('ignores %s', (_name, patch) => {
    expect(normalizeChatwootEvent({ ...base, ...patch }, 7).kind).toBe('ignored');
  });

  it('ignores other event types (M6/M7 add theirs)', () => {
    for (const event of ['message_updated', 'conversation_typing_off', 'webwidget_triggered']) {
      expect(normalizeChatwootEvent({ ...base, event }, 7)).toMatchObject({
        kind: 'ignored',
        event,
      });
    }
    expect(normalizeChatwootEvent(null, 7).kind).toBe('ignored');
  });

  describe('conversation_typing_on (D10, payload shape unverified live)', () => {
    const typing = {
      event: 'conversation_typing_on',
      is_private: false,
      conversation: {
        id: 12,
        inbox_id: 7,
        contact_inbox: { source_id: '9223372036854775807' },
        meta: { sender: { additional_attributes: { max_chat_id: '3000003' } } },
      },
    };

    it('our inbox → typing with the recipient and the chat id hint', () => {
      expect(normalizeChatwootEvent(typing, 7)).toEqual({
        kind: 'typing',
        typing: { userId: '9223372036854775807', chatIdHint: '3000003' },
      });
    });

    it('no hint anywhere → typing without it; hint also read from `contact`', () => {
      const bare = { ...typing, conversation: { ...typing.conversation, meta: undefined } };
      expect(normalizeChatwootEvent(bare, 7)).toEqual({
        kind: 'typing',
        typing: { userId: '9223372036854775807' },
      });
      const viaContact = { ...bare, contact: { additional_attributes: { max_chat_id: '42' } } };
      expect(normalizeChatwootEvent(viaContact, 7)).toMatchObject({
        typing: { chatIdHint: '42' },
      });
    });

    it('a malformed hint is dropped, not trusted', () => {
      const bad = {
        ...typing,
        conversation: {
          ...typing.conversation,
          meta: { sender: { additional_attributes: { max_chat_id: '12/../x' } } },
        },
      };
      expect(normalizeChatwootEvent(bad, 7)).toEqual({
        kind: 'typing',
        typing: { userId: '9223372036854775807' },
      });
    });

    it.each([
      ['other inbox', { conversation: { ...typing.conversation, inbox_id: 99 } }],
      ['private-note typing', { is_private: true }],
      ['typing_off', { event: 'conversation_typing_off' }],
      [
        'bad source_id',
        { conversation: { ...typing.conversation, contact_inbox: { source_id: 'max:1' } } },
      ],
      ['no conversation', { conversation: undefined }],
      ['malformed payload', { conversation: 'x' }],
    ])('ignores %s', (_name, patch) => {
      expect(normalizeChatwootEvent({ ...typing, ...patch }, 7).kind).toBe('ignored');
    });
  });

  it('accepts the inbox id from supported payload shapes', () => {
    const noInbox = { ...base, inbox: undefined };
    expect(normalizeChatwootEvent({ ...noInbox, inbox_id: 7 }, 7).kind).toBe('message');
    expect(
      normalizeChatwootEvent({ ...noInbox, conversation: { ...base.conversation, inbox_id: 7 } }, 7)
        .kind,
    ).toBe('message');
  });

  it.each([
    ['missing source_id', {}],
    ['non-digit source_id', { source_id: 'max:4242' }],
    ['empty source_id', { source_id: '' }],
    ['numeric (lossy) source_id', { source_id: 4242 }],
  ])('rejects %s as unprocessable', (_name, contactInbox) => {
    const payload = { ...base, conversation: { id: 12, contact_inbox: contactInbox } };
    expect(normalizeChatwootEvent(payload, 7)).toMatchObject({
      kind: 'unprocessable',
      reason: 'no valid MAX recipient',
    });
  });

  it('keeps attachments (relayed from M5) and an empty text', () => {
    const r = normalizeChatwootEvent(
      { ...base, content: null, attachments: [{ file_type: 'image', data_url: 'https://c/x' }] },
      7,
    );
    expect(r).toMatchObject({
      kind: 'message',
      message: { text: '', attachments: [{ kind: 'image', url: 'https://c/x' }] },
    });
  });

  it('marks payloads without ids or with wrong field types unprocessable', () => {
    expect(normalizeChatwootEvent({ ...base, id: undefined }, 7).kind).toBe('unprocessable');
    expect(normalizeChatwootEvent({ ...base, private: 'no' }, 7).kind).toBe('unprocessable');
  });
});

describe('normalizeChatwootEvent: message_updated (D7)', () => {
  // Synthetic: no live message_updated capture yet. The flag is read from the top-level
  // `content_attributes.deleted` of the message payload.
  const deleted = {
    ...base,
    event: 'message_updated',
    content: 'This message was deleted',
    content_attributes: { deleted: true },
  };

  it('an agent message deleted on our inbox → delete with the exact recipient', () => {
    expect(normalizeChatwootEvent(deleted, 7)).toEqual({
      kind: 'delete',
      delete: { messageId: 501, conversationId: 12, userId: '9223372036854775807' },
    });
    expect(normalizeChatwootEvent({ ...deleted, message_type: 'template' }, 7).kind).toBe('delete');
    const encoded = { ...deleted, content_attributes: '{"deleted":true}' };
    expect(normalizeChatwootEvent(encoded, 7).kind).toBe('delete');
  });

  it.each([
    ['flag absent', { content_attributes: {} }],
    ['no content_attributes', { content_attributes: undefined }],
    ['flag false', { content_attributes: { deleted: false } }],
    ['flag as a string', { content_attributes: { deleted: 'true' } }],
    [
      'status-only update (our own failed mark)',
      {
        status: 'failed',
        content_attributes: { external_error: 'Клиент остановил бота в MAX' },
      },
    ],
    ['incoming', { message_type: 'incoming' }],
    ['private note', { private: true }],
    ['other inbox', { inbox: { id: 99 } }],
  ])('ignores %s', (_name, patch) => {
    expect(normalizeChatwootEvent({ ...deleted, ...patch }, 7).kind).toBe('ignored');
  });

  it('a delete without a valid recipient is unprocessable', () => {
    const payload = { ...deleted, conversation: { id: 12, contact_inbox: { source_id: 'max:1' } } };
    expect(normalizeChatwootEvent(payload, 7)).toMatchObject({
      kind: 'unprocessable',
      reason: 'no valid MAX recipient',
    });
  });

  it('a delete with an unreadable payload is unprocessable (warn), not silently ignored', () => {
    expect(normalizeChatwootEvent({ ...deleted, private: 'no' }, 7)).toMatchObject({
      kind: 'unprocessable',
      reason: 'malformed payload',
    });
  });

  it('our own «client deleted» private note is not relayed to MAX', () => {
    const note = {
      ...base,
      message_type: 'outgoing',
      private: true,
      content: '🗑 Клиент удалил сообщение в MAX',
      content_attributes: { in_reply_to: 40 },
    };
    expect(normalizeChatwootEvent(note, 7)).toMatchObject({
      kind: 'ignored',
      reason: 'private note',
    });
  });
});

describe('extractPeerId', () => {
  it('reads only contact_inbox.source_id', () => {
    expect(extractPeerId({ conversation: { contact_inbox: { source_id: '4242' } } })).toBe('4242');
    expect(extractPeerId({})).toBeUndefined();
  });
});

describe('isFreshTimestamp', () => {
  const now = 1_792_681_706_000; // the fixture's timestamp, in ms
  it('accepts Unix seconds within 5 minutes either way', () => {
    expect(isFreshTimestamp('1792681706', now)).toBe(true);
    expect(isFreshTimestamp(String(1792681706 - 300), now)).toBe(true);
    expect(isFreshTimestamp(String(1792681706 + 300), now)).toBe(true);
  });

  it('rejects stale, future, millisecond and malformed values', () => {
    expect(isFreshTimestamp(String(1792681706 - 301), now)).toBe(false);
    expect(isFreshTimestamp(String(1792681706 + 301), now)).toBe(false);
    expect(isFreshTimestamp(String(now), now)).toBe(false);
    for (const v of [undefined, '', '-1', '1792681706.5', ' 1792681706', 'abc']) {
      expect(isFreshTimestamp(v, now)).toBe(false);
    }
  });
});

it('accepts a synthetic fixture signed by actual Chatwoot 4.18 Trigger code', () => {
  expect(triggerFixture.synthetic).toBe(true);
  const timestamp = triggerFixture.headers['X-Chatwoot-Timestamp'];
  const signature = triggerFixture.headers['X-Chatwoot-Signature'];
  expect(
    verifySignature(
      Buffer.from(triggerFixture.raw_body),
      timestamp,
      signature,
      triggerFixture.secret,
    ),
  ).toBe(true);
  expect(
    verifySignature(
      Buffer.from(triggerFixture.raw_body + ' '),
      timestamp,
      signature,
      triggerFixture.secret,
    ),
  ).toBe(false);
});
