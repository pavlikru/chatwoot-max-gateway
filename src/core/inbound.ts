import type { ChatwootApi } from '../chatwoot/client.js';
import type { Logger } from '../logger.js';
import type { InboundEvent, IncomingMessage } from '../types.js';
import type { DedupStore } from './dedup.js';
import { KeyedQueue } from './keyed-queue.js';
import { resolveContact, resolveConversation } from './mapping.js';

/** D6.4: under MAX's 30 s webhook timeout and under PENDING_TTL_MS (60 s), so two handlers never overlap. */
export const EVENT_DEADLINE_MS = 25_000;

/** The first delivery of this event is still in flight: not acknowledged, MAX retries later (503). */
export class DeliveryPendingError extends Error {
  override readonly name = 'DeliveryPendingError';
  readonly statusCode = 503;
}

/** The event did not finish within {@link EVENT_DEADLINE_MS}. */
export class DeadlineExceededError extends Error {
  override readonly name = 'DeadlineExceededError';
}

export interface InboundDeps {
  chatwoot: ChatwootApi;
  dedup: DedupStore;
  inboxId: number;
  logger: Logger;
}

export interface InboundPipeline {
  /** Resolves once the event is in Chatwoot (or deliberately skipped); rejects so MAX retries. */
  handle(event: InboundEvent): Promise<void>;
  /** MAX dialog `chat_id` last seen for a user (for typing indicators, M7). */
  chatIdFor(userId: string): string | undefined;
}

/** MAX → Chatwoot: dedup claim → contact/conversation → `incoming` message with `source_id = mid`. */
export function createInboundPipeline(deps: InboundDeps): InboundPipeline {
  const { chatwoot, dedup, inboxId, logger } = deps;
  const queue = new KeyedQueue();
  const chatIds = new Map<string, string>();

  async function deliver(m: IncomingMessage, signal: AbortSignal): Promise<void> {
    // Waited in the user's queue past the deadline: the caller already gave up, do not start.
    signal.throwIfAborted();
    const contact = await resolveContact(chatwoot, inboxId, m, logger, signal);
    const conversation = await resolveConversation(
      chatwoot,
      inboxId,
      contact.id,
      m.userId,
      logger,
      signal,
    );
    await chatwoot.createTextMessage(
      conversation.id,
      renderContent(m),
      { sourceId: m.mid },
      signal,
    );
    if (conversation.status === 'resolved' && !conversation.muted) {
      await reopenIfStillResolved(conversation.id, signal);
    }
    logger.info(
      { conversationId: conversation.id, maxUserId: m.userId, attachments: m.attachments.length },
      'relayed MAX -> Chatwoot',
    );
  }

  /**
   * D5 [проверить]: Chatwoot should reopen a resolved conversation on an incoming message itself;
   * if it did not, reopen it. Best-effort: the message is already stored, so never fail here.
   */
  async function reopenIfStillResolved(conversationId: number, signal: AbortSignal) {
    try {
      const after = await chatwoot.getConversation(conversationId, signal);
      if (after.status !== 'resolved') {
        logger.info({ conversationId, status: after.status }, 'Chatwoot reopened the conversation');
        return;
      }
      await chatwoot.setConversationStatus(conversationId, 'open', signal);
      logger.warn({ conversationId }, 'Chatwoot left the conversation resolved; reopened it');
    } catch (err) {
      logger.warn({ conversationId, err: errorMessage(err) }, 'failed to reopen conversation');
    }
  }

  async function handleMessage(m: IncomingMessage, signal: AbortSignal): Promise<void> {
    const key = `in:${m.mid}`;
    // Claim outside the queue, so a redelivery is answered at once.
    const claim = await dedup.claim(key);
    if (claim === 'done') {
      logger.debug({ maxUserId: m.userId }, 'duplicate MAX message ignored');
      return;
    }
    if (claim === 'pending') {
      logger.info({ maxUserId: m.userId }, 'MAX message is still being delivered; retry later');
      throw new DeliveryPendingError('first delivery still in flight');
    }
    if (m.chatId) chatIds.set(m.userId, m.chatId);
    try {
      let started = false;
      const run = queue.run(m.userId, () => {
        started = true;
        return deliver(m, signal);
      });
      run.catch(() => undefined); // may lose the race below; its outcome is then irrelevant
      // Still queued at the deadline → give up now (deliver will not start). Once started,
      // the aborted Chatwoot calls end it, so a completed write is never reported as failed.
      const queuedTooLong = new Promise<never>((_, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            if (!started) reject(signal.reason);
          },
          { once: true },
        ),
      );
      await Promise.race([run, queuedTooLong]);
    } catch (err) {
      await dedup
        .release(key)
        .catch((releaseErr: unknown) =>
          logger.error({ err: errorMessage(releaseErr) }, 'failed to release dedup key'),
        );
      logger.error({ maxUserId: m.userId, err: errorMessage(err) }, 'MAX -> Chatwoot failed');
      throw err;
    }
    // The message is in Chatwoot: a failed commit may cost a later duplicate, never a loss.
    await dedup
      .commit(key)
      .catch((commitErr: unknown) =>
        logger.warn({ err: errorMessage(commitErr) }, 'failed to commit dedup key'),
      );
  }

  return {
    async handle(event) {
      switch (event.kind) {
        case 'message': {
          const deadline = new AbortController();
          const timer = setTimeout(
            () => deadline.abort(new DeadlineExceededError('event deadline exceeded')),
            EVENT_DEADLINE_MS,
          );
          try {
            return await handleMessage(event.message, deadline.signal);
          } finally {
            clearTimeout(timer);
          }
        }
        case 'ignored':
          logger.debug(
            { updateType: event.updateType, reason: event.reason },
            'MAX update skipped',
          );
          return;
        case 'unprocessable':
          logger.warn(
            { updateType: event.updateType, reason: event.reason },
            'MAX update cannot be processed, acknowledged',
          );
          return;
      }
    },
    chatIdFor: (userId) => chatIds.get(userId),
  };
}

/** Text plus one line per attachment. shortcut: placeholders until M5 relays the files. */
export function renderContent(m: IncomingMessage): string {
  const lines = m.text ? [m.text] : [];
  for (const a of m.attachments) lines.push(`[вложение: ${a.kind}]`);
  return lines.join('\n');
}

/** Our own error messages carry no secrets or bodies; anything else is reduced to its name. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}
