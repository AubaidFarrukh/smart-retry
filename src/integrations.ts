/** @format */

import type { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { RetryManager } from './retryManager';
import { RetryConfig, ReplayOptions, ReplayAllOptions, ReplayResult, FailureStore } from './types';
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
  private signal?: AbortSignal;
  /**
   * Creates an AxiosRetry instance with an optional custom FailureStore or log file path.
   *
   * @param config - Optional retry configuration.
   * @param storeOrPath - Optional custom FailureStore instance or file path for the failure log.
   */
  constructor(config?: RetryConfig, storeOrPath?: string | FailureStore) {
    this.retryManager = new RetryManager(config, storeOrPath);
    this.axios = loadAxios();
    this.signal = config?.signal;
  }

  async request<T = any>(config: AxiosRequestConfig): Promise<AxiosResponse<T>> {
    const effectiveSignal = config.signal ?? this.signal;
    const requestConfig = effectiveSignal ? { ...config, signal: effectiveSignal } : config;

    const result = await this.retryManager.execute<AxiosResponse<T>>(() =>
      this.axios.request(requestConfig)
    );

    if (!result.success) {
      throw result.error;
    }

    return result.data!;
  }

  async get<T = any>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'GET', url });
  }

  async post<T = any>(
    url: string,
    data?: any,
    config?: AxiosRequestConfig
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'POST', url, data });
  }

  async put<T = any>(
    url: string,
    data?: any,
    config?: AxiosRequestConfig
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'PUT', url, data });
  }

  async delete<T = any>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'DELETE', url });
  }

  async patch<T = any>(
    url: string,
    data?: any,
    config?: AxiosRequestConfig
  ): Promise<AxiosResponse<T>> {
    return this.request<T>({ ...config, method: 'PATCH', url, data });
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

    const response = await this.request<T>({
      url: failed.url,
      method: failed.method as AxiosRequestConfig['method'],
      headers: options.headers ?? failed.headers,
      data: options.body ?? failed.body,
    });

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
  private signal?: AbortSignal;
  /**
   * Creates a FetchRetry instance with an optional custom FailureStore or log file path.
   *
   * @param config - Optional retry configuration.
   * @param storeOrPath - Optional custom FailureStore instance or file path for the failure log.
   */
  constructor(config?: RetryConfig, storeOrPath?: string | FailureStore) {
    this.retryManager = new RetryManager(config, storeOrPath);
    this.signal = config?.signal;
  }

  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = isRequest(input) ? input : undefined;
    const effectiveSignal = init?.signal ?? this.signal;
    const effectiveInit = effectiveSignal ? { ...init, signal: effectiveSignal } : init;

    const requestConfig = {
      url: getRequestUrl(input),
      method: (init?.method || request?.method || 'GET').toUpperCase(),
      headers: normalizeHeaders(init?.headers ?? request?.headers),
      data: init?.body,
    };

    const result = await this.retryManager.execute<Response>(async () => {
      try {
        // A Request's body can only be read once, so give each attempt its own copy.
        const response = await fetch(request ? request.clone() : input, effectiveInit);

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
    });

    if (!result.success) {
      throw result.error;
    }

    return result.data!;
  }

  async get(url: string, init?: RequestInit): Promise<Response> {
    return this.fetch(url, { ...init, method: 'GET' });
  }

  async post(url: string, body?: any, init?: RequestInit): Promise<Response> {
    return this.fetch(url, { ...buildBodyInit(body, init), method: 'POST' });
  }

  async put(url: string, body?: any, init?: RequestInit): Promise<Response> {
    return this.fetch(url, { ...buildBodyInit(body, init), method: 'PUT' });
  }

  async delete(url: string, init?: RequestInit): Promise<Response> {
    return this.fetch(url, { ...init, method: 'DELETE' });
  }

  async patch(url: string, body?: any, init?: RequestInit): Promise<Response> {
    return this.fetch(url, { ...buildBodyInit(body, init), method: 'PATCH' });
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

    const response = await this.fetch(failed.url, {
      method: failed.method,
      headers: options.headers ?? failed.headers,
      body: options.body ?? failed.body,
    });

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
