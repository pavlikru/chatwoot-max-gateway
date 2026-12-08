import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = {
  MAX_TOKEN: 'max-token',
  CHATWOOT_URL: 'https://chat.example.com/',
  CHATWOOT_ACCOUNT_ID: '1',
  CHATWOOT_TOKEN: 'cw-token',
  CHATWOOT_INBOX_ID: '7',
  CHATWOOT_WEBHOOK_SECRET: 'cw-secret',
};

describe('loadConfig', () => {
  it('parses a valid longpoll config with defaults and strips the trailing slash', () => {
    const config = loadConfig({ ...base } as NodeJS.ProcessEnv);
    expect(config.maxMode).toBe('longpoll');
    expect(config.maxApiUrl).toBe('https://platform-api2.max.ru');
    expect(config.shutdownTimeoutMs).toBe(30_000);
    expect(config.chatwootUrl).toBe('https://chat.example.com');
    expect(config.maxAttachmentBytes).toBe(50 * 1024 * 1024);
  });

  it('honours ATTACHMENT_LIMIT_MB', () => {
    expect(loadConfig({ ...base, ATTACHMENT_LIMIT_MB: '2' }).maxAttachmentBytes).toBe(
      2 * 1024 * 1024,
    );
  });

  it('requires MAX_TOKEN', () => {
    const { MAX_TOKEN: _omit, ...rest } = base;
    expect(() => loadConfig(rest as NodeJS.ProcessEnv)).toThrow(/MAX_TOKEN/);
  });

  it('requires CHATWOOT_WEBHOOK_SECRET', () => {
    const { CHATWOOT_WEBHOOK_SECRET: _omit, ...rest } = base;
    expect(() => loadConfig(rest as NodeJS.ProcessEnv)).toThrow(/CHATWOOT_WEBHOOK_SECRET/);
    expect(() => loadConfig({ ...base, CHATWOOT_WEBHOOK_SECRET: '' })).toThrow(
      /CHATWOOT_WEBHOOK_SECRET/,
    );
  });

  describe('MAX_MODE=webhook', () => {
    const webhook = {
      ...base,
      MAX_MODE: 'webhook',
      PUBLIC_URL: 'https://gw.example.com',
      MAX_WEBHOOK_SECRET: 'abc_DEF-12345',
    };

    it('accepts a complete webhook config', () => {
      const config = loadConfig(webhook);
      expect(config.maxMode).toBe('webhook');
      expect(config.maxWebhookSecret).toBe('abc_DEF-12345');
    });

    it('requires PUBLIC_URL', () => {
      const { PUBLIC_URL: _omit, ...rest } = webhook;
      expect(() => loadConfig(rest)).toThrow(/PUBLIC_URL/);
    });

    it('requires MAX_WEBHOOK_SECRET', () => {
      const { MAX_WEBHOOK_SECRET: _omit, ...rest } = webhook;
      expect(() => loadConfig(rest)).toThrow(/MAX_WEBHOOK_SECRET/);
    });

    it.each(['abcd', 'has space', 'bad!chars', 'a'.repeat(257)])(
      'rejects invalid MAX_WEBHOOK_SECRET %s',
      (secret) => {
        expect(() => loadConfig({ ...webhook, MAX_WEBHOOK_SECRET: secret })).toThrow(
          /MAX_WEBHOOK_SECRET/,
        );
      },
    );
  });

  it('rejects an unknown MAX_MODE', () => {
    expect(() => loadConfig({ ...base, MAX_MODE: 'callback' })).toThrow(/MAX_MODE/);
  });

  it('rejects an invalid CHATWOOT_URL', () => {
    expect(() => loadConfig({ ...base, CHATWOOT_URL: 'not-a-url' } as NodeJS.ProcessEnv)).toThrow(
      /CHATWOOT_URL/,
    );
  });

  it('parses a valid Redis URL', () => {
    const config = loadConfig({ ...base, REDIS_URL: 'redis://localhost:6379/0' });
    expect(config.redisUrl).toBe('redis://localhost:6379/0');
  });

  it('rejects a non-Redis REDIS_URL', () => {
    expect(() => loadConfig({ ...base, REDIS_URL: 'https://localhost:6379' })).toThrow(/REDIS_URL/);
  });
});

it('accepts a custom shutdown deadline', () => {
  expect(loadConfig({ ...base, SHUTDOWN_TIMEOUT_MS: '5000' }).shutdownTimeoutMs).toBe(5000);
});

it.each(['0', '-1', '1.5', '2147483648', 'invalid'])(
  'rejects invalid shutdown deadline %s',
  (value) => {
    expect(() => loadConfig({ ...base, SHUTDOWN_TIMEOUT_MS: value })).toThrow(
      /SHUTDOWN_TIMEOUT_MS/,
    );
  },
);
