/** D6.3: waits before retry 1…5 on a retryable error (429, 5xx, network). */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];
/** A server-sent `Retry-After` replaces the scheduled wait, but never beyond this. */
export const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Fields of the MAX client errors the core branches on, read structurally so `core/` does not
 * import `max/` (`MaxApiError` has all of them, `MaxNetworkError` only `retryable`).
 */
export interface ErrorInfo {
  status?: number;
  code?: string;
  retryable: boolean;
  retryAfterMs?: number;
}

export function errorInfo(err: unknown): ErrorInfo {
  const e = (typeof err === 'object' && err !== null ? err : {}) as Record<string, unknown>;
  return {
    status: typeof e.status === 'number' ? e.status : undefined,
    code: typeof e.code === 'string' ? e.code : undefined,
    retryable: e.retryable === true,
    retryAfterMs: typeof e.retryAfterMs === 'number' ? e.retryAfterMs : undefined,
  };
}

/**
 * Run `attempt`, retrying retryable errors on {@link RETRY_DELAYS_MS}. Non-retryable errors and
 * the last failure are rethrown. `signal` cancels the waits (and any attempt not yet started) by
 * rejecting with `signal.reason`; an attempt already in flight is left to finish.
 */
export async function withRetry<T>(
  attempt: () => Promise<T>,
  opts: { signal: AbortSignal; onRetry?: (err: unknown, delayMs: number, retry: number) => void },
): Promise<T> {
  for (let retry = 0; ; retry++) {
    opts.signal.throwIfAborted();
    try {
      return await attempt();
    } catch (err) {
      const info = errorInfo(err);
      const scheduled = RETRY_DELAYS_MS[retry];
      if (!info.retryable || scheduled === undefined) throw err;
      const delayMs =
        info.retryAfterMs === undefined
          ? scheduled
          : Math.min(info.retryAfterMs, MAX_RETRY_AFTER_MS);
      opts.onRetry?.(err, delayMs, retry + 1);
      await sleep(delayMs, opts.signal);
    }
  }
}

/** `setTimeout` + abort listener (fake timers do not drive `timers/promises`). */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
