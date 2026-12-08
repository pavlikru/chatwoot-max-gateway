import type { DownloadFailure } from '../types.js';

/**
 * A file could not be fetched. `failure` is what callers branch on (read structurally in `core/`);
 * the message never carries the URL or its query (signed links, D11).
 */
export class DownloadError extends Error {
  override readonly name = 'DownloadError';
  constructor(
    readonly failure: DownloadFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Body of a 2xx answer into memory, refusing more than `maxBytes` by `Content-Length` and while
 * streaming. `abort` cancels the underlying request when the limit is hit.
 */
export async function readCapped(
  res: { headers: { get(name: string): string | null }; body: AsyncIterable<Uint8Array> | null },
  maxBytes: number,
  abort: () => void,
  label: string,
): Promise<Buffer> {
  const tooLarge = () => {
    abort();
    return new DownloadError('too_large', `${label}: file too large (> ${maxBytes} bytes)`);
  };
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw tooLarge();
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** `type/subtype; params` → `type/subtype`, or octet-stream. */
export function mimeOf(contentType: string | null): string {
  return contentType?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
}

/** Last path segment when it looks like a file name (has a dot), URL-decoded. */
export function filenameFromUrl(url: string): string | undefined {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last && last.includes('.') ? decodeURIComponent(last) : undefined;
  } catch {
    return undefined;
  }
}
