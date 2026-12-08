/**
 * M1 live probe of the Chatwoot Application API (ARCHITECTURE §5, Chatwoot items 1, 2, 4;
 * item 3 needs a public webhook URL and is out of scope).
 *
 *   npm run probe:chatwoot
 *
 * Creates a clearly named throwaway contact + conversation in CHATWOOT_INBOX_ID, posts test
 * messages, resolves the conversation at the end. Deletes nothing. Outgoing messages are only
 * created if the inbox webhook URL is empty (so nothing is delivered anywhere).
 * Output: `.tmp/probe/chatwoot/results.jsonl` and `summary.md`; console shows only statuses,
 * key names and booleans. Reads only CHATWOOT_URL/ACCOUNT_ID/INBOX_ID/TOKEN.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

loadDotenv({ quiet: true });

type J = Record<string, unknown>;
const o = (x: unknown): J => (typeof x === 'object' && x !== null ? (x as J) : {});
const keys = (x: unknown) => Object.keys(o(x));

const env = (k: string) => process.env[k]?.trim() ?? '';
const TOKEN = env('CHATWOOT_TOKEN');
const URL_ = env('CHATWOOT_URL').replace(/\/+$/, '');
const ACCOUNT = env('CHATWOOT_ACCOUNT_ID');
const INBOX = Number(env('CHATWOOT_INBOX_ID'));
if (!TOKEN || !URL_ || !ACCOUNT || !INBOX) {
  console.error(
    'probe:chatwoot: CHATWOOT_URL, CHATWOOT_ACCOUNT_ID, CHATWOOT_INBOX_ID and CHATWOOT_TOKEN must be set in .env',
  );
  process.exit(1);
}
const BASE = `${URL_}/api/v1/accounts/${ACCOUNT}`;

const OUT = fileURLToPath(new URL('../.tmp/probe/chatwoot/', import.meta.url));
mkdirSync(OUT, { recursive: true });

interface Rec extends J {
  name: string;
  ok: boolean;
}
const results: Rec[] = [];
function record(rec: Rec): void {
  results.push(rec);
  appendFileSync(
    OUT + 'results.jsonl',
    JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n',
  );
  const { name, ok, ...rest } = rec;
  console.log(`[${ok ? 'ok ' : 'ERR'}] ${name} ${JSON.stringify(rest)}`);
}

/** One API call. Never logs the body or the token. */
async function api(
  method: string,
  path: string,
  body?: unknown,
  base = BASE,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      'api-access-token': TOKEN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
}
const isOk = (s: number) => s >= 200 && s < 300;

async function listMessages(conv: number, before?: number): Promise<J[]> {
  const r = await api('GET', `/conversations/${conv}/messages${before ? `?before=${before}` : ''}`);
  const payload = o(r.json).payload;
  return Array.isArray(payload) ? payload.map(o) : [];
}
async function findMessage(conv: number, id: unknown): Promise<J | undefined> {
  return (await listMessages(conv)).find((m) => m.id === id);
}
async function createMessage(conv: number, body: J): Promise<{ status: number; msg: J }> {
  const r = await api('POST', `/conversations/${conv}/messages`, body);
  return { status: r.status, msg: o(r.json) };
}

