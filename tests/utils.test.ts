import { sanitizeLoggedHeaders } from '../src/utils';
import {
  generateId,
  calculateDelay,
  defaultShouldRetry,
  sleep,
  getErrorMessage,
  getStatusCode,
  parseRetryAfter,
  isAbortError,
} from '../src/utils';

describe('Utils', () => {
  describe('generateId', () => {
    it('should generate a valid UUID', () => {
      const id = generateId();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('should generate unique IDs', () => {
      const id1 = generateId();
      const id2 = generateId();
      expect(id1).not.toBe(id2);
    });
  });

  describe('calculateDelay', () => {
    it('should calculate exponential backoff correctly', () => {
      expect(calculateDelay(1000, 1, 'exponential')).toBe(1000);
      expect(calculateDelay(1000, 2, 'exponential')).toBe(2000);
      expect(calculateDelay(1000, 3, 'exponential')).toBe(4000);
      expect(calculateDelay(1000, 4, 'exponential')).toBe(8000);
    });

    it('should calculate linear backoff correctly', () => {
      expect(calculateDelay(1000, 1, 'linear')).toBe(1000);
      expect(calculateDelay(1000, 2, 'linear')).toBe(2000);
      expect(calculateDelay(1000, 3, 'linear')).toBe(3000);
      expect(calculateDelay(1000, 4, 'linear')).toBe(4000);
    });

    it('should return fixed delay for none backoff', () => {
      expect(calculateDelay(1000, 1, 'none')).toBe(1000);
      expect(calculateDelay(1000, 2, 'none')).toBe(1000);
      expect(calculateDelay(1000, 3, 'none')).toBe(1000);
    });

    describe.each([
      ['exponential', 3, 4000],
      ['linear', 3, 3000],
      ['none', 3, 1000],
    ] as const)('%s jitter strategies', (backoff, attempt, base) => {
      it.each([0, 0.5, 1])('uses the requested range with random %s', (random) => {
        const spy = jest.spyOn(Math, 'random').mockReturnValue(random);
        try {
          expect(calculateDelay(1000, attempt, backoff, 'full')).toBe(base * random);
          expect(calculateDelay(1000, attempt, backoff, 'equal')).toBe(base * (0.5 + random * 0.5));
          expect(calculateDelay(1000, attempt, backoff, true)).toBe(base * (0.5 + random * 0.5));
          expect(calculateDelay(1000, attempt, backoff, false)).toBe(base);
          expect(calculateDelay(1000, attempt, backoff)).toBe(base);
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('should apply jitter within 50% to 100% of calculated delay when jitter is true', () => {
      for (let i = 0; i < 50; i++) {
        const delay = calculateDelay(1000, 1, 'exponential', true);
        expect(delay).toBeGreaterThanOrEqual(500);
        expect(delay).toBeLessThanOrEqual(1000);
      }

      for (let i = 0; i < 50; i++) {
        const delay = calculateDelay(1000, 3, 'exponential', true); // base 4000
        expect(delay).toBeGreaterThanOrEqual(2000);
        expect(delay).toBeLessThanOrEqual(4000);
      }
    });

    it('should calculate deterministic jitter when Math.random is mocked', () => {
      const originalRandom = Math.random;
      try {
        Math.random = () => 0;
        expect(calculateDelay(1000, 1, 'exponential', true)).toBe(500);

        Math.random = () => 1;
        expect(calculateDelay(1000, 1, 'exponential', true)).toBe(1000);

        Math.random = () => 0.5;
        expect(calculateDelay(1000, 1, 'exponential', true)).toBe(750);
      } finally {
        Math.random = originalRandom;
      }
    });
  });

  describe('parseRetryAfter', () => {
    it('parses delay in seconds to milliseconds', () => {
      expect(parseRetryAfter('2')).toBe(2000);
    });

    it('parses an HTTP date into a delay', () => {
      const now = Date.now();
      const retryDate = new Date(now + 5000).toUTCString();

      const delay = parseRetryAfter(retryDate);

      expect(delay).toBeGreaterThanOrEqual(4000);
      expect(delay).toBeLessThanOrEqual(5000);
    });

    it('returns undefined for an invalid Retry-After value', () => {
      expect(parseRetryAfter('invalid')).toBeUndefined();
    });

    it('returns undefined for a non-integer delay in seconds', () => {
      expect(parseRetryAfter('1.5')).toBeUndefined();
    });

    it('returns undefined for a negative delay in seconds', () => {
      expect(parseRetryAfter('-2')).toBeUndefined();
    });

    it('returns undefined when Retry-After is missing', () => {
      expect(parseRetryAfter(null)).toBeUndefined();
    });

    it('returns zero for an HTTP date in the past', () => {
      const retryDate = new Date(Date.now() - 5000).toUTCString();

      expect(parseRetryAfter(retryDate)).toBe(0);
    });
  });

  describe('defaultShouldRetry', () => {
    it('should retry on network errors', () => {
      expect(defaultShouldRetry({ code: 'ECONNREFUSED' })).toBe(true);
      expect(defaultShouldRetry({ code: 'ETIMEDOUT' })).toBe(true);
      expect(defaultShouldRetry({ code: 'ENOTFOUND' })).toBe(true);
      expect(defaultShouldRetry({ code: 'ECONNRESET' })).toBe(true);
      expect(defaultShouldRetry({ code: 'ECONNABORTED' })).toBe(true);
    });

    it('should retry Node fetch network errors whose code is on `cause`', () => {
      const fetchError = (code: string) =>
        Object.assign(new TypeError('fetch failed'), { cause: { code } });

      expect(defaultShouldRetry(fetchError('ECONNREFUSED'))).toBe(true);
      expect(defaultShouldRetry(fetchError('ECONNRESET'))).toBe(true);
      expect(defaultShouldRetry(fetchError('UND_ERR_CONNECT_TIMEOUT'))).toBe(true);
      expect(defaultShouldRetry(fetchError('UND_ERR_SOCKET'))).toBe(true);
      expect(defaultShouldRetry(fetchError('ERR_INVALID_URL'))).toBe(false);
      expect(defaultShouldRetry(new TypeError('fetch failed'))).toBe(false);
    });

    it('should not retry a fetch network error for a non-idempotent method', () => {
      const error = Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' },
        config: { method: 'POST' },
      });

      expect(defaultShouldRetry(error)).toBe(false);
      expect(defaultShouldRetry(error, true)).toBe(true);
    });

    it('should retry on 5xx errors', () => {
      expect(defaultShouldRetry({ response: { status: 500 } })).toBe(true);
      expect(defaultShouldRetry({ response: { status: 502 } })).toBe(true);
      expect(defaultShouldRetry({ response: { status: 503 } })).toBe(true);
      expect(defaultShouldRetry({ response: { status: 504 } })).toBe(true);
    });

    it('should retry on 408 and 429', () => {
      expect(defaultShouldRetry({ response: { status: 408 } })).toBe(true);
      expect(defaultShouldRetry({ response: { status: 429 } })).toBe(true);
    });

    it('should not retry on 4xx errors (except 408, 429)', () => {
      expect(defaultShouldRetry({ response: { status: 400 } })).toBe(false);
      expect(defaultShouldRetry({ response: { status: 401 } })).toBe(false);
      expect(defaultShouldRetry({ response: { status: 403 } })).toBe(false);
      expect(defaultShouldRetry({ response: { status: 404 } })).toBe(false);
    });

    it('should not retry on null/undefined', () => {
      expect(defaultShouldRetry(null)).toBe(false);
      expect(defaultShouldRetry(undefined)).toBe(false);
    });

    it('should not retry on errors without a status or known network code', () => {
      expect(defaultShouldRetry(new TypeError('Cannot read properties of undefined'))).toBe(false);
      expect(defaultShouldRetry({ message: 'boom' })).toBe(false);
    });

    it('should not retry POST/PATCH by default, even on a retryable status', () => {
      expect(defaultShouldRetry({ response: { status: 503 }, config: { method: 'post' } })).toBe(
        false
      );
      expect(defaultShouldRetry({ response: { status: 503 }, config: { method: 'PATCH' } })).toBe(
        false
      );
      expect(defaultShouldRetry({ code: 'ECONNREFUSED', config: { method: 'post' } })).toBe(false);
    });

    it('should retry POST/PATCH when allowNonIdempotent is true', () => {
      expect(
        defaultShouldRetry({ response: { status: 503 }, config: { method: 'post' } }, true)
      ).toBe(true);
    });

    it('should still retry GET/PUT/DELETE/HEAD/OPTIONS by default', () => {
      for (const method of ['get', 'PUT', 'delete', 'HEAD', 'options']) {
        expect(defaultShouldRetry({ response: { status: 503 }, config: { method } })).toBe(true);
      }
    });

    it('should retry when no method info is present (generic smartRetry usage)', () => {
      expect(defaultShouldRetry({ response: { status: 503 } })).toBe(true);
    });
  });

  describe('sleep', () => {
    it('should delay for specified milliseconds', async () => {
      const start = Date.now();
      await sleep(100);
      const duration = Date.now() - start;
      expect(duration).toBeGreaterThanOrEqual(95);
      expect(duration).toBeLessThan(150);
    });
  });

  describe('getErrorMessage', () => {
    it('should extract message from response statusText', () => {
      const error = { response: { statusText: 'Not Found' } };
      expect(getErrorMessage(error)).toBe('Not Found');
    });

    it('should extract message from error.message', () => {
      const error = new Error('Connection timeout');
      expect(getErrorMessage(error)).toBe('Connection timeout');
    });

    it('should convert to string for unknown errors', () => {
      expect(getErrorMessage('string error')).toBe('string error');
      expect(getErrorMessage(123)).toBe('123');
    });
  });

  describe('isAbortError', () => {
    it('recognises fetch and axios cancellations', () => {
      expect(isAbortError(new DOMException('aborted', 'AbortError'))).toBe(true);
      expect(isAbortError({ name: 'CanceledError', code: 'ERR_CANCELED' })).toBe(true);
      expect(isAbortError({ code: 'ERR_CANCELED' })).toBe(true);
    });

    it('does not treat timeouts or ordinary errors as cancellations', () => {
      expect(isAbortError(new DOMException('timed out', 'TimeoutError'))).toBe(false);
      expect(isAbortError(new TypeError('fetch failed'))).toBe(false);
      expect(isAbortError({ code: 'ECONNABORTED' })).toBe(false);
      expect(isAbortError(undefined)).toBe(false);
    });
  });

  describe('getStatusCode', () => {
    it('should extract status code from error', () => {
      const error = { response: { status: 404 } };
      expect(getStatusCode(error)).toBe(404);
    });

    it('should return undefined for non-HTTP errors', () => {
      const error = new Error('Network error');
      expect(getStatusCode(error)).toBeUndefined();
    });
  });
});

describe('sanitizeLoggedHeaders', () => {
  it('drops transport headers case-insensitively and keeps the rest', () => {
    expect(
      sanitizeLoggedHeaders({
        'Content-Type': 'application/json',
        'content-length': '12',
        'Transfer-Encoding': 'chunked',
        Host: 'api.example.com',
        Connection: 'keep-alive',
        Accept: 'application/json',
      })
    ).toEqual({ 'Content-Type': 'application/json', Accept: 'application/json' });
  });

  it('reads AxiosHeaders-like objects through toJSON()', () => {
    const axiosHeaders = {
      toJSON: () => ({ 'Content-Type': 'application/json', 'Content-Length': '3' }),
    };
    expect(sanitizeLoggedHeaders(axiosHeaders)).toEqual({ 'Content-Type': 'application/json' });
  });

  it('skips empty values, joins arrays, and stringifies other values', () => {
    expect(sanitizeLoggedHeaders({ a: undefined, b: null, c: false, d: ['x', 'y'], e: 5 })).toEqual(
      { d: 'x, y', e: '5' }
    );
  });

  it('returns undefined when there is nothing to keep', () => {
    expect(sanitizeLoggedHeaders(undefined)).toBeUndefined();
    expect(sanitizeLoggedHeaders('nope')).toBeUndefined();
    expect(sanitizeLoggedHeaders({ 'Content-Length': '1' })).toBeUndefined();
  });
});
