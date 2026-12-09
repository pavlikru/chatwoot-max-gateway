/**
 * Internal, transport-agnostic types shared across the gateway.
 *
 * MAX-specific and Chatwoot-specific payload shapes live in their respective
 * modules (`src/max/*`, `src/chatwoot/types.ts`). Everything in `core/` should
 * speak in terms of the normalized types defined here.
 */

/** Kind of a normalized attachment, mapped from both MAX and Chatwoot. */
export type AttachmentKind =
  'image' | 'file' | 'audio' | 'video' | 'sticker' | 'link' | 'location' | 'contact' | 'unknown';

/**
 * A normalized attachment.
 *
 * - MAX → Chatwoot: downloadable kinds (`image`, `video`, `audio`, `file`, `sticker`) carry the
 *   signed MAX `url`; text-only kinds (`contact`, `location`, `link`, `unknown`) carry `text`.
 * - Chatwoot → MAX: `url` is the Chatwoot `data_url`; the kind is the MAX upload type.
 */
export interface NormalizedAttachment {
  kind: AttachmentKind;
  url?: string;
  /** Original file name, when the source states one (MAX `file.filename`). */
  filename?: string;
  /** Declared size in bytes, when the source states one. */
  size?: number;
  /** The line shown instead of a file (text-only kinds). */
  text?: string;
  /** `unknown` only: a known MAX type whose payload failed validation (worth a warning). */
  malformed?: boolean;
}

/** A message a MAX user sent to the bot in a dialog, normalized for the inbound pipeline. */
export interface IncomingMessage {
  /** MAX message id: dedup key and Chatwoot `message.source_id`. */
  mid: string;
  /** MAX user id (int64 as a string). Chatwoot `contact_inbox.source_id`. */
  userId: string;
  /** MAX dialog `chat_id` (int64 as a string), needed for chat actions such as typing. */
  chatId?: string;
  /** Text including the forward prefix; may be empty when only attachments are present. */
  text: string;
  /** Body and forwarded attachments together. */
  attachments: NormalizedAttachment[];
  firstName?: string;
  lastName?: string;
  name?: string;
  username?: string;
  /** Milliseconds. */
  timestamp: number;
}

/** Result of normalizing one MAX update. */
export type InboundEvent =
  | { kind: 'message'; message: IncomingMessage }
  /**
   * D7: the user edited a message. `message.text` is the new text (attachments are not
   * re-relayed, so `attachments` is empty); `editedAt` is the update `timestamp` (ms).
   */
  | { kind: 'edit'; message: IncomingMessage; editedAt: number }
  /** D7: the user deleted the message `mid` (`message_removed`); `timestamp` is the update's (ms). */
  | { kind: 'delete'; mid: string; userId: string; chatId: string; timestamp: number }
  /** D10: the user stopped or (re)started the bot; the agent gets a private note. */
  | { kind: 'bot_started' | 'bot_stopped'; userId: string; timestamp: number }
  /** Nothing to do (other chat types, bots, recognized-but-later update types). Debug log, ACK. */
  | { kind: 'ignored'; updateType: string; reason: string }
  /** Cannot be processed and a retry will not help (e.g. `message_created` without `message`). Warn log, ACK. */
  | { kind: 'unprocessable'; updateType: string; reason: string };

/** An agent reply from Chatwoot to relay to a MAX user (Chatwoot → MAX). */
export interface OutgoingMessage {
  /** Chatwoot message id: dedup key and the target of the `failed` status. */
  messageId: number;
  /** Chatwoot conversation id as used in API paths. */
  conversationId: number;
  /** MAX user id (int64 as a string, digits only) from `contact_inbox.source_id`. */
  userId: string;
  /** Message text; empty when the message carries only attachments. */
  text: string;
  /** `url` is the Chatwoot `data_url`; kind is `image`, `video`, `audio` or `file`. */
  attachments: NormalizedAttachment[];
}

/** D7: an agent deleted their message in Chatwoot; delete its MAX copies. */
export interface OutgoingDelete {
  /** Chatwoot message id: key of the stored MAX mids and of the dedup record. */
  messageId: number;
  conversationId: number;
  /** MAX user id (digits only) from `contact_inbox.source_id`: the per-recipient queue key. */
  userId: string;
}

/** D10: the customer's agent-side «typing» (`conversation_typing_on`) to show in MAX. */
export interface OutgoingTyping {
  /** MAX user id (digits only) from `contact_inbox.source_id`: the throttle key. */
  userId: string;
  /** `max_chat_id` of the contact when the payload carries it (unverified live). */
  chatIdHint?: string;
}

/** Result of normalizing one Chatwoot webhook event. */
export type OutboundEvent =
  | { kind: 'message'; message: OutgoingMessage }
  | { kind: 'delete'; delete: OutgoingDelete }
  /** D10: the agent is typing (best-effort, never queued). */
  | { kind: 'typing'; typing: OutgoingTyping }
  /** Not ours to relay (other events, private notes, incoming, other inbox, forms). Debug log. */
  | { kind: 'ignored'; event: string; reason: string }
  /** Should be relayed but cannot be (no valid recipient, malformed). Warn log, nothing sent. */
  | { kind: 'unprocessable'; event: string; reason: string };

/** A binary payload ready to be uploaded somewhere. */
export interface DownloadedFile {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

/** Why a file could not be downloaded (carried as `failure` on the thrown error). */
export type DownloadFailure =
  /** Over `ATTACHMENT_LIMIT_MB`, declared or while reading. */
  | 'too_large'
  /** The per-file timeout fired. */
  | 'timeout'
  /** HTTP 404: the file is not (yet) there. */
  | 'not_found'
  /** The URL is not on the allowed origin. */
  | 'forbidden'
  /** Any other HTTP or network error. */
  | 'error';
