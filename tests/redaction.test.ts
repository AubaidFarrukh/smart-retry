import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { parseArgs, run } from '../src/cli';
import { AxiosRetry, FetchRetry } from '../src/integrations';
import { RetryConfig } from '../src/types';

const SECRET = 'super-secret-value';

describe('keeping credentials out of the failure log', () => {
  let server: http.Server;
  let url: string;
  let status: number;
  let received: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  let dir: string;
  let logPath: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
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

  describe.each([
    ['FetchRetry', FetchRetry],
    ['AxiosRetry', AxiosRetry],
  ])('%s', (_name, Client) => {
    // Fails one request, then makes the server healthy and forgets what it received.
    async function failOnce(config: RetryConfig, headers: Record<string, string>, body?: unknown) {
      const client = new Client({ maxRetries: 1, ...config }, logPath);
      await expect(client.put(url, body, { headers })).rejects.toThrow();
      const [failed] = await client.getRetryManager().getFailedRequests();
      status = 200;
      received = [];
      return { client, failed };
    }

    it('saves headers unchanged by default', async () => {
      const { client, failed } = await failOnce({}, { Authorization: SECRET });
      await client.replay(failed.id);
      expect(received[0].headers.authorization).toBe(SECRET);
    });

    it('redacts sensitive headers in any case, but still sends them', async () => {
      const client = new Client({ maxRetries: 1, redactHeaders: true }, logPath);
      await expect(
        client.put(url, undefined, {
          headers: { AUTHORIZATION: SECRET, Cookie: SECRET, 'X-Api-Key': SECRET, 'X-Other': 'ok' },
        })
      ).rejects.toThrow();

      expect(received[0].headers.authorization).toBe(SECRET);
      const log = fs.readFileSync(logPath, 'utf-8');
      expect(log).not.toContain(SECRET);
      expect(log.match(/\[REDACTED\]/g)).toHaveLength(3);
      expect(log).toContain('"ok"');
    });

    it('redacts extra headers as well as the defaults', async () => {
      await failOnce(
        { redactHeaders: ['X-Signature'] },
        { 'x-signature': SECRET, Authorization: SECRET }
      );
      expect(fs.readFileSync(logPath, 'utf-8')).not.toContain(SECRET);
    });

    it('refuses to replay a redacted request without the missing headers', async () => {
      const { client, failed } = await failOnce(
        { redactHeaders: true },
        { Authorization: SECRET, Cookie: SECRET }
      );

      await expect(client.replay(failed.id)).rejects.toThrow(/redacted/);
      await expect(
        client.replay(failed.id, { addHeaders: { authorization: 'new' } })
      ).rejects.toThrow(/cookie/i);
      expect(received).toHaveLength(0);
      expect(await client.getRetryManager().getFailedRequestCount()).toBe(1);
    });

    it('addHeaders fills in redacted headers and keeps the others', async () => {
      const { client } = await failOnce(
        { redactHeaders: true },
        { Authorization: SECRET, 'Idempotency-Key': 'key-1' },
        { a: 1 }
      );

      const [result] = await client.replayAll({ addHeaders: { authorization: 'new' } });

      expect(result.success).toBe(true);
      expect(received[0].headers.authorization).toBe('new');
      expect(received[0].headers['idempotency-key']).toBe('key-1');
      expect(received[0].headers['content-type']).toContain('application/json');
      expect(received[0].body).toBe('{"a":1}');
    });

    it('headers still replaces every logged header and never sends the placeholder', async () => {
      const { client, failed } = await failOnce(
        { redactHeaders: true },
        { Authorization: SECRET, 'X-Other': 'ok' }
      );

      await client.replay(failed.id, { headers: { ...failed.headers, 'X-New': '1' } });

      expect(received[0].headers.authorization).toBeUndefined();
      expect(received[0].headers['x-new']).toBe('1');
    });

    it('logBody: false leaves the body out and needs it again for a replay', async () => {
      const { client, failed } = await failOnce({ logBody: false }, {}, { password: SECRET });

      expect(fs.readFileSync(logPath, 'utf-8')).not.toContain(SECRET);
      expect(failed.bodyOmitted).toBe(true);
      await expect(client.replay(failed.id)).rejects.toThrow(/logBody/);
      expect(received).toHaveLength(0);

      await client.replay(failed.id, { body: '{"a":1}' });
      expect(received[0].body).toBe('{"a":1}');
    });

    it('logBody: false still replays a request that had no body', async () => {
      const { client, failed } = await failOnce({ logBody: false }, {});
      expect(failed).not.toHaveProperty('bodyOmitted');
      await client.replay(failed.id);
      expect(received).toHaveLength(1);
    });
  });

  describe('CLI --header', () => {
    it('can be repeated, and keeps colons in the value', () => {
      const args = parseArgs(['replay', '--all', '--header', 'A: b:c', '--header', 'X-D:e']);
      expect(args.headers).toEqual({ A: 'b:c', 'X-D': 'e' });
    });

    it.each([[['--header']], [['--header', SECRET]], [['--header', `: ${SECRET}`]]])(
      'rejects an invalid header without printing it',
      async (flags) => {
        const lines: string[] = [];
        const code = await run(['replay', '--all', '--log', logPath, ...flags], (l) =>
          lines.push(l)
        );
        expect(code).toBe(1);
        expect(lines.join()).toContain('Invalid --header');
        expect(lines.join()).not.toContain(SECRET);
      }
    );

    it('replays a redacted request', async () => {
      const client = new FetchRetry({ maxRetries: 1, redactHeaders: true }, logPath);
      await expect(client.get(url, { headers: { Authorization: SECRET } })).rejects.toThrow();
      status = 200;
      received = [];
      const command = ['replay', '--all', '--log', logPath];
      const lines: string[] = [];

      expect(await run(command, (l) => lines.push(l))).toBe(1);
      expect(lines.join()).toContain('--header');
      expect(received).toHaveLength(0);

      expect(await run([...command, '--header', 'Authorization: new'], () => {})).toBe(0);
      expect(received[0].headers.authorization).toBe('new');
    });
  });
});
