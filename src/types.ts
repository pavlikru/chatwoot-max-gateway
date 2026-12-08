/**
 * Internal, transport-agnostic types shared across the gateway.
 *
 * MAX-specific and Chatwoot-specific payload shapes live in their respective
 * modules (`src/max/*`, `src/chatwoot/types.ts`). Everything in `core/` should
 * speak in terms of the normalized types defined here.
 */

/** Kind of a normalized attachment, mapped from both MAX and Chatwoot. */
export type AttachmentKind = 'image' | 'file' | 'audio' | 'video' | 'sticker' | 'link' | 'location';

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

/** A message coming from MAX, normalized for the inbound pipeline. */
export interface IncomingMessage {
  /** MAX user id (int64, kept as a string). Used as the Chatwoot contact `source_id`. */
  userId: string;
  /** MAX peer (chat) id as a string. Equals `userId` for direct dialogs. */
  peerId: string;
  /** Plain text content (may be empty when only attachments are present). */
  text: string;
  attachments: NormalizedAttachment[];
  /** MAX message id, used for deduplication. */
  messageId: string;
}

/** A MAX user profile used to enrich the Chatwoot contact. */
export interface UserProfile {
  id: string;
  name: string;
  avatarUrl?: string;
}

/** A binary payload ready to be uploaded somewhere. */
export interface DownloadedFile {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}
