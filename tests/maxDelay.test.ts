import { RetryManager } from '../src/retryManager';
import { FailureStore, RetryConfig } from '../src/types';
import * as utils from '../src/utils';

describe('maxDelay', () => {
  let sleepSpy: jest.SpyInstance;

  beforeEach(() => {
    sleepSpy = jest.spyOn(utils, 'sleep').mockResolvedValue(undefined);
  });

  afterEach(() => {
    sleepSpy.mockRestore();
  });

  const createStore = () => {
    const save = jest.fn().mockResolvedValue(undefined);
    const store: FailureStore = {
      save,
      loadAll: async () => [],
      findById: async () => undefined,
      remove: async () => false,
      clear: async () => undefined,
      count: async () => 0,
    };
    return { save, store };
  };

  const rateLimited = (retryAfter: string) =>
    Object.assign(new Error('HTTP 429'), {
      response: { status: 429, headers: new Headers({ 'Retry-After': retryAfter }) },
    });

  const run = async (config: RetryConfig, error: Error) => {
    const { save, store } = createStore();
    const onRetry = jest.fn();
    const result = await new RetryManager({ ...config, onRetry }, store).execute(async () => {
      throw error;
    });
    return { result, save, onRetry, delays: sleepSpy.mock.calls.map(([ms]) => ms) };
  };

  const timeout = () => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });

  it('caps exponential backoff', async () => {
    const { delays } = await run({ maxRetries: 5, delay: 1000, maxDelay: 3000 }, timeout());
    expect(delays).toEqual([1000, 2000, 3000, 3000]);
  });

  it('caps backoff at five minutes by default', async () => {
    const { delays } = await run({ maxRetries: 30 }, timeout());
    expect(Math.max(...delays)).toBe(300000);
  });

  it('never passes a delay too long for a Node timer', async () => {
    const { delays } = await run({ maxRetries: 40, maxDelay: Infinity }, timeout());
    expect(Math.max(...delays)).toBe(2 ** 31 - 1);
  });

  it('waits for a Retry-After that is within maxDelay', async () => {
    const { delays, result } = await run({ maxRetries: 2, maxDelay: 5000 }, rateLimited('5'));
    expect(delays).toEqual([5000]);
    expect(result.attempts).toBe(2);
  });

  it('fails straight away, and logs it, when Retry-After exceeds maxDelay', async () => {
    const error = rateLimited('86400');
    const { delays, result, save, onRetry } = await run({ maxRetries: 3 }, error);

    expect(delays).toEqual([]);
    expect(onRetry).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, attempts: 1 });
    expect(result.error).toBe(error);
    expect(save).toHaveBeenCalledTimes(1);
  });
});
