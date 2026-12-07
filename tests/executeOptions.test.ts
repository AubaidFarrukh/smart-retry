import { RetryManager } from '../src/retryManager';
import fs from 'fs';
import path from 'path';

const LOG_PATH = path.join(__dirname, 'execute-options-test.json');

describe('RetryManager.execute options', () => {
  beforeEach(() => {
    if (fs.existsSync(LOG_PATH)) {
      fs.unlinkSync(LOG_PATH);
    }
  });

  afterEach(() => {
    if (fs.existsSync(LOG_PATH)) {
      fs.unlinkSync(LOG_PATH);
    }
  });

  const failing = async () => {
    throw new Error('boom');
  };

  it('logs a failure by default', async () => {
    const manager = new RetryManager({ maxRetries: 1 }, LOG_PATH);
    await manager.execute(failing);
    expect(await manager.getFailedRequestCount()).toBe(1);
  });

  it('does not log when logFailure is false, but still reports the failure', async () => {
    const manager = new RetryManager({ maxRetries: 1 }, LOG_PATH);
    const result = await manager.execute(failing, { logFailure: false });

    expect(result.success).toBe(false);
    expect(result.error.message).toBe('boom');
    expect(await manager.getFailedRequestCount()).toBe(0);
  });

  it('still counts an unlogged failure against the circuit breaker', async () => {
    const manager = new RetryManager(
      { maxRetries: 1, circuitBreaker: { failureThreshold: 1 } },
      LOG_PATH
    );
    await manager.execute(failing, { logFailure: false });
    expect(manager.getCircuitState()).toBe('open');
  });

  it('lets describeRequest override what is logged', async () => {
    const manager = new RetryManager({ maxRetries: 1 }, LOG_PATH);
    await manager.execute(failing, {
      describeRequest: () => ({ url: 'https://api.example.com/full?x=1', method: 'PUT' }),
    });

    const [failure] = await manager.getFailedRequests();
    expect(failure.url).toBe('https://api.example.com/full?x=1');
    expect(failure.method).toBe('PUT');
    expect(failure.error).toBe('boom');
  });

  it('does not reject when describeRequest throws', async () => {
    const manager = new RetryManager({ maxRetries: 1 }, LOG_PATH);
    const result = await manager.execute(failing, {
      describeRequest: () => {
        throw new Error('describe failed');
      },
    });
    expect(result.success).toBe(false);
    expect(result.error.message).toBe('boom');
  });

  it.each([undefined, null])('does not reject when the function throws %p', async (thrown) => {
    const manager = new RetryManager({ maxRetries: 1 }, LOG_PATH);
    const result = await manager.execute(async () => {
      throw thrown;
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe(thrown);
  });
});