async function main(): Promise<void> {
  const stamp = Date.now();

  // 1. Version.
  try {
    const r = await api('GET', '/api', undefined, URL_);
    const j = o(r.json);
    record({
      name: 'version',
      ok: isOk(r.status),
      status: r.status,
      version: j.version ?? null,
      keys: keys(j),
    });
  } catch (err) {
    record({ name: 'version', ok: false, error: err instanceof Error ? err.name : String(err) });
  }

  // Guard: an API inbox posts every message event (incoming too) to its webhook, so create
  // nothing unless webhook_url is present in the answer and empty. Fails safe on odd shapes.
  const inbox = await api('GET', `/inboxes/${INBOX}`);
  const ib = o(inbox.json);
  const webhookEmpty =
    isOk(inbox.status) &&
    ib.channel_type === 'Channel::Api' &&
    'webhook_url' in ib &&
    (ib.webhook_url === '' || ib.webhook_url === null);
  record({
    name: 'inbox',
    ok: webhookEmpty,
    status: inbox.status,
    channel_type: ib.channel_type ?? null,
    webhook_url_key_present: 'webhook_url' in ib,
    webhook_url_empty: webhookEmpty,
  });
  if (!webhookEmpty)
    throw new Error(
      `inbox ${INBOX} is not an API inbox with an empty webhook URL (HTTP ${inbox.status}); nothing created`,
    );

  // 2. Throwaway contact + conversation.
  const identifier = `max:probe-${stamp}`;
  const sourceId = `probe-${stamp}`;
  const c = await api('POST', '/contacts', {
    name: 'MAX probe (можно удалить)',
    identifier,
    inbox_id: INBOX,
    source_id: sourceId,
  });
  const cp = o(o(c.json).payload);
  const contact = o(cp.contact);
  const contactInbox = o(
    cp.contact_inbox ??
      (Array.isArray(contact.contact_inboxes) ? contact.contact_inboxes[0] : undefined),
  );
  const ciSource = typeof contactInbox.source_id === 'string' ? contactInbox.source_id : undefined;
  record({
    name: 'contact.create',
    ok: isOk(c.status) && typeof contact.id === 'number',
    status: c.status,
    payload_keys: keys(cp),
    contact_inbox_keys: keys(contactInbox),
    our_source_id_kept: ciSource === sourceId,
    identifier_kept: contact.identifier === identifier,
  });
  if (typeof contact.id !== 'number') throw new Error('contact not created');
  const contactId = contact.id;

  const cv = await api('POST', '/conversations', {
    source_id: ciSource ?? sourceId,
    inbox_id: INBOX,
    contact_id: contactId,
  });
  const conv = o(cv.json).id;
  record({
    name: 'conversation.create',
    ok: typeof conv === 'number',
    status: cv.status,
    keys: keys(cv.json),
  });
  if (typeof conv !== 'number') throw new Error('conversation not created');

  // 3. Item 1: source_id on incoming messages, and a repeated source_id.
  const mid = `probe-mid-1-${stamp}`; // unique per run so a global dedup cannot confuse reruns
  const m1 = await createMessage(conv, {
    content: 'MAX probe: incoming with source_id',
    message_type: 'incoming',
    source_id: mid,
  });
  const m1Read = await findMessage(conv, m1.msg.id);
  record({
    name: 'item1.source_id',
    ok: isOk(m1.status),
    status: m1.status,
    create_response_source_id: m1.msg.source_id === mid,
    list_source_id: m1Read?.source_id === mid,
  });
  const dup = await createMessage(conv, {
    content: 'MAX probe: same source_id again',
    message_type: 'incoming',
    source_id: mid,
  });
  const withMid = (await listMessages(conv)).filter((m) => m.source_id === mid);
  record({
    name: 'item1.duplicate_source_id',
    ok: true,
    status: dup.status,
    same_id_returned: dup.msg.id === m1.msg.id,
    messages_with_source_id: withMid.length,
    verdict: !isOk(dup.status)
      ? 'error'
      : withMid.length > 1
        ? 'duplicate created'
        : 'deduplicated',
  });

  // 4. Item 4: in_reply_to on incoming and on a private note.
  const replyCases: [string, J][] = [
    [
      'item4.in_reply_to.incoming',
      { content: 'MAX probe: incoming reply', message_type: 'incoming' },
    ],
    [
      'item4.in_reply_to.private_note',
      { content: 'MAX probe: private note reply', message_type: 'outgoing', private: true },
    ],
  ];
  for (const [name, body] of replyCases) {
    const r = await createMessage(conv, {
      ...body,
      content_attributes: { in_reply_to: m1.msg.id },
    });
    const read = await findMessage(conv, r.msg.id);
    const ca = o(read?.content_attributes);
    record({
      name,
      ok: isOk(r.status),
      status: r.status,
      content_attributes_keys: keys(ca),
      in_reply_to_kept: ca.in_reply_to === m1.msg.id,
      in_reply_to_external_id_present: 'in_reply_to_external_id' in ca,
      in_reply_to_external_id_equals_source_id: ca.in_reply_to_external_id === mid,
    });
  }

  // 5. Item 2: PATCH status on outgoing messages (webhook verified empty above).
  {
    const cases: [string, J][] = [
      ['failed', { status: 'failed', external_error: 'probe: not delivered' }],
      ['delivered', { status: 'delivered' }],
      ['read', { status: 'read' }],
    ];
    for (const [label, patch] of cases) {
      const out = await createMessage(conv, {
        content: `MAX probe: outgoing for status ${label}`,
        message_type: 'outgoing',
      });
      const p = await api('PATCH', `/conversations/${conv}/messages/${String(out.msg.id)}`, patch);
      const read = await findMessage(conv, out.msg.id);
      record({
        name: `item2.status.${label}`,
        ok: isOk(p.status),
        create_status: out.status,
        initial_status: out.msg.status ?? null,
        patch_status: p.status,
        patch_response_status: o(p.json).status ?? null,
        reread_status: read?.status ?? null,
        reread_external_error_kept:
          o(read?.content_attributes).external_error === 'probe: not delivered',
      });
    }
  }

  // 6. List fields and pagination (D7: "find the original among the last 40 messages").
  let total = (await listMessages(conv)).length;
  for (let i = 0; total < 30 && i < 30; i++, total++)
    await createMessage(conv, { content: `MAX probe: filler ${i + 1}`, message_type: 'incoming' });
  const list = await api('GET', `/conversations/${conv}/messages`);
  const page1 = Array.isArray(o(list.json).payload)
    ? (o(list.json).payload as unknown[]).map(o)
    : [];
  const ids1 = page1.map((m) => Number(m.id));
  const minId = Math.min(...ids1);
  const page2 = await listMessages(conv, minId);
  const ids2 = page2.map((m) => Number(m.id));
  record({
    name: 'item6.list',
    ok: isOk(list.status),
    top_keys: keys(list.json),
    meta_keys: keys(o(list.json).meta),
    message_keys: keys(page1[0]),
    messages_in_conversation_at_least: total,
    default_page_size: page1.length,
    order:
      ids1.length > 1 ? (ids1[0]! < ids1[ids1.length - 1]! ? 'ascending' : 'descending') : 'n/a',
    page1_is_newest: Math.max(...ids1) >= Math.max(...ids2, 0),
    before_page_size: page2.length,
    before_all_older: ids2.every((x) => x < minId),
  });

  // 7. Contact search by identifier; contact conversations carry inbox_id?
  const s = await api('GET', `/contacts/search?q=${encodeURIComponent(identifier)}`);
  const found = Array.isArray(o(s.json).payload) ? (o(s.json).payload as unknown[]).map(o) : [];
  record({
    name: 'item7.search_by_identifier',
    ok: isOk(s.status),
    status: s.status,
    results: found.length,
    found_our_contact: found.some((x) => x.id === contactId),
  });
  const cc = await api('GET', `/contacts/${contactId}/conversations`);
  const convs = Array.isArray(o(cc.json).payload) ? (o(cc.json).payload as unknown[]).map(o) : [];
  record({
    name: 'item7.contact_conversations',
    ok: isOk(cc.status),
    status: cc.status,
    count: convs.length,
    conversation_keys: keys(convs[0]),
    inbox_id_present: convs.length > 0 && convs.every((x) => typeof x.inbox_id === 'number'),
    inbox_id_matches: convs.some((x) => x.inbox_id === INBOX),
  });

  // 8. Cleanup: resolve, keep the contact.
  const t = await api('POST', `/conversations/${conv}/toggle_status`, { status: 'resolved' });
  record({
    name: 'cleanup.resolve',
    ok: isOk(t.status),
    status: t.status,
    current_status: o(o(t.json).payload).current_status ?? null,
  });
}

