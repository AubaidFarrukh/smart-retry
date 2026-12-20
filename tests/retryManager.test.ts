import { RetryManager } from '../src/retryManager';
import fs from 'fs';
import path from 'path';

const TEST_LOG_PATH = path.join(__dirname, 'retry-test.json');

describe('RetryManager', () => {
  let manager: RetryManager;
  let callCount: number;

  beforeEach(() => {
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
    manager = new RetryManager({ maxRetries: 3, delay: 50 }, TEST_LOG_PATH);
    callCount = 0;
  });

  afterEach(() => {
    if (fs.existsSync(TEST_LOG_PATH)) {
      fs.unlinkSync(TEST_LOG_PATH);
    }
  });

  it('should succeed on first attempt', async () => {
    const fn = async () => {
      callCount++;
      return 'success';
    };

    const result = await manager.execute(fn);

    expect(result.success).toBe(true);
    expect(result.data).toBe('success');
    expect(result.attempts).toBe(1);
    expect(callCount).toBe(1);
  });

  it('should still make one attempt when maxRetries is 0 or negative', async () => {
    for (const maxRetries of [0, -1]) {
      const zeroManager = new RetryManager({ maxRetries, delay: 1 }, TEST_LOG_PATH);
      let calls = 0;

      const result = await zeroManager.execute(async () => {
        calls++;
        throw new Error('boom');
      });

      expect(calls).toBe(1);
      expect(result.success).toBe(false);
      expect(result.attempts).toBe(1);
      expect(result.error.message).toBe('boom');
    }
  });

  it('should retry on failure and eventually succeed', async () => {
    const fn = async () => {
      callCount++;
      if (callCount < 3) {
        const error: any = new Error('Temporary failure');
        error.response = { status: 503 };
        throw error;
      }
      return 'success';
    };

    const result = await manager.execute(fn);

    expect(result.success).toBe(true);
    expect(result.data).toBe('success');
    expect(result.attempts).toBe(3);
    expect(callCount).toBe(3);
  });

  it('should fail after max retries', async () => {
    const fn = async () => {
      callCount++;
      const error: any = new Error('Persistent failure');
      error.response = { status: 503 };
      throw error;
    };

    const result = await manager.execute(fn);

    expect(result.success).toBe(false);
    expect(result.error.message).toBe('Persistent failure');
    expect(result.attempts).toBe(3);
    expect(callCount).toBe(3);
  });

  it('should not retry non-retryable errors', async () => {
    const fn = async () => {
      callCount++;
      const error: any = new Error('Not found');
      error.response = { status: 404 };
      throw error;
    };

    const result = await manager.execute(fn);

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(1);
    expect(callCount).toBe(1);
  });

  it('should call onRetry hook', async () => {
    const retryAttempts: number[] = [];
    const managerWithHook = new RetryManager(
      {
        maxRetries: 3,
        delay: 50,
        onRetry: (attempt) => retryAttempts.push(attempt),
      },
      TEST_LOG_PATH
    );

    const fn = async () => {
      callCount++;
      if (callCount < 3) {
        const error: any = new Error('Retry me');
        error.response = { status: 503 };
        throw error;
      }
      return 'success';
    };

    await managerWithHook.execute(fn);

    expect(retryAttempts).toEqual([1, 2]);
  });

  it('should track total duration', async () => {
    // Uses a larger delay (200ms) with a proportional threshold (150ms) rather
    // than asserting against the exact configured delay: real timers can fire
    // a hair before the requested delay elapses (sub-millisecond scheduling/
    // Date.now() rounding), which made a tight 50ms-vs-50ms assertion flaky.
    const timedManager = new RetryManager({ maxRetries: 3, delay: 200 }, TEST_LOG_PATH);

    const fn = async () => {
      callCount++;
      if (callCount < 2) {
        const error: any = new Error('Retry');
        error.response = { status: 503 };
        throw error;
      }
      return 'success';
    };

    const result = await timedManager.execute(fn);

    expect(result.success).toBe(true);
    expect(result.totalDuration).toBeGreaterThanOrEqual(150);
  });

  it('should clear failed requests', async () => {
    const fn = async () => {
      throw new Error('Fail');
    };

    await manager.execute(fn);
    expect(await manager.getFailedRequestCount()).toBe(1);

    await manager.clearFailedRequests();
    expect(await manager.getFailedRequestCount()).toBe(0);
  });

  describe('idempotent config', () => {
    it('does not retry a POST by default, even on a retryable status', async () => {
      const fn = async () => {
        callCount++;
        const error: any = new Error('Server error');
        error.response = { status: 503 };
        error.config = { method: 'post' };
        throw error;
      };

      const result = await manager.execute(fn);

      expect(result.success).toBe(false);
      expect(result.attempts).toBe(1);
      expect(callCount).toBe(1);
    });

    it('retries a POST when idempotent: true is set', async () => {
      const idempotentManager = new RetryManager(
        { maxRetries: 3, delay: 50, idempotent: true },
        TEST_LOG_PATH
      );

      const fn = async () => {
        callCount++;
        if (callCount < 2) {
          const error: any = new Error('Server error');
          error.response = { status: 503 };
          error.config = { method: 'post' };
          throw error;
        }
        return 'success';
      };

      const result = await idempotentManager.execute(fn);

      expect(result.success).toBe(true);
      expect(callCount).toBe(2);
    });

    it('still retries GET/PUT/DELETE by default', async () => {
      const fn = async () => {
        callCount++;
        if (callCount < 2) {
          const error: any = new Error('Server error');
          error.response = { status: 503 };
          error.config = { method: 'get' };
          throw error;
        }
        return 'success';
      };

      const result = await manager.execute(fn);

      expect(result.success).toBe(true);
      expect(callCount).toBe(2);
    });
  });

  describe('jitter config', () => {
    it('executes retries with jitter enabled', async () => {
      const jitterManager = new RetryManager(
        { maxRetries: 3, delay: 50, jitter: true },
        TEST_LOG_PATH
      );

      const fn = async () => {
        callCount++;
        if (callCount < 3) {
          const error: any = new Error('Server error');
          error.response = { status: 503 };
          throw error;
        }
        return 'success';
      };

      const result = await jitterManager.execute(fn);

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(3);
      expect(callCount).toBe(3);
    });
  });

  describe('circuitBreaker config', () => {
    it('does not affect calls when not configured', () => {
      expect(manager.getCircuitState()).toBeUndefined();
    });

    it('fails fast without calling fn once the circuit is open', async () => {
      const breakerManager = new RetryManager(
        { maxRetries: 1, delay: 0, circuitBreaker: { failureThreshold: 2 } },
        TEST_LOG_PATH
      );

      const fn = async () => {
        callCount++;
        throw new Error('Down');
      };

      await breakerManager.execute(fn);
      await breakerManager.execute(fn);
      expect(breakerManager.getCircuitState()).toBe('open');
      expect(callCount).toBe(2);

      const result = await breakerManager.execute(fn);

      expect(result.success).toBe(false);
      expect((result.error as any).circuitOpen).toBe(true);
      expect(callCount).toBe(2); // fn was not called a third time
    });

    it('allows a trial request after the cooldown and closes on success', async () => {
      const breakerManager = new RetryManager(
        { maxRetries: 1, delay: 0, circuitBreaker: { failureThreshold: 1, cooldownMs: 20 } },
        TEST_LOG_PATH
      );

      const fn = async () => {
        callCount++;
        if (callCount === 1) {
          throw new Error('Down');
        }
        return 'recovered';
      };

      await breakerManager.execute(fn);
      expect(breakerManager.getCircuitState()).toBe('open');

      await new Promise((resolve) => setTimeout(resolve, 30));

      const result = await breakerManager.execute(fn);

      expect(result.success).toBe(true);
      expect(breakerManager.getCircuitState()).toBe('closed');
    });
  });

  describe('cancelled requests', () => {
    const fetchAbortError = () => new DOMException('This operation was aborted', 'AbortError');
    const axiosCanceledError = () =>
      Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' });

    it.each([
      ['fetch AbortError', fetchAbortError],
      ['axios CanceledError', axiosCanceledError],
    ])('does not retry, log, or count a %s', async (_label, makeError) => {
      const cancelManager = new RetryManager(
        {
          maxRetries: 3,
          delay: 1,
          shouldRetry: () => true, // even a retry-everything policy must not retry a cancel
          circuitBreaker: { failureThreshold: 1 },
        },
        TEST_LOG_PATH
      );
      const cancelError = makeError();
      let calls = 0;

      const result = await cancelManager.execute(async () => {
        calls++;
        throw cancelError;
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe(cancelError);
      expect(result.attempts).toBe(1);
      expect(calls).toBe(1);
      expect(await cancelManager.getFailedRequestCount()).toBe(0);
      expect(cancelManager.getCircuitState()).toBe('closed');
    });

    it('still logs a timeout, which is a failure rather than a cancel', async () => {
      const timeoutManager = new RetryManager({ maxRetries: 1 }, TEST_LOG_PATH);

      await timeoutManager.execute(async () => {
        throw new DOMException('The operation timed out', 'TimeoutError');
      });

      expect(await timeoutManager.getFailedRequestCount()).toBe(1);
    });
  });
});
