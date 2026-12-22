import { AxiosRetry, FetchRetry } from '../src/integrations';
import fs from 'fs';
import path from 'path';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const TEST_LOG_PATH = path.join(__dirname, 'fetch-retry-test.json');
const AXIOS_TEST_LOG_PATH = path.join(__dirname, 'axios-retry-test.json');

describe('FetchRetry body serialization', () => {
  let fetchRetry: FetchRetry;
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  beforeEach(() => {
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
    fetchRetry = new FetchRetry({ maxRetries: 1 }, TEST_LOG_PATH);
    fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  it('JSON-stringifies plain object bodies and sets Content-Type', async () => {
    await fetchRetry.post('/data', { hello: 'world' });

    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBe(JSON.stringify({ hello: 'world' }));
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' });
  });

  it('passes FormData through untouched without forcing Content-Type', async () => {
    const form = new FormData();
    form.append('file', 'contents');

    await fetchRetry.post('/upload', form);

    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBe(form);
    expect(init.headers).toBeUndefined();
  });

  it('passes URLSearchParams through untouched', async () => {
    const params = new URLSearchParams({ a: '1' });

    await fetchRetry.post('/form', params);

    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBe(params);
  });

  it('passes an already-serialized string body through untouched', async () => {
    const raw = '{"already":"json"}';

    await fetchRetry.post('/raw', raw);

    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBe(raw);
    expect(init.headers).toBeUndefined();
  });

  it('does not force a body or Content-Type when none is provided', async () => {
    await fetchRetry.delete('/thing');

    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBeUndefined();
    expect(init.headers).toBeUndefined();
  });

  it('applies the same handling for put and patch', async () => {
    const form = new FormData();

    await fetchRetry.put('/upload', form);
    let [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBe(form);

    await fetchRetry.patch('/data', { hello: 'world' });
    [, init] = fetchMock.mock.calls[1];
    expect(init.body).toBe(JSON.stringify({ hello: 'world' }));
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' });
  });
});

describe('FetchRetry failure logging', () => {
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  beforeEach(() => {
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  it('records the real url, method, headers, and body for a failed POST', async () => {
    fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 500 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry({ maxRetries: 1 }, TEST_LOG_PATH);

    await expect(fetchRetry.post('/orders', { id: 1 })).rejects.toThrow();

    const [failure] = await fetchRetry.getRetryManager().getFailedRequests();
    expect(failure.url).toBe('/orders');
    expect(failure.method).toBe('POST');
    expect(failure.headers).toMatchObject({ 'content-type': 'application/json' });
    expect(failure.body).toBe(JSON.stringify({ id: 1 }));
    expect(failure.statusCode).toBe(500);
  });

  it('records the real url and method for a failed DELETE', async () => {
    fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 503 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry({ maxRetries: 1 }, TEST_LOG_PATH);

    await expect(fetchRetry.delete('/orders/1')).rejects.toThrow();

    const [failure] = await fetchRetry.getRetryManager().getFailedRequests();
    expect(failure.url).toBe('/orders/1');
    expect(failure.method).toBe('DELETE');
  });

  it('records the url and method even when fetch itself throws a network error', async () => {
    fetchMock = jest.fn().mockRejectedValue(new TypeError('fetch failed'));
    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry({ maxRetries: 1 }, TEST_LOG_PATH);

    await expect(fetchRetry.get('/status')).rejects.toThrow('fetch failed');

    const [failure] = await fetchRetry.getRetryManager().getFailedRequests();
    expect(failure.url).toBe('/status');
    expect(failure.method).toBe('GET');
    expect(failure.error).toBe('fetch failed');
  });

  it('does not crash on construction or use when the filesystem is unavailable', async () => {
    fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const existsSyncSpy = jest.spyOn(fs, 'existsSync').mockImplementation(() => {
      throw new Error('fs unavailable');
    });
    const writeFileSyncSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw new Error('fs unavailable');
    });

    try {
      expect(() => new FetchRetry({ maxRetries: 1 }, TEST_LOG_PATH)).not.toThrow();

      const unusableFsRetry = new FetchRetry({ maxRetries: 1 }, TEST_LOG_PATH);
      const response = await unusableFsRetry.get('/status');
      expect(response.status).toBe(200);
    } finally {
      existsSyncSpy.mockRestore();
      writeFileSyncSpy.mockRestore();
    }
  });
});

describe('FetchRetry network errors and Request inputs', () => {
  const originalFetch = global.fetch;

  const networkError = (code: string) =>
    Object.assign(new TypeError('fetch failed'), { cause: { code } });

  beforeEach(() => {
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  it('retries a GET when Node fetch fails with a connection error', async () => {
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(networkError('ECONNREFUSED'))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry({ maxRetries: 3, delay: 1 }, TEST_LOG_PATH);
    const response = await fetchRetry.get('https://api.example.com/status');

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not log or retry a request the caller aborted', async () => {
    const fetchMock = jest
      .fn()
      .mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'));
    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry({ maxRetries: 3, delay: 1 }, TEST_LOG_PATH);
    const controller = new AbortController();
    controller.abort();

    await expect(
      fetchRetry.get('https://api.example.com/status', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    // Already aborted before the call, so no attempt is made at all.
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(await fetchRetry.getRetryManager().getFailedRequestCount()).toBe(0);
  });

  it('takes the method from a Request object and does not retry its POST', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 503 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry({ maxRetries: 3, delay: 1 }, TEST_LOG_PATH);
    const request = new Request('https://api.example.com/orders', {
      method: 'POST',
      body: JSON.stringify({ id: 1 }),
      headers: { 'Content-Type': 'application/json' },
    });

    await expect(fetchRetry.fetch(request)).rejects.toThrow('HTTP 503');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [failure] = await fetchRetry.getRetryManager().getFailedRequests();
    expect(failure.method).toBe('POST');
    expect(failure.headers).toMatchObject({ 'content-type': 'application/json' });
  });

  it('sends a fresh copy of a Request body on every retry', async () => {
    const bodies: string[] = [];
    const fetchMock = jest.fn(async (input: Request) => {
      bodies.push(await input.text());
      return bodies.length < 3
        ? new Response(null, { status: 503 })
        : new Response('ok', { status: 200 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry({ maxRetries: 3, delay: 1 }, TEST_LOG_PATH);
    const request = new Request('https://api.example.com/items/1', {
      method: 'PUT',
      body: 'payload',
    });

    const response = await fetchRetry.fetch(request);

    expect(response.status).toBe(200);
    expect(bodies).toEqual(['payload', 'payload', 'payload']);
  });
});

describe('FetchRetry Retry-After', () => {
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();

    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;

    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  it('respects Retry-After header on a 429 response', async () => {
    fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { 'Retry-After': '2' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry(
      {
        maxRetries: 2,
        delay: 100,
        backoff: 'none',
      },
      TEST_LOG_PATH
    );

    const request = fetchRetry.get('/rate-limited');

    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1999);

    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);

    const response = await request;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back to the configured delay when Retry-After is invalid', async () => {
    fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { 'Retry-After': 'invalid' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    global.fetch = fetchMock as unknown as typeof fetch;

    const fetchRetry = new FetchRetry(
      {
        maxRetries: 2,
        delay: 100,
        backoff: 'none',
      },
      TEST_LOG_PATH
    );

    const request = fetchRetry.get('/rate-limited');

    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(99);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);

    const response = await request;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('AxiosRetry', () => {
  let axiosRetry: AxiosRetry;

  beforeEach(() => {
    if (fs.existsSync(AXIOS_TEST_LOG_PATH)) {
      fs.unlinkSync(AXIOS_TEST_LOG_PATH);
    }
    mockedAxios.request = jest.fn();
    axiosRetry = new AxiosRetry({ maxRetries: 1 }, AXIOS_TEST_LOG_PATH);
  });

  afterEach(() => {
    if (fs.existsSync(AXIOS_TEST_LOG_PATH)) {
      fs.unlinkSync(AXIOS_TEST_LOG_PATH);
    }
  });

  it('resolves with the axios response on a successful request', async () => {
    const response = { data: { hello: 'world' }, status: 200 };
    mockedAxios.request.mockResolvedValue(response);

    const result = await axiosRetry.get('/data');

    expect(result).toBe(response);
  });

  it('passes the right method, url, and data through to axios.request for get/post/put/delete/patch', async () => {
    mockedAxios.request.mockResolvedValue({ data: null, status: 200 });

    await axiosRetry.get('/items');
    expect(mockedAxios.request).toHaveBeenLastCalledWith({ method: 'GET', url: '/items' });

    await axiosRetry.post('/items', { name: 'a' });
    expect(mockedAxios.request).toHaveBeenLastCalledWith({
      method: 'POST',
      url: '/items',
      data: { name: 'a' },
    });

    await axiosRetry.put('/items/1', { name: 'b' });
    expect(mockedAxios.request).toHaveBeenLastCalledWith({
      method: 'PUT',
      url: '/items/1',
      data: { name: 'b' },
    });

    await axiosRetry.delete('/items/1');
    expect(mockedAxios.request).toHaveBeenLastCalledWith({ method: 'DELETE', url: '/items/1' });

    await axiosRetry.patch('/items/1', { name: 'c' });
    expect(mockedAxios.request).toHaveBeenLastCalledWith({
      method: 'PATCH',
      url: '/items/1',
      data: { name: 'c' },
    });
  });

  it('retries per RetryConfig and eventually throws when every attempt fails', async () => {
    const error: any = new Error('Request failed with status code 500');
    error.response = { status: 500, statusText: 'Internal Server Error' };
    error.config = {
      url: '/orders',
      method: 'post',
      headers: { 'content-type': 'application/json' },
      data: JSON.stringify({ id: 1 }),
    };
    mockedAxios.request.mockRejectedValue(error);

    const retryingAxios = new AxiosRetry(
      { maxRetries: 3, delay: 0, idempotent: true },
      AXIOS_TEST_LOG_PATH
    );

    await expect(retryingAxios.post('/orders', { id: 1 })).rejects.toThrow(
      'Request failed with status code 500'
    );
    expect(mockedAxios.request).toHaveBeenCalledTimes(3);
  });

  it('logs a failed request via getRetryManager().getFailedRequests() once retries are exhausted', async () => {
    const error: any = new Error('Request failed with status code 500');
    error.response = { status: 500, statusText: 'Internal Server Error' };
    error.config = {
      url: '/orders',
      method: 'post',
      headers: { 'content-type': 'application/json' },
      data: JSON.stringify({ id: 1 }),
    };
    mockedAxios.request.mockRejectedValue(error);

    await expect(axiosRetry.post('/orders', { id: 1 })).rejects.toThrow();

    const [failure] = await axiosRetry.getRetryManager().getFailedRequests();
    expect(failure.url).toBe('/orders');
    expect(failure.method).toBe('POST');
    expect(failure.statusCode).toBe(500);
  });
});

describe('AxiosRetry.replay', () => {
  let axiosRetry: AxiosRetry;

  beforeEach(() => {
    if (fs.existsSync(AXIOS_TEST_LOG_PATH)) {
      fs.unlinkSync(AXIOS_TEST_LOG_PATH);
    }
    mockedAxios.request = jest.fn();
    axiosRetry = new AxiosRetry({ maxRetries: 1 }, AXIOS_TEST_LOG_PATH);
  });

  afterEach(() => {
    if (fs.existsSync(AXIOS_TEST_LOG_PATH)) {
      fs.unlinkSync(AXIOS_TEST_LOG_PATH);
    }
  });

  async function logAFailedRequest(method: string, url = '/orders') {
    const error: any = new Error('Server error');
    error.response = { status: 500 };
    error.config = { url, method: method.toLowerCase(), headers: { 'x-test': '1' }, data: '{}' };
    mockedAxios.request.mockRejectedValueOnce(error);

    await expect(axiosRetry.request({ url, method: method as any })).rejects.toThrow();

    const logged = await axiosRetry.getRetryManager().getFailedRequests();
    return logged.find((r) => r.url === url)!;
  }

  it('throws when no failed request matches the given id', async () => {
    await expect(axiosRetry.replay('does-not-exist')).rejects.toThrow(
      'No failed request found with id "does-not-exist"'
    );
  });

  it('replays an idempotent (GET) request using the logged url/headers/body', async () => {
    const failure = await logAFailedRequest('GET');
    mockedAxios.request.mockResolvedValueOnce({ data: { ok: true }, status: 200 });

    const response = await axiosRetry.replay(failure.id);

    expect(response.data).toEqual({ ok: true });
    expect(mockedAxios.request).toHaveBeenLastCalledWith({
      url: '/orders',
      method: 'GET',
      headers: { 'x-test': '1' },
      data: '{}',
    });
  });

  it('refuses to replay a non-idempotent (POST) request without force', async () => {
    const failure = await logAFailedRequest('POST');

    await expect(axiosRetry.replay(failure.id)).rejects.toThrow(/force: true/);
  });

  it('replays a non-idempotent request when force is true', async () => {
    const failure = await logAFailedRequest('POST');
    mockedAxios.request.mockResolvedValueOnce({ data: { ok: true }, status: 200 });

    const response = await axiosRetry.replay(failure.id, { force: true });

    expect(response.data).toEqual({ ok: true });
  });

  it('removes the entry from the failure log on a successful replay by default', async () => {
    const failure = await logAFailedRequest('GET');
    mockedAxios.request.mockResolvedValueOnce({ data: {}, status: 200 });

    await axiosRetry.replay(failure.id);

    expect(await axiosRetry.getRetryManager().getFailedRequest(failure.id)).toBeUndefined();
  });

  it('keeps the log entry when removeOnSuccess is false', async () => {
    const failure = await logAFailedRequest('GET');
    mockedAxios.request.mockResolvedValueOnce({ data: {}, status: 200 });

    await axiosRetry.replay(failure.id, { removeOnSuccess: false });

    expect(await axiosRetry.getRetryManager().getFailedRequest(failure.id)).toBeDefined();
  });

  it('keeps the log entry when the replay itself fails', async () => {
    const failure = await logAFailedRequest('GET');
    mockedAxios.request.mockRejectedValue(new Error('still down'));

    await expect(axiosRetry.replay(failure.id)).rejects.toThrow();

    expect(await axiosRetry.getRetryManager().getFailedRequest(failure.id)).toBeDefined();
  });

  it('replayAll replays every logged failure and reports per-item results', async () => {
    const a = await logAFailedRequest('GET', '/a');
    const b = await logAFailedRequest('GET', '/b');
    mockedAxios.request.mockResolvedValue({ data: {}, status: 200 });

    const results = await axiosRetry.replayAll();

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.success)).toBe(true);
    expect(results.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('replayAll filters by method and statusCode', async () => {
    await logAFailedRequest('GET', '/a');
    await logAFailedRequest('POST', '/b');
    mockedAxios.request.mockResolvedValue({ data: {}, status: 200 });

    const results = await axiosRetry.replayAll({ method: 'POST', force: true });

    expect(results).toHaveLength(1);
    expect(results[0].url).toBe('/b');
  });

  it('replayAll in dryRun mode reports matches without making requests', async () => {
    await logAFailedRequest('GET');
    const callsBeforeDryRun = mockedAxios.request.mock.calls.length;

    const results = await axiosRetry.replayAll({ dryRun: true });

    expect(results).toHaveLength(1);
    expect(results[0].skipped).toBe(true);
    expect(mockedAxios.request.mock.calls.length).toBe(callsBeforeDryRun);
  });
});

describe('FetchRetry.replay', () => {
  let fetchRetry: FetchRetry;
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;
  const LOG_PATH = path.join(__dirname, 'fetch-replay-test.json');

  beforeEach(() => {
    if (fs.existsSync(LOG_PATH)) {
      fs.unlinkSync(LOG_PATH);
    }
    fetchRetry = new FetchRetry({ maxRetries: 1 }, LOG_PATH);
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (fs.existsSync(LOG_PATH)) {
      fs.unlinkSync(LOG_PATH);
    }
  });

  async function logAFailedRequest(method: string, url = '/orders') {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));

    await expect(fetchRetry.fetch(url, { method })).rejects.toThrow();

    const logged = await fetchRetry.getRetryManager().getFailedRequests();
    return logged.find((r) => r.url === url)!;
  }

  it('throws when no failed request matches the given id', async () => {
    await expect(fetchRetry.replay('does-not-exist')).rejects.toThrow(
      'No failed request found with id "does-not-exist"'
    );
  });

  it('replays an idempotent (GET) request', async () => {
    const failure = await logAFailedRequest('GET');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    const response = await fetchRetry.replay(failure.id);

    expect(response.status).toBe(200);
    const [, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(init.method).toBe('GET');
  });

  it('refuses to replay a non-idempotent (POST) request without force', async () => {
    const failure = await logAFailedRequest('POST');

    await expect(fetchRetry.replay(failure.id)).rejects.toThrow(/force: true/);
  });

  it('replays a non-idempotent request when force is true', async () => {
    const failure = await logAFailedRequest('POST');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    const response = await fetchRetry.replay(failure.id, { force: true });

    expect(response.status).toBe(200);
  });

  it('removes the entry from the failure log on a successful replay by default', async () => {
    const failure = await logAFailedRequest('GET');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    await fetchRetry.replay(failure.id);

    expect(await fetchRetry.getRetryManager().getFailedRequest(failure.id)).toBeUndefined();
  });

  it('replayAll replays every logged failure matching the filters', async () => {
    await logAFailedRequest('GET', '/a');
    await logAFailedRequest('GET', '/b');
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));

    const results = await fetchRetry.replayAll();

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.success)).toBe(true);
  });
});

describe('replay keeps the failure log correct', () => {
  const LOG_PATH = path.join(__dirname, 'replay-correctness-test.json');
  const originalFetch = global.fetch;
  const actualAxios = jest.requireActual('axios').default;

  beforeEach(() => {
    if (fs.existsSync(LOG_PATH)) {
      fs.unlinkSync(LOG_PATH);
    }
    mockedAxios.request = jest.fn();
    mockedAxios.getUri = jest.fn((config) => actualAxios.getUri(config));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (fs.existsSync(LOG_PATH)) {
      fs.unlinkSync(LOG_PATH);
    }
  });

  const axiosServerError = (config: Record<string, unknown>) =>
    Object.assign(new Error('Request failed with status code 503'), {
      response: { status: 503, statusText: 'Service Unavailable' },
      config,
    });

  it('FetchRetry: a replay that fails again does not add log entries', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response(null, { status: 503 })) as unknown as typeof fetch;
    const fetchRetry = new FetchRetry({ maxRetries: 1 }, LOG_PATH);
    const manager = fetchRetry.getRetryManager();

    await expect(fetchRetry.get('https://api.example.com/status')).rejects.toThrow();
    const [original] = await manager.getFailedRequests();

    for (let run = 0; run < 3; run++) {
      const results = await fetchRetry.replayAll();
      expect(results).toEqual([expect.objectContaining({ id: original.id, success: false })]);
    }

    const after = await manager.getFailedRequests();
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(original.id);
  });

  it('AxiosRetry: a replay that fails again does not add log entries', async () => {
    const config = { url: 'https://api.example.com/status', method: 'get', headers: {} };
    mockedAxios.request.mockRejectedValue(axiosServerError(config));
    const axiosRetry = new AxiosRetry({ maxRetries: 1 }, LOG_PATH);
    const manager = axiosRetry.getRetryManager();

    await expect(axiosRetry.get('https://api.example.com/status')).rejects.toThrow();
    const [original] = await manager.getFailedRequests();

    await expect(axiosRetry.replay(original.id)).rejects.toThrow();
    await axiosRetry.replayAll();

    const after = await manager.getFailedRequests();
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(original.id);
  });

  it('AxiosRetry: logs the full URL including baseURL and query params', async () => {
    const config = {
      url: '/users',
      baseURL: 'https://api.example.com/v1',
      params: { page: 2 },
      method: 'get',
      headers: {},
    };
    mockedAxios.request.mockRejectedValue(axiosServerError(config));
    const axiosRetry = new AxiosRetry({ maxRetries: 1 }, LOG_PATH);

    await expect(
      axiosRetry.get('/users', { baseURL: 'https://api.example.com/v1', params: { page: 2 } })
    ).rejects.toThrow();

    const [failure] = await axiosRetry.getRetryManager().getFailedRequests();
    expect(failure.url).toBe('https://api.example.com/v1/users?page=2');
  });

  it('AxiosRetry: does not log transport headers such as Content-Length', async () => {
    const config = {
      url: 'https://api.example.com/items/1',
      method: 'put',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '7',
        Connection: 'keep-alive',
        Authorization: 'Bearer abc',
      },
      data: '{"a":1}',
    };
    mockedAxios.request.mockRejectedValue(axiosServerError(config));
    const axiosRetry = new AxiosRetry({ maxRetries: 1 }, LOG_PATH);

    await expect(axiosRetry.put('https://api.example.com/items/1', { a: 1 })).rejects.toThrow();

    const [failure] = await axiosRetry.getRetryManager().getFailedRequests();
    expect(failure.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer abc',
    });
  });

  it('AxiosRetry: replay drops a stale Content-Length logged by an older version', async () => {
    fs.writeFileSync(
      LOG_PATH,
      JSON.stringify([
        {
          id: 'old-entry',
          url: 'https://api.example.com/items/1',
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'Content-Length': '7' },
          body: '{"a":1}',
          error: 'Service Unavailable',
          statusCode: 503,
          attempts: 1,
          totalDuration: 0,
          timestamp: new Date().toISOString(),
        },
      ])
    );
    mockedAxios.request.mockResolvedValue({ data: {}, status: 200 });
    const axiosRetry = new AxiosRetry({ maxRetries: 1 }, LOG_PATH);

    await axiosRetry.replay('old-entry', { body: '{"much":"longer body"}' });

    expect(mockedAxios.request).toHaveBeenLastCalledWith({
      url: 'https://api.example.com/items/1',
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      data: '{"much":"longer body"}',
    });
  });
});
