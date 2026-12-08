import { readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { Agent, FormData, fetch } from 'undici';
import { z } from 'zod';
import type { Logger } from '../logger.js';
import type { DownloadedFile } from '../types.js';
import { filenameFromUrl } from '../util/download.js';
import { parseMaxJson } from './json.js';
import {
  chatSchema,
  subscriptionSchema,
  uploadEndpointSchema,
  userWithPhotoSchema,
  videoDetailsSchema,
  type MaxChat,
  type MaxSubscription,
  type MaxUserWithPhoto,
  type MaxVideoDetails,
} from './types.js';

/** Same relative path from `src/max/` (tsx), `dist/max/` and `/app/dist/max/` (Docker). */
const CA_PATH = fileURLToPath(new URL('../../certs/russian_trusted_root_ca.pem', import.meta.url));

/**
 * D3: TLS agent trusting Node's bundled roots plus the Минцифры root, used only for MAX hosts.
 * Global `fetch` (Chatwoot) keeps the default trust store.
 */
export function createMaxDispatcher(): Agent {
  return new Agent({ connect: { ca: [...rootCertificates, readFileSync(CA_PATH, 'utf8')] } });
}

/** MAX answered with an error: non-2xx, or HTTP 200 with `success:false`. Branch on `code`. */
export class MaxApiError extends Error {
  override readonly name = 'MaxApiError';
  readonly retryable: boolean;
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly retryAfterMs?: number,
    /** Response header names (no values), for diagnostics such as the M1 rate-limit probe. */
    readonly headerNames?: string[],
  ) {
    super(message);
    this.retryable = status === 429 || status >= 500;
  }
}

/** The request did not get an HTTP answer (connect/TLS failure, reset, timeout). Always retryable. */
export class MaxNetworkError extends Error {
  override readonly name = 'MaxNetworkError';
  readonly retryable = true;
}

export type UploadType = 'image' | 'video' | 'audio' | 'file';
export type SenderAction =
  'typing_on' | 'sending_photo' | 'sending_video' | 'sending_audio' | 'sending_file';

/** Attachment in an outgoing message (AttachmentRequest in the schema). */
export type OutAttachment =
  | {
      type: 'image';
      payload: { token?: string; url?: string; photos?: Record<string, { token: string }> };
    }
  | { type: 'video' | 'audio' | 'file'; payload: { token: string } };

export interface OutMessage {
  text?: string;
  attachments?: OutAttachment[];
  format?: 'markdown' | 'html';
  replyToMid?: string;
  notify?: boolean;
}

/**
 * Upload response. Per the docs: `image` → `{ photos: { <id>: { token } } }`, `file` → `{ token }`,
 * `video`/`audio` → the token comes from `getUploadUrl` and the body may not even be JSON.
 * Not verified live yet (M1 item 8), hence loose.
 */
export interface UploadResult {
  token?: string;
  photos?: Record<string, { token: string }>;
}

