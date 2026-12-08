import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../logger.js';
import type { MaxClient } from './client.js';
import { SUBSCRIBED_UPDATE_TYPES } from './types.js';

const MAX_BACKOFF_MS = 60_000;

/**
 * D4: long polling must not run while a webhook is active, and must never remove it.
 * Throws (after a clear log line) when the bot has any subscription.
 */
export async function ensureNoWebhook(
  max: Pick<MaxClient, 'getSubscriptions'>,
  logger: Logger,
): Promise<void> {
  const subs = await max.getSubscriptions();
  if (subs.length === 0) return;
  const hosts = subs.map((s) => hostOf(s.url));
  logger.error(
    { hosts },
    'MAX_MODE=longpoll, but the bot has an active webhook subscription; MAX does not deliver ' +
      'updates to polling while it exists. Not removing it. Use MAX_MODE=webhook, or remove it ' +
      'explicitly with `npm run max:unsubscribe` if it is not in production use.',
  );
  throw new Error('active MAX webhook subscription, refusing to long-poll');
}

export interface LongPollOptions {
  max: Pick<MaxClient, 'getUpdates'>;
  /** Processes one raw update; a rejection is logged and the loop moves on. */
  handle: (raw: unknown) => Promise<void>;
  logger: Logger;
  signal: AbortSignal;
  timeoutSec?: number;
  backoffMs?: number;
}

/**
 * `GET /updates` loop (development mode). Updates of a batch are processed one by one; the next
 * request (which acknowledges the batch) goes out only after that. A batch already received is
 * finished even after abort: MAX never returns it again.
 */
export async function runLongPolling(opts: LongPollOptions): Promise<void> {
  const { max, handle, logger, signal } = opts;
  const baseBackoff = opts.backoffMs ?? 1000;
  let marker: string | undefined;
  let failures = 0;
  logger.info('MAX long polling started');
  while (!signal.aborted) {
    let batch: { updates: unknown[]; marker: string | null };
    try {
      batch = await max.getUpdates(
        { marker, timeoutSec: opts.timeoutSec ?? 30, types: SUBSCRIBED_UPDATE_TYPES },
        signal,
      );
      failures = 0;
    } catch (err) {
      if (signal.aborted) break;
      failures++;
      const delay = Math.min(baseBackoff * 2 ** (failures - 1), MAX_BACKOFF_MS);
      logger.warn(
        { err: err instanceof Error ? err.message : 'unknown error', retryInMs: delay },
        'MAX getUpdates failed',
      );
      await sleep(delay, undefined, { signal }).catch(() => undefined);
      continue;
    }
    for (const raw of batch.updates) {
      try {
        await handle(raw);
      } catch {
        // The handler logs the cause; in long polling the update is lost (D4).
        logger.error('MAX update processing failed; skipped');
      }
    }
    if (batch.marker !== null) marker = batch.marker;
  }
  logger.info('MAX long polling stopped');
}

/** Hostname only: subscription URLs may carry secrets in path or query. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '(invalid url)';
  }
}
