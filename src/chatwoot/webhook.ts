import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { AttachmentKind, NormalizedAttachment, OutboundEvent } from '../types.js';
import { filenameFromUrl } from '../util/download.js';

/** D11: a webhook whose timestamp is further than this from now (either way) is rejected. */
export const WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * Verify a Chatwoot webhook HMAC signature.
 *
 * Chatwoot account and API inbox webhooks sign deliveries when their webhook
 * secret is present. The signature is `sha256=<hex>` where `<hex>` is
 * HMAC-SHA256(`{timestamp}.{raw_body}`, secret), sent in the
 * `X-Chatwoot-Signature` header alongside `X-Chatwoot-Timestamp`.
 *
 * Automation/macro webhook actions in Chatwoot 4.15.1 call the same delivery
 * job without a secret, so they are unsigned. The gateway secret is mandatory, so unsigned payloads are rejected.
 */
export function verifySignature(
  rawBody: string | Buffer,
  timestamp: string | undefined,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!timestamp || !signatureHeader?.startsWith('sha256=')) return false;
  const provided = signatureHeader.slice('sha256='.length);
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * `X-Chatwoot-Timestamp` is Unix **seconds**: the 10-digit value in
 * test/fixtures/chatwoot-4.18-trigger.json. A millisecond value lands far in the future and is
 * rejected. Not yet confirmed on 4.20.3 (VERIFIED.md, «схема подписи»).
 */
export function isFreshTimestamp(timestamp: string | undefined, nowMs = Date.now()): boolean {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) return false;
  return Math.abs(nowMs - Number(timestamp) * 1000) <= WEBHOOK_MAX_SKEW_MS;
}

const idSchema = z.number().int().positive();
const inboxRef = z.object({ id: z.number().nullish() }).nullish();

/** Only the fields the gateway reads; unknown fields are ignored. */
const messageCreatedSchema = z.object({
  id: z.unknown().optional(),
  message_type: z.string().nullish(),
  content_type: z.string().nullish(),
  content: z.string().nullish(),
  private: z.boolean().nullish(),
  attachments: z
    .array(z.object({ file_type: z.string().nullish(), data_url: z.string().nullish() }))
    .nullish(),
  inbox_id: z.number().nullish(),
  inbox: inboxRef,
  conversation: z
    .object({
      id: z.unknown().optional(),
      inbox_id: z.number().nullish(),
      inbox: inboxRef,
      contact_inbox: z.object({ source_id: z.unknown().optional() }).nullish(),
    })
    .nullish(),
});

/** Message types relayed to MAX: agent replies and Chatwoot auto-replies/greetings. */
const RELAYED_MESSAGE_TYPES = new Set(['outgoing', 'template']);

/** Turn a verified Chatwoot webhook body into an {@link OutboundEvent}. Never throws. */
export function normalizeChatwootEvent(body: unknown, inboxId: number): OutboundEvent {
  const raw = typeof body === 'object' && body !== null ? (body as { event?: unknown }) : {};
  const event = typeof raw.event === 'string' ? raw.event.slice(0, 64) : '(none)';
  switch (event) {
    case 'message_created':
      return normalizeMessageCreated(body, inboxId);
    case 'message_updated':
      return normalizeMessageUpdated(body, inboxId);
    case 'conversation_typing_on':
      return normalizeTypingOn(body, inboxId);
    default:
      return { kind: 'ignored', event, reason: 'event type not handled' };
  }
}

function normalizeMessageCreated(body: unknown, inboxId: number): OutboundEvent {
  const event = 'message_created';
  const parsed = messageCreatedSchema.safeParse(body);
  if (!parsed.success) return { kind: 'unprocessable', event, reason: 'malformed payload' };
  const p = parsed.data;
  if (p.private === true) return { kind: 'ignored', event, reason: 'private note' };
  if (extractInboxId(p) !== inboxId) return { kind: 'ignored', event, reason: 'other inbox' };
  if (!p.message_type || !RELAYED_MESSAGE_TYPES.has(p.message_type)) {
    return {
      kind: 'ignored',
      event,
      reason: `message_type ${p.message_type?.slice(0, 32) ?? '(none)'}`,
    };
  }
  if (p.content_type && p.content_type !== 'text') {
    return { kind: 'ignored', event, reason: `content_type ${p.content_type.slice(0, 32)}` };
  }
  const messageId = idSchema.safeParse(p.id);
  const conversationId = idSchema.safeParse(p.conversation?.id);
  if (!messageId.success || !conversationId.success) {
    return { kind: 'unprocessable', event, reason: 'missing message or conversation id' };
  }
  const userId = extractPeerId(p);
  if (!userId) return { kind: 'unprocessable', event, reason: 'no valid MAX recipient' };
  const text = p.content?.trim() ? p.content : '';
  // The original name is the last path segment of `data_url` (ActiveStorage `…/<name>`).
  const attachments = (p.attachments ?? []).map((a): NormalizedAttachment => ({
    kind: attachmentKind(a.file_type),
    url: a.data_url ?? undefined,
    filename: a.data_url ? filenameFromUrl(a.data_url) : undefined,
  }));
  if (!text && attachments.length === 0) return { kind: 'ignored', event, reason: 'empty message' };
  return {
    kind: 'message',
    message: {
      messageId: messageId.data,
      conversationId: conversationId.data,
      userId,
      text,
      attachments,
    },
  };
}

