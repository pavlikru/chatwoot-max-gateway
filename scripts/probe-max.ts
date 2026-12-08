/**
 * M1 live probe of MAX (ARCHITECTURE §5, MAX items). A long-polling listener: a human sends
 * messages to the bot from the MAX app, the script saves every raw update and runs experiments.
 *
 *   npm run probe:max                    # listen until /done, Ctrl+C or 25 min without updates
 *   npm run probe:max -- --idle-min=40
 *   npm run probe:max -- --dry-run       # startup checks only
 *
 * Raw data (personal!) goes only to `.tmp/probe/max/` (git/prettier/eslint/docker-ignored).
 * Console and results.jsonl carry only types, hosts, sizes, statuses, codes, booleans, timings.
 * Refuses to run if the bot has a webhook subscription (polling would not work, and we never
 * remove one). Reads only MAX_TOKEN and MAX_API_URL.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { pino } from 'pino';
import { FormData, fetch as undiciFetch, type Dispatcher } from 'undici';
import {
  createMaxClient,
  createMaxDispatcher,
  MaxApiError,
  type OutAttachment,
  type UploadType,
} from '../src/max/client.js';
import { parseMaxJson } from '../src/max/json.js';

loadDotenv({ quiet: true });

type J = Record<string, unknown>;
const o = (x: unknown): J => (typeof x === 'object' && x !== null ? (x as J) : {});
/** int64 ids arrive as number or exact string (parseMaxJson); compare them as strings. */
const id = (x: unknown): string | undefined =>
  typeof x === 'string' || typeof x === 'number' ? String(x) : undefined;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keys = (x: unknown) => Object.keys(o(x));
const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
};
const queryNames = (url: string) => {
  try {
    return [...new URL(url).searchParams.keys()];
  } catch {
    return [];
  }
};

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const IDLE_MIN = Number(args.find((a) => a.startsWith('--idle-min='))?.split('=')[1] ?? 25);
const MAX_FILE_BYTES = 50 * 1024 * 1024;

const OUT = fileURLToPath(new URL('../.tmp/probe/max/', import.meta.url));
/** Raw captures per run, so a restarted listener never overwrites earlier payloads. */
const RUN = `${OUT}run-${new Date().toISOString().replace(/[:.]/g, '-')}/`;
for (const d of ['updates', 'files', 'uploads', 'raw']) mkdirSync(RUN + d, { recursive: true });
const RESULTS = OUT + 'results.jsonl';

const token = process.env.MAX_TOKEN?.trim();
if (!token) {
  console.error('probe:max: MAX_TOKEN is not set in .env');
  process.exit(1);
}
const apiUrl = (process.env.MAX_API_URL?.trim() || 'https://platform-api2.max.ru').replace(
  /\/+$/,
  '',
);
const client = createMaxClient({ apiUrl, token, logger: pino({ level: 'warn' }) });
const maxDispatcher: Dispatcher = createMaxDispatcher();

// ─── Recording ────────────────────────────────────────────────────────────────

interface Rec extends J {
  name: string;
  ok: boolean;
}
const results: Rec[] = [];

