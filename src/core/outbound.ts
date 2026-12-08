import type { ChatwootApi } from '../chatwoot/client.js';
import type { Logger } from '../logger.js';
import type { MaxClient, OutAttachment, OutMessage, UploadType } from '../max/client.js';
import type {
  NormalizedAttachment,
  OutboundEvent,
  OutgoingDelete,
  OutgoingMessage,
  OutgoingTyping,
} from '../types.js';
import type { ClaimResult, DedupStore } from './dedup.js';
import { formatMb } from './inbound.js';
import { KeyedQueue } from './keyed-queue.js';
import { errorInfo, withRetry, type ErrorInfo } from './retry.js';

/** D9: MAX accepts at most this many characters per message. */
export const MAX_TEXT_LENGTH = 4000;
/**
 * D6.5: longer than any realistic delivery with uploads, so one message is not started twice.
 * Generous on purpose: a stale `pending` only delays a duplicate webhook, and Chatwoot sends none.
 */
export const OUTBOUND_PENDING_TTL_MS = 30 * 60 * 1000;
/** D6.9: Chatwoot message id → MAX mids, kept for operator deletes (M6). */
export const SENT_MIDS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** D8: a Chatwoot file may not be written yet when the webhook arrives; 404 is retried. */
export const NOT_FOUND_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 3_000];
/** Per-attempt timeout of a file download from Chatwoot. */
export const CHATWOOT_FILE_TIMEOUT_MS = 60_000;
/** D6.3: MAX is still processing an uploaded file; retried on the normal schedule. */
const NOT_READY = 'attachment.not.ready';

/** `external_error` texts the agent sees in Chatwoot. */
export const FAILURE_REASONS = {
  chatDenied: 'Клиент остановил бота в MAX',
  rateLimited: 'MAX: превышен лимит запросов, сообщение не доставлено',
  unavailable: 'MAX недоступен, сообщение не доставлено',
  shutdown: 'Шлюз остановлен, сообщение не доставлено',
  internal: 'Ошибка шлюза, сообщение не доставлено',
  badOrigin: 'недопустимый адрес файла',
  notInChatwoot: 'файл недоступен в Chatwoot',
  uploadRejected: 'MAX не принял файл',
} as const;

export const sentMidsKey = (messageId: number): string => `cwmsg:${messageId}`;

/** D7: private notes when an agent's delete did not reach MAX. */
export const DELETE_FAILED_PREFIX = '⚠️ Не удалось удалить сообщение в MAX: ';
/** D7: why an agent's delete did not reach MAX (own wording, shorter than the send reasons). */
export const DELETE_FAILURE_REASONS = {
  chatDenied: 'клиент остановил бота',
  rateLimited: 'превышен лимит запросов MAX',
  unavailable: 'MAX недоступен',
  shutdown: 'шлюз остановлен',
  internal: 'ошибка шлюза',
} as const;

/** D10: at most one `typing_on` per recipient in this window. */
export const TYPING_THROTTLE_MS = 4_000;

export const DELETE_NO_MAPPING =
  'шлюз не помнит это сообщение (перезапуск без Redis или прошло больше 7 дней)';

export interface OutboundDeps {
  max: Pick<
    MaxClient,
    'sendMessage' | 'getUploadUrl' | 'uploadFile' | 'deleteMessage' | 'sendAction'
  >;
  chatwoot: Pick<ChatwootApi, 'markMessageFailed' | 'createPrivateNote' | 'downloadAttachment'>;
  /** `ATTACHMENT_LIMIT_MB` in bytes. */
  attachmentLimitBytes: number;
  dedup: DedupStore;
  /** D10: MAX dialog `chat_id` last seen for a user (inbound pipeline). */
  chatIdFor: (userId: string) => string | undefined;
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
  const { max, chatwoot, attachmentLimitBytes, dedup, chatIdFor, logger, signal } = deps;
  const queue = new KeyedQueue();
  const lastTyping = new Map<string, number>();
  const limitText = `больше ${formatMb(attachmentLimitBytes)} МБ`;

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

