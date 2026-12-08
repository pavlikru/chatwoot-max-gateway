import type { InboundEvent, NormalizedAttachment } from '../types.js';
import { updateSchema, type MaxAttachment, type MaxUpdate } from './types.js';

export const FORWARD_PREFIX = '↪ Пересланное сообщение';

/**
 * Raw MAX update (already int64-safe parsed) → normalized inbound event. Pure: the caller logs.
 * `botUserId` filters the bot's own messages when known; `sender.is_bot` is filtered always.
 */
export function normalizeUpdate(raw: unknown, botUserId?: string): InboundEvent {
  const parsed = updateSchema.safeParse(raw);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ');
    const type = (raw as { update_type?: unknown } | null)?.update_type;
    return {
      kind: 'unprocessable',
      updateType: typeof type === 'string' ? type : 'unknown',
      reason: `invalid update at ${paths}`,
    };
  }
  return normalize(parsed.data, botUserId);
}

function normalize(update: MaxUpdate, botUserId?: string): InboundEvent {
  const updateType = update.update_type === 'unknown' ? update.raw_update_type : update.update_type;
  const ignored = (reason: string): InboundEvent => ({ kind: 'ignored', updateType, reason });
  const unprocessable = (reason: string): InboundEvent => ({
    kind: 'unprocessable',
    updateType,
    reason,
  });

  if (update.update_type !== 'message_created') {
    // message_edited/removed → M6, bot_started/stopped → M7.
    return ignored('not handled yet');
  }
  const message = update.message;
  if (!message) return unprocessable('message_created without message');
  if (message.recipient.chat_type !== 'dialog')
    return ignored(`chat_type ${message.recipient.chat_type}`);
  const sender = message.sender;
  if (!sender) return unprocessable('message without sender');
  if (sender.is_bot || sender.user_id === botUserId) return ignored('sent by a bot');
  if (!message.body) return unprocessable('message without body');

  const parts: string[] = [];
  const attachments = toAttachments(message.body.attachments);
  const link = message.link;
  if (link?.type === 'forward') {
    const fwdText = link.message.text ?? '';
    const fwdAttachments = toAttachments(link.message.attachments);
    if (fwdText.trim() || fwdAttachments.length > 0) {
      parts.push(FORWARD_PREFIX);
      if (fwdText.trim()) parts.push(fwdText);
      attachments.push(...fwdAttachments);
    }
  }
  const bodyText = message.body.text ?? '';
  if (bodyText.trim()) parts.push(bodyText);

  const text = parts.join('\n');
  if (!text && attachments.length === 0) return ignored('empty message');

  return {
    kind: 'message',
    message: {
      mid: message.body.mid,
      userId: sender.user_id,
      chatId: message.recipient.chat_id ?? undefined,
      text,
      attachments,
      firstName: sender.first_name || undefined,
      lastName: sender.last_name || undefined,
      name: sender.name || undefined,
      username: sender.username || undefined,
      timestamp: message.timestamp,
    },
  };
}

/** M3 keeps only kind and title; M5 fills URLs for download. Keyboards are not content. */
function toAttachments(list: MaxAttachment[] | null | undefined): NormalizedAttachment[] {
  const out: NormalizedAttachment[] = [];
  for (const a of list ?? []) {
    switch (a.type) {
      case 'inline_keyboard':
        break;
      case 'share':
        out.push({ kind: 'link' });
        break;
      case 'unknown':
        out.push({ kind: 'unknown', title: a.raw_type });
        break;
      default:
        out.push({ kind: a.type });
    }
  }
  return out;
}
