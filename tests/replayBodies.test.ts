import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { Readable } from 'stream';
import { AxiosRetry, FetchRetry } from '../src/integrations';
import { FailedRequest, FailureStore } from '../src/types';

class MemoryStore implements FailureStore {
  requests: FailedRequest[] = [];
  async save(request: FailedRequest) {
    this.requests.push(request);
  }
  async loadAll() {
    return [...this.requests];
  }
  async findById(id: string) {
    return this.requests.find((r) => r.id === id);
  }
  async remove(id: string) {
    const before = this.requests.length;
    this.requests = this.requests.filter((r) => r.id !== id);
    return this.requests.length < before;
  }
  async clear() {
    this.requests = [];
  }
  async count() {
    return this.requests.length;
  }
}

function form(): FormData {
  const data = new FormData();
  data.append('name', 'value');
  return data;
}

const LOST_BODIES: Array<[string, () => unknown]> = [
  ['FormData', form],
  ['Blob', () => new Blob(['hello'])],
  ['Uint8Array', () => new Uint8Array([104, 105])],
  ['Buffer', () => Buffer.from('hi')],
  ['ArrayBuffer', () => new Uint8Array([104, 105]).buffer],
];

describe('replaying requests whose body cannot be logged', () => {
  let server: http.Server;
  let url: string;
  let status: number;
  let received: Array<{ contentType?: string; body: string }>;
  let dir: string;
  let logPath: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          contentType: req.headers['content-type'],
          body: Buffer.concat(chunks).toString(),
        });
        res.statusCode = status;
        res.setHeader('Connection', 'close');
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    status = 503;
    received = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-retry-'));
    logPath = path.join(dir, 'log.json');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Fails one request, then makes the server healthy and forgets what it received.
  async function failOnce(client: AxiosRetry | FetchRetry, send: () => Promise<unknown>) {
    await expect(send()).rejects.toThrow();
    const [failed] = await client.getRetryManager().getFailedRequests();
    status = 200;
    received = [];
    return failed;
  }

  describe.each([
    ['FetchRetry', FetchRetry],
    ['AxiosRetry', AxiosRetry],
  ])('%s', (_name, Client) => {
    it.each(LOST_BODIES)('refuses to replay a %s body and keeps the entry', async (_type, make) => {
      const client = new Client({ maxRetries: 1 }, logPath);
      const failed = await failOnce(client, () => client.put(url, make()));

      expect(failed.bodyNotSerializable).toBe(true);
      expect(failed).not.toHaveProperty('body');
      await expect(client.replay(failed.id)).rejects.toThrow(/could not be saved/);
      expect(received).toHaveLength(0);
      expect(await client.getRetryManager().getFailedRequestCount()).toBe(1);
    });

    it('replays when the body is passed again', async () => {
      const client = new Client({ maxRetries: 1 }, logPath);
      const failed = await failOnce(client, () => client.put(url, form()));

      await client.replay(failed.id, { body: form() });

      expect(received).toHaveLength(1);
      expect(received[0].body).toContain('name="name"');
      const boundary = /boundary=(.+)$/.exec(received[0].contentType ?? '')?.[1];
      expect(boundary).toBeTruthy();
      expect(received[0].body).toContain(`--${boundary}`);
      expect(await client.getRetryManager().getFailedRequestCount()).toBe(0);
    });

    it('replays a FormData body kept by an in-memory store', async () => {
      const client = new Client({ maxRetries: 1 }, new MemoryStore());
      const failed = await failOnce(client, () => client.put(url, form()));

      await client.replay(failed.id);

      expect(received[0].body).toContain('name="name"');
    });

    it('replayAll reports the entry as failed and replays the rest', async () => {
      const client = new Client({ maxRetries: 1 }, logPath);
      await expect(client.put(url, form())).rejects.toThrow();
      await expect(client.put(url, { a: 1 })).rejects.toThrow();
      status = 200;
      received = [];

      const results = await client.replayAll();

      expect(results.map((r) => r.success)).toEqual([false, true]);
      expect(received.map((r) => r.body)).toEqual(['{"a":1}']);
      expect(await client.getRetryManager().getFailedRequestCount()).toBe(1);
    });

    it.each([
      ['JSON', { a: 1 }, '{"a":1}'],
      ['string', 'plain', 'plain'],
    ])('still replays a %s body', async (_type, body, expected) => {
      const client = new Client({ maxRetries: 1 }, logPath);
      const failed = await failOnce(client, () => client.put(url, body));

      expect(failed).not.toHaveProperty('bodyNotSerializable');
      await client.replay(failed.id);
      expect(received[0].body).toBe(expected);
    });
  });

  it.each<[string, HeadersInit | undefined, string]>([
    ['no headers', undefined, 'application/x-www-form-urlencoded;charset=UTF-8'],
    [
      'unrelated header',
      { Accept: 'application/json' },
      'application/x-www-form-urlencoded;charset=UTF-8',
    ],
    ['object header', { 'Content-Type': 'application/custom' }, 'application/custom'],
    [
      'Headers instance',
      new Headers({ 'CONTENT-TYPE': 'application/custom' }),
      'application/custom',
    ],
    ['tuple header', [['Content-Type', 'application/custom']], 'application/custom'],
    ['empty content type', { 'Content-Type': '' }, ''],
  ])(
    'FetchRetry: logs and replays URLSearchParams with %s',
    async (_type, headers, contentType) => {
      const client = new FetchRetry({ maxRetries: 1 }, logPath);
      const body = new URLSearchParams([
        ['a', '1'],
        ['a', '2'],
        ['message', 'hello world & café'],
      ]);
      await expect(client.put(url, body, { headers })).rejects.toThrow();
      const [failed] = await client.getRetryManager().getFailedRequests();

      const encoded = 'a=1&a=2&message=hello+world+%26+caf%C3%A9';
      expect(failed.body).toBe(encoded);
      expect(failed).not.toHaveProperty('bodyNotSerializable');
      expect(failed.headers?.['content-type']).toBe(contentType);
      expect(received).toEqual([{ contentType, body: encoded }]);
      const original = received[0];
      status = 200;
      received = [];

      // A fresh client reads the persisted entry, rather than retaining the body object.
      const replayClient = new FetchRetry({ maxRetries: 1 }, logPath);
      await replayClient.replay(failed.id);

      expect(received).toEqual([original]);
      expect(await replayClient.getRetryManager().getFailedRequestCount()).toBe(0);
    }
  );

  it.each([
    ['a file', () => logPath],
    ['memory', () => new MemoryStore()],
  ])('FetchRetry: refuses to replay a Request body logged to %s', async (_type, store) => {
    const client = new FetchRetry({ maxRetries: 2, delay: 1 }, store());
    const request = new Request(url, { method: 'PUT', body: '{"a":1}' });
    await expect(client.fetch(request)).rejects.toThrow();
    expect(received.map((r) => r.body)).toEqual(['{"a":1}', '{"a":1}']);
    const [failed] = await client.getRetryManager().getFailedRequests();
    status = 200;
    received = [];

    await expect(client.replay(failed.id)).rejects.toThrow(/could not be saved/);
    expect(received).toHaveLength(0);

    await client.replay(failed.id, { body: '{"a":1}' });
    expect(received[0].body).toBe('{"a":1}');
  });

  it('FetchRetry: still replays a Request without a body', async () => {
    const client = new FetchRetry({ maxRetries: 1 }, logPath);
    const failed = await failOnce(client, () => client.fetch(new Request(url)));

    await client.replay(failed.id);
    expect(received).toHaveLength(1);
  });

  it('AxiosRetry: refuses to replay a stream that was already read', async () => {
    const client = new AxiosRetry({ maxRetries: 1 }, new MemoryStore());
    const failed = await failOnce(client, () => client.put(url, Readable.from(['hi'])));

    await expect(client.replay(failed.id)).rejects.toThrow(/could not be saved/);
    expect(received).toHaveLength(0);
  });
});
