import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import type { ChatwootWebhookPayload } from './chatwoot/types.js';
import { isFreshTimestamp, verifySignature } from './chatwoot/webhook.js';
import { parseMaxJson } from './max/json.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface ServerDeps {
  config: Config;
  logger: Logger;
  /** M4 seam: the outbound pipeline. */
  onChatwootWebhook: (payload: ChatwootWebhookPayload) => Promise<void>;
  /** Inbound pipeline for one raw MAX update; `/max/webhook` exists only with `MAX_MODE=webhook`. */
  onMaxUpdate?: (raw: unknown) => Promise<void>;
}

const MAX_WEBHOOK_BODY_LIMIT = 1024 * 1024;

/** Build the Fastify app with `/health`, `/chatwoot/webhook` and, in webhook mode, `/max/webhook`. */
export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 25 * 1024 * 1024 });

  // Verify HMAC against the received bytes; let Fastify classify JSON errors.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('text/plain');
  app.addContentTypeParser<Buffer>('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body;
    parseJson(req, body.toString('utf8'), done);
  });

  app.addHook('preValidation', async (req, reply) => {
    if (
      req.method === 'POST' &&
      (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))
    ) {
      await reply.code(400).send({ error: 'JSON body must be an object' });
    }
  });

  app.setErrorHandler<{ statusCode?: number }>((error, req, reply) => {
    const statusCode =
      error.statusCode && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;
    // Error messages/stacks can contain request bodies or downstream credentials.
    if (statusCode >= 500) {
      deps.logger.error({ statusCode, requestId: req.id }, 'HTTP request failed');
    }
    const message = STATUS_CODES[statusCode] ?? 'Internal Server Error';
    void reply.code(statusCode).send({ statusCode, error: message, message });
  });

  app.get('/health', async () => ({ status: 'ok' }));

  app.post('/chatwoot/webhook', async (req, reply) => {
    const ok = verifySignature(
      req.rawBody ?? '',
      headerString(req.headers['x-chatwoot-timestamp']),
      headerString(req.headers['x-chatwoot-signature']),
      deps.config.chatwootWebhookSecret,
    );
    if (!ok) {
      deps.logger.warn(
        {
          hasTimestamp: Boolean(headerString(req.headers['x-chatwoot-timestamp'])),
          hasSignature: Boolean(headerString(req.headers['x-chatwoot-signature'])),
        },
        'Chatwoot webhook rejected: invalid signature',
      );
      await reply.code(401).send({ error: 'invalid signature' });
      return;
    }
    // D11: a signed but stale (or future) request is a possible replay.
    if (!isFreshTimestamp(headerString(req.headers['x-chatwoot-timestamp']))) {
      deps.logger.warn('Chatwoot webhook rejected: stale timestamp');
      await reply.code(401).send({ error: 'stale timestamp' });
      return;
    }
    // Register the delivery before ACK so shutdown cannot miss accepted work.
    void deps
      .onChatwootWebhook(req.body as ChatwootWebhookPayload)
      .catch(() => deps.logger.error('chatwoot webhook processing failed'));
    await reply.code(200).send({ status: 'ok' });
  });

  const onMaxUpdate = deps.onMaxUpdate;
  const maxSecret = deps.config.maxWebhookSecret;
  if (deps.config.maxMode === 'webhook' && onMaxUpdate && maxSecret) {
    // Own scope: MAX bodies carry int64 ids, so Fastify's JSON parser must never see them.
    void app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => {
        try {
          done(null, parseMaxJson(body as string));
        } catch {
          done(Object.assign(new Error('invalid JSON'), { statusCode: 400 }), undefined);
        }
      });
      // Secret first, before the body is read or parsed.
      scope.addHook('onRequest', async (req, reply) => {
        if (!secretMatches(headerString(req.headers['x-max-bot-api-secret']), maxSecret)) {
          deps.logger.warn('MAX webhook rejected: invalid secret');
          await reply.code(401).send({ error: 'invalid secret' });
        }
      });
      // D6: 200 only after the update is in Chatwoot or deliberately skipped; a throw → 500, MAX retries.
      scope.post('/max/webhook', { bodyLimit: MAX_WEBHOOK_BODY_LIMIT }, async (req) => {
        await onMaxUpdate(req.body);
        return { status: 'ok' };
      });
    });
  }

  return app;
}

/** Constant-time compare that does not leak the secret length. */
function secretMatches(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const digest = (v: string): Buffer => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

function headerString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
