import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { DownloadedFile } from '../types.js';
import { DownloadError, mimeOf, readCapped } from '../util/download.js';
import type { ChatwootContact, ChatwootConversation, ChatwootMessage } from './types.js';

/** Chatwoot answered with a non-2xx status. The body is not kept: it may echo personal data. */
export class ChatwootApiError extends Error {
  override readonly name = 'ChatwootApiError';
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The Chatwoot calls the inbound pipeline needs (core depends on this, not on the class). */
export interface ChatwootApi {
  searchContacts(query: string, signal?: AbortSignal): Promise<ChatwootContact[]>;
  createContact(
    params: {
      sourceId: string;
      identifier: string;
      name: string;
      additionalAttributes?: Record<string, string | undefined>;
      /** D10: Chatwoot downloads it itself. */
      avatarUrl?: string;
    },
    signal?: AbortSignal,
  ): Promise<ChatwootContact>;
  createContactInbox(contactId: number, sourceId: string, signal?: AbortSignal): Promise<void>;
  listContactConversations(
    contactId: number,
    signal?: AbortSignal,
  ): Promise<ChatwootConversation[]>;
  createConversation(
    params: { sourceId: string; contactId: number },
    signal?: AbortSignal,
  ): Promise<ChatwootConversation>;
  getConversation(conversationId: number, signal?: AbortSignal): Promise<ChatwootConversation>;
  setConversationStatus(
    conversationId: number,
    status: 'open',
    signal?: AbortSignal,
  ): Promise<void>;
  /** Incoming text message; `inReplyTo` sets `content_attributes.in_reply_to` (D7). */
  createTextMessage(
    conversationId: number,
    content: string,
    opts?: { sourceId?: string; inReplyTo?: number },
    signal?: AbortSignal,
  ): Promise<ChatwootMessage>;
  /**
   * One page (20) of a conversation's messages, ascending: the newest page, or the page just
   * older than message `before` (VERIFIED.md, «Список сообщений»).
   */
  listMessages(
    conversationId: number,
    opts?: { before?: number },
    signal?: AbortSignal,
  ): Promise<ChatwootMessage[]>;
  /** Incoming message with files (multipart); `sourceId` is the MAX `mid`. */
  createMessageWithAttachments(
    conversationId: number,
    content: string,
    files: DownloadedFile[],
    opts: { sourceId: string; timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<ChatwootMessage>;
  /**
   * Fetch an attachment by its `data_url` (D8): only on the `CHATWOOT_URL` origin, redirects
   * followed, no auth header. Fails with a {@link DownloadError} whose message has no URL.
   */
  downloadAttachment(
    url: string,
    opts: { maxBytes: number; timeoutMs: number; signal?: AbortSignal },
  ): Promise<DownloadedFile>;
  /** Mark an outgoing message as not delivered; the agent sees `reason` (D6). */
  markMessageFailed(conversationId: number, messageId: number, reason: string): Promise<void>;
  /** Private note (agents only); comes back through the webhook with `private: true`. */
  createPrivateNote(
    conversationId: number,
    content: string,
    opts?: { inReplyTo?: number },
    signal?: AbortSignal,
  ): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Thin client over the Chatwoot Application API.
 *
 * Base URL: `${CHATWOOT_URL}/api/v1/accounts/${ACCOUNT_ID}`.
 * Auth: `api-access-token` header. Hyphens, not underscores: nginx/Angie drop headers with
 * underscores by default, and Rails maps both spellings to the same header.
 */
export class ChatwootClient implements ChatwootApi {
  private readonly base: string;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    this.base = `${config.chatwootUrl}/api/v1/accounts/${config.chatwootAccountId}`;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    expectJson = true,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const label = `Chatwoot ${init.method ?? 'GET'} ${path.split('?')[0]}`;
    // Per-request timeout, plus the caller's deadline (D6.4) when given.
    const timeout = AbortSignal.timeout(timeoutMs);
    const caller = init.signal ?? undefined;
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        ...init,
        signal: caller ? AbortSignal.any([caller, timeout]) : timeout,
        headers: {
          'api-access-token': this.config.chatwootToken,
          ...(init.headers ?? {}),
        },
      });
    } catch (err) {
      const reason = caller?.aborted ? 'deadline' : timeout.aborted ? 'timeout' : 'network error';
      throw new Error(`${label} failed: ${reason}`, {
        cause: err,
      });
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ChatwootApiError(`${label} failed: ${res.status}`, res.status);
    }
    return (expectJson ? await res.json() : undefined) as T;
  }

  private json(method: string, body: unknown, signal?: AbortSignal): RequestInit {
    return {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    };
  }

  /** Search contacts by free-text query (substring match on name/identifier/email/phone, paginated). */
  async searchContacts(query: string, signal?: AbortSignal): Promise<ChatwootContact[]> {
    const res = await this.request<{ payload?: ChatwootContact[] }>(
      `/contacts/search?q=${encodeURIComponent(query)}`,
      { signal },
    );
    return res.payload ?? [];
  }

  /** Create a contact together with its contact_inbox in our inbox. */
  async createContact(
    params: {
      sourceId: string;
      identifier: string;
      name: string;
      additionalAttributes?: Record<string, string | undefined>;
      avatarUrl?: string;
    },
    signal?: AbortSignal,
  ): Promise<ChatwootContact> {
    const res = await this.request<{ payload?: { contact?: ChatwootContact } }>(
      '/contacts',
      this.json(
        'POST',
        {
          inbox_id: this.config.chatwootInboxId,
          source_id: params.sourceId,
          identifier: params.identifier,
          name: params.name,
          additional_attributes: params.additionalAttributes,
          avatar_url: params.avatarUrl,
        },
        signal,
      ),
    );
    const contact = res.payload?.contact;
    if (!contact) throw new Error('Chatwoot createContact returned no contact');
    return contact;
  }

