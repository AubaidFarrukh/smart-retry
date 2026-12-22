/** @format */
import {
  RetryConfig,
  RetryResult,
  RetryableFunction,
  FailedRequest,
  FileStoreConfig,
  FailureStore,
  ExecuteOptions,
  RetryConfigOverride,
} from './types';
import { FileStore } from './fileStore';
import { CircuitBreaker, CircuitState } from './circuitBreaker';
import { redactHeaders, survivesJson } from './loggedRequest';
import {
  isAbortError,
  isServiceAnswer,
  generateId,
  calculateDelay,
  defaultShouldRetry,
  sleep,
  getErrorMessage,
  getStatusCode,
  parseRetryAfter,
  sanitizeLoggedHeaders,
} from './utils';

const DEFAULT_MAX_DELAY_MS = 5 * 60 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;

function isFailureStore(store: unknown): store is FailureStore {
  if (typeof store !== 'object' || store === null) {
    return false;
  }
  const candidate = store as Record<string, unknown>;
  return (
    typeof candidate.save === 'function' &&
    typeof candidate.loadAll === 'function' &&
    typeof candidate.findById === 'function' &&
    typeof candidate.remove === 'function' &&
    typeof candidate.clear === 'function' &&
    typeof candidate.count === 'function'
  );
}

export class RetryManager {
  private config: Required<RetryConfig>;
  private hasCustomShouldRetry: boolean;
  private store: FailureStore;
  private circuitBreaker?: CircuitBreaker;

  /**
   * Creates a new RetryManager instance.
   *
   * @param config - Optional retry configuration.
   * @param storeOrPath - Optional custom FailureStore instance, or a file path
   *   for the default FileStore.
   * @param storeConfig - Optional file store configuration. FileStore-only:
   *   must not be provided with a custom FailureStore.
   */
  constructor(
    config: RetryConfig = {},
    storeOrPath?: string | FailureStore,
    storeConfig?: FileStoreConfig
  ) {
    this.config = {
      // Always make at least one attempt; 0 or negative values would otherwise
      // skip the loop entirely and crash while logging an undefined error.
      maxRetries: Math.max(1, config.maxRetries ?? 3),
      delay: config.delay ?? 2000,
      // Timers longer than MAX_TIMER_MS fire immediately, so never exceed it.
      maxDelay: Math.min(config.maxDelay ?? DEFAULT_MAX_DELAY_MS, MAX_TIMER_MS),
      backoff: config.backoff ?? 'exponential',
      shouldRetry: config.shouldRetry ?? ((error) => defaultShouldRetry(error, config.idempotent)),
      onRetry: config.onRetry ?? (() => {}),
      idempotent: config.idempotent ?? false,
      jitter: config.jitter ?? false,
      circuitBreaker: config.circuitBreaker ?? {},
      redactHeaders: config.redactHeaders ?? false,
      logBody: config.logBody ?? true,
    };

    this.hasCustomShouldRetry = config.shouldRetry !== undefined;

    if (typeof storeOrPath === 'string' || storeOrPath === undefined) {
      this.store = new FileStore(storeOrPath, storeConfig);
    } else if (isFailureStore(storeOrPath)) {
      if (storeConfig !== undefined) {
        throw new Error(
          'storeConfig is FileStore-only and cannot be used with a custom FailureStore'
        );
      }
      this.store = storeOrPath;
    } else {
      throw new TypeError('Expected a string file path or a FailureStore instance');
    }

    if (config.circuitBreaker) {
      this.circuitBreaker = new CircuitBreaker(config.circuitBreaker);
    }
  }

  private resolveConfig(override?: RetryConfigOverride): Required<RetryConfig> {
    if (!override) {
      return this.config;
    }
    const merged: Required<RetryConfig> = { ...this.config };
    for (const [key, value] of Object.entries(override)) {
      if (value !== undefined) {
        (merged as Record<string, unknown>)[key] = value;
      }
    }
    merged.maxRetries = Math.max(1, merged.maxRetries);
    merged.maxDelay = Math.min(merged.maxDelay, MAX_TIMER_MS);
    if (override.shouldRetry === undefined && !this.hasCustomShouldRetry) {
      // The client's shouldRetry is the default one, which closes over the
      // client's `idempotent` — rebuild it so an `idempotent` override counts.
      // A custom client shouldRetry is kept as-is (see hasCustomShouldRetry).
      merged.shouldRetry = (error) => defaultShouldRetry(error, merged.idempotent);
    }
    return merged;
  }

