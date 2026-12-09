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

  switch (update.update_type) {
    case 'message_created':
    case 'message_edited':
      break;
    case 'message_removed':
      // MAX may report the bot's own deletes; ours are also guarded by the `del:<mid>` key (D7).
      if (update.user_id === botUserId) return ignored('removed by the bot');
      return {
        kind: 'delete',
        mid: update.message_id,
        userId: update.user_id,
        chatId: update.chat_id,
        timestamp: update.timestamp,
      };
    case 'bot_started':
    case 'bot_stopped':
      if (update.user.user_id === botUserId || update.user.is_bot) return ignored('a bot');
      return { kind: update.update_type, userId: update.user.user_id, timestamp: update.timestamp };
    default:
      return ignored('not handled');
  }
  const message = update.message;
  if (!message) return unprocessable(`${updateType} without message`);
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
  const normalized = {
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
  };
  if (update.update_type === 'message_edited') {
    // D7: an edit is relayed even when the new text is empty; attachments are not re-relayed.
    return {
      kind: 'edit',
      message: { ...normalized, attachments: [] },
      editedAt: update.timestamp,
    };
  }
  if (!text && attachments.length === 0) return ignored('empty message');
  return { kind: 'message', message: normalized };
}

/** MAX attachment types with a schema; anything else arriving as `unknown` is a new type. */
const KNOWN_TYPES = new Set([
  'image',
  'video',
  'audio',
  'file',
  'sticker',
  'contact',
  'share',
  'location',
  'inline_keyboard',
]);

/** D8: files keep their URL for download; contact/location/share become text; keyboards drop. */
function toAttachments(list: MaxAttachment[] | null | undefined): NormalizedAttachment[] {
  const out: NormalizedAttachment[] = [];
  for (const a of list ?? []) {
    switch (a.type) {
      case 'inline_keyboard':
        break;
      case 'file':
        out.push({
          kind: 'file',
          url: a.payload.url,
          filename: a.filename,
          size: a.size,
        });
        break;
      case 'image':
      case 'video':
      case 'audio':
      case 'sticker':
        out.push({ kind: a.type, url: a.payload.url });
        break;
      case 'contact':
        out.push({ kind: 'contact', text: contactText(a.payload) });
        break;
      case 'location':
        out.push({
          kind: 'location',
          // VERIFIED.md: MAX sent 0,0 for a real location from the phone app; no map link to nowhere.
          text:
            a.latitude === 0 && a.longitude === 0
              ? 'Геопозиция (MAX не передал координаты)'
              : `Геопозиция: https://yandex.ru/maps/?pt=${a.longitude},${a.latitude}&z=16`,
        });
        break;
      case 'share': {
        const lines = [a.title?.trim(), a.payload?.url?.trim()].filter(Boolean);
        out.push({ kind: 'link', text: lines.length ? lines.join('\n') : '[вложение: share]' });
        break;
      }
      case 'unknown': {
        const type = a.raw_type ?? 'unknown';
        out.push({
          kind: 'unknown',
          text: `[вложение: ${type.slice(0, 32)}]`,
          ...(KNOWN_TYPES.has(type) ? { malformed: true } : {}),
        });
      }
    }
  }
  return out;
}

/**
 * «Контакт: <имя>, <телефон>» from whatever is present: `vcf_info` (FN, TEL lines, read
 * tolerantly, no vCard parser) and `max_info` (name).
 */
function contactText(p: {
  vcf_info?: string | null;
  max_info?: { first_name?: string; last_name?: string | null; name?: string | null } | null;
}): string {
  const vcf = (p.vcf_info ?? '').replace(/\r?\n[ \t]/g, ''); // unfold continuation lines
  const field = (name: string) =>
    vcf
      .split(/\r?\n/)
      .find((l) => l.toUpperCase().startsWith(name))
      ?.replace(/^[^:]*:/, '')
      .trim();
  const info = p.max_info;
  const name =
    field('FN') ||
    info?.name?.trim() ||
    [info?.first_name, info?.last_name].filter(Boolean).join(' ').trim();
  const phone = field('TEL');
  const parts = [name, phone].filter(Boolean);
  return parts.length ? `Контакт: ${parts.join(', ')}` : 'Контакт';
}
