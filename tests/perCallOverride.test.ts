import { RetryManager } from '../src/retryManager';
import { FetchRetry } from '../src/integrations';
import fs from 'fs';
import path from 'path';

const LOG_PATH = path.join(__dirname, 'per-call-override-test.json');

describe('per-call RetryConfig override', () => {
  beforeEach(() => {
    if (fs.existsSync(LOG_PATH)) fs.unlinkSync(LOG_PATH);
  });
  afterEach(() => {
    if (fs.existsSync(LOG_PATH)) fs.unlinkSync(LOG_PATH);
  });

  it('execute(fn, { retryConfig }) overrides maxRetries for that call only', async () => {
    const manager = new RetryManager({ maxRetries: 1, delay: 1 }, LOG_PATH);
    let calls = 0;
    const result = await manager.execute(
      async () => {
        calls++;
        throw Object.assign(new Error('boom'), { response: { status: 500 } });
      },
      { retryConfig: { maxRetries: 3 } }
    );
    expect(result.attempts).toBe(3);
    expect(calls).toBe(3);
  });

  it('keeps a custom client shouldRetry when the override only sets idempotent', async () => {
    const shouldRetry = jest.fn(() => true);
    const manager = new RetryManager({ maxRetries: 1, delay: 1, shouldRetry }, LOG_PATH);
    const result = await manager.execute(
      async () => {
        throw Object.assign(new Error('boom'), {
          config: { method: 'POST' },
          response: { status: 500 },
        });
      },
      { retryConfig: { idempotent: true, maxRetries: 2 } }
    );
    expect(shouldRetry).toHaveBeenCalled();
    expect(result.attempts).toBe(2);
  });

  it('an idempotent override enables retrying POST with the default shouldRetry', async () => {
    const manager = new RetryManager({ maxRetries: 1, delay: 1 }, LOG_PATH);
    const fail = async () => {
      throw Object.assign(new Error('boom'), {
        config: { method: 'POST' },
        response: { status: 500 },
      });
    };
    const without = await manager.execute(fail, { retryConfig: { maxRetries: 3 } });
    expect(without.attempts).toBe(1);
    const withOverride = await manager.execute(fail, {
      retryConfig: { maxRetries: 3, idempotent: true },
    });
    expect(withOverride.attempts).toBe(3);
  });

  it('FetchRetry methods take the override as a trailing argument', async () => {
    const client = new FetchRetry({ maxRetries: 1, delay: 1 }, LOG_PATH);
    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValue(new Response(null, { status: 500, statusText: 'Server Error' }));
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      await expect(client.get('/x', undefined, { maxRetries: 3 })).rejects.toThrow('HTTP 500');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
