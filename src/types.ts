/** @format */

import { CircuitBreakerConfig } from './circuitBreaker';

export interface RetryConfig {
  /**
   * Total attempts, including the first call. `maxRetries: 3` means one
   * initial call plus two retries, so the delay runs at most twice.
   * Default: 3.
   */
  maxRetries?: number;
  delay?: number;
  /**
   * Longest wait between attempts, in milliseconds. Backoff delays are capped at
   * this value. If a `Retry-After` header asks for longer, the request fails
   * straight away instead of waiting or retrying too early.
   * Default: 300000 (5 minutes)
   */
  maxDelay?: number;
  backoff?: 'exponential' | 'linear' | 'none';
  shouldRetry?: (error: any) => boolean;
  onRetry?: (attempt: number, error: any) => void;
  /**
   * By default, requests using a non-idempotent method (POST, PATCH) are not
   * retried, since the server may have already processed the request before
   * the response was lost. Set to `true` to retry them anyway (e.g. if your
   * endpoint is safe to call multiple times, such as via an idempotency key).
   */
  idempotent?: boolean;
  /**
   * Adds randomization to retry delay to prevent thundering-herd issues.
   * `true` or `equal` randomizes between 50% and 100% of the computed delay.
   * `full` randomizes between 0% and 100%.
   * Default: false
   */
  jitter?: boolean | 'full' | 'equal';
  /**
   * Trips the circuit open after too many consecutive failures, so calls
   * fail fast instead of retrying against a service that's fully down.
   * Off by default; pass an object (even `{}`) to enable with defaults.
   */
  circuitBreaker?: CircuitBreakerConfig;
  /**
   * Replaces the values of sensitive headers with `[REDACTED]` in the failure
   * log. `true` covers common ones such as `Authorization`, `Cookie` and
   * `X-Api-Key`; pass an array to cover more names as well. A redacted request
   * can only be replayed if you pass those headers again.
   * Doesn't affect the URL or the body.
   * Default: false
   */
  redactHeaders?: boolean | string[];
  /**
   * Save request bodies to the failure log. With `false`, a request that had a
   * body can only be replayed if you pass the body again.
   * Default: true
   */
  logBody?: boolean;
  /**
   * Encode and save `FormData`, `Blob`, `File`, `ArrayBuffer`, `DataView`,
   * `Buffer`, and typed-array request bodies in the failure log (as base64) so
   * they can be replayed from JSON stores. Raw uploaded/binary request data is
   * written to the log and fields inside `FormData` bodies are not redacted.
   * `URLSearchParams`, `SharedArrayBuffer`, streams, and `Request` bodies are
   * still left unserialized.
   * Default: false
   */
  logBinaryBodies?: boolean;
  /**
   * Maximum raw body size (in bytes, before base64 encoding) saved when
   * `logBinaryBodies` is enabled. Bodies exceeding this limit fall back to
   * `bodyNotSerializable: true`.
   * Default: 1048576 (1 MiB)
   */
  maxBinaryBodyBytes?: number;
}

export type FormDataEncodedEntry =
  | { name: string; kind: 'string'; value: string }
  | { name: string; kind: 'blob'; mimeType: string; filename?: string; data: string };

export type EncodedRequestBody =
  | { version: 1; kind: 'blob'; mimeType: string; data: string }
  | {
      version: 1;
      kind: 'file';
      name: string;
      mimeType: string;
      lastModified?: number;
      data: string;
    }
  | { version: 1; kind: 'arraybuffer'; data: string }
  | { version: 1; kind: 'buffer'; data: string }
  | { version: 1; kind: 'dataview'; data: string }
  | { version: 1; kind: 'typedarray'; arrayType: string; data: string }
  | { version: 1; kind: 'formdata'; entries: FormDataEncodedEntry[] };

