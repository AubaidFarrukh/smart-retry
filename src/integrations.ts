/** @format */

import type { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { RetryManager } from './retryManager';
import {
  RetryConfig,
  ReplayOptions,
  ReplayAllOptions,
  ReplayResult,
  FailureStore,
  ExecuteOptions,
  RetryConfigOverride,
} from './types';
import { getReplayPayload } from './loggedRequest';
import { isIdempotentMethod } from './utils';

function loadAxios(): AxiosInstance {
  try {
    return require('axios');
  } catch {
    throw new Error(
      "AxiosRetry requires the 'axios' package. Install it with `npm install axios`."
    );
  }
}

export class AxiosRetry {
  private retryManager: RetryManager;
  private axios: AxiosInstance;

  /**
   * Creates an AxiosRetry instance with an optional custom FailureStore or log file path.
   *
   * @param config - Optional retry configuration.
   * @param storeOrPath - Optional custom FailureStore instance or file path for the failure log.
   */
  constructor(config?: RetryConfig, storeOrPath?: string | FailureStore) {
    this.retryManager = new RetryManager(config, storeOrPath);
    this.axios = loadAxios();
  }

  async request<T = any>(
    config: AxiosRequestConfig,
    retryConfig?: RetryConfigOverride
  ): Promise<AxiosResponse<T>> {
    return this.send<T>(config, {
      retryConfig,
      // Log the full URL (baseURL + url + params) so the entry can be replayed as-is.
      describeRequest: (error) => {
        const failedConfig = (error as { config?: AxiosRequestConfig } | undefined)?.config;
        const uri = this.axios.getUri?.(failedConfig ?? config);
        return typeof uri === 'string' && uri ? { url: uri } : {};
      },
    });
  }

  private async send<T>(
    config: AxiosRequestConfig,
    executeOptions: ExecuteOptions
  ): Promise<AxiosResponse<T>> {
    const result = await this.retryManager.execute<AxiosResponse<T>>(
      () => this.axios.request(config),
      executeOptions
    );

    if (!result.success) {
      throw result.error;
    }

    return result.data!;
  }

  async get<T = any>(
    url: string,
    config?: AxiosRequestConfig,
    retryConfig?: RetryConfigOverride
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'GET', url }, retryConfig);
  }

  async post<T = any>(
    url: string,
    data?: any,
    config?: AxiosRequestConfig,
    retryConfig?: RetryConfigOverride
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'POST', url, data }, retryConfig);
  }

  async put<T = any>(
    url: string,
    data?: any,
    config?: AxiosRequestConfig,
    retryConfig?: RetryConfigOverride
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'PUT', url, data }, retryConfig);
  }

  async delete<T = any>(
    url: string,
    config?: AxiosRequestConfig,
    retryConfig?: RetryConfigOverride
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'DELETE', url }, retryConfig);
  }

  async patch<T = any>(
    url: string,
    data?: any,
    config?: AxiosRequestConfig,
    retryConfig?: RetryConfigOverride
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'PATCH', url, data }, retryConfig);
  }

  getRetryManager(): RetryManager {
    return this.retryManager;
  }

  async replay<T = any>(id: string, options: ReplayOptions = {}): Promise<AxiosResponse<T>> {
    const failed = await this.retryManager.getFailedRequest(id);

    if (!failed) {
      throw new Error(`No failed request found with id "${id}"`);
    }

    if (!options.force && !isIdempotentMethod(failed.method)) {
      throw new Error(
        `Refusing to replay a ${failed.method} request without force: true — it may have ` +
          'already been processed by the server. Pass { force: true } if you are sure it is safe to retry.'
      );
    }

    const { headers, body } = getReplayPayload(failed, options);

    // A failed replay keeps the original entry rather than logging a duplicate.
    const response = await this.send<T>(
      {
        url: failed.url,
        method: failed.method as AxiosRequestConfig['method'],
        headers,
        data: body,
      },
      { logFailure: false }
    );

    if (options.removeOnSuccess ?? true) {
      await this.retryManager.removeFailedRequest(id);
    }

    return response;
  }

  async replayAll(options: ReplayAllOptions = {}): Promise<ReplayResult[]> {
    const failed = await this.retryManager.getFailedRequests();
    const matching = failed.filter(
      (request) =>
        (!options.method || request.method === options.method.toUpperCase()) &&
        (options.statusCode === undefined || request.statusCode === options.statusCode)
    );

    const results: ReplayResult[] = [];

    for (const request of matching) {
      if (options.dryRun) {
        results.push({
          id: request.id,
          url: request.url,
          method: request.method,
          success: false,
          skipped: true,
        });
        continue;
      }

      try {
        await this.replay(request.id, options);
        results.push({ id: request.id, url: request.url, method: request.method, success: true });
      } catch (error) {
        results.push({
          id: request.id,
          url: request.url,
          method: request.method,
          success: false,
          error,
        });
      }
    }

    return results;
  }
}

/**
 * Creates an Axios client with retry support and pluggable failure logging.
 *
 * @param config - Optional retry configuration.
 * @param storeOrPath - Optional custom FailureStore instance or file path for the failure log.
 * @returns An AxiosRetry instance.
 */
export function createAxiosRetry(
  config?: RetryConfig,
  storeOrPath?: string | FailureStore
): AxiosRetry {
  return new AxiosRetry(config, storeOrPath);
}

function isJsonSerializableBody(body: any): boolean {
  if (body === null || body === undefined || typeof body !== 'object') {
    return false;
  }

  if (
    body instanceof FormData ||
    body instanceof Blob ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  ) {
    return false;
  }

  return true;
}

