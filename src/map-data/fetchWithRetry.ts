// Shared fetch policy for map tiles + DEM (08 section 3.5): per-attempt
// timeout, retry network/timeout/429/5xx with capped backoff + jitter,
// no retry on other 4xx or caller abort. Used by TileService and elevation.

export interface FetchRetryOptions {
  timeoutMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
  /** Injectable for tests; defaults to setTimeout / Math.random. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export class FetchFailedError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'FetchFailedError';
    this.status = status;
  }
}

const BACKOFF_MS = [800, 2000, 5000, 15000];

function attemptSignal(timeoutMs: number, caller?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onCallerAbort = () => ctl.abort();
  if (caller) {
    if (caller.aborted) ctl.abort();
    else caller.addEventListener('abort', onCallerAbort, { once: true });
  }
  return {
    signal: ctl.signal,
    cleanup: () => {
      window.clearTimeout(timer);
      if (caller) caller.removeEventListener('abort', onCallerAbort);
      void timedOut;
    },
  };
}

/**
 * Fetch with timeout/retry. Resolves with the Response for 2xx (and for
 * non-retryable 4xx, returned as-is so callers can treat e.g. 404-empty as
 * they choose — callers that need hard success should check `res.ok`).
 * Throws FetchFailedError after the final retryable failure, or the
 * caller's abort reason when the caller aborts.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: FetchRetryOptions = {},
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? 12000;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 5);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => window.setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
    const { signal, cleanup } = attemptSignal(timeoutMs, opts.signal);
    try {
      const res = await fetch(url, { ...init, signal });
      cleanup();
      if (res.ok) return res;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable) return res; // e.g. 404: caller decides (empty-tile semantics)
      lastError = new FetchFailedError(`HTTP ${res.status} for ${url}`, res.status);
    } catch (e) {
      cleanup();
      if (opts.signal?.aborted) throw e;
      lastError = e;
    }
    if (attempt < maxAttempts) {
      const base = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)];
      const jittered = base * (1 + (random() - 0.5) * 0.5); // ±25%
      await sleep(jittered);
    }
  }
  throw lastError instanceof FetchFailedError
    ? lastError
    : new FetchFailedError(`fetch failed for ${url}: ${String((lastError as Error)?.message ?? lastError)}`);
}
