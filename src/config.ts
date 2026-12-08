import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

loadDotenv({ quiet: true });

/** Coerce a possibly-empty string env var into an optional trimmed string. */
const optionalString = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

const optionalRedisUrl = optionalString.pipe(
  z
    .string()
    .url('REDIS_URL must be a valid URL')
    .refine((v) => ['redis:', 'rediss:'].includes(new URL(v).protocol), {
      message: 'REDIS_URL must use redis:// or rediss://',
    })
    .optional(),
);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
    PORT: z.coerce.number().int().positive().default(3000),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().max(2_147_483_647).default(30_000),
    PUBLIC_URL: optionalString,
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    ATTACHMENT_LIMIT_MB: z.coerce.number().positive().default(50),

    MAX_MODE: z.enum(['webhook', 'longpoll']).default('longpoll'),
    MAX_TOKEN: z.string().trim().min(1, 'MAX_TOKEN is required'),
    MAX_WEBHOOK_SECRET: optionalString,
    MAX_API_URL: z
      .string()
      .url('MAX_API_URL must be a valid URL')
      .default('https://platform-api2.max.ru'),

    CHATWOOT_URL: z.string().url('CHATWOOT_URL must be a valid URL'),
    CHATWOOT_ACCOUNT_ID: z.coerce.number().int().positive(),
    CHATWOOT_TOKEN: z.string().min(1, 'CHATWOOT_TOKEN is required'),
    CHATWOOT_INBOX_ID: z.coerce.number().int().positive(),
    CHATWOOT_WEBHOOK_SECRET: z.string().trim().min(1, 'CHATWOOT_WEBHOOK_SECRET is required'),

    REDIS_URL: optionalRedisUrl,
  })
  .superRefine((cfg, ctx) => {
    if (cfg.MAX_MODE !== 'webhook') return;
    if (!cfg.PUBLIC_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PUBLIC_URL'],
        message: 'PUBLIC_URL is required when MAX_MODE=webhook',
      });
    }
    if (!cfg.MAX_WEBHOOK_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MAX_WEBHOOK_SECRET'],
        message: 'MAX_WEBHOOK_SECRET is required when MAX_MODE=webhook',
      });
    } else if (!/^[A-Za-z0-9_-]{5,256}$/.test(cfg.MAX_WEBHOOK_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MAX_WEBHOOK_SECRET'],
        message: 'MAX_WEBHOOK_SECRET must match /^[A-Za-z0-9_-]{5,256}$/',
      });
    }
  });

/** Strongly-typed, validated configuration object. */
export interface Config {
  nodeEnv: 'development' | 'production' | 'test';
  port: number;
  shutdownTimeoutMs: number;
  publicUrl?: string;
  logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  maxAttachmentBytes: number;

  maxMode: 'webhook' | 'longpoll';
  maxToken: string;
  maxWebhookSecret?: string;
  maxApiUrl: string;

  chatwootUrl: string;
  chatwootAccountId: number;
  chatwootToken: string;
  chatwootInboxId: number;
  chatwootWebhookSecret: string;

  redisUrl?: string;
}

/**
 * Parse and validate `process.env` into a {@link Config}.
 * Throws a readable error (and the caller should exit) when validation fails.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const c = parsed.data;
  return {
    nodeEnv: c.NODE_ENV,
    port: c.PORT,
    shutdownTimeoutMs: c.SHUTDOWN_TIMEOUT_MS,
    publicUrl: c.PUBLIC_URL,
    logLevel: c.LOG_LEVEL,
    maxAttachmentBytes: Math.round(c.ATTACHMENT_LIMIT_MB * 1024 * 1024),
    maxMode: c.MAX_MODE,
    maxToken: c.MAX_TOKEN,
    maxWebhookSecret: c.MAX_WEBHOOK_SECRET,
    maxApiUrl: c.MAX_API_URL.replace(/\/+$/, ''),
    chatwootUrl: c.CHATWOOT_URL.replace(/\/+$/, ''),
    chatwootAccountId: c.CHATWOOT_ACCOUNT_ID,
    chatwootToken: c.CHATWOOT_TOKEN,
    chatwootInboxId: c.CHATWOOT_INBOX_ID,
    chatwootWebhookSecret: c.CHATWOOT_WEBHOOK_SECRET,
    redisUrl: c.REDIS_URL,
  };
}