  /** Bind an existing contact to our inbox (`POST /contacts/{id}/contact_inboxes`). */
  async createContactInbox(contactId: number, sourceId: string, signal?: AbortSignal) {
    await this.request(
      `/contacts/${contactId}/contact_inboxes`,
      this.json('POST', { inbox_id: this.config.chatwootInboxId, source_id: sourceId }, signal),
    );
  }

  /** A contact's conversations in all inboxes; Chatwoot orders them by last activity. */
  async listContactConversations(
    contactId: number,
    signal?: AbortSignal,
  ): Promise<ChatwootConversation[]> {
    const res = await this.request<{ payload?: ChatwootConversation[] } | ChatwootConversation[]>(
      `/contacts/${contactId}/conversations`,
      { signal },
    );
    return Array.isArray(res) ? res : (res.payload ?? []);
  }

  async createConversation(
    params: { sourceId: string; contactId: number },
    signal?: AbortSignal,
  ): Promise<ChatwootConversation> {
    return this.request<ChatwootConversation>(
      '/conversations',
      this.json(
        'POST',
        {
          inbox_id: this.config.chatwootInboxId,
          source_id: params.sourceId,
          contact_id: params.contactId,
        },
        signal,
      ),
    );
  }

  async getConversation(conversationId: number, signal?: AbortSignal) {
    return this.request<ChatwootConversation>(`/conversations/${conversationId}`, { signal });
  }

  async setConversationStatus(conversationId: number, status: 'open', signal?: AbortSignal) {
    await this.request(
      `/conversations/${conversationId}/toggle_status`,
      this.json('POST', { status }, signal),
    );
  }

  /** Create an incoming text message; `sourceId` is the MAX `mid`. */
  async createTextMessage(
    conversationId: number,
    content: string,
    opts: { sourceId?: string; inReplyTo?: number } = {},
    signal?: AbortSignal,
  ): Promise<ChatwootMessage> {
    return this.request<ChatwootMessage>(
      `/conversations/${conversationId}/messages`,
      this.json(
        'POST',
        {
          content,
          message_type: 'incoming',
          source_id: opts.sourceId,
          content_attributes: replyTo(opts.inReplyTo),
        },
        signal,
      ),
    );
  }

  async listMessages(
    conversationId: number,
    opts: { before?: number } = {},
    signal?: AbortSignal,
  ): Promise<ChatwootMessage[]> {
    const query = opts.before === undefined ? '' : `?before=${opts.before}`;
    const res = await this.request<{ payload?: ChatwootMessage[] }>(
      `/conversations/${conversationId}/messages${query}`,
      { signal },
    );
    return res.payload ?? [];
  }

  async markMessageFailed(conversationId: number, messageId: number, reason: string) {
    await this.request(
      `/conversations/${conversationId}/messages/${messageId}`,
      this.json('PATCH', { status: 'failed', external_error: reason }),
    );
  }

  async createPrivateNote(
    conversationId: number,
    content: string,
    opts: { inReplyTo?: number } = {},
    signal?: AbortSignal,
  ) {
    await this.request(
      `/conversations/${conversationId}/messages`,
      this.json(
        'POST',
        {
          content,
          message_type: 'outgoing',
          private: true,
          content_attributes: replyTo(opts.inReplyTo),
        },
        signal,
      ),
    );
  }

  async createMessageWithAttachments(
    conversationId: number,
    content: string,
    files: DownloadedFile[],
    opts: { sourceId: string; timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<ChatwootMessage> {
    const form = new FormData();
    form.append('content', content);
    form.append('message_type', 'incoming');
    form.append('source_id', opts.sourceId);
    for (const file of files) {
      const blob = new Blob([new Uint8Array(file.bytes)], { type: file.mimeType });
      form.append('attachments[]', blob, file.filename);
    }
    return this.request<ChatwootMessage>(
      `/conversations/${conversationId}/messages`,
      { method: 'POST', body: form, signal },
      true,
      opts.timeoutMs,
    );
  }

  async downloadAttachment(
    url: string,
    opts: { maxBytes: number; timeoutMs: number; signal?: AbortSignal },
  ): Promise<DownloadedFile> {
    const label = 'Chatwoot file download';
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new DownloadError('forbidden', `${label}: invalid URL`);
    }
    if (target.origin !== new URL(this.config.chatwootUrl).origin) {
      throw new DownloadError('forbidden', `${label}: not on the Chatwoot origin`);
    }
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const controller = new AbortController();
    const signals = [timeout, controller.signal, ...(opts.signal ? [opts.signal] : [])];
    try {
      // No api-access-token: `data_url` is a signed link, and a custom header would follow the
      // redirect to the storage host.
      const res = await fetch(target, { redirect: 'follow', signal: AbortSignal.any(signals) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new DownloadError(
          res.status === 404 ? 'not_found' : 'error',
          `${label} failed: HTTP ${res.status}`,
        );
      }
      return {
        filename: 'file', // the caller names it from `data_url` (webhook normalization)
        mimeType: mimeOf(res.headers.get('content-type')),
        bytes: await readCapped(res, opts.maxBytes, () => controller.abort(), label),
      };
    } catch (err) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      if (err instanceof DownloadError) throw err;
      throw new DownloadError(timeout.aborted ? 'timeout' : 'error', `${label} failed`, {
        cause: err,
      });
    }
  }
}

/** VERIFIED.md: `content_attributes.in_reply_to` is kept for incoming messages and private notes. */
function replyTo(id: number | undefined): { in_reply_to: number } | undefined {
  return id === undefined ? undefined : { in_reply_to: id };
}
