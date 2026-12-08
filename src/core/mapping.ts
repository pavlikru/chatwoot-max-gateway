import type { ChatwootApi } from '../chatwoot/client.js';
import type { ChatwootContact, ChatwootConversation } from '../chatwoot/types.js';
import type { Logger } from '../logger.js';
import type { IncomingMessage } from '../types.js';

export type MappingApi = Pick<
  ChatwootApi,
  | 'searchContacts'
  | 'createContact'
  | 'createContactInbox'
  | 'listContactConversations'
  | 'createConversation'
>;

export const contactIdentifier = (userId: string): string => `max:${userId}`;

/** First + last name, then `name`, then username, then «MAX <user_id>». */
export function contactName(m: IncomingMessage): string {
  const full = [m.firstName, m.lastName].filter(Boolean).join(' ').trim();
  return full || m.name?.trim() || m.username?.trim() || `MAX ${m.userId}`;
}

/**
 * D5: the contact with identifier `max:<user_id>`, created if missing, and bound to our inbox.
 * Search is a substring match, so only an exact identifier counts.
 */
export async function resolveContact(
  api: MappingApi,
  inboxId: number,
  m: IncomingMessage,
  logger: Logger,
  signal?: AbortSignal,
): Promise<ChatwootContact> {
  const identifier = contactIdentifier(m.userId);
  // shortcut: only the first search page is checked; fine while no other identifier contains this one 15+ times.
  const find = async (): Promise<ChatwootContact | undefined> =>
    (await api.searchContacts(identifier, signal)).find((c) => c.identifier === identifier);

  let contact = await find();
  if (!contact) {
    try {
      const created = await api.createContact(
        {
          sourceId: m.userId,
          identifier,
          name: contactName(m),
          additionalAttributes: {
            max_user_id: m.userId,
            max_chat_id: m.chatId,
            max_username: m.username,
          },
        },
        signal,
      );
      logger.info({ contactId: created.id, maxUserId: m.userId }, 'created Chatwoot contact');
      return created; // created with inbox_id + source_id, so its contact_inbox exists
    } catch (err) {
      // 422: the identifier exists (concurrent create, or an earlier partial failure).
      if ((err as { status?: unknown }).status !== 422) throw err;
      contact = await find();
      if (!contact) throw err;
      logger.info({ contactId: contact.id }, 'contact appeared concurrently, reusing it');
    }
  }

  if (!contact.contact_inboxes?.some((ci) => ci.inbox?.id === inboxId)) {
    await api.createContactInbox(contact.id, m.userId, signal);
    logger.info({ contactId: contact.id }, 'bound existing contact to the MAX inbox');
  }
  return contact;
}

/** D5: one conversation per contact in our inbox — the most recent one in any status. */
export async function resolveConversation(
  api: MappingApi,
  inboxId: number,
  contactId: number,
  userId: string,
  logger: Logger,
  signal?: AbortSignal,
): Promise<ChatwootConversation> {
  const ours = (await api.listContactConversations(contactId, signal)).filter(
    (c) => c.inbox_id === inboxId,
  );
  const recency = (c: ChatwootConversation): number => c.last_activity_at ?? c.created_at ?? 0;
  const latest = ours.reduce<ChatwootConversation | undefined>(
    (best, c) =>
      !best || recency(c) > recency(best) || (recency(c) === recency(best) && c.id > best.id)
        ? c
        : best,
    undefined,
  );
  if (latest) return latest;

  const created = await api.createConversation({ sourceId: userId, contactId }, signal);
  logger.info({ conversationId: created.id, contactId }, 'created Chatwoot conversation');
  return created;
}
