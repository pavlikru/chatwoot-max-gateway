import { loadConfig } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { buildServer } from './server.js';
import { ChatwootClient } from './chatwoot/client.js';
import { createDedupStore } from './core/dedup.js';
import { REORDER_WINDOW_MS, createInboundPipeline } from './core/inbound.js';
import { createOutboundPipeline } from './core/outbound.js';
import type { ChatwootWebhookPayload } from './chatwoot/types.js';
import { normalizeChatwootEvent } from './chatwoot/webhook.js';
import type { DedupStore } from './core/dedup.js';
import { createMaxClient, type MaxClient } from './max/client.js';
import { normalizeUpdate } from './max/normalize.js';
import { startSubscriptionWatchdog } from './max/subscription.js';
import { ensureNoWebhook, runLongPolling } from './max/updates.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  const chatwoot = new ChatwootClient(config, logger);
  const max = createMaxClient({ apiUrl: config.maxApiUrl, token: config.maxToken, logger });
  if (config.maxMode === 'longpoll') await ensureNoWebhook(max, logger);
  const botUserId = await max.getMe().then(
    (me) => me.user_id,
    () => {
      logger.warn('MAX getMe failed; own messages are filtered by sender.is_bot only');
      return undefined;
    },
  );
  const dedup = await createDedupStore(config, logger);
  const pending = new Set<Promise<void>>();
  const track = (task: Promise<void>): Promise<void> => {
    pending.add(task);
    const settled = (): void => {
      pending.delete(task);
    };
    void task.then(settled, settled);
    return task;
  };

  const inbound = createInboundPipeline({
    chatwoot,
    max,
    attachmentLimitBytes: config.maxAttachmentBytes,
    dedup,
    inboxId: config.chatwootInboxId,
    logger,
    avatarUrlFor: async (chatId, signal) =>
      (await max.getChat(chatId, signal)).dialog_with_user?.avatar_url,
    // Long polling returns a user's updates in order and handles them one by one.
    reorderWindowMs: config.maxMode === 'webhook' ? REORDER_WINDOW_MS : 0,
  });
  const onMaxUpdate = (raw: unknown): Promise<void> =>
    track(inbound.handle(normalizeUpdate(raw, botUserId)));

  // Aborted near the shutdown deadline: outbound retries stop and leftovers are marked failed.
  const stopOutbound = new AbortController();
  const onChatwootWebhook = createOutboundHandler(
    {
      max,
      chatwoot,
      attachmentLimitBytes: config.maxAttachmentBytes,
      dedup,
      inboxId: config.chatwootInboxId,
      chatIdFor: inbound.chatIdFor,
      logger,
      signal: stopOutbound.signal,
    },
    track,
  );

  const app = buildServer({ config, logger, onChatwootWebhook, onMaxUpdate });
  await app.listen({ host: '0.0.0.0', port: config.port });
  logger.info({ port: config.port, mode: config.maxMode }, 'gateway listening');

  const polling = new AbortController();
  let polled: Promise<void> = Promise.resolve();
  let watchdog: { stop(): void } | undefined;
  if (config.maxMode === 'longpoll') {
    polled = runLongPolling({ max, handle: onMaxUpdate, logger, signal: polling.signal });
  } else if (config.publicUrl && config.maxWebhookSecret) {
    watchdog = startSubscriptionWatchdog({
      max,
      url: `${config.publicUrl.replace(/\/+$/, '')}/max/webhook`,
      secret: config.maxWebhookSecret,
      logger,
    });
  }

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    const deadline = setTimeout(() => {
      logger.error({ pendingTasks: pending.size }, 'shutdown timed out');
      process.exit(1);
    }, config.shutdownTimeoutMs);
    // Leave a reserve before the hard deadline for marking undelivered messages failed in Chatwoot.
    const reserve = Math.min(SHUTDOWN_MARK_RESERVE_MS, config.shutdownTimeoutMs / 2);
    const stopRetries = setTimeout(() => {
      logger.warn(
        { pendingTasks: pending.size },
        'shutdown deadline near; aborting outbound retries',
      );
      stopOutbound.abort(new Error('gateway shutting down'));
    }, config.shutdownTimeoutMs - reserve);
    try {
      watchdog?.stop();
      polling.abort();
      await app.close();
      // The poller finishes the batch it already holds (MAX will not return it again).
      await polled;
      // Ingress has stopped, so no producer can add another delivery after this snapshot.
      logger.info({ pendingTasks: pending.size }, 'draining background deliveries');
      await Promise.allSettled(pending);
      await dedup.close();
      await max.close();
      clearTimeout(stopRetries);
      clearTimeout(deadline);
      logger.info('shutdown complete');
      process.exit(0);
    } catch {
      clearTimeout(stopRetries);
      clearTimeout(deadline);
      logger.error({ pendingTasks: pending.size }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Time kept before the shutdown deadline for the Chatwoot `failed` PATCH (its timeout is 10 s). */
const SHUTDOWN_MARK_RESERVE_MS = 10_000;

interface OutboundDeps {
  max: MaxClient;
  chatwoot: ChatwootClient;
  attachmentLimitBytes: number;
  dedup: DedupStore;
  inboxId: number;
  /** user_id → dialog chat_id seen on inbound (typing indicator, D10). */
  chatIdFor: (userId: string) => string | undefined;
  logger: Logger;
  signal: AbortSignal;
}

/** Verified Chatwoot webhook → outbound pipeline; the job is tracked before the ACK goes out. */
function createOutboundHandler(
  deps: OutboundDeps,
  track: (task: Promise<void>) => Promise<void>,
): (payload: ChatwootWebhookPayload) => Promise<void> {
  const pipeline = createOutboundPipeline(deps);
  return (payload) =>
    track(
      Promise.resolve().then(() => pipeline.handle(normalizeChatwootEvent(payload, deps.inboxId))),
    );
}

main().catch((err: unknown) => {
  // The logger may not exist yet if config failed — use console for the fatal path.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