export interface MaxClient {
  getMe(): Promise<MaxUserWithPhoto>;
  getUpdates(
    params: { marker?: string; timeoutSec?: number; limit?: number; types?: readonly string[] },
    signal?: AbortSignal,
  ): Promise<{ updates: unknown[]; marker: string | null }>;
  getSubscriptions(): Promise<MaxSubscription[]>;
  subscribe(params: { url: string; updateTypes: readonly string[]; secret: string }): Promise<void>;
  unsubscribe(url: string): Promise<void>;
  sendMessage(
    to: { userId: string } | { chatId: string },
    body: OutMessage,
  ): Promise<{ mid: string }>;
  deleteMessage(mid: string): Promise<void>;
  sendAction(chatId: string, action: SenderAction): Promise<void>;
  getChat(chatId: string): Promise<MaxChat>;
  getVideo(videoToken: string): Promise<MaxVideoDetails>;
  getUploadUrl(type: UploadType): Promise<{ url: string; token?: string }>;
  uploadFile(
    uploadUrl: string,
    file: { data: Buffer; filename: string; contentType?: string },
    timeoutMs?: number,
  ): Promise<UploadResult>;
  download(url: string, opts: { maxBytes: number; timeoutMs: number }): Promise<DownloadedFile>;
  /**
   * Authorized Bot API call returning the parsed JSON as-is (int64-safe), with the same error
   * model. For diagnostics (M1 probes) where typed methods strip fields; not for product code.
   */
  raw(
    method: string,
    path: string,
    req?: { query?: Record<string, string | undefined>; body?: unknown },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface MaxClientOptions {
  apiUrl: string;
  token: string;
  logger: Logger;
  /** Per-request timeout; `getUpdates` adds the long-poll time on top. Default 15 s. */
  timeoutMs?: number;
}

const sendResultSchema = z.object({ message: z.object({ body: z.object({ mid: z.string() }) }) });
const updateListSchema = z.object({
  updates: z.array(z.unknown()),
  marker: z.union([z.number(), z.string()]).nullish(),
});
const uploadResultSchema = z.object({
  token: z.string().optional(),
  photos: z.record(z.object({ token: z.string() })).optional(),
});

const LONG_POLL_MARGIN_MS = 10_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;

export function createMaxClient(opts: MaxClientOptions): MaxClient {
  const apiUrl = opts.apiUrl.replace(/\/+$/, '');
  const defaultTimeout = opts.timeoutMs ?? 15_000;
  const log = opts.logger;
  const dispatcher = createMaxDispatcher();

  /** One HTTP exchange to any MAX host. Never logs the query string, body or token. */
  async function exchange(
    method: string,
    url: URL,
    init: { headers?: Record<string, string>; body?: string | FormData },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<HttpAnswer> {
    const label = `${method} ${url.host}${url.pathname}`;
    const started = Date.now();
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: init.headers,
        body: init.body,
        dispatcher,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const text = await res.text();
      log.debug({ req: label, status: res.status, ms: Date.now() - started }, 'max request');
      return { status: res.status, headers: res.headers, text, label };
    } catch (err) {
      if (signal?.aborted) throw signal.reason; // caller cancelled (shutdown): not a MAX failure
      const reason = timeout.aborted ? 'timeout' : causeCode(err);
      log.debug({ req: label, reason, ms: Date.now() - started }, 'max request failed');
      throw new MaxNetworkError(`MAX ${label} network error: ${reason}`, { cause: err });
    }
  }

  async function call(
    method: string,
    path: string,
    req: {
      query?: Record<string, string | undefined>;
      body?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const url = new URL(apiUrl + path);
    for (const [k, v] of Object.entries(req.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, v);
    }
    // MAX wants the raw token, no `Bearer`; never in the query string.
    const headers: Record<string, string> = { authorization: opts.token };
    if (req.body !== undefined) headers['content-type'] = 'application/json';
    const res = await exchange(
      method,
      url,
      { headers, body: req.body === undefined ? undefined : JSON.stringify(req.body) },
      req.timeoutMs ?? defaultTimeout,
      req.signal,
    );
    return checkResponse(res);
  }

  const ok = async (p: Promise<unknown>): Promise<void> => void (await p);

  return {
    async getMe() {
      return parseOrThrow(userWithPhotoSchema, await call('GET', '/me'), 'GET /me');
    },

    async getUpdates(params, signal) {
      const timeoutSec = params.timeoutSec ?? 30;
      const raw = await call('GET', '/updates', {
        query: {
          marker: params.marker,
          timeout: String(timeoutSec),
          limit: params.limit === undefined ? undefined : String(params.limit),
          types: params.types?.join(','),
        },
        timeoutMs: timeoutSec * 1000 + LONG_POLL_MARGIN_MS,
        signal,
      });
      const list = parseOrThrow(updateListSchema, raw, 'GET /updates');
      return { updates: list.updates, marker: list.marker == null ? null : String(list.marker) };
    },

    async getSubscriptions() {
      const raw = await call('GET', '/subscriptions');
      return parseOrThrow(
        z.object({ subscriptions: z.array(subscriptionSchema) }),
        raw,
        'GET /subscriptions',
      ).subscriptions;
    },

    subscribe: ({ url, updateTypes, secret }) =>
      ok(call('POST', '/subscriptions', { body: { url, update_types: updateTypes, secret } })),

    unsubscribe: (url) => ok(call('DELETE', '/subscriptions', { query: { url } })),

    async sendMessage(to, body) {
      const raw = await call('POST', '/messages', {
        query: 'userId' in to ? { user_id: to.userId } : { chat_id: to.chatId },
        body: {
          text: body.text,
          attachments: body.attachments,
          format: body.format,
          notify: body.notify,
          link: body.replyToMid ? { type: 'reply', mid: body.replyToMid } : undefined,
        },
      });
      return { mid: parseOrThrow(sendResultSchema, raw, 'POST /messages').message.body.mid };
    },

    deleteMessage: (mid) => ok(call('DELETE', '/messages', { query: { message_id: mid } })),

    sendAction: (chatId, action) =>
      ok(call('POST', `/chats/${encodeURIComponent(chatId)}/actions`, { body: { action } })),

    async getChat(chatId) {
      const raw = await call('GET', `/chats/${encodeURIComponent(chatId)}`);
      return parseOrThrow(chatSchema, raw, 'GET /chats/{id}');
    },

    async getVideo(videoToken) {
      const raw = await call('GET', `/videos/${encodeURIComponent(videoToken)}`);
      return parseOrThrow(videoDetailsSchema, raw, 'GET /videos/{token}');
    },

    async getUploadUrl(type) {
      const raw = await call('POST', '/uploads', { query: { type } });
      const ep = parseOrThrow(uploadEndpointSchema, raw, 'POST /uploads');
      return ep.token ? { url: ep.url, token: ep.token } : { url: ep.url };
    },

    async uploadFile(uploadUrl, file, timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS) {
      const form = new FormData();
      form.append(
        'data',
        new Blob([new Uint8Array(file.data)], {
          type: file.contentType ?? 'application/octet-stream',
        }),
        file.filename,
      );
      // No Authorization: the upload URL is a CDN host, not the Bot API.
      const res = await exchange('POST', new URL(uploadUrl), { body: form }, timeoutMs);
      if (res.status < 200 || res.status >= 300) return checkResponse(res) as never;
      let parsed: unknown;
      try {
        parsed = parseMaxJson(res.text);
      } catch {
        return {}; // non-JSON 2xx body: for video/audio the token comes from getUploadUrl
      }
      const result = uploadResultSchema.safeParse(parsed);
      return result.success ? result.data : {};
    },

    async download(url, { maxBytes, timeoutMs }) {
      const target = new URL(url);
      const label = `GET ${target.host}${target.pathname}`;
      const timeout = AbortSignal.timeout(timeoutMs);
      const controller = new AbortController();
      let res;
      try {
        res = await fetch(target, {
          dispatcher,
          signal: AbortSignal.any([timeout, controller.signal]),
        });
      } catch (err) {
        throw new MaxNetworkError(
          `MAX ${label} network error: ${timeout.aborted ? 'timeout' : causeCode(err)}`,
          { cause: err },
        );
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new MaxApiError(`MAX ${label} failed: HTTP ${res.status}`, res.status, undefined);
      }
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > maxBytes) {
        controller.abort();
        throw new Error(`MAX ${label}: file too large (${declared} > ${maxBytes} bytes)`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of res.body ?? []) {
          size += chunk.byteLength;
          if (size > maxBytes) {
            controller.abort();
            throw new Error(`MAX ${label}: file too large (> ${maxBytes} bytes)`);
          }
          chunks.push(Buffer.from(chunk));
        }
      } catch (err) {
        if (controller.signal.aborted) throw err;
        throw new MaxNetworkError(
          `MAX ${label} network error: ${timeout.aborted ? 'timeout' : causeCode(err)}`,
          { cause: err },
        );
      }
      return {
        filename: filenameFromUrl(url) ?? 'file',
        mimeType:
          res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
        bytes: Buffer.concat(chunks),
      };
    },

    raw: (method, path, req) => call(method, path, req),

    close: () => dispatcher.close(),
  };
}

interface HttpAnswer {
  status: number;
  headers: { get(name: string): string | null; keys(): Iterable<string> };
  text: string;
  /** `METHOD host/path`: no query string, safe to log. */
  label: string;
}

/** Parsed JSON of a successful answer, or a {@link MaxApiError} (non-2xx, `success:false`, non-JSON). */
function checkResponse(res: HttpAnswer): unknown {
  const isOk = res.status >= 200 && res.status < 300;
  let body: unknown;
  let parsed = true;
  try {
    body = res.text === '' ? undefined : parseMaxJson(res.text);
  } catch {
    parsed = false;
  }
  const obj = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  if (isOk && parsed && obj.success !== false) return body;

  const code = typeof obj.code === 'string' && obj.code !== '' ? obj.code : undefined;
  const what = !isOk ? `HTTP ${res.status}` : parsed ? 'success:false' : 'non-JSON response';
  throw new MaxApiError(
    `MAX ${res.label} failed: ${what}${code ? ` ${code}` : ''}`,
    res.status,
    code,
    // The server's `message` is left out on purpose: it may echo the request text.
    parseRetryAfter(res.headers.get('retry-after')),
    [...res.headers.keys()],
  );
}

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown, what: string): z.output<S> {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const paths = r.error.issues.map((i) => i.path.join('.') || '(root)').join(', ');
  throw new MaxApiError(`MAX ${what}: unexpected response shape at ${paths}`, 200, undefined);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** Short, secret-free reason from a fetch failure (e.g. `ECONNREFUSED`, `CERT_HAS_EXPIRED`). */
function causeCode(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown; name?: unknown } } | undefined)?.cause;
  if (typeof cause?.code === 'string') return cause.code;
  if (typeof cause?.name === 'string') return cause.name;
  return err instanceof Error ? err.name : 'unknown';
}