    const plan = planMessages(m);
    const mids: string[] = [];
    let failed = false;
    try {
      for (const p of plan) mids.push(await sendPlanned(m, p));
    } catch (err) {
      failed = true;
      let reason = failureReason(err);
      if (mids.length > 0)
        reason = `Доставлено частично (${mids.length} из ${plan.length}). ${reason}`;
      logger.warn(
        { ...ids, messages: plan.length, sent: mids.length, ...errorFields(err) },
        'Chatwoot -> MAX delivery failed',
      );
      await markFailed(m, reason);
    }
    // Kept on a partial failure too: M6 deletes whatever was sent.
    if (mids.length > 0) {
      await dedup
        .set(sentMidsKey(m.messageId), JSON.stringify(mids), SENT_MIDS_TTL_MS)
        .catch((e: unknown) =>
          logger.warn({ ...ids, ...errorFields(e) }, 'failed to store MAX mids'),
        );
    }
    if (failed) {
      // Released so a manual resend from Chatwoot is not swallowed as a duplicate.
      await dedup
        .release(key)
        .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup release failed'));
      return;
    }
    // Delivered: a failed commit costs at most a duplicate.
    await dedup
      .commit(key)
      .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup commit failed'));
    logger.info({ ...ids, messages: plan.length }, 'relayed Chatwoot -> MAX');
  }

  /**
   * D7: delete the MAX copies of an agent message, in the recipient's queue (after its send).
   * Stops at the first mid that cannot be deleted. Never throws.
   */
  async function deleteInMax(d: OutgoingDelete): Promise<void> {
    const ids = { conversationId: d.conversationId, messageId: d.messageId };
    const key = `outdel:${d.messageId}`;
    let claim: ClaimResult;
    try {
      claim = await dedup.claim(key, OUTBOUND_PENDING_TTL_MS);
    } catch (err) {
      logger.warn({ ...ids, ...errorFields(err) }, 'dedup claim failed; deleting anyway');
      claim = 'owned';
    }
    if (claim !== 'owned') {
      logger.debug({ ...ids, claim }, 'duplicate Chatwoot delete ignored');
      return;
    }

    const mids = await storedMids(d);
    if (!mids) {
      logger.warn(ids, 'no MAX mids stored for the deleted message');
      await deleteFailedNote(d, DELETE_NO_MAPPING);
      // Final: a redelivery could not find the mids either.
      await dedup
        .commit(key)
        .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup commit failed'));
      return;
    }
    let deleted = 0;
    try {
      for (const mid of mids) {
        await deleteOne(d, mid);
        deleted++;
      }
    } catch (err) {
      let reason = deleteFailureReason(err);
      if (deleted > 0) reason = `удалено частично (${deleted} из ${mids.length}). ${reason}`;
      logger.warn(
        { ...ids, messages: mids.length, deleted, ...errorFields(err) },
        'Chatwoot -> MAX delete failed',
      );
      await deleteFailedNote(d, reason);
      await dedup
        .release(key)
        .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup release failed'));
      return;
    }
    await dedup
      .commit(key)
      .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup commit failed'));
    logger.info({ ...ids, messages: mids.length }, 'deleted in MAX');
  }

  /** The mids stored on delivery (D6.9); a read failure counts as missing. */
  async function storedMids(d: OutgoingDelete): Promise<string[] | undefined> {
    try {
      const parsed: unknown = JSON.parse((await dedup.get(sentMidsKey(d.messageId))) ?? 'null');
      return Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((x) => typeof x === 'string')
        ? (parsed as string[])
        : undefined;
    } catch (err) {
      logger.warn({ messageId: d.messageId, ...errorFields(err) }, 'failed to read MAX mids');
      return undefined;
    }
  }

  /**
   * D7 echo guard: `del:<mid>` is marked done first, so MAX reporting our own delete back as
   * `message_removed` is a duplicate for the inbound side (no «Клиент удалил» note).
   */
  async function deleteOne(d: OutgoingDelete, mid: string): Promise<void> {
    const ids = { conversationId: d.conversationId, messageId: d.messageId };
    const echoKey = `del:${mid}`;
    try {
      await dedup.claim(echoKey);
      await dedup.commit(echoKey);
    } catch (err) {
      logger.warn({ ...ids, ...errorFields(err) }, 'failed to mark own delete; echo may show');
    }
    try {
      await withRetry(() => max.deleteMessage(mid), {
        signal,
        onRetry: (err, delayMs, retry) =>
          logger.warn(
            { ...ids, retry, delayMs, ...errorFields(err) },
            'MAX delete failed; retrying',
          ),
      });
    } catch (err) {
      await dedup
        .release(echoKey)
        .catch((e: unknown) => logger.warn({ ...ids, ...errorFields(e) }, 'dedup release failed'));
      throw err;
    }
  }

  /** No shutdown signal: the note must still be written while stopping. Never throws. */
  async function deleteFailedNote(d: OutgoingDelete, reason: string): Promise<void> {
    try {
      await chatwoot.createPrivateNote(d.conversationId, DELETE_FAILED_PREFIX + reason);
    } catch (err) {
      logger.error(
        { conversationId: d.conversationId, messageId: d.messageId, ...errorFields(err) },
        'failed to report a failed MAX delete',
      );
    }
  }

  /** One MAX message; attachments are downloaded and uploaded right before it is sent. */
  async function sendPlanned(m: OutgoingMessage, p: PlannedMessage): Promise<string> {
    if (p.files.length === 0) return sendPart(m, p.text);
    const uploaded: OutAttachment[] = [];
    for (const f of p.files) {
      try {
        uploaded.push(await relayFile(m, f));
      } catch (err) {
        throw new DeliveryFailure(`Вложение не доставлено: ${f.name} (${fileFailure(err)})`);
      }
    }
    try {
      return await sendPart(m, p.text, uploaded);
    } catch (err) {
      const names = p.files.map((f) => f.name).join(', ');
      throw new DeliveryFailure(`Вложение не доставлено: ${names} (${failureReason(err)})`);
    }
  }

  /** D8: Chatwoot `data_url` → `POST /uploads` → upload → attachment payload (probe item 8). */
  async function relayFile(m: OutgoingMessage, f: PlannedFile): Promise<OutAttachment> {
    const ids = { conversationId: m.conversationId, messageId: m.messageId };
    const url = f.attachment.url;
    if (!url) throw new DeliveryFailure(FAILURE_REASONS.notInChatwoot);
    const file = await withRetry(
      () =>
        chatwoot.downloadAttachment(url, {
          maxBytes: attachmentLimitBytes,
          timeoutMs: CHATWOOT_FILE_TIMEOUT_MS,
          signal,
        }),
      {
        signal,
        delaysMs: NOT_FOUND_RETRY_DELAYS_MS,
        retryIf: (info) => info.failure === 'not_found',
        onRetry: (err, delayMs, retry) =>
          logger.info(
            { ...ids, retry, delayMs, ...errorFields(err) },
            'Chatwoot file not there yet',
          ),
      },
    );
    const type: UploadType =
      f.attachment.kind === 'image' ||
      f.attachment.kind === 'video' ||
      f.attachment.kind === 'audio'
        ? f.attachment.kind
        : 'file';
    // Upload URL and upload retried together: an upload URL may be single-use.
    const { endpoint, result } = await withRetry(
      async () => {
        const endpoint = await max.getUploadUrl(type, signal);
        const result = await max.uploadFile(
          endpoint.url,
          { data: file.bytes, filename: f.name, contentType: file.mimeType },
          undefined,
          signal,
        );
        return { endpoint, result };
      },
      {
        signal,
        onRetry: (err, delayMs, retry) =>
          logger.warn(
            { ...ids, retry, delayMs, ...errorFields(err) },
            'MAX upload failed; retrying',
          ),
      },
    );
    // Verified live (VERIFIED.md item 8): image → `photos` of the upload answer; file → its
    // `token`; video (and, unverified, audio) → `token` from `POST /uploads`.
    const token = result.token ?? endpoint.token;
    if (type === 'image' && result.photos) return { type, payload: { photos: result.photos } };
    if (token) return { type, payload: { token } };
    throw new DeliveryFailure(FAILURE_REASONS.uploadRejected);
  }

  /** Why a file could not be fetched from Chatwoot, or the MAX-side reason. */
  function fileFailure(err: unknown): string {
    switch (errorInfo(err).failure) {
      case 'too_large':
        return limitText;
      case 'forbidden':
        return FAILURE_REASONS.badOrigin;
      case undefined:
        return failureReason(err);
      default:
        return FAILURE_REASONS.notInChatwoot;
    }
  }

  /**
   * D9: markdown first; a non-retryable 4xx (not 403; with attachments not
   * `attachment.not.ready`) gets one plain-text attempt with the same attachments. A send with attachments also retries
   * `attachment.not.ready` (D6.3).
   */
  async function sendPart(
    m: OutgoingMessage,
    text: string | undefined,
    attachments: OutAttachment[] = [],
  ): Promise<string> {
    const ids = { conversationId: m.conversationId, messageId: m.messageId };
    const withFiles = attachments.length > 0;
    const send = (format?: 'markdown'): Promise<{ mid: string }> => {
      const body: OutMessage = {};
      if (text) body.text = text;
      if (format) body.format = format;
      if (withFiles) body.attachments = attachments;
      return withRetry(() => max.sendMessage({ userId: m.userId }, body), {
        signal,
        retryIf: withFiles ? retryableOrNotReady : undefined,
        onRetry: (err, delayMs, retry) =>
          logger.warn({ ...ids, retry, delayMs, ...errorFields(err) }, 'MAX send failed; retrying'),
      });
    };
    if (!text) return (await send()).mid;
    try {
      return (await send('markdown')).mid;
    } catch (err) {
      const { status, code, retryable } = errorInfo(err);
      const markupRejected =
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 403 &&
        !(withFiles && code === NOT_READY) &&
        !retryable;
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
    return reasonFor(err, FAILURE_REASONS, 'MAX отклонил сообщение');
  }

  function deleteFailureReason(err: unknown): string {
    return reasonFor(err, DELETE_FAILURE_REASONS, 'MAX отклонил запрос');
  }

  function reasonFor(
    err: unknown,
    texts: Record<'chatDenied' | 'rateLimited' | 'unavailable' | 'shutdown' | 'internal', string>,
    rejected: string,
  ): string {
    if (signal.aborted && err === signal.reason) return texts.shutdown;
    const { status, code, retryable } = errorInfo(err);
    if (status === 403 && code === 'chat.denied') return texts.chatDenied;
    if (status === 429) return texts.rateLimited;
    if (retryable) return texts.unavailable;
    if (status !== undefined) return `${rejected} (${code?.slice(0, 64) ?? `HTTP ${status}`})`;
    return texts.internal;
  }

  /**
   * D10: `typing_on` for the recipient's dialog. Outside the recipient queue, no retries, at most
   * one per {@link TYPING_THROTTLE_MS}; never rejects, errors only at debug.
   */
  async function typing(t: OutgoingTyping): Promise<void> {
    const chatId = chatIdFor(t.userId) ?? t.chatIdHint;
    if (!chatId) {
      logger.debug({ maxUserId: t.userId }, 'typing skipped: no MAX chat_id known');
      return;
    }
    const now = Date.now();
    const last = lastTyping.get(t.userId);
    if (last !== undefined && now - last < TYPING_THROTTLE_MS) return;
    lastTyping.set(t.userId, now);
    if (lastTyping.size > 1000) {
      for (const [id, at] of lastTyping) if (now - at >= TYPING_THROTTLE_MS) lastTyping.delete(id);
    }
    try {
      await max.sendAction(chatId, 'typing_on');
    } catch (err) {
      logger.debug({ maxUserId: t.userId, ...errorFields(err) }, 'typing_on failed');
    }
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
        case 'delete':
          return queue.run(event.delete.userId, () => deleteInMax(event.delete));
        case 'typing':
          return typing(event.typing);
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

interface PlannedFile {
  attachment: NormalizedAttachment;
  /** Original name (from `data_url`), used for the upload and in failure reasons. */
  name: string;
}

interface PlannedMessage {
  text?: string;
  files: PlannedFile[];
}

/**
 * D8 «Состав сообщений»: text parts as in D9; images and videos together in one message with
 * the last text part as caption; each file and audio its own message after that, in order.
 */
export function planMessages(m: OutgoingMessage): PlannedMessage[] {
  const files = m.attachments.map((attachment, i) => ({
    attachment,
    name: attachment.filename || `file-${i + 1}`,
  }));
  const isMedia = (f: PlannedFile) =>
    f.attachment.kind === 'image' || f.attachment.kind === 'video';
  const plan: PlannedMessage[] = splitText(padQuotes(m.text)).map((text) => ({ text, files: [] }));
  const media = files.filter(isMedia);
  if (media.length > 0) plan.push({ text: plan.pop()?.text, files: media });
  for (const f of files.filter((x) => !isMedia(x))) plan.push({ files: [f] });
  return plan;
}

function retryableOrNotReady(info: ErrorInfo): boolean {
  return info.retryable || (info.status === 400 && info.code === NOT_READY);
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