/** Keys starting with `_` (URLs, tokens kept for later steps) are dropped here, never written. */
function record(full: Rec): void {
  const rec = Object.fromEntries(Object.entries(full).filter(([k]) => !k.startsWith('_'))) as Rec;
  results.push(rec);
  appendFileSync(RESULTS, JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n');
  const { name, ok, ...rest } = rec;
  console.log(`  [${ok ? 'ok ' : 'ERR'}] ${name} ${JSON.stringify(rest)}`);
}

/** Error facts only: `err.message` may contain ids or a path, so it is never recorded. */
function errInfo(err: unknown): J {
  const cause = o(o(err).cause);
  return {
    error: err instanceof Error ? err.name : typeof err,
    status: err instanceof MaxApiError ? err.status : undefined,
    code: err instanceof MaxApiError ? err.code : undefined,
    retryAfterMs: err instanceof MaxApiError ? err.retryAfterMs : undefined,
    headerNames: err instanceof MaxApiError ? err.headerNames : undefined,
    cause: id(cause.code) ?? id(o(cause.cause).code) ?? id(cause.name),
  };
}

/** Run one experiment; `fn` returns non-personal details. Paced to stay under 2 msg/s. */
async function attempt(name: string, fn: () => Promise<J>, paceMs = 700): Promise<J | undefined> {
  const started = Date.now();
  try {
    const details = await fn();
    record({ name, ok: true, ms: Date.now() - started, ...details });
    return details;
  } catch (err) {
    record({ name, ok: false, ms: Date.now() - started, ...errInfo(err) });
    return undefined;
  } finally {
    if (paceMs) await sleep(paceMs);
  }
}

// ─── State ────────────────────────────────────────────────────────────────────

let botId = '';
let seq = 0;
let dialogChatId: string | undefined;
let dialogUserId: string | undefined;
let lastBotMid: string | undefined;
let onceDone = false;
let botStoppedSeen = false;
let ownEchoes = 0;
let duplicates = 0;
let outOfOrder = 0;
let lastTs = 0;
const seenUpdates = new Set<string>();
const attachmentTypesDone = new Set<string>();
const downloadedUrls: { type: string; url: string; at: number }[] = [];
const files = new Map<string, { bytes: Buffer; mime: string; ext: string }>();

const CHECKLIST = [
  'bot_started',
  'text',
  'image',
  'file',
  'audio',
  'video',
  'sticker',
  'location',
  'contact',
  'share',
  'message_edited',
  'message_removed',
  'reply',
  'forward',
  'bot_stopped',
  'bot_started_again',
  'empty_message_created',
] as const;
const observed = new Set<string>();
const otherTypes = new Set<string>();

// ─── Startup (step 1) ─────────────────────────────────────────────────────────

async function startup(): Promise<string | null> {
  const me = await client.getMe();
  botId = me.user_id;
  record({ name: 'startup.getMe', ok: true, is_bot: me.is_bot, keys: Object.keys(me) });

  const subs = await client.getSubscriptions();
  record({ name: 'startup.getSubscriptions', ok: true, count: subs.length });
  if (subs.length > 0) {
    console.error(
      `probe:max: the bot has ${subs.length} webhook subscription(s) (${subs.map((s) => host(s.url)).join(', ')}). ` +
        'Long polling does not work while a webhook is active; this probe never removes one. Aborting.',
    );
    process.exit(1);
  }

  // Item 5: GET /updates without a marker — what comes back, and does it come back again?
  const first = await client.getUpdates({ timeoutSec: 1 });
  const second = await client.getUpdates({ timeoutSec: 1 });
  const fp = (us: unknown[]) => us.map((u) => JSON.stringify(u));
  const firstFp = fp(first.updates);
  record({
    name: 'item5.updates_without_marker',
    ok: true,
    first_count: first.updates.length,
    first_types: first.updates.map((u) => o(u).update_type),
    first_marker_present: first.marker !== null,
    second_count: second.updates.length,
    second_repeats_first: fp(second.updates).filter((x) => firstFp.includes(x)).length,
    markers_equal: first.marker === second.marker,
  });
  const pending = [
    ...first.updates,
    ...second.updates.filter((u) => !firstFp.includes(JSON.stringify(u))),
  ];
  for (const u of pending) await handleUpdate(u, DRY_RUN);
  return second.marker ?? first.marker;
}

// ─── Updates ──────────────────────────────────────────────────────────────────

async function handleUpdate(u: unknown, saveOnly = false): Promise<void> {
  seq++;
  const upd = o(u);
  const type = String(upd.update_type ?? 'unknown');
  writeFileSync(
    `${RUN}updates/${String(seq).padStart(4, '0')}-${type.replace(/[^a-z_]/g, '')}.json`,
    JSON.stringify(u, null, 2),
  );

  const key = JSON.stringify(u);
  if (seenUpdates.has(key)) duplicates++;
  seenUpdates.add(key);
  const ts = typeof upd.timestamp === 'number' ? upd.timestamp : 0;
  if (ts && ts < lastTs) outOfOrder++;
  lastTs = Math.max(lastTs, ts);

  const msg = o(upd.message);
  const body = o(msg.body);
  const sender = o(msg.sender);
  const atts = Array.isArray(body.attachments) ? body.attachments.map(o) : [];
  const linkType = id(o(msg.link).type);
  const own = id(sender.user_id) === botId;
  console.log(
    `#${seq} ${type}` +
      (upd.message === undefined
        ? ''
        : ` chat=${String(o(msg.recipient).chat_type)} body=${upd.message !== undefined && msg.body != null}` +
          ` text=${typeof body.text === 'string' && body.text !== ''} link=${linkType ?? '-'}` +
          ` att=[${atts.map((a) => String(a.type)).join(',')}] sender.is_bot=${String(sender.is_bot)} own=${own}`),
  );
  if (saveOnly) return;

  switch (type) {
    case 'bot_started': {
      const chatId = id(upd.chat_id);
      if (observed.has('bot_started') || botStoppedSeen || dialogChatId) {
        observed.add('bot_started_again');
        record({
          name: 'item2.chat_id_after_restart',
          ok: true,
          after_bot_stopped: botStoppedSeen,
          known_dialog: dialogChatId !== undefined,
          same_chat_id: dialogChatId === undefined ? null : chatId === dialogChatId,
        });
        if (dialogChatId && chatId !== dialogChatId)
          console.log('  !!! chat_id CHANGED after restart');
      }
      observed.add('bot_started');
      if (!dialogChatId && chatId) dialogChatId = chatId;
      break;
    }
    case 'bot_stopped': {
      observed.add('bot_stopped');
      botStoppedSeen = true;
      const userId = id(o(upd.user).user_id) ?? id(upd.user_id) ?? dialogUserId;
      // Item 1, second half: what does sending by user_id return after bot_stopped?
      if (userId)
        await attempt('item1.send_by_user_id_after_bot_stopped', async () => {
          const r = await client.sendMessage({ userId }, { text: 'probe: after bot_stopped' });
          return { mid_present: r.mid !== '' };
        });
      break;
    }
    case 'message_edited':
    case 'message_removed':
      observed.add(type);
      break;
    case 'message_created': {
      if (upd.message === undefined) {
        observed.add('empty_message_created');
        break;
      }
      if (own || sender.is_bot === true) {
        ownEchoes++; // item 10; never run experiments on the bot's own messages
        break;
      }
      if (typeof body.text === 'string' && body.text !== '') observed.add('text');
      if (linkType === 'reply' || linkType === 'forward') observed.add(linkType);
      for (const a of atts) observed.add(String(a.type));
      if (typeof body.text === 'string' && body.text.trim() === '/done') {
        stop('/done');
        break;
      }
      await experiments(msg, atts);
      break;
    }
    default:
      otherTypes.add(type);
  }
  console.log(
    `  checklist: ${CHECKLIST.map((c) => `${observed.has(c) ? '+' : '-'}${c}`).join(' ')}` +
      (otherTypes.size ? ` other=[${[...otherTypes].join(',')}]` : ''),
  );
}

// ─── Experiments (step 3) ─────────────────────────────────────────────────────

async function experiments(msg: J, atts: J[]): Promise<void> {
  const recipient = o(msg.recipient);
  const chatId = id(recipient.chat_id);
  const userId = id(o(msg.sender).user_id);
  const userMid = id(o(msg.body).mid);

  if (dialogChatId && chatId && chatId !== dialogChatId && onceDone) {
    record({ name: 'item2.chat_id_changed', ok: false, chat_type: recipient.chat_type });
    console.log('  !!! dialog chat_id CHANGED compared with the first message');
  }

  if (!onceDone && chatId && userId) {
    onceDone = true;
    // a. Item 2: id relationships.
    record({
      name: 'item2.ids',
      ok: true,
      chat_type: recipient.chat_type,
      recipient_chat_id_present: chatId !== undefined,
      recipient_user_id_present: recipient.user_id != null,
      recipient_user_id_is_bot: id(recipient.user_id) === botId,
      recipient_user_id_is_sender: id(recipient.user_id) === userId,
      chat_id_equals_sender_user_id: chatId === userId,
      chat_id_equals_bot_id: chatId === botId,
      chat_id_same_as_bot_started: dialogChatId === undefined ? null : dialogChatId === chatId,
      chat_id_negative: chatId.startsWith('-'),
    });
    dialogChatId = chatId;
    dialogUserId = userId;

    // b. Item 1: send by user_id and by chat_id.
    await attempt('item1.send_by_user_id', async () => {
      const r = await client.sendMessage({ userId }, { text: 'probe: send by user_id' });
      lastBotMid = r.mid;
      return { mid_present: r.mid !== '', bot_started_seen_before: observed.has('bot_started') };
    });
    await attempt('send_by_chat_id.raw_shape', async () => {
      const r = o(
        await client.raw('POST', '/messages', {
          query: { chat_id: chatId },
          body: { text: 'probe: send by chat_id' },
        }),
      );
      const m = o(r.message);
      return {
        top_keys: keys(r),
        message_keys: keys(m),
        body_keys: keys(m.body),
        recipient_keys: keys(m.recipient),
        mid_present: typeof o(m.body).mid === 'string',
      };
    });

    // c. Item 9: markdown subset.
    for (const format of ['markdown', undefined] as const) {
      await attempt(`item9.markdown.${format ?? 'no_format'}`, async () => {
        const r = await client.raw('POST', '/messages', {
          query: { chat_id: chatId },
          body: { text: MARKDOWN_SAMPLE, format },
        });
        writeFileSync(
          `${RUN}raw/markdown-${format ?? 'no_format'}.json`,
          JSON.stringify(r, null, 2),
        );
        const b = o(o(o(r).message).body);
        const markup = Array.isArray(b.markup) ? b.markup.map(o) : [];
        return {
          returned_text_equals_source: b.text === MARKDOWN_SAMPLE,
          returned_text_length: typeof b.text === 'string' ? b.text.length : null,
          source_length: MARKDOWN_SAMPLE.length,
          markup_types: markup.map((m) => m.type),
        };
      });
    }

    // d. Typing and the undocumented mark_seen.
    await attempt('action.typing_on', async () => {
      await client.sendAction(chatId, 'typing_on');
      return {};
    });
    await attempt('action.mark_seen.raw', async () => {
      const r = o(
        await client.raw('POST', `/chats/${encodeURIComponent(chatId)}/actions`, {
          body: { action: 'mark_seen' },
        }),
      );
      return { response_keys: keys(r), success: r.success };
    });

    // e. Item 3: GET /chats/{id} for a dialog, avatar.
    const chatInfo = await attempt('item3.getChat.raw', async () => {
      const r = o(await client.raw('GET', `/chats/${encodeURIComponent(chatId)}`));
      writeFileSync(`${RUN}raw/chat.json`, JSON.stringify(r, null, 2));
      const dwu = o(r.dialog_with_user);
      const avatar = typeof dwu.avatar_url === 'string' ? dwu.avatar_url : undefined;
      const full = typeof dwu.full_avatar_url === 'string' ? dwu.full_avatar_url : undefined;
      return {
        type: r.type,
        top_keys: keys(r),
        dialog_with_user_keys: keys(dwu),
        avatar_url: avatar ? host(avatar) : false,
        full_avatar_url: full ? host(full) : false,
        avatar_query_names: avatar ? queryNames(avatar) : [],
        _avatar: full ?? avatar,
      };
    });
    await attempt('item3.getChat.typed', async () => {
      const c = await client.getChat(chatId);
      return { type: c.type, dialog_with_user: c.dialog_with_user != null };
    });
    const avatarUrl = chatInfo?._avatar;
    if (typeof avatarUrl === 'string')
      await attempt(
        'item3.avatar_download',
        async () => {
          const f = await client.download(avatarUrl, {
            maxBytes: MAX_FILE_BYTES,
            timeoutMs: 30_000,
          });
          writeFileSync(`${RUN}files/avatar${extFor(f.mimeType, '')}`, f.bytes);
          return { host: host(avatarUrl), bytes: f.bytes.byteLength, content_type: f.mimeType };
        },
        0,
      );

    // h. Delete the bot's own message; reply to the user's message.
    if (lastBotMid) {
      const mid = lastBotMid;
      await attempt('delete_own_message', async () => {
        await client.deleteMessage(mid);
        return {};
      });
    }
    if (userMid)
      await attempt('reply_to_user_message', async () => {
        const r = await client.sendMessage(
          { chatId },
          { text: 'probe: reply', replyToMid: userMid },
        );
        return { mid_present: r.mid !== '' };
      });
  }

  // f/g. Attachments, once per type.
  for (const a of atts) await attachmentExperiments(a, chatId ?? dialogChatId);

  // i. Item 6: rate limit burst, last so a 429 does not spoil the rest.
  if (onceDone && chatId && !results.some((r) => r.name === 'item6.burst')) {
    const started = Date.now();
    const settled = await Promise.allSettled(
      [1, 2, 3, 4, 5, 6].map((n) => client.sendMessage({ chatId }, { text: `probe burst ${n}/6` })),
    );
    record({
      name: 'item6.burst',
      ok: true,
      ms: Date.now() - started,
      results: settled.map((s) => (s.status === 'fulfilled' ? 'ok' : errInfo(s.reason))),
    });
    await sleep(2000);
  }
}

async function attachmentExperiments(a: J, chatId: string | undefined): Promise<void> {
  const type = String(a.type);
  if (attachmentTypesDone.has(type)) return;
  attachmentTypesDone.add(type);
  const payload = o(a.payload);
  record({
    name: `attachment.${type}.shape`,
    ok: true,
    keys: keys(a),
    payload_keys: keys(payload),
    payload_url: typeof payload.url === 'string' ? host(payload.url) : false,
    payload_token: typeof payload.token === 'string',
  });
  // Video: getVideo for every video, its direct URL is a second download candidate.
  let videoUrl: string | undefined;
  if (type === 'video' && typeof payload.token === 'string') {
    const vt = payload.token;
    const v = await attempt(
      'item4.video.getVideo',
      async () => {
        const r = await client.getVideo(vt);
        const urls = Object.entries(o(r.urls)).filter(
          (e): e is [string, string] => typeof e[1] === 'string',
        );
        return {
          url_keys: Object.keys(o(r.urls)),
          url_keys_non_null: urls.map(([k]) => k),
          hosts: [...new Set(urls.map(([, u]) => host(u)))],
          thumbnail: r.thumbnail != null,
          _first: urls[0]?.[1],
        };
      },
      0,
    );
    if (typeof v?._first === 'string') videoUrl = v._first;
  }

  // f. Item 4: downloads.
  const targets: [string, string][] = [];
  if (typeof payload.url === 'string') targets.push(['payload', payload.url]);
  if (videoUrl) targets.push(['getVideo', videoUrl]);
  for (const [src, url] of targets) {
    const n = `item4.${type}.${src}`;
    record({ name: `${n}.url`, ok: true, host: host(url), query_names: queryNames(url) });
    downloadedUrls.push({ type: `${type}.${src}`, url, at: Date.now() });
    await attempt(
      `${n}.client_download`,
      async () => {
        const f = await client.download(url, { maxBytes: MAX_FILE_BYTES, timeoutMs: 60_000 });
        const filename = typeof a.filename === 'string' ? a.filename : '';
        const ext = extFor(f.mimeType, filename);
        // Upload sample: the first download, replaced for video by the first real video/* body.
        const cur = files.get(type);
        if (!cur || (!cur.mime.startsWith('video/') && f.mimeType.startsWith('video/')))
          files.set(type, { bytes: f.bytes, mime: f.mimeType, ext });
        writeFileSync(`${RUN}files/${String(seq).padStart(4, '0')}-${type}-${src}${ext}`, f.bytes);
        return { bytes: f.bytes.byteLength, content_type: f.mimeType };
      },
      0,
    );
    await attempt(`${n}.headers_max_trust`, () => probeGet(url, maxDispatcher), 0);
    await attempt(`${n}.global_fetch`, () => probeGet(url, undefined), 0);
  }

  // g. Item 8: upload round-trip.
  const file = files.get(type);
  if (!file || !chatId || !['image', 'file', 'audio', 'video'].includes(type)) return;
  const upType = type as UploadType;
  const ep = await attempt(
    `item8.${type}.getUploadUrl`,
    async () => {
      const r = o(await client.raw('POST', '/uploads', { query: { type: upType } }));
      const u = typeof r.url === 'string' ? r.url : '';
      return {
        keys: keys(r),
        upload_url: u ? `${new URL(u).protocol}//${host(u)}` : false,
        token_present: typeof r.token === 'string',
        _url: u,
        _token: r.token,
      };
    },
    0,
  );
  const uploadUrl = typeof ep?._url === 'string' ? ep._url : '';
  const epToken = typeof ep?._token === 'string' ? ep._token : undefined;
  if (!uploadUrl) return;

  let parsed: J = {};
  const up = await attempt(
    `item8.${type}.upload`,
    async () => {
      const form = new FormData();
      form.append(
        'data',
        new Blob([new Uint8Array(file.bytes)], { type: file.mime }),
        `probe${file.ext}`,
      );
      const res = await undiciFetch(uploadUrl, {
        method: 'POST',
        body: form,
        dispatcher: maxDispatcher,
        signal: AbortSignal.timeout(120_000),
      });
      const text = await res.text();
      writeFileSync(`${RUN}uploads/${type}.txt`, text);
      let isJson = true;
      try {
        parsed = o(parseMaxJson(text));
      } catch {
        isJson = false;
      }
      return {
        status: res.status,
        content_type: res.headers.get('content-type'),
        body_length: text.length,
        json: isJson,
        keys: keys(parsed),
        photos_count: keys(parsed.photos).length,
        token_present: typeof parsed.token === 'string',
      };
    },
    0,
  );
  if (!up || Number(up.status) >= 300) return;

  const photos = parsed.photos as Record<string, { token: string }> | undefined;
  const tok = typeof parsed.token === 'string' ? parsed.token : epToken;
  let attachment: OutAttachment | undefined;
  if (upType === 'image')
    attachment = { type: 'image', payload: photos ? { photos } : { token: tok } };
  else if (tok) attachment = { type: upType, payload: { token: tok } };
  if (!attachment) {
    record({
      name: `item8.${type}.send`,
      ok: false,
      reason: 'no token in upload or getUploadUrl answer',
    });
    return;
  }
  const sendAtt = attachment;

  const started = Date.now();
  const notReady: J[] = [];
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      await client.sendMessage({ chatId }, { attachments: [sendAtt] });
      record({
        name: `item8.${type}.send`,
        ok: true,
        attempts,
        ms_until_accepted: Date.now() - started,
        token_source:
          typeof parsed.token === 'string' ? 'upload' : photos ? 'photos' : 'getUploadUrl',
        not_ready_seen: notReady.slice(0, 3),
      });
      break;
    } catch (err) {
      const e = errInfo(err);
      if (
        err instanceof MaxApiError &&
        err.code === 'attachment.not.ready' &&
        Date.now() - started < 30_000
      ) {
        if (notReady.length < 3) notReady.push({ status: e.status, code: e.code });
        await sleep(1000);
        continue;
      }
      record({
        name: `item8.${type}.send`,
        ok: false,
        attempts,
        ms: Date.now() - started,
        ...e,
        not_ready_seen: notReady.slice(0, 3),
      });
      break;
    }
  }
  await sleep(700);
}

