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
 * - When flowing MAX -> Chatwoot, `url` is a remote MAX URL to download.
 * - When flowing Chatwoot -> MAX, `url` is the Chatwoot `data_url` to download.
 * - `text` carries a human-readable fallback for kinds that cannot be
 *   re-uploaded (e.g. `video`, `link`, `location`).
 */
export interface NormalizedAttachment {
  kind: AttachmentKind;
  url?: string;
  title?: string;
  mimeType?: string;
  text?: string;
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
  /** `url` is the Chatwoot `data_url`. shortcut: not uploaded until M5, only counted. */
  attachments: NormalizedAttachment[];
}

/** Result of normalizing one Chatwoot webhook event. M6/M7 add their own kinds here. */
export type OutboundEvent =
  | { kind: 'message'; message: OutgoingMessage }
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
