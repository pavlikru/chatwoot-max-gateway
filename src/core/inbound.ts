import type { ChatwootApi } from '../chatwoot/client.js';
import type { Logger } from '../logger.js';
import type { MaxClient } from '../max/client.js';
import type {
  AttachmentKind,
  DownloadedFile,
  InboundEvent,
  IncomingMessage,
  NormalizedAttachment,
} from '../types.js';
import type { DedupStore } from './dedup.js';
import { KeyedQueue } from './keyed-queue.js';
import { resolveContact, resolveConversation } from './mapping.js';
import { errorInfo } from './retry.js';

/** D6.4: under MAX's 30 s webhook timeout and under PENDING_TTL_MS (60 s), so two handlers never overlap. */
export const EVENT_DEADLINE_MS = 25_000;

/** D6.4: all attachment downloads of one message together (also cut by the event deadline). */
export const ATTACHMENT_BUDGET_MS = 15_000;
/**
 * Per-file timeout. Downloads of a message run concurrently, so a shorter one would make the
 * budget above unreachable; it is the client's mandatory own timeout.
 */
export const FILE_TIMEOUT_MS = ATTACHMENT_BUDGET_MS;
/** Multipart create in Chatwoot: longer than the 10 s JSON timeout, still cut by the deadline. */
export const MULTIPART_TIMEOUT_MS = 60_000;

/** D8: kinds downloaded from MAX and relayed as files, with their name in fallback lines. */
const FILE_KINDS: Partial<Record<AttachmentKind, string>> = {
  image: 'фото',
  video: 'видео',
  audio: 'аудио',
  file: 'файл',
  sticker: 'стикер',
};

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
  max: Pick<MaxClient, 'download'>;
  /** `ATTACHMENT_LIMIT_MB` in bytes. */
  attachmentLimitBytes: number;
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
  const { chatwoot, max, attachmentLimitBytes, dedup, inboxId, logger } = deps;
  const limitText = `больше ${formatMb(attachmentLimitBytes)} МБ`;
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
    const { files, lines } = await fetchAttachments(m, signal);
    // Deadline hit while downloading: fail the event (MAX retries), do not relay a partial one.
    signal.throwIfAborted();
    const content = [m.text, ...lines].filter(Boolean).join('\n');
    if (files.length > 0) {
      await chatwoot.createMessageWithAttachments(
        conversation.id,
        content,
        files,
        { sourceId: m.mid, timeoutMs: MULTIPART_TIMEOUT_MS },
        signal,
      );
    } else {
      await chatwoot.createTextMessage(conversation.id, content, { sourceId: m.mid }, signal);
    }
    if (conversation.status === 'resolved' && !conversation.muted) {
      await reopenIfStillResolved(conversation.id, signal);
    }
    logger.info(
      {
        conversationId: conversation.id,
        maxUserId: m.userId,
        attachments: m.attachments.length,
        files: files.length,
      },
      'relayed MAX -> Chatwoot',
    );
  }

  /**
   * D6.4/D8: download the files concurrently within {@link ATTACHMENT_BUDGET_MS} and the event
   * deadline. Never rejects: whatever was not downloaded becomes a text line with its URL, and
   * text-only kinds become their line. Lines keep the attachment order.
   */
  async function fetchAttachments(
    m: IncomingMessage,
    signal: AbortSignal,
  ): Promise<{ files: DownloadedFile[]; lines: string[] }> {
    const budgetTimer = new AbortController();
    const timer = setTimeout(
      () => budgetTimer.abort(new Error('attachment budget exceeded')),
      ATTACHMENT_BUDGET_MS,
    );
    const budget = AbortSignal.any([signal, budgetTimer.signal]);
    try {
      const results = await Promise.all(m.attachments.map((a, i) => fetchOne(m, a, i + 1, budget)));
      const files: DownloadedFile[] = [];
      const lines: string[] = [];
      for (const r of results) {
        if ('file' in r) files.push(r.file);
        else lines.push(r.line);
      }
      return { files, lines };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchOne(
    m: IncomingMessage,
    a: NormalizedAttachment,
    n: number,
    budget: AbortSignal,
  ): Promise<{ file: DownloadedFile } | { line: string }> {
    const kindRu = FILE_KINDS[a.kind];
    if (!kindRu || !a.url) {
      if (a.malformed) {
        logger.warn({ maxUserId: m.userId, line: a.text }, 'MAX attachment failed validation');
      }
      return { line: a.text ?? `[вложение: ${a.kind}]` };
    }
    const url = a.url;
    const notLoaded = (why: string, failure: string) => {
      logger.warn(
        { maxUserId: m.userId, kind: a.kind, attachment: n, failure },
        'MAX attachment not downloaded; relayed as a link',
      );
      return { line: `[${kindRu} не загружен: ${why}] ${url}` };
    };
    if (a.size !== undefined && a.size > attachmentLimitBytes) {
      return notLoaded(limitText, 'too_large');
    }
    try {
      const f = await max.download(url, {
        maxBytes: attachmentLimitBytes,
        timeoutMs: FILE_TIMEOUT_MS,
        signal: budget,
      });
      return { file: { ...f, filename: fileName(a, n, f.mimeType) } };
    } catch (err) {
      const { failure } = errorInfo(err);
      if (failure === 'too_large') return notLoaded(limitText, failure);
      if (failure === 'timeout' || budget.aborted) {
        return notLoaded('не успел загрузиться', failure ?? 'budget');
      }
      return notLoaded('ошибка загрузки', failure ?? 'error');
    }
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

/**
 * D8: a `file` keeps its own name (sanitized); others are `<kind>-<n>.<ext>` by content type.
 * `Content-Disposition` is never used (MAX CDN encodes it twice).
 */
function fileName(a: NormalizedAttachment, n: number, mimeType: string): string {
  const own = a.kind === 'file' && a.filename ? sanitizeFilename(a.filename) : '';
  return own || `${a.kind}-${n}.${extensionOf(mimeType)}`;
}

const MAX_FILENAME_CHARS = 120;

/** Last path segment, no control characters, no leading dots, capped with the extension kept. */
export function sanitizeFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  const base = (name.split(/[/\\]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '');
  const chars = [...base.replace(/^[.\s]+/, '').trim()];
  if (chars.length <= MAX_FILENAME_CHARS) return chars.join('');
  const dot = chars.lastIndexOf('.');
  const ext = dot > 0 && chars.length - dot <= 16 ? chars.slice(dot) : [];
  return [...chars.slice(0, MAX_FILENAME_CHARS - ext.length), ...ext].join('');
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'video/quicktime': 'mov',
};

function extensionOf(mimeType: string): string {
  const sub = mimeType.split('/')[1] ?? '';
  return EXTENSIONS[mimeType] ?? (/^[a-z0-9]{1,8}$/.test(sub) ? sub : 'bin');
}

/** Bytes → «50», «0.5»: the limit as the operator configured it. */
export function formatMb(bytes: number): string {
  return String(Math.round((bytes / 1024 / 1024) * 10) / 10);
}

/** Our own error messages carry no secrets or bodies; anything else is reduced to its name. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}