/** GET with a chosen trust store; records headers and size, never the URL. */
async function probeGet(url: string, dispatcher: Dispatcher | undefined): Promise<J> {
  const res = dispatcher
    ? await undiciFetch(url, { dispatcher, signal: AbortSignal.timeout(60_000) })
    : await fetch(url, { signal: AbortSignal.timeout(60_000) });
  const bytes = (await res.arrayBuffer()).byteLength;
  return {
    host: host(url),
    status: res.status,
    content_type: res.headers.get('content-type'),
    content_length: res.headers.get('content-length'),
    content_disposition: res.headers.has('content-disposition'),
    cache_control: res.headers.get('cache-control'),
    expires_header: res.headers.has('expires'),
    bytes,
  };
}

function extFor(mime: string, filename: string): string {
  const byMime: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/aac': '.aac',
    'application/pdf': '.pdf',
  };
  const fromName = /\.([A-Za-z0-9]{1,5})$/.exec(filename)?.[1];
  // Never .js/.ts/.md etc. as-is: tools must not pick up user files; .bin keeps them inert.
  return (
    byMime[mime] ??
    (fromName && /^(pdf|docx?|xlsx?|txt|zip|jpe?g|png|mp[34]|ogg|m4a|webm)$/i.test(fromName)
      ? `.${fromName.toLowerCase()}`
      : '.bin')
  );
}