export interface FailedRequest {
  id: string;
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: any;
  /**
   * Encoded JSON representation of a `FormData`, `Blob`, `File`, or binary
   * request body, saved when `logBinaryBodies` is enabled and the body fits
   * within `maxBinaryBodyBytes`.
   */
  encodedBody?: EncodedRequestBody;
  /**
   * Set when the body can't be stored as JSON (`FormData`, `Blob`, binary data,
   * `URLSearchParams` or a stream). Unless the store kept the original object,
   * `replay()` refuses the entry until the body is passed again.
   */
  bodyNotSerializable?: boolean;
  /** Set when the request had a body that wasn't saved because `logBody` is `false`. */
  bodyOmitted?: boolean;
  error: string;
  statusCode?: number;
  attempts: number;
  totalDuration: number;
  timestamp: string;
}

export interface RetryResult<T> {
  success: boolean;
  data?: T;
  error?: any;
  attempts: number;
  totalDuration: number;
}

export interface FileStoreConfig {
  maxFileSizeBytes?: number;
  maxFiles?: number;
}

/**
 * Pluggable failure-log storage interface.
 *
 * Implementations persist and query failed HTTP requests that have exhausted
 * all retry attempts.
 *
 * Concurrency note: Implementations own their concurrency safety for concurrent
 * save() calls; read-modify-write stores must serialize internally.
 */
export interface FailureStore {
  /**
   * Persists a failed request that has exhausted all retries.
   *
   * @param request - The failed request details to log.
   * @returns A promise that resolves when the request has been saved.
   */
  save(request: FailedRequest): Promise<void>;

  /**
   * Loads all failed requests currently held in the store.
   *
   * @returns A promise that resolves with an array of all failed requests.
   */
  loadAll(): Promise<FailedRequest[]>;

  /**
   * Finds a specific failed request by its unique identifier.
   *
   * @param id - The ID of the failed request to find.
   * @returns A promise that resolves with the failed request, or undefined if not found.
   */
  findById(id: string): Promise<FailedRequest | undefined>;

  /**
   * Removes a failed request by its unique identifier.
   *
   * @param id - The ID of the failed request to remove.
   * @returns A promise that resolves with true if the entry was removed, or false if not found.
   */
  remove(id: string): Promise<boolean>;

  /**
   * Removes all failed requests from the store.
   *
   * @returns A promise that resolves when the store has been cleared.
   */
  clear(): Promise<void>;

  /**
   * Returns the total count of failed requests currently held in the store.
   *
   * @returns A promise that resolves with the count of stored failed requests.
   */
  count(): Promise<number>;
}

export type RetryableFunction<T> = () => Promise<T>;

/** Per-call options for `RetryManager.execute()`. */
export interface ExecuteOptions {
  /**
   * Save the request to the failure store if every attempt fails. Default: true.
   * Replays pass `false`, so a replay that fails again doesn't add a duplicate
   * entry (the original entry stays in the log).
   */
  logFailure?: boolean;
  /**
   * Overrides parts of what's saved to the failure log, derived from the final
   * error. `AxiosRetry` uses this to record the full URL, including `baseURL`
   * and query `params`, so the entry can be replayed.
   */
  describeRequest?: (
    error: unknown
  ) => Partial<Pick<FailedRequest, 'url' | 'method' | 'headers' | 'body'>>;
}

export interface ReplayOptions {
  /**
   * Non-idempotent methods (POST, PATCH) are refused by default, since the
   * original request may have already been processed before it was logged
   * as failed — replaying it blindly can duplicate a side effect. Pass
   * `true` to replay anyway.
   */
  force?: boolean;
  /** Remove the entry from the failure log once replayed successfully. Default: true */
  removeOnSuccess?: boolean;
  /** Replace all the logged headers for this replay only. */
  headers?: Record<string, string>;
  /**
   * Add or replace individual headers for this replay only, keeping the other
   * logged ones. Use this to pass back headers hidden by `redactHeaders`.
   */
  addHeaders?: Record<string, string>;
  /** Override the logged body for this replay only. */
  body?: any;
}

export interface ReplayAllOptions extends ReplayOptions {
  /** Only replay logged requests matching this method (e.g. "GET"). */
  method?: string;
  /** Only replay logged requests that failed with this status code. */
  statusCode?: number;
  /** Report what would be replayed without making any requests. */
  dryRun?: boolean;
}

export interface ReplayResult {
  id: string;
  url: string;
  method: string;
  success: boolean;
  skipped?: boolean;
  error?: any;
}
