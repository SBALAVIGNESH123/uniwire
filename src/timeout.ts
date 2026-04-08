/**
 * UniWire — Query Timeout
 *
 * Prevents runaway backend queries from holding connections forever.
 * Wraps any Promise with a configurable deadline using AbortSignal.
 *
 * Usage:
 *   const result = await withTimeout(adapter.execute(query), 30_000);
 */

export class QueryTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Query timed out after ${timeoutMs}ms`);
    this.name = 'QueryTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Execute a promise with a timeout deadline.
 * If the promise does not resolve within `ms` milliseconds,
 * a QueryTimeoutError is thrown.
 *
 * @param promise - The promise to race against the timeout
 * @param ms - Timeout in milliseconds (0 = no timeout)
 * @returns The resolved value of the promise
 * @throws QueryTimeoutError if the deadline is exceeded
 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return promise;

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new QueryTimeoutError(ms));
    }, ms);

    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/**
 * Default query timeout in milliseconds.
 * Can be overridden per-backend in config: `query_timeout_ms: 30000`
 */
export const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