const MARKDOWN_SAMPLE = [
  '# Heading',
  '**bold** *italic* _italic_ ~~strike~~ `code` [link](https://example.com)',
  '```',
  'fenced code block',
  '```',
  '- bullet one',
  '- bullet two',
  '1. numbered one',
  '2. numbered two',
  '> quote',
  'specials: _ * [ ] ( ) ~ ` > # + - = | { } . !',
].join('\n');

// ─── Loop and exit ────────────────────────────────────────────────────────────

const ac = new AbortController();
let stopReason = '';
function stop(reason: string): void {
  if (stopReason) return;
  stopReason = reason;
  console.log(`stopping: ${reason}`);
  ac.abort();
}

async function main(): Promise<void> {
  const started = Date.now();
  let marker = await startup();
  if (DRY_RUN) {
    stopReason = 'dry-run';
    return;
  }
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  let lastUpdateAt = Date.now();
  const idle = setInterval(() => {
    if (Date.now() - lastUpdateAt > IDLE_MIN * 60_000) stop(`idle ${IDLE_MIN} min`);
  }, 10_000);
  console.log(
    `listening (idle limit ${IDLE_MIN} min). Send messages to the bot; send /done to finish.`,
  );
  let polls = 0;
  while (!ac.signal.aborted) {
    try {
      const r = await client.getUpdates({ marker: marker ?? undefined, timeoutSec: 30 }, ac.signal);
      polls++;
      if (r.marker) marker = r.marker;
      if (r.updates.length) lastUpdateAt = Date.now();
      for (const u of r.updates) await handleUpdate(u);
    } catch (err) {
      if (ac.signal.aborted) break;
      record({ name: 'poll_error', ok: false, ...errInfo(err) });
      await sleep(3000);
    }
  }
  clearInterval(idle);
  record({
    name: 'session',
    ok: true,
    polls,
    minutes: Math.round((Date.now() - started) / 60_000),
  });

  // Item 5, second look: after everything was acknowledged with the marker, does a call
  // without a marker return old events again?
  await attempt(
    'item5.no_marker_at_exit',
    async () => {
      const r = await client.getUpdates({ timeoutSec: 1 });
      return { count: r.updates.length, types: r.updates.map((u) => o(u).update_type) };
    },
    0,
  );

  // Item 4: are the links still alive at the end of the session?
  for (const d of downloadedUrls)
    await attempt(
      `item4.${d.type}.redownload_at_exit`,
      async () => ({
        age_min: Math.round((Date.now() - d.at) / 60_000),
        ...(await probeGet(d.url, maxDispatcher)),
      }),
      0,
    );
}

