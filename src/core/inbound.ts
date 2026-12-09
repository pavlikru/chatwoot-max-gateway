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
import { findContact, findConversation, resolveContact, resolveConversation } from './mapping.js';
import { errorInfo } from './retry.js';

/** D6.4: under MAX's 30 s webhook timeout and under PENDING_TTL_MS (60 s), so two handlers never overlap. */
export const EVENT_DEADLINE_MS = 25_000;

/** D6.3: MAX delivers a user's webhooks concurrently (a later message seen up to ≈0.7 s ahead); restore send order. */
export const REORDER_WINDOW_MS = 1_500;

/** D6.4: all attachment downloads of one message together (also cut by the event deadline). */
export const ATTACHMENT_BUDGET_MS = 15_000;
/**
 * Per-file timeout. Downloads of a message run concurrently, so a shorter one would make the
 * budget above unreachable; it is the client's mandatory own timeout.
 */
export const FILE_TIMEOUT_MS = ATTACHMENT_BUDGET_MS;
/** Multipart create in Chatwoot: longer than the 10 s JSON timeout, still cut by the deadline. */
export const MULTIPART_TIMEOUT_MS = 60_000;

/** D7: texts the agent sees for a customer's edit or delete. */
export const EDIT_PREFIX = '✏️ Изменено: ';
export const EDIT_EMPTY_TEXT = '(без текста)';
export const DELETE_NOTE = '🗑 Клиент удалил сообщение в MAX';
export const DELETE_NOTE_NOT_FOUND_SUFFIX = ' (исходное сообщение не найдено)';

/** D10: private notes when the customer stops or (re)starts the bot. */
export const BOT_STOPPED_NOTE =
  '⛔ Клиент остановил бота в MAX. Ответы не будут доставлены, пока он снова не запустит бота.';
export const BOT_STARTED_NOTE = '▶️ Клиент запустил бота в MAX.';

/** D10: `GET /chats/{id}` for the avatar must not hold up the first message longer than this. */
export const AVATAR_TIMEOUT_MS = 3_000;

/** D7: `source_id` of an edit notice; never the bare mid, so the original stays findable. */
export const editSourceId = (mid: string, editedAt: number): string => `${mid}#edit-${editedAt}`;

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
  /** D10: `dialog_with_user.avatar_url` of a MAX dialog; may reject, `signal` aborts the call. */
  avatarUrlFor?: (chatId: string, signal: AbortSignal) => Promise<string | null | undefined>;
  /**
   * D6.3: how long an event waits for older events of the same user before entering the user's
   * queue ({@link REORDER_WINDOW_MS} for webhooks). Default 0: no waiting.
   */
  reorderWindowMs?: number;
}

export interface InboundPipeline {
  /** Resolves once the event is in Chatwoot (or deliberately skipped); rejects so MAX retries. */
  handle(event: InboundEvent): Promise<void>;
  /** MAX dialog `chat_id` last seen for a user (for typing indicators, M7). */
  chatIdFor(userId: string): string | undefined;
}

