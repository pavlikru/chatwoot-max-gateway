import type { ChatwootApi } from '../chatwoot/client.js';
import type { Logger } from '../logger.js';
import type { MaxClient } from '../max/client.js';
import type { OutboundEvent, OutgoingMessage } from '../types.js';
import type { ClaimResult, DedupStore } from './dedup.js';
import { KeyedQueue } from './keyed-queue.js';
import { errorInfo, withRetry } from './retry.js';

/** D9: MAX accepts at most this many characters per message. */
export const MAX_TEXT_LENGTH = 4000;
/** D6.5: longer than the whole retry schedule, so a slow delivery is not started twice. */
export const OUTBOUND_PENDING_TTL_MS = 5 * 60 * 1000;
/** D6.9: Chatwoot message id → MAX mids, kept for operator deletes (M6). */
export const SENT_MIDS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** `external_error` texts the agent sees in Chatwoot. */
export const FAILURE_REASONS = {
  chatDenied: 'Клиент остановил бота в MAX',
  rateLimited: 'MAX: превышен лимит запросов, сообщение не доставлено',
  unavailable: 'MAX недоступен, сообщение не доставлено',
  shutdown: 'Шлюз остановлен, сообщение не доставлено',
  attachmentsOnly: 'Вложения пока не поддерживаются шлюзом',
  internal: 'Ошибка шлюза, сообщение не доставлено',
} as const;

export const sentMidsKey = (messageId: number): string => `cwmsg:${messageId}`;

export interface OutboundDeps {
  max: Pick<MaxClient, 'sendMessage'>;
  chatwoot: Pick<ChatwootApi, 'markMessageFailed' | 'createPrivateNote'>;
  dedup: DedupStore;
  logger: Logger;
  /** Aborted near the shutdown deadline: retry waits stop, undelivered messages are marked failed. */
  signal: AbortSignal;
}

export interface OutboundPipeline {
  /** Resolves when the event is fully handled (delivered, skipped or marked failed). Never rejects. */
  handle(event: OutboundEvent): Promise<void>;
}

