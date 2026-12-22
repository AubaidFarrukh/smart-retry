/** @format */

import { randomUUID } from 'crypto';
import type { RetryConfig } from './types';

export function generateId(): string {
  return randomUUID();
}

export function calculateDelay(
  baseDelay: number,
  attempt: number,
  backoff: 'exponential' | 'linear' | 'none',
  jitter?: RetryConfig['jitter']
): number {
  let delay: number;
  switch (backoff) {
    case 'exponential':
      delay = baseDelay * Math.pow(2, attempt - 1);
      break;
    case 'linear':
      delay = baseDelay * attempt;
      break;
    case 'none':
      delay = baseDelay;
      break;
    default:
      delay = baseDelay;
      break;
  }

  if (jitter) {
    delay = delay * (jitter === 'full' ? Math.random() : 0.5 + Math.random() * 0.5);
  }

  return delay;
}

export function parseRetryAfter(retryAfter: string | null): number | undefined {
  if (!retryAfter) {
    return undefined;
  }

  if (/^\d+$/.test(retryAfter)) {
    return Number(retryAfter) * 1000;
  }

  if (/^[+-]?\d*\.?\d+$/.test(retryAfter)) {
    return undefined;
  }

  const date = Date.parse(retryAfter);

  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }

  return undefined;
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

export function isIdempotentMethod(method?: string): boolean {
  if (!method) return true;
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

const FETCH_RETRYABLE_CAUSE_CODES = new Set([
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export function defaultShouldRetry(error: any, allowNonIdempotent = false): boolean {
  if (!error) return false;

  if (!allowNonIdempotent && !isIdempotentMethod(error.config?.method)) {
    return false;
  }

  if (
    error.code === 'ECONNREFUSED' ||
    error.code === 'ETIMEDOUT' ||
    error.code === 'ENOTFOUND' ||
    error.code === 'ECONNRESET' ||
    error.code === 'ECONNABORTED'
  ) {
    return true;
  }

  // Node's built-in fetch (undici) throws `TypeError('fetch failed')` and puts
  // the underlying network error on `cause`, so check its code as well.
  const causeCode = error.cause?.code;
  if (
    causeCode &&
    (FETCH_RETRYABLE_CAUSE_CODES.has(causeCode) || defaultShouldRetry({ code: causeCode }, true))
  ) {
    return true;
  }

  const status = error.response?.status;
  if (!status) return false;

  if (status === 408 || status === 429 || (status >= 500 && status < 600)) {
    return true;
  }

  return false;
}

/**
 * True when the error means the caller cancelled the request (fetch
 * `AbortController.abort()`, Axios `signal` / `CancelToken`), as opposed to the
 * request failing. Timeouts (`TimeoutError`) are not cancellations.
 */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === 'AbortError' || name === 'CanceledError' || code === 'ERR_CANCELED';
}

/**
 * True when the error carries a 4xx response other than 408 (timeout) or 429
 * (rate limit). The service is up and rejected this particular request, so it
 * says nothing bad about the service's health.
 */
export function isServiceAnswer(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null | undefined)?.response
    ?.status;
  return (
    typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The error an aborted signal carries, or a plain AbortError if it has none. */
export function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

/** Like `sleep`, but rejects with the abort reason as soon as `signal` fires. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return sleep(ms);
  }
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function getErrorMessage(error: any): string {
  if (error.response?.statusText) {
    return error.response.statusText;
  }
  if (error.message) {
    return error.message;
  }
  return String(error);
}

export function getStatusCode(error: any): number | undefined {
  return error.response?.status;
}

// Set by the HTTP client for one specific request and body; resending them on a
// replay (especially with a different body) produces a malformed request.
const TRANSPORT_HEADERS = new Set(['content-length', 'transfer-encoding', 'host', 'connection']);

/**
 * Turns request headers (a plain object or Axios's `AxiosHeaders`) into a plain
 * string record that is safe to store and replay: transport headers such as
 * `Content-Length` are dropped, and empty values are skipped.
 */
export function sanitizeLoggedHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }

  const source =
    typeof (headers as { toJSON?: unknown }).toJSON === 'function'
      ? (headers as { toJSON: () => unknown }).toJSON()
      : headers;

  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (
      value === undefined ||
      value === null ||
      value === false ||
      TRANSPORT_HEADERS.has(key.toLowerCase())
    ) {
      continue;
    }
    result[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }

  return Object.keys(result).length > 0 ? result : undefined;
}