/** MAX → Chatwoot: dedup claim → contact/conversation → `incoming` message with `source_id = mid`. */
export function createInboundPipeline(deps: InboundDeps): InboundPipeline {
  const { chatwoot, max, attachmentLimitBytes, dedup, inboxId, logger, avatarUrlFor } = deps;
  const reorderWindowMs = deps.reorderWindowMs ?? 0;
  const limitText = `больше ${formatMb(attachmentLimitBytes)} МБ`;
  const queue = new KeyedQueue();
  const chatIds = new Map<string, string>();
  /** D6.3: per user, events still in their reorder window, in arrival order. */
  const waiting = new Map<string, { orderKey: number; enter: () => void }[]>();

  /**
   * D6.3: `enter` runs after {@link reorderWindowMs}; when an event's window ends, the user's
   * waiting events with an order key ≤ its own enter first (oldest first, ties by arrival).
   */
  function afterWindow(userId: string, orderKey: number, enter: () => void): void {
    const self = { orderKey, enter };
    waiting.set(userId, [...(waiting.get(userId) ?? []), self]);
    setTimeout(() => {
      const list = waiting.get(userId);
      if (!list?.includes(self)) return; // already let in when a newer event's window ended
      // Stable sort: equal keys keep arrival order.
      const due = list
        .filter((e) => e.orderKey <= orderKey)
        .sort((x, y) => x.orderKey - y.orderKey);
      const rest = list.filter((e) => e.orderKey > orderKey);
      if (rest.length > 0) waiting.set(userId, rest);
      else waiting.delete(userId);
      for (const e of due) e.enter();
    }, reorderWindowMs);
  }

  /**
   * D10: the https avatar URL of the user's dialog, within {@link AVATAR_TIMEOUT_MS} and the event
   * deadline. Best-effort: any failure is a debug log and no avatar. Never rejects.
   */
  async function fetchAvatar(chatId: string, signal: AbortSignal): Promise<string | undefined> {
    const own = new AbortController();
    const timer = setTimeout(() => own.abort(new Error('avatar timeout')), AVATAR_TIMEOUT_MS);
    const limit = AbortSignal.any([signal, own.signal]);
    try {
      // Raced, so a client that ignores the signal cannot hold the message up either.
      const url = await Promise.race([
        avatarUrlFor!(chatId, limit),
        new Promise<never>((_, reject) =>
          limit.addEventListener('abort', () => reject(limit.reason), { once: true }),
        ),
      ]);
      return url && new URL(url).protocol === 'https:' ? url : undefined;
    } catch (err) {
      logger.debug({ chatId, err: errorMessage(err) }, 'MAX avatar not available');
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  const contactFor = (m: IncomingMessage, signal: AbortSignal) =>
    resolveContact(
      chatwoot,
      inboxId,
      m,
      logger,
      signal,
      avatarUrlFor && m.chatId ? () => fetchAvatar(m.chatId!, signal) : undefined,
    );

  async function deliver(m: IncomingMessage, signal: AbortSignal): Promise<void> {
    // Waited in the user's queue past the deadline: the caller already gave up, do not start.
    signal.throwIfAborted();
    const contact = await contactFor(m, signal);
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

  /**
   * D7: the Chatwoot message with `source_id === mid` in the newest page of the conversation, or
   * else in the page before it. Exact match: edit notices (`<mid>#edit-…`) never match.
   */
  async function findOriginal(
    conversationId: number,
    mid: string,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    const newest = await chatwoot.listMessages(conversationId, {}, signal);
    const hit = newest.find((x) => x.source_id === mid);
    if (hit || newest.length === 0) return hit?.id;
    const before = Math.min(...newest.map((x) => x.id));
    const older = await chatwoot.listMessages(conversationId, { before }, signal);
    return older.find((x) => x.source_id === mid)?.id;
  }

  /** D7: «✏️ Изменено: …» as an incoming reply to the original (contact/conversation as for a message). */
  async function deliverEdit(m: IncomingMessage, editedAt: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const contact = await contactFor(m, signal);
    const conversation = await resolveConversation(
      chatwoot,
      inboxId,
      contact.id,
      m.userId,
      logger,
      signal,
    );
    const original = await findOriginal(conversation.id, m.mid, signal);
    await chatwoot.createTextMessage(
      conversation.id,
      EDIT_PREFIX + (m.text || EDIT_EMPTY_TEXT),
      { sourceId: editSourceId(m.mid, editedAt), inReplyTo: original },
      signal,
    );
    if (conversation.status === 'resolved' && !conversation.muted) {
      await reopenIfStillResolved(conversation.id, signal);
    }
    logger.info(
      {
        conversationId: conversation.id,
        maxUserId: m.userId,
        originalFound: original !== undefined,
      },
      'relayed MAX edit -> Chatwoot',
    );
  }

  /** D7: private note on the original; nothing is created for an unknown user. */
  async function deliverDelete(mid: string, userId: string, chatId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const contact = await findContact(chatwoot, userId, signal);
    const knownChatId = contact?.additional_attributes?.max_chat_id;
    if (typeof knownChatId === 'string' && chatId && knownChatId !== chatId) {
      logger.debug({ maxUserId: userId }, 'MAX delete from another chat skipped');
      return;
    }
    const conversation = contact && (await findConversation(chatwoot, inboxId, contact.id, signal));
    if (!conversation) {
      logger.debug({ maxUserId: userId }, 'MAX delete for an unknown conversation skipped');
      return;
    }
    const original = await findOriginal(conversation.id, mid, signal);
    await chatwoot.createPrivateNote(
      conversation.id,
      original === undefined ? DELETE_NOTE + DELETE_NOTE_NOT_FOUND_SUFFIX : DELETE_NOTE,
      { inReplyTo: original },
      signal,
    );
    logger.info(
      { conversationId: conversation.id, maxUserId: userId, originalFound: original !== undefined },
      'relayed MAX delete -> Chatwoot',
    );
  }

  /** D10: private note «client stopped/started the bot»; nothing is created for an unknown user. */
  async function deliverBotNote(userId: string, note: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const contact = await findContact(chatwoot, userId, signal);
    const conversation = contact && (await findConversation(chatwoot, inboxId, contact.id, signal));
    if (!conversation) {
      logger.debug(
        { maxUserId: userId },
        'MAX bot state change for an unknown conversation skipped',
      );
      return;
    }
    await chatwoot.createPrivateNote(conversation.id, note, {}, signal);
    logger.info(
      { conversationId: conversation.id, maxUserId: userId },
      'relayed MAX bot state -> Chatwoot',
    );
  }

  /**
   * D6: dedup claim → the user's queue (abandoned if still queued at the deadline) → commit, or
   * release and rethrow so MAX retries.
   */
  async function runEvent(
    key: string,
    userId: string,
    orderKey: number,
    signal: AbortSignal,
    work: () => Promise<void>,
  ): Promise<void> {
    // Claim outside the queue, so a redelivery is answered at once.
    const claim = await dedup.claim(key);
    if (claim === 'done') {
      logger.debug({ maxUserId: userId }, 'duplicate MAX message ignored');
      return;
    }
    if (claim === 'pending') {
      logger.info({ maxUserId: userId }, 'MAX message is still being delivered; retry later');
      throw new DeliveryPendingError('first delivery still in flight');
    }
    try {
      let started = false;
      const enter = () =>
        queue.run(userId, () => {
          started = true;
          return work();
        });
      const run =
        reorderWindowMs > 0
          ? new Promise<void>((resolve, reject) =>
              afterWindow(userId, orderKey, () => void enter().then(resolve, reject)),
            )
          : enter();
      run.catch(() => undefined); // may lose the race below; its outcome is then irrelevant
      // Still waiting or queued at the deadline → give up now (work will not start). Once started,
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
      logger.error({ maxUserId: userId, err: errorMessage(err) }, 'MAX -> Chatwoot failed');
      throw err;
    }
    // The message is in Chatwoot: a failed commit may cost a later duplicate, never a loss.
    await dedup
      .commit(key)
      .catch((commitErr: unknown) =>
        logger.warn({ err: errorMessage(commitErr) }, 'failed to commit dedup key'),
      );
  }

  /** D6.4: the whole event, queue wait included, within {@link EVENT_DEADLINE_MS}. */
  async function withDeadline(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DeadlineExceededError('event deadline exceeded')),
      EVENT_DEADLINE_MS,
    );
    try {
      await run(deadline.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async handle(event) {
      switch (event.kind) {
        case 'message': {
          const m = event.message;
          return withDeadline((signal) =>
            runEvent(`in:${m.mid}`, m.userId, m.timestamp, signal, () => {
              if (m.chatId) chatIds.set(m.userId, m.chatId);
              return deliver(m, signal);
            }),
          );
        }
        case 'edit': {
          const m = event.message;
          return withDeadline((signal) =>
            runEvent(`edit:${m.mid}:${event.editedAt}`, m.userId, event.editedAt, signal, () => {
              if (m.chatId) chatIds.set(m.userId, m.chatId);
              return deliverEdit(m, event.editedAt, signal);
            }),
          );
        }
        case 'delete':
          return withDeadline((signal) =>
            runEvent(`del:${event.mid}`, event.userId, event.timestamp, signal, () =>
              deliverDelete(event.mid, event.userId, event.chatId, signal),
            ),
          );
        case 'bot_stopped':
          return withDeadline((signal) =>
            runEvent(
              `stop:${event.userId}:${event.timestamp}`,
              event.userId,
              event.timestamp,
              signal,
              () => deliverBotNote(event.userId, BOT_STOPPED_NOTE, signal),
            ),
          );
        case 'bot_started':
          return withDeadline((signal) =>
            runEvent(
              `start:${event.userId}:${event.timestamp}`,
              event.userId,
              event.timestamp,
              signal,
              () => deliverBotNote(event.userId, BOT_STARTED_NOTE, signal),
            ),
          );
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
