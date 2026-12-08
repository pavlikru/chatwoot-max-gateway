import { pino } from 'pino';
import { ChatwootApiError, type ChatwootApi } from '../../src/chatwoot/client.js';
import type { ChatwootContact, ChatwootConversation } from '../../src/chatwoot/types.js';

export const silentLogger = pino({ level: 'silent' });

interface StoredMessage {
  conversationId: number;
  content: string;
  sourceId?: string;
}

/** In-memory Chatwoot with Chatwoot's relevant quirks: fuzzy search, 422 on a taken identifier. */
export class FakeChatwoot implements ChatwootApi {
  contacts: ChatwootContact[] = [];
  conversations: Array<ChatwootConversation & { contact_id: number }> = [];
  messages: StoredMessage[] = [];
  calls: string[] = [];
  /** Methods that fail once (or `times` times) with the given status. */
  failures = new Map<string, { status: number; times: number }>();
  /** Methods that hang until the caller's signal aborts (once each). */
  hangs = new Set<string>();
  /** Calls that were aborted by the caller's signal. */
  aborted: string[] = [];
  /** Status Chatwoot leaves after an incoming message on a resolved conversation. */
  reopensOnIncoming = true;
  private nextId = 100;

  constructor(readonly inboxId = 7) {}

  private async step(name: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.calls.push(name);
    if (this.hangs.delete(name)) {
      await new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => {
          this.aborted.push(name);
          reject(signal.reason);
        });
      });
    }
    await new Promise((r) => setTimeout(r, 1)); // let concurrent callers interleave
    const f = this.failures.get(name);
    if (f && f.times > 0) {
      f.times--;
      throw new ChatwootApiError(`Chatwoot ${name} failed: ${f.status}`, f.status);
    }
  }

  async searchContacts(query: string, signal?: AbortSignal) {
    await this.step('searchContacts', signal);
    return this.contacts.filter((c) => c.identifier?.includes(query) || c.name?.includes(query));
  }

  async createContact(
    p: { sourceId: string; identifier: string; name: string },
    signal?: AbortSignal,
  ) {
    await this.step('createContact', signal);
    if (this.contacts.some((c) => c.identifier === p.identifier)) {
      throw new ChatwootApiError('Chatwoot POST /contacts failed: 422', 422);
    }
    const contact: ChatwootContact = {
      id: this.nextId++,
      name: p.name,
      identifier: p.identifier,
      contact_inboxes: [{ source_id: p.sourceId, inbox: { id: this.inboxId } }],
    };
    this.contacts.push(contact);
    return contact;
  }

  async createContactInbox(contactId: number, sourceId: string, signal?: AbortSignal) {
    await this.step('createContactInbox', signal);
    const c = this.contacts.find((x) => x.id === contactId);
    if (!c) throw new ChatwootApiError('not found', 404);
    c.contact_inboxes = [
      ...(c.contact_inboxes ?? []),
      { source_id: sourceId, inbox: { id: this.inboxId } },
    ];
  }

  async listContactConversations(contactId: number, signal?: AbortSignal) {
    await this.step('listContactConversations', signal);
    return this.conversations.filter((c) => c.contact_id === contactId).map((c) => ({ ...c }));
  }

  async createConversation(p: { sourceId: string; contactId: number }, signal?: AbortSignal) {
    await this.step('createConversation', signal);
    const conv = {
      id: this.nextId++,
      inbox_id: this.inboxId,
      status: 'open',
      contact_id: p.contactId,
      last_activity_at: 0,
    };
    this.conversations.push(conv);
    return { ...conv };
  }

  async getConversation(id: number, signal?: AbortSignal) {
    await this.step('getConversation', signal);
    const c = this.conversations.find((x) => x.id === id);
    if (!c) throw new ChatwootApiError('not found', 404);
    return { ...c };
  }

  async setConversationStatus(id: number, status: 'open', signal?: AbortSignal) {
    await this.step('setConversationStatus', signal);
    const c = this.conversations.find((x) => x.id === id);
    if (c) c.status = status;
  }

  async createTextMessage(
    conversationId: number,
    content: string,
    opts: { sourceId?: string } = {},
    signal?: AbortSignal,
  ) {
    await this.step('createTextMessage', signal);
    this.messages.push({ conversationId, content, sourceId: opts.sourceId });
    const c = this.conversations.find((x) => x.id === conversationId);
    if (c && c.status === 'resolved' && this.reopensOnIncoming) c.status = 'open';
    return { id: this.nextId++ };
  }

  /** `failed` marks: conversation, message id, reason. */
  failedMarks: Array<{ conversationId: number; messageId: number; reason: string }> = [];
  notes: Array<{ conversationId: number; content: string }> = [];

  async markMessageFailed(conversationId: number, messageId: number, reason: string) {
    await this.step('markMessageFailed');
    this.failedMarks.push({ conversationId, messageId, reason });
  }

  async createPrivateNote(conversationId: number, content: string) {
    await this.step('createPrivateNote');
    this.notes.push({ conversationId, content });
  }
}