/** A final failure decided by the gateway itself, not by a MAX error. */
class DeliveryFailure extends Error {
  override readonly name = 'DeliveryFailure';
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Chatwoot → MAX (D6): per-recipient queue → dedup by message id → send parts with retries. */
export function createOutboundPipeline(deps: OutboundDeps): OutboundPipeline {
  const { max, chatwoot, dedup, logger, signal } = deps;
  const queue = new KeyedQueue();

  async function deliver(m: OutgoingMessage): Promise<void> {
    const ids = { conversationId: m.conversationId, messageId: m.messageId };
    const key = `out:${m.messageId}`;
    // Claimed inside the queue: claims resolving out of order cannot reorder the sends.
    let claim: ClaimResult;
    try {
      claim = await dedup.claim(key, OUTBOUND_PENDING_TTL_MS);
    } catch (err) {
      // Chatwoot does not resend a webhook: a possible duplicate beats a certain loss.
      logger.warn({ ...ids, ...errorFields(err) }, 'dedup claim failed; delivering anyway');
      claim = 'owned';
    }
    if (claim !== 'owned') {
      logger.debug({ ...ids, claim }, 'duplicate Chatwoot message ignored');
      return;
    }

    const parts = splitText(padQuotes(m.text));
    if (m.attachments.length > 0) {
      // M5 uploads the attachments here and sends them with the last part.
      logger.warn({ ...ids, attachments: m.attachments.length }, 'attachments not relayed yet');
    }
    const mids: string[] = [];
    try {
      if (parts.length === 0) throw new DeliveryFailure(FAILURE_REASONS.attachmentsOnly);
      for (const part of parts) mids.push(await sendPart(m, part));
    } catch (err) {
      let reason = failureReason(err);
      if (mids.length > 0)
        reason = `Доставлено частично (${mids.length} из ${parts.length}). ${reason}`;
      logger.warn(
        { ...ids, parts: parts.length, sentParts: mids.length, ...errorFields(err) },
        'Chatwoot -> MAX delivery failed',
      );
      await markFailed(m, reason);
      // Released so a manual resend from Chatwoot is not swallowed as a duplicate.
      await dedup
        .release(key)
        .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup release failed'));
      return;
    }
    // Delivered: bookkeeping failures below cost at most a duplicate or an undeletable message.
    await dedup
      .set(sentMidsKey(m.messageId), JSON.stringify(mids), SENT_MIDS_TTL_MS)
      .catch((e: unknown) =>
        logger.warn({ ...ids, ...errorFields(e) }, 'failed to store MAX mids'),
      );
    await dedup
      .commit(key)
      .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup commit failed'));
    logger.info({ ...ids, parts: parts.length }, 'relayed Chatwoot -> MAX');
  }

  /** D9: markdown first; a non-retryable 4xx (not 403) gets one plain-text attempt. */
  async function sendPart(m: OutgoingMessage, text: string): Promise<string> {
    const ids = { conversationId: m.conversationId, messageId: m.messageId };
    const send = (format?: 'markdown'): Promise<{ mid: string }> =>
      withRetry(() => max.sendMessage({ userId: m.userId }, format ? { text, format } : { text }), {
        signal,
        onRetry: (err, delayMs, retry) =>
          logger.warn({ ...ids, retry, delayMs, ...errorFields(err) }, 'MAX send failed; retrying'),
      });
    try {
      return (await send('markdown')).mid;
    } catch (err) {
      const { status, retryable } = errorInfo(err);
      const markupRejected =
        status !== undefined && status >= 400 && status < 500 && status !== 403 && !retryable;
      if (!markupRejected) throw err;
      const { mid } = await send();
      logger.info(
        { ...ids, ...errorFields(err) },
        'MAX rejected markdown; part sent as plain text',
      );
      return mid;
    }
  }

  function failureReason(err: unknown): string {
    if (err instanceof DeliveryFailure) return err.reason;
    if (signal.aborted && err === signal.reason) return FAILURE_REASONS.shutdown;
    const { status, code, retryable } = errorInfo(err);
    if (status === 403 && code === 'chat.denied') return FAILURE_REASONS.chatDenied;
    if (status === 429) return FAILURE_REASONS.rateLimited;
    if (retryable) return FAILURE_REASONS.unavailable;
    if (status !== undefined)
      return `MAX отклонил сообщение (${code?.slice(0, 64) ?? `HTTP ${status}`})`;
    return FAILURE_REASONS.internal;
  }

  /** D6.4: `failed` status; private note if that fails; never throws. No shutdown signal here. */
  async function markFailed(m: OutgoingMessage, reason: string): Promise<void> {
    const ids = { conversationId: m.conversationId, messageId: m.messageId };
    try {
      await chatwoot.markMessageFailed(m.conversationId, m.messageId, reason);
      return;
    } catch (err) {
      logger.warn({ ...ids, ...errorFields(err) }, 'failed to mark message failed; adding a note');
    }
    try {
      await chatwoot.createPrivateNote(m.conversationId, `⚠️ Не доставлено в MAX: ${reason}`);
    } catch (err) {
      logger.error({ ...ids, ...errorFields(err) }, 'failed to report undelivered message');
    }
  }

  return {
    async handle(event) {
      switch (event.kind) {
        case 'message':
          return queue.run(event.message.userId, () => deliver(event.message));
        case 'ignored':
          logger.debug({ event: event.event, reason: event.reason }, 'Chatwoot event skipped');
          return;
        case 'unprocessable':
          logger.warn({ event: event.event, reason: event.reason }, 'Chatwoot event not relayed');
          return;
      }
    },
  };
}

/**
 * D9: split `text` into parts of at most `limit` UTF-16 units, cutting at the last blank line,
 * else the last newline, else the last space, else hard (never inside a surrogate pair). The
 * separator at a cut is dropped; whitespace-only parts are dropped.
 */
export function splitText(text: string, limit = MAX_TEXT_LENGTH): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    // A separator starting right at the limit still gives a full-length part.
    const window = rest.slice(0, limit + 2);
    let cut = -1;
    let skip = 0;
    for (const sep of ['\n\n', '\n', ' ']) {
      const at = window.lastIndexOf(sep, limit);
      if (at > 0) {
        cut = at;
        skip = sep.length;
        break;
      }
    }
    if (cut < 0) {
      const code = rest.charCodeAt(limit - 1);
      cut = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut + skip);
  }
  parts.push(rest);
  return parts.filter((p) => p.trim() !== '');
}

/**
 * D9: MAX swallows the line after a `>` quote into the quote, so every quote block gets a blank
 * line after it. Lines inside fenced code blocks are left alone.
 */
export function padQuotes(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    out.push(line);
    if (line.trimStart().startsWith('```')) inFence = !inFence;
    const next = lines[i + 1];
    if (
      !inFence &&
      line.startsWith('>') &&
      next !== undefined &&
      !next.startsWith('>') &&
      next.trim() !== ''
    ) {
      out.push('');
    }
  }
  return out.join('\n');
}

/** Status/code/name only: MAX and Chatwoot error messages are ours but kept out of logs anyway. */
function errorFields(err: unknown): { status?: number; code?: string; err: string } {
  const { status, code } = errorInfo(err);
  return { status, code, err: err instanceof Error ? err.name : 'unknown' };
}
