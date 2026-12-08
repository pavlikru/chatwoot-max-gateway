/**
 * Chatwoot Application API and webhook payload shapes.
 *
 * These are intentionally partial — only the fields the gateway relies on are
 * typed. See https://developers.chatwoot.com/api-reference for the full schemas.
 */

export interface ChatwootContactInbox {
  source_id: string;
  inbox?: { id: number };
}

export interface ChatwootContact {
  id: number;
  name?: string;
  identifier?: string | null;
  contact_inboxes?: ChatwootContactInbox[];
  /** Ours: `max_chat_id` (D5). */
  additional_attributes?: Record<string, unknown> | null;
}

export interface ChatwootConversation {
  id: number;
  /** open | resolved | pending | snoozed */
  status?: string;
  inbox_id?: number;
  muted?: boolean;
  /** Unix seconds. */
  last_activity_at?: number;
  created_at?: number;
}

export interface ChatwootMessage {
  id: number;
  content?: string;
  message_type?: number | string;
  /** For our incoming messages: the MAX `mid` (VERIFIED.md, «source_id»). */
  source_id?: string | null;
}

/** Attachment as it appears in an outbound `message_created` webhook payload. */
export interface ChatwootWebhookAttachment {
  id?: number;
  file_type?: string;
  data_url?: string;
  thumb_url?: string;
  extension?: string | null;
}

/**
 * The `message_created` webhook payload (flattened "message" event shape that
 * Chatwoot delivers to inbox/account webhooks).
 */
export interface ChatwootWebhookPayload {
  event?: string;
  /** Message id. */
  id?: number;
  /** "incoming" | "outgoing" | "template" | "activity" */
  message_type?: string;
  /** "text" | "input_csat" | "input_select" | … */
  content_type?: string | null;
  content?: string | null;
  private?: boolean;
  attachments?: ChatwootWebhookAttachment[];
  sender?: { type?: string; name?: string };
  inbox_id?: number;
  inbox?: { id?: number; name?: string };
  conversation?: {
    id?: number;
    inbox_id?: number;
    inbox?: { id?: number; name?: string };
    contact_inbox?: { source_id?: string };
  };
}
