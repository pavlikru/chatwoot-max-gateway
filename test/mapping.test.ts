import { describe, expect, it } from 'vitest';
import { contactName, resolveContact, resolveConversation } from '../src/core/mapping.js';
import type { IncomingMessage } from '../src/types.js';
import { FakeChatwoot, silentLogger } from './helpers/fake-chatwoot.js';

const msg = (extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  mid: 'mid.1',
  userId: '1000001',
  chatId: '3000003',
  text: 'hi',
  attachments: [],
  firstName: 'Иван',
  lastName: 'Тестов',
  timestamp: 1,
  ...extra,
});

describe('contactName', () => {
  it.each([
    [{}, 'Иван Тестов'],
    [{ lastName: undefined }, 'Иван'],
    [{ firstName: undefined, lastName: undefined, name: 'Ivan T' }, 'Ivan T'],
    [{ firstName: undefined, lastName: undefined, username: 'ivan' }, 'ivan'],
    [{ firstName: undefined, lastName: undefined }, 'MAX 1000001'],
  ])('%o → %s', (extra, name) => {
    expect(contactName(msg(extra))).toBe(name);
  });
});

describe('resolveContact', () => {
  it('creates a contact with identifier, source_id and attributes', async () => {
    const cw = new FakeChatwoot();
    const spy: unknown[] = [];
    const orig = cw.createContact.bind(cw);
    cw.createContact = async (p) => {
      spy.push(p);
      return orig(p);
    };
    const c = await resolveContact(cw, 7, msg({ username: 'ivan' }), silentLogger);
    expect(c.identifier).toBe('max:1000001');
    expect(spy).toEqual([
      {
        sourceId: '1000001',
        identifier: 'max:1000001',
        name: 'Иван Тестов',
        additionalAttributes: {
          max_user_id: '1000001',
          max_chat_id: '3000003',
          max_username: 'ivan',
        },
      },
    ]);
  });

  it('does not take a fuzzy search hit for an exact match', async () => {
    const cw = new FakeChatwoot();
    cw.contacts.push({
      id: 1,
      identifier: 'max:10000012',
      contact_inboxes: [{ source_id: '10000012', inbox: { id: 7 } }],
    });
    const c = await resolveContact(cw, 7, msg(), silentLogger);
    expect(c.id).not.toBe(1);
    expect(c.identifier).toBe('max:1000001');
    expect(cw.contacts).toHaveLength(2);
  });

  it('reuses the existing contact without new calls', async () => {
    const cw = new FakeChatwoot();
    cw.contacts.push({
      id: 5,
      identifier: 'max:1000001',
      contact_inboxes: [{ source_id: '1000001', inbox: { id: 7 } }],
    });
    expect((await resolveContact(cw, 7, msg(), silentLogger)).id).toBe(5);
    expect(cw.calls).toEqual(['searchContacts']);
  });

  it('binds an existing contact that has no contact_inbox in our inbox', async () => {
    const cw = new FakeChatwoot();
    cw.contacts.push({
      id: 5,
      identifier: 'max:1000001',
      contact_inboxes: [{ source_id: 'x', inbox: { id: 99 } }],
    });
    await resolveContact(cw, 7, msg(), silentLogger);
    expect(cw.calls).toEqual(['searchContacts', 'createContactInbox']);
    expect(cw.contacts[0]?.contact_inboxes?.map((ci) => ci.inbox?.id)).toEqual([99, 7]);
  });

  it('on 422 (identifier taken meanwhile) re-searches and uses the existing contact', async () => {
    const cw = new FakeChatwoot();
    let searches = 0;
    const origSearch = cw.searchContacts.bind(cw);
    cw.searchContacts = async (q) => {
      // The first search misses; another worker creates the contact right after it.
      const res = searches++ === 0 ? [] : await origSearch(q);
      if (searches === 1) {
        cw.contacts.push({ id: 9, identifier: 'max:1000001', contact_inboxes: [] });
      }
      return res;
    };
    const c = await resolveContact(cw, 7, msg(), silentLogger);
    expect(c.id).toBe(9);
    expect(cw.calls).toEqual(['createContact', 'searchContacts', 'createContactInbox']);
  });

  it('rethrows other create failures', async () => {
    const cw = new FakeChatwoot();
    cw.failures.set('createContact', { status: 500, times: 1 });
    await expect(resolveContact(cw, 7, msg(), silentLogger)).rejects.toMatchObject({ status: 500 });
  });
});

describe('resolveConversation', () => {
  const setup = (
    convs: Array<{ id: number; inbox_id: number; status: string; last_activity_at: number }>,
  ) => {
    const cw = new FakeChatwoot();
    cw.conversations = convs.map((c) => ({ ...c, contact_id: 5 }));
    return cw;
  };

  it('ignores other inboxes and picks the most recent in ours, resolved included', async () => {
    const cw = setup([
      { id: 1, inbox_id: 99, status: 'open', last_activity_at: 500 },
      { id: 2, inbox_id: 7, status: 'open', last_activity_at: 100 },
      { id: 3, inbox_id: 7, status: 'resolved', last_activity_at: 300 },
    ]);
    expect((await resolveConversation(cw, 7, 5, '1000001', silentLogger)).id).toBe(3);
    expect(cw.calls).not.toContain('createConversation');
  });

  it('creates one when the contact has none in our inbox', async () => {
    const cw = setup([{ id: 1, inbox_id: 99, status: 'open', last_activity_at: 500 }]);
    const conv = await resolveConversation(cw, 7, 5, '1000001', silentLogger);
    expect(conv.inbox_id).toBe(7);
    expect(cw.calls).toEqual(['listContactConversations', 'createConversation']);
  });
});
