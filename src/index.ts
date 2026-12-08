import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { buildServer } from './server.js';
import { ChatwootClient } from './chatwoot/client.js';
import { createDedupStore } from './core/dedup.js';
import type { ChatwootWebhookPayload } from './chatwoot/types.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  // Not used until the MAX pipelines land; constructed now to validate wiring.
  const _chatwoot = new ChatwootClient(config, logger);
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

  // Stub until the outbound pipeline exists; never log payload content.
  const onChatwootWebhook = (_payload: ChatwootWebhookPayload): Promise<void> =>
    track(
      Promise.resolve().then(() => {
        logger.warn('Chatwoot webhook received but outbound delivery is not implemented yet');
      }),
    );

  const app = buildServer({ config, logger, onChatwootWebhook });
  await app.listen({ host: '0.0.0.0', port: config.port });
  logger.info({ port: config.port, mode: config.maxMode }, 'gateway listening');

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    const deadline = setTimeout(() => {
      logger.error({ pendingTasks: pending.size }, 'shutdown timed out');
      process.exit(1);
    }, config.shutdownTimeoutMs);
    try {
      await app.close();
      // Ingress has stopped, so no producer can add another delivery after this snapshot.
      logger.info({ pendingTasks: pending.size }, 'draining background deliveries');
      await Promise.allSettled(pending);
      await dedup.close();
      clearTimeout(deadline);
      logger.info('shutdown complete');
      process.exit(0);
    } catch {
      clearTimeout(deadline);
      logger.error({ pendingTasks: pending.size }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  // The logger may not exist yet if config failed — use console for the fatal path.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
