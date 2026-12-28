/**
 * Shared network resilience helpers safe for both main-thread and Web Worker contexts.
 * Zero DOM dependencies and zero passive side effects.
 */

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

function parseSafeFetchUrl(rawUrl: string): URL {
  const base =
    typeof location !== 'undefined' && typeof location.href === 'string'
      ? location.href
      : 'https://baric.app/';
  const parsed = new URL(rawUrl, base);
  if (parsed.username || parsed.password) {
    throw new TypeError('Credentials in fetch URL are not allowed');
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new TypeError(`Disallowed fetch protocol: ${parsed.protocol}`);
  }
  return parsed;
}

/**
 * Performs `fetch` with a hard timeout that composes cleanly with an optional
 * caller-supplied `AbortSignal`, guaranteeing zero leaked timers or abort listeners.
 */
export function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 10_000,
): Promise<Response> {
  const externalSignal = init.signal;
  if (externalSignal?.aborted) {
    const reason =
      externalSignal.reason !== undefined
        ? externalSignal.reason
        : new DOMException('The operation was aborted.', 'AbortError');
    return Promise.reject(reason);
  }

  let safeUrl: URL;
  try {
    safeUrl = parseSafeFetchUrl(url);
  } catch (err) {
    return Promise.reject(err);
  }

  const ctrl = new AbortController();
  let timedOut = false;

  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          ctrl.abort(
            new DOMException(`Request timed out after ${Math.round(timeoutMs)}ms`, 'TimeoutError'),
          );
        }, timeoutMs)
      : null;

  const onExternalAbort = () => {
    const reason =
      externalSignal?.reason !== undefined
        ? externalSignal.reason
        : new DOMException('The operation was aborted.', 'AbortError');
    ctrl.abort(reason);
  };

  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  return fetch(safeUrl.href, { ...init, signal: ctrl.signal })
    .catch((err) => {
      if (timedOut && err instanceof Error && err.name === 'AbortError') {
        throw new DOMException(
          `Request timed out after ${Math.round(timeoutMs)}ms`,
          'TimeoutError',
        );
      }
      throw err;
    })
    .finally(() => {
      if (timer !== null) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    });
}

/**
 * Parses a Response body as JSON, returning `null` on malformed/empty payloads instead of throwing.
 */
export async function safeParseJson<T = unknown>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}
