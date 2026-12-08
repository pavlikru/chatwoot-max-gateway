import { createHmac } from 'node:crypto';
import triggerFixture from './fixtures/chatwoot-4.18-trigger.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { extractPeerId, shouldForwardOutbound, verifySignature } from '../src/chatwoot/webhook.js';
import type { ChatwootWebhookPayload } from '../src/chatwoot/types.js';

const config: Config = loadConfig({
  MAX_TOKEN: 'max',
  CHATWOOT_WEBHOOK_SECRET: 'shh',
  CHATWOOT_URL: 'https://c.example.com',
  CHATWOOT_ACCOUNT_ID: '1',
  CHATWOOT_TOKEN: 't',
  CHATWOOT_INBOX_ID: '7',
} as NodeJS.ProcessEnv);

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

describe('shouldForwardOutbound', () => {
  it('forwards agent outgoing messages on the configured inbox', () => {
    const payload: ChatwootWebhookPayload = {
      event: 'message_created',
      message_type: 'outgoing',
      private: false,
      inbox: { id: 7 },
    };
    expect(shouldForwardOutbound(payload, config)).toBe(true);
  });

  it('ignores incoming, private and other-inbox messages', () => {
    expect(shouldForwardOutbound({ message_type: 'incoming', inbox: { id: 7 } }, config)).toBe(
      false,
    );
    expect(
      shouldForwardOutbound({ message_type: 'outgoing', private: true, inbox: { id: 7 } }, config),
    ).toBe(false);
    expect(shouldForwardOutbound({ message_type: 'outgoing', inbox: { id: 99 } }, config)).toBe(
      false,
    );
  });

  it('accepts the configured inbox id from supported Chatwoot payload shapes', () => {
    expect(shouldForwardOutbound({ message_type: 'outgoing', inbox_id: 7 }, config)).toBe(true);
    expect(
      shouldForwardOutbound({ message_type: 'outgoing', conversation: { inbox_id: 7 } }, config),
    ).toBe(true);
    expect(
      shouldForwardOutbound(
        { message_type: 'outgoing', conversation: { inbox: { id: 7 } } },
        config,
      ),
    ).toBe(true);
  });

  it('fails closed when the inbox id is missing', () => {
    expect(shouldForwardOutbound({ message_type: 'outgoing' }, config)).toBe(false);
  });
});

describe('extractPeerId', () => {
  it('reads the peer id from contact_inbox.source_id', () => {
    const payload: ChatwootWebhookPayload = {
      conversation: { contact_inbox: { source_id: '4242' } },
    };
    expect(extractPeerId(payload)).toBe('4242');
  });

  it('keeps int64 ids exact as strings', () => {
    const id = '9223372036854775807';
    expect(extractPeerId({ conversation: { contact_inbox: { source_id: id } } })).toBe(id);
    expect(extractPeerId({ source_id: id })).toBe(id);
  });

  it('falls back to the sender identifier', () => {
    expect(extractPeerId({ conversation: { meta: { sender: { identifier: '77' } } } })).toBe('77');
  });

  it('returns undefined when no source id is present', () => {
    expect(extractPeerId({})).toBeUndefined();
    expect(extractPeerId({ source_id: '' })).toBeUndefined();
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