/**
 * D7 [проверить]: an agent deleted their message. Chatwoot sets `content_attributes.deleted`
 * (top level of the message payload); the object may also arrive JSON-encoded. Everything
 * else (status changes, including our own `failed`, other attribute edits) is ignored.
 */
function normalizeMessageUpdated(body: unknown, inboxId: number): OutboundEvent {
  const event = 'message_updated';
  const attrs = (body as { content_attributes?: unknown }).content_attributes;
  if (!isDeleted(attrs)) return { kind: 'ignored', event, reason: 'not a delete' };
  // A delete we cannot read is worth a warning: the live payload shape is unverified.
  const parsed = messageCreatedSchema.safeParse(body);
  if (!parsed.success) return { kind: 'unprocessable', event, reason: 'malformed payload' };
  const p = parsed.data;
  if (p.private === true) return { kind: 'ignored', event, reason: 'private note' };
  if (extractInboxId(p) !== inboxId) return { kind: 'ignored', event, reason: 'other inbox' };
  if (!p.message_type || !RELAYED_MESSAGE_TYPES.has(p.message_type)) {
    return {
      kind: 'ignored',
      event,
      reason: `message_type ${p.message_type?.slice(0, 32) ?? '(none)'}`,
    };
  }
  const messageId = idSchema.safeParse(p.id);
  const conversationId = idSchema.safeParse(p.conversation?.id);
  if (!messageId.success || !conversationId.success) {
    return { kind: 'unprocessable', event, reason: 'missing message or conversation id' };
  }
  const userId = extractPeerId(p);
  if (!userId) return { kind: 'unprocessable', event, reason: 'no valid MAX recipient' };
  return {
    kind: 'delete',
    delete: { messageId: messageId.data, conversationId: conversationId.data, userId },
  };
}

function isDeleted(attrs: unknown): boolean {
  if (typeof attrs === 'string') {
    try {
      attrs = JSON.parse(attrs) as unknown;
    } catch {
      return false;
    }
  }
  return (
    typeof attrs === 'object' && attrs !== null && (attrs as { deleted?: unknown }).deleted === true
  );
}

/**
 * Tolerant reading of the typing payload (live shape unverified, D10): the conversation carries
 * `contact_inbox.source_id`; the contact may sit in `conversation.meta.sender` or in `contact`.
 * Anything unusable is ignored, never a warning: typing is decoration.
 */
const typingSchema = z.object({
  is_private: z.unknown().optional(),
  inbox_id: z.number().nullish(),
  inbox: inboxRef,
  contact: z.object({ additional_attributes: z.unknown().optional() }).nullish(),
  conversation: z
    .object({
      inbox_id: z.number().nullish(),
      inbox: inboxRef,
      contact_inbox: z.object({ source_id: z.unknown().optional() }).nullish(),
      meta: z
        .object({ sender: z.object({ additional_attributes: z.unknown().optional() }).nullish() })
        .nullish(),
    })
    .nullish(),
});

function normalizeTypingOn(body: unknown, inboxId: number): OutboundEvent {
  const event = 'conversation_typing_on';
  const parsed = typingSchema.safeParse(body);
  if (!parsed.success) return { kind: 'ignored', event, reason: 'malformed payload' };
  const p = parsed.data;
  if (p.is_private === true) return { kind: 'ignored', event, reason: 'private note typing' };
  if (extractInboxId(p) !== inboxId) return { kind: 'ignored', event, reason: 'other inbox' };
  const userId = extractPeerId(p);
  if (!userId) return { kind: 'ignored', event, reason: 'no valid MAX recipient' };
  const chatIdHint = [
    p.conversation?.meta?.sender?.additional_attributes,
    p.contact?.additional_attributes,
  ]
    .map(chatIdOf)
    .find((id) => id !== undefined);
  return { kind: 'typing', typing: { userId, ...(chatIdHint ? { chatIdHint } : {}) } };
}

/** `max_chat_id` of a contact's `additional_attributes`: a string of digits only. */
function chatIdOf(attrs: unknown): string | undefined {
  const id = (attrs as { max_chat_id?: unknown } | null | undefined)?.max_chat_id;
  return typeof id === 'string' && /^\d{1,20}$/.test(id) ? id : undefined;
}

function extractInboxId(p: {
  inbox_id?: number | null;
  inbox?: { id?: number | null } | null;
  conversation?: { inbox_id?: number | null; inbox?: { id?: number | null } | null } | null;
}): number | undefined {
  return (
    p.inbox?.id ?? p.inbox_id ?? p.conversation?.inbox_id ?? p.conversation?.inbox?.id ?? undefined
  );
}

/**
 * The MAX recipient (`user_id`, int64 kept as a string): only `conversation.contact_inbox.source_id`,
 * and only when it is all digits. Other ids (e.g. `identifier = "max:<id>"`) are never used.
 */
export function extractPeerId(payload: {
  conversation?: { contact_inbox?: { source_id?: unknown } | null } | null;
}): string | undefined {
  const sourceId = payload.conversation?.contact_inbox?.source_id;
  return typeof sourceId === 'string' && /^\d{1,20}$/.test(sourceId) ? sourceId : undefined;
}

function attachmentKind(fileType: string | null | undefined): AttachmentKind {
  return fileType === 'image' || fileType === 'video' || fileType === 'audio' ? fileType : 'file';
}
