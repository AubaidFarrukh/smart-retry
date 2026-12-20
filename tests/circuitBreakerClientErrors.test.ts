import { RetryManager } from '../src/retryManager';
import { isServiceAnswer } from '../src/utils';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('circuit breaker and HTTP status codes', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-retry-breaker-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { response: { status } });

  const createManager = (cooldownMs = 30000) =>
    new RetryManager(
      { maxRetries: 1, circuitBreaker: { failureThreshold: 2, cooldownMs } },
      path.join(tempDir, 'log.json')
    );

  const fail = (manager: RetryManager, error: Error) =>
    manager.execute(async () => {
      throw error;
    });

  it.each([400, 401, 404, 422])('stays closed after repeated %i responses', async (status) => {
    const manager = createManager();
    for (let i = 0; i < 5; i++) {
      await fail(manager, httpError(status));
    }

    expect(manager.getCircuitState()).toBe('closed');
    expect(await manager.getFailedRequestCount()).toBe(5);
  });

  it.each([408, 429, 500, 503])('opens after repeated %i responses', async (status) => {
    const manager = createManager();
    await fail(manager, httpError(status));
    await fail(manager, httpError(status));

    expect(manager.getCircuitState()).toBe('open');
  });

  it('resets the consecutive-failure count when the service answers with a 4xx', async () => {
    const manager = createManager();
    await fail(manager, httpError(503));
    await fail(manager, httpError(404));
    await fail(manager, httpError(503));

    expect(manager.getCircuitState()).toBe('closed');
  });

  it('closes a half-open circuit when the trial request gets a 4xx', async () => {
    const manager = createManager(0);
    await fail(manager, httpError(503));
    await fail(manager, httpError(503));
    expect(manager.getCircuitState()).toBe('open');

    await fail(manager, httpError(404));

    expect(manager.getCircuitState()).toBe('closed');
  });

  it('counts errors that have no response', () => {
    expect(isServiceAnswer(new Error('socket hang up'))).toBe(false);
    expect(isServiceAnswer(undefined)).toBe(false);
  });
});