  async execute<T>(
    fn: RetryableFunction<T>,
    options: ExecuteOptions = {}
  ): Promise<RetryResult<T>> {
    const config = this.resolveConfig(options.retryConfig);
    if (this.circuitBreaker && !this.circuitBreaker.canAttempt()) {
      const error = new Error(
        'Circuit breaker is open — too many consecutive failures, failing fast'
      );
      (error as any).circuitOpen = true;

      return {
        success: false,
        error,
        attempts: 0,
        totalDuration: 0,
      };
    }

    const startTime = Date.now();
    let lastError: any;
    let attempts = 0;

    while (attempts < config.maxRetries) {
      attempts++;

      try {
        const data = await fn();
        const totalDuration = Date.now() - startTime;

        this.circuitBreaker?.recordSuccess();

        return {
          success: true,
          data,
          attempts,
          totalDuration,
        };
      } catch (error) {
        lastError = error;

        // A request the caller cancelled isn't a failure: stop straight away,
        // without retrying, logging it, or counting it against the circuit breaker.
        if (isAbortError(error)) {
          return {
            success: false,
            error,
            attempts,
            totalDuration: Date.now() - startTime,
          };
        }

        if (!config.shouldRetry(error)) {
          break;
        }

        if (attempts < config.maxRetries) {
          const retryAfter = (error as any).response?.headers?.get?.('retry-after');
          const retryAfterDelay = parseRetryAfter(retryAfter);

          // The server won't be ready within the longest wait we allow.
          if (retryAfterDelay !== undefined && retryAfterDelay > config.maxDelay) {
            break;
          }

          const delay =
            retryAfterDelay ??
            Math.min(
              calculateDelay(config.delay, attempts, config.backoff, config.jitter),
              config.maxDelay
            );
          config.onRetry(attempts, error);
          await sleep(delay);
        }
      }
    }

    const totalDuration = Date.now() - startTime;

    if (isServiceAnswer(lastError)) {
      this.circuitBreaker?.recordSuccess();
    } else {
      this.circuitBreaker?.recordFailure();
    }
    if (options.logFailure ?? true) {
      await this.logFailure(
        fn,
        lastError,
        attempts,
        totalDuration,
        options.describeRequest,
        config
      );
    }

    return {
      success: false,
      error: lastError,
      attempts,
      totalDuration,
    };
  }

  getCircuitState(): CircuitState | undefined {
    return this.circuitBreaker?.getState();
  }

  private async logFailure(
    fn: RetryableFunction<any>,
    error: any,
    attempts: number,
    totalDuration: number,
    describeRequest?: ExecuteOptions['describeRequest'],
    config: Required<RetryConfig> = this.config
  ): Promise<void> {
    try {
      const failedRequest: FailedRequest = {
        id: generateId(),
        url: this.extractUrl(fn, error),
        method: this.extractMethod(error),
        headers: sanitizeLoggedHeaders(error.config?.headers),
        body: error.config?.data,
        error: getErrorMessage(error),
        statusCode: getStatusCode(error),
        attempts,
        totalDuration,
        timestamp: new Date().toISOString(),
        ...describeRequest?.(error),
      };

      failedRequest.headers = redactHeaders(failedRequest.headers, config.redactHeaders);

      if (!config.logBody) {
        if (failedRequest.body !== undefined && failedRequest.body !== null) {
          failedRequest.bodyOmitted = true;
        }
        delete failedRequest.body;
      } else if (!survivesJson(failedRequest.body)) {
        failedRequest.bodyNotSerializable = true;
      }

      await this.store.save(failedRequest);
    } catch {
      // best-effort logging; ignore write failures
    }
  }

  private extractUrl(fn: RetryableFunction<any>, error: any): string {
    if (error.config?.url) {
      return error.config.url;
    }
    if (error.request?.path) {
      return error.request.path;
    }
    return 'unknown';
  }

  private extractMethod(error: any): string {
    return error.config?.method?.toUpperCase() || 'GET';
  }

  async getFailedRequests(): Promise<FailedRequest[]> {
    return this.store.loadAll();
  }

  async getFailedRequest(id: string): Promise<FailedRequest | undefined> {
    return this.store.findById(id);
  }

  async clearFailedRequests(): Promise<void> {
    await this.store.clear();
  }

  async removeFailedRequest(id: string): Promise<boolean> {
    return this.store.remove(id);
  }

  async getFailedRequestCount(): Promise<number> {
    return this.store.count();
  }

  /**
   * Returns the file path where failures are logged, or undefined if using
   * a non-file FailureStore.
   */
  getLogFilePath(): string | undefined {
    if (this.store instanceof FileStore) {
      return this.store.getFilePath();
    }
    return undefined;
  }
}
