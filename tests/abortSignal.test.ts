import { RetryManager } from '../src/retryManager';
import { FetchRetry } from '../src/integrations';
import fs from 'fs';
import path from 'path';

const LOG_PATH = path.join(__dirname, 'abort-signal-test.json');
const failing = async () => {
  throw Object.assign(new Error('boom'), { response: { status: 500 } });
};

describe('per-call AbortSignal', () => {
  beforeEach(() => {
    if (fs.existsSync(LOG_PATH)) fs.unlinkSync(LOG_PATH);
  });
  afterEach(() => {
    if (fs.existsSync(LOG_PATH)) fs.unlinkSync(LOG_PATH);
  });

  it('an already-aborted signal fails before the first attempt', async () => {
    const manager = new RetryManager({ maxRetries: 3, delay: 1 }, LOG_PATH);
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const result = await manager.execute(
      async () => {
        calls++;
        return 'ok';
      },
      { signal: controller.signal }
    );
    expect(result.success).toBe(false);
    expect(result.attempts).toBe(0);
    expect(calls).toBe(0);
    expect(await manager.getFailedRequestCount()).toBe(0);
  });

  it('aborting during the wait between retries ends the call straight away', async () => {
    const manager = new RetryManager({ maxRetries: 3, delay: 5000 }, LOG_PATH);
    const controller = new AbortController();
    const started = Date.now();
    const promise = manager.execute(failing, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    const result = await promise;
    expect(result.success).toBe(false);
    expect(result.attempts).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await manager.getFailedRequestCount()).toBe(0);
  });

  it('one abort does not disable the client for later calls', async () => {
    const manager = new RetryManager({ maxRetries: 3, delay: 5000 }, LOG_PATH);
    const controller = new AbortController();
    const promise = manager.execute(failing, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await promise;
    const result = await manager.execute(async () => 'ok');
    expect(result.success).toBe(true);
    expect(result.data).toBe('ok');
  });

  it('FetchRetry passes the per-request signal through to the wait', async () => {
    const client = new FetchRetry({ maxRetries: 3, delay: 5000 }, LOG_PATH);
    const originalFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        new Response(null, { status: 500, statusText: 'Server Error' })
      ) as unknown as typeof fetch;
    try {
      const controller = new AbortController();
      const started = Date.now();
      const promise = client.get('/x', { signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
