import type { Logger } from '../logger.js';
import type { MaxClient } from './client.js';
import { SUBSCRIBED_UPDATE_TYPES } from './types.js';
import { hostOf } from './updates.js';

export const WATCHDOG_INTERVAL_MS = 10 * 60 * 1000;

export interface SubscriptionOptions {
  max: Pick<MaxClient, 'getSubscriptions' | 'subscribe'>;
  url: string;
  secret: string;
  logger: Logger;
  intervalMs?: number;
}

/** Make sure MAX has a subscription for `url`; create it if missing. Never removes any (D4). */
export async function ensureSubscription(opts: SubscriptionOptions): Promise<void> {
  const { max, url, logger } = opts;
  const subs = await max.getSubscriptions();
  if (subs.some((s) => s.url === url)) {
    logger.debug('MAX webhook subscription present');
    return;
  }
  if (subs.length > 0) {
    logger.warn({ hosts: subs.map((s) => hostOf(s.url)) }, 'MAX has other webhook subscriptions');
  }
  await max.subscribe({ url, updateTypes: SUBSCRIBED_UPDATE_TYPES, secret: opts.secret });
  logger.info({ host: hostOf(url) }, 'MAX webhook subscription created');
}

/**
 * D4: ensure now, then every 10 minutes (MAX silently drops a subscription after ~8 h of failed
 * deliveries). Failures are logged and retried on the next tick; they never throw.
 */
export function startSubscriptionWatchdog(opts: SubscriptionOptions): { stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async (): Promise<void> => {
    try {
      await ensureSubscription(opts);
    } catch (err) {
      opts.logger.error(
        { err: err instanceof Error ? err.message : 'unknown error' },
        'MAX webhook subscription check failed; will retry',
      );
    }
    if (!stopped) timer = setTimeout(() => void tick(), opts.intervalMs ?? WATCHDOG_INTERVAL_MS);
  };
  void tick();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