function writeSummary(): void {
  const ev = (p: string) =>
    results
      .filter((r) => r.name.startsWith(p))
      .map((r) => `- \`${r.name}\` ${JSON.stringify({ ...r, name: undefined })}`)
      .join('\n') || '- (no evidence gathered)';
  const md = [
    '# Chatwoot probe summary',
    '',
    `Generated ${new Date().toISOString()}. No personal data; key names, statuses and booleans only.`,
    '',
    '## Version and inbox',
    '',
    ev('version'),
    ev('inbox'),
    '',
    '## Item 1. source_id on POST messages, returned in the list; repeated source_id',
    '',
    ev('item1.'),
    '',
    '## Item 2. PATCH status failed + external_error on an API inbox',
    '',
    ev('item2.'),
    '',
    '## Item 3. Webhook message_updated / conversation_typing_on',
    '',
    '- NOT tested: needs a public webhook URL.',
    '',
    '## Item 4. content_attributes.in_reply_to via API (incoming and private note)',
    '',
    ev('item4.'),
    '',
    '## List fields and pagination (D7)',
    '',
    ev('item6.'),
    '',
    '## Contact search and contact conversations (D5)',
    '',
    ev('item7.'),
    '',
    '## Setup and cleanup',
    '',
    ev('contact.'),
    ev('conversation.'),
    ev('cleanup.'),
    ev('fatal'),
    '',
  ].join('\n');
  writeFileSync(OUT + 'summary.md', md);
  console.log(`summary: ${OUT}summary.md`);
}

main()
  .catch((err: unknown) => {
    record({ name: 'fatal', ok: false, error: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  })
  .finally(writeSummary);