function buildBodyInit(body: unknown, init?: RequestInit): RequestInit {
  if (!isJsonSerializableBody(body)) {
    return { ...init, body: body as BodyInit | null | undefined };
  }

  return {
    ...init,
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  };
}

function isRequest(input: RequestInfo | URL): input is Request {
  return typeof Request !== 'undefined' && input instanceof Request;
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const result: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

export class FetchRetry {
  private retryManager: RetryManager;

  /**
   * Creates a FetchRetry instance with an optional custom FailureStore or log file path.
   *
   * @param config - Optional retry configuration.
   * @param storeOrPath - Optional custom FailureStore instance or file path for the failure log.
   */
  constructor(config?: RetryConfig, storeOrPath?: string | FailureStore) {
    this.retryManager = new RetryManager(config, storeOrPath);
  }

  async fetch(
    input: RequestInfo | URL,
    init?: RequestInit,
    retryConfig?: RetryConfigOverride
  ): Promise<Response> {
    return this.send(input, init, { retryConfig });
  }

  private async send(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    executeOptions: ExecuteOptions
  ): Promise<Response> {
    const request = isRequest(input) ? input : undefined;
    const requestConfig = {
      url: getRequestUrl(input),
      method: (init?.method || request?.method || 'GET').toUpperCase(),
      headers: normalizeHeaders(init?.headers ?? request?.headers),
      data: init?.body ?? request?.body ?? undefined,
    };

    const result = await this.retryManager.execute<Response>(async () => {
      try {
        // A Request's body can only be read once, so give each attempt its own copy.
        const response = await fetch(request ? request.clone() : input, init);

        if (!response.ok) {
          const error: any = new Error(`HTTP ${response.status}: ${response.statusText}`);
          error.response = {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          };
          throw error;
        }

        return response;
      } catch (error: any) {
        error.config = requestConfig;
        throw error;
      }
    }, executeOptions);

    if (!result.success) {
      throw result.error;
    }

    return result.data!;
  }

  async get(
    url: string,
    init?: RequestInit,
    retryConfig?: RetryConfigOverride
  ): Promise<Response> {
    return this.fetch(url, { ...init, method: 'GET' }, retryConfig);
  }

  async post(
    url: string,
    body?: any,
    init?: RequestInit,
    retryConfig?: RetryConfigOverride
  ): Promise<Response> {
    return this.fetch(url, { ...buildBodyInit(body, init), method: 'POST' }, retryConfig);
  }

  async put(
    url: string,
    body?: any,
    init?: RequestInit,
    retryConfig?: RetryConfigOverride
  ): Promise<Response> {
    return this.fetch(url, { ...buildBodyInit(body, init), method: 'PUT' }, retryConfig);
  }

  async delete(
    url: string,
    init?: RequestInit,
    retryConfig?: RetryConfigOverride
  ): Promise<Response> {
    return this.fetch(url, { ...init, method: 'DELETE' }, retryConfig);
  }

  async patch(
    url: string,
    body?: any,
    init?: RequestInit,
    retryConfig?: RetryConfigOverride
  ): Promise<Response> {
    return this.fetch(url, { ...buildBodyInit(body, init), method: 'PATCH' }, retryConfig);
  }

  getRetryManager(): RetryManager {
    return this.retryManager;
  }

  async replay(id: string, options: ReplayOptions = {}): Promise<Response> {
    const failed = await this.retryManager.getFailedRequest(id);

    if (!failed) {
      throw new Error(`No failed request found with id "${id}"`);
    }

    if (!options.force && !isIdempotentMethod(failed.method)) {
      throw new Error(
        `Refusing to replay a ${failed.method} request without force: true — it may have ` +
          'already been processed by the server. Pass { force: true } if you are sure it is safe to retry.'
      );
    }

    const { headers, body } = getReplayPayload(failed, options);

    // A failed replay keeps the original entry rather than logging a duplicate.
    const response = await this.send(
      failed.url,
      {
        method: failed.method,
        headers,
        body,
      },
      { logFailure: false }
    );

    if (options.removeOnSuccess ?? true) {
      await this.retryManager.removeFailedRequest(id);
    }

    return response;
  }

  async replayAll(options: ReplayAllOptions = {}): Promise<ReplayResult[]> {
    const failed = await this.retryManager.getFailedRequests();
    const matching = failed.filter(
      (request) =>
        (!options.method || request.method === options.method.toUpperCase()) &&
        (options.statusCode === undefined || request.statusCode === options.statusCode)
    );

    const results: ReplayResult[] = [];

    for (const request of matching) {
      if (options.dryRun) {
        results.push({
          id: request.id,
          url: request.url,
          method: request.method,
          success: false,
          skipped: true,
        });
        continue;
      }

      try {
        await this.replay(request.id, options);
        results.push({ id: request.id, url: request.url, method: request.method, success: true });
      } catch (error) {
        results.push({
          id: request.id,
          url: request.url,
          method: request.method,
          success: false,
          error,
        });
      }
    }

    return results;
  }
}

/**
 * Creates a Fetch client with retry support and pluggable failure logging.
 *
 * @param config - Optional retry configuration.
 * @param storeOrPath - Optional custom FailureStore instance or file path for the failure log.
 * @returns A FetchRetry instance.
 */
export function createFetchRetry(
  config?: RetryConfig,
  storeOrPath?: string | FailureStore
): FetchRetry {
  return new FetchRetry(config, storeOrPath);
}