function writeSummary(): void {
  const ev = (...prefixes: string[]) => {
    const rs = results.filter((r) => prefixes.some((p) => r.name.startsWith(p)));
    return rs.length
      ? rs.map((r) => `  - \`${r.name}\` ${JSON.stringify({ ...r, name: undefined })}`).join('\n')
      : '  - (no evidence gathered)';
  };
  const items: [string, string][] = [
    [
      '1. Writing by user_id without bot_started; after bot_stopped',
      `${ev('item1.')}\n  - "Without bot_started" is NOT settled by a user who already pressed Start; only the after-bot_stopped half is tested here.`,
    ],
    ['2. recipient.chat_id / user_id; chat_id stability after restart', ev('item2.')],
    ['3. GET /chats/{chat_id} for a dialog, avatar', ev('item3.')],
    [
      '4. Attachment downloads: auth, link lifetime, hosts',
      `${ev('item4.')}\n  - Note: lifetime only bounded below by \`redownload_at_exit\` age_min; query parameter names hint at signing/expiry.`,
    ],
    [
      '5. GET /updates without marker',
      `${ev('item5.')}\n  - If first_count is 0 at startup the startup half is inconclusive (nothing was pending); see \`item5.no_marker_at_exit\`.`,
    ],
    [
      '6. Retries, duplicates, order; Retry-After in 429',
      `${ev('item6.')}\n  - Long polling: duplicate updates seen ${duplicates}, out-of-order timestamps ${outOfOrder}. Webhook retry behaviour is NOT testable here (no webhook).`,
    ],
    [
      '7. Repeated POST /subscriptions',
      '  - NOT tested: creating a subscription is out of scope for this probe.',
    ],
    ['8. Upload response formats; attachment.not.ready duration', ev('item8.')],
    [
      '9. Markdown subset',
      `${ev('item9.')}\n  - Compare the two messages visually in the MAX app; raw answers in \`.tmp/probe/max/raw/markdown-*.json\`.`,
    ],
    [
      '10. Does the bot receive its own messages as message_created',
      `  - own-message updates seen: ${ownEchoes} (bot sent ${results.filter((r) => /send|reply|burst|markdown/.test(r.name) && r.ok).length} successful send experiments)`,
    ],
    [
      '11. API reachability from the deployment site',
      '  - NOT tested here: run `npm run max:check` on the target host.',
    ],
  ];
  const md = [
    '# MAX probe summary',
    '',
    `Generated ${new Date().toISOString()}; stop reason: ${stopReason || 'error'}; updates seen: ${seq}.`,
    'No personal data: ids, names, texts and URLs are reduced to booleans, hosts and key names.',
    '',
    ...items.flatMap(([h, b]) => [`## ${h}`, '', b, '']),
    '## Other experiments',
    '',
    ev(
      'send_by_chat_id',
      'action.',
      'delete_own_message',
      'reply_to_user_message',
      'attachment.',
      'startup.',
      'poll_error',
      'session',
    ),
    '',
    '## Checklist',
    '',
    ...CHECKLIST.map((c) => `- [${observed.has(c) ? 'x' : ' '}] ${c}`),
    `- other update types: ${[...otherTypes].join(', ') || 'none'}`,
    '',
    `Never observed: ${CHECKLIST.filter((c) => !observed.has(c)).join(', ') || 'none'}`,
    '',
  ].join('\n');
  writeFileSync(OUT + 'summary.md', md);
  console.log(`summary: ${OUT}summary.md`);
}

main()
  .catch((err: unknown) => {
    record({ name: 'fatal', ok: false, ...errInfo(err) });
    process.exitCode = 1;
  })
  .finally(async () => {
    writeSummary();
    await client.close();
    await maxDispatcher.close();
    process.exit();
  });
