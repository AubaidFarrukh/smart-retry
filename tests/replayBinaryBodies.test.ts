import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { Readable } from 'stream';
import { run } from '../src/cli';
import { AxiosRetry, FetchRetry } from '../src/integrations';
import { decodeRequestBody, encodeRequestBody } from '../src/loggedRequest';
import { FailedRequest, FailureStore } from '../src/types';

class JsonStore implements FailureStore {
  private rows: string[] = [];

  async save(request: FailedRequest): Promise<void> {
    this.rows.push(JSON.stringify(request));
  }

  async loadAll(): Promise<FailedRequest[]> {
    return this.rows.map((row) => JSON.parse(row) as FailedRequest);
  }

  async findById(id: string): Promise<FailedRequest | undefined> {
    return (await this.loadAll()).find((r) => r.id === id);
  }

  async remove(id: string): Promise<boolean> {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => (JSON.parse(row) as FailedRequest).id !== id);
    return this.rows.length < before;
  }

  async clear(): Promise<void> {
    this.rows = [];
  }

  async count(): Promise<number> {
    return this.rows.length;
  }
}

interface ReceivedRequest {
  contentType?: string;
  body: Buffer;
}

function makeRichFormData(): FormData {
  const form = new FormData();
  form.append('tag', 'first');
  form.append('note', 'hello world');
  form.append('tag', 'second');
  form.append('upload', new Blob(['file-bytes'], { type: 'text/plain' }), 'report.txt');
  return form;
}

describe('replaying FormData, Blob, and binary request bodies (#102)', () => {
  let server: http.Server;
  let url: string;
  let status: number;
  let received: ReceivedRequest[];
  let dir: string;
  let logPath: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          contentType: req.headers['content-type'],
          body: Buffer.concat(chunks),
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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-retry-bin-'));
    logPath = path.join(dir, 'log.json');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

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
  ])('%s', (_clientName, Client) => {
    it('keeps default behavior (bodyNotSerializable) when logBinaryBodies is unset or false', async () => {
      const client = new Client({ maxRetries: 1 }, logPath);
      const failed = await failOnce(client, () =>
        client.put(url, new Blob(['hello'], { type: 'text/plain' }))
      );

      expect(failed.bodyNotSerializable).toBe(true);
      expect(failed.encodedBody).toBeUndefined();
      await expect(client.replay(failed.id)).rejects.toThrow(/could not be saved/);
      expect(received).toHaveLength(0);
    });

    it('lets logBody: false take precedence over logBinaryBodies: true', async () => {
      const client = new Client({ maxRetries: 1, logBody: false, logBinaryBodies: true }, logPath);
      const failed = await failOnce(client, () => client.put(url, new Uint8Array([1, 2, 3, 4])));

      expect(failed.bodyOmitted).toBe(true);
      expect(failed.encodedBody).toBeUndefined();
      expect(failed).not.toHaveProperty('body');
      await expect(client.replay(failed.id)).rejects.toThrow(/logBody/);
    });

    describe.each([
      ['FileStore', () => logPath],
      ['JsonStore', () => new JsonStore()],
    ])('round-trip via %s', (_storeName, makeStore) => {
      it('replays a Blob preserving bytes and MIME type (without explicit Content-Type)', async () => {
        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, makeStore());
        const failed = await failOnce(client, () =>
          client.put(
            url,
            new Blob([new Uint8Array([0, 1, 127, 255])], { type: 'application/octet-stream' })
          )
        );

        expect(failed.encodedBody?.kind).toBe('blob');
        expect(failed.bodyNotSerializable).toBeUndefined();
        expect(failed).not.toHaveProperty('body');

        await client.replay(failed.id);

        expect(received).toHaveLength(1);
        expect(Array.from(received[0].body)).toEqual([0, 1, 127, 255]);
        expect(received[0].contentType).toContain('application/octet-stream');
        expect(await client.getRetryManager().getFailedRequestCount()).toBe(0);
      });

      it('replays a Blob preserving an explicit Content-Type header', async () => {
        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, makeStore());
        const failed = await failOnce(client, () =>
          client.put(url, new Blob(['abc'], { type: 'text/plain' }), {
            headers: { 'Content-Type': 'application/vnd.custom+bin' },
          })
        );

        await client.replay(failed.id);

        expect(received[0].body.toString()).toBe('abc');
        // Axios's Node adapter overrides Content-Type with blob.type; Fetch preserves the explicit header.
        const expectedType =
          _clientName === 'AxiosRetry' ? 'text/plain' : 'application/vnd.custom+bin';
        expect(received[0].contentType).toContain(expectedType);
      });

      if (typeof File !== 'undefined') {
        it('replays a File preserving bytes and MIME type', async () => {
          const client = new Client({ maxRetries: 1, logBinaryBodies: true }, makeStore());
          const file = new File(['hello file'], 'doc.txt', {
            type: 'text/plain',
            lastModified: 1700000000000,
          });
          const failed = await failOnce(client, () => client.put(url, file));

          expect(failed.encodedBody).toMatchObject({
            version: 1,
            kind: 'file',
            name: 'doc.txt',
            mimeType: 'text/plain',
            lastModified: 1700000000000,
          });

          const decoded = decodeRequestBody(failed.encodedBody) as File;
          expect(decoded.name).toBe('doc.txt');
          expect(decoded.type).toBe('text/plain');
          expect(decoded.lastModified).toBe(1700000000000);
          expect(await decoded.text()).toBe('hello file');

          await client.replay(failed.id);
          expect(received[0].body.toString()).toBe('hello file');
        });
      }

      it('replays an ArrayBuffer', async () => {
        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, makeStore());
        const ab = new Uint8Array([10, 20, 30, 40]).buffer;
        const failed = await failOnce(client, () => client.put(url, ab));

        expect(failed.encodedBody?.kind).toBe('arraybuffer');
        await client.replay(failed.id);
        expect(Array.from(received[0].body)).toEqual([10, 20, 30, 40]);
      });

      it('replays a typed-array sub-array view', async () => {
        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, makeStore());
        const backing = new Uint8Array([99, 98, 1, 2, 3, 4, 97, 96]);
        const view = new Uint8Array(backing.buffer, 2, 4);
        const failed = await failOnce(client, () => client.put(url, view));

        if (_clientName === 'FetchRetry') {
          expect(failed.encodedBody).toMatchObject({
            version: 1,
            kind: 'typedarray',
            arrayType: 'Uint8Array',
          });
          await client.replay(failed.id);
          expect(Array.from(received[0].body)).toEqual([1, 2, 3, 4]);
        } else {
          // Axios's transformRequest converts non-Buffer ArrayBufferViews to data.buffer before logging.
          expect(failed.encodedBody?.kind).toBe('arraybuffer');
          await client.replay(failed.id);
          expect(Array.from(received[0].body)).toEqual([99, 98, 1, 2, 3, 4, 97, 96]);
        }
      });

      it('replays a DataView with a non-zero byteOffset', async () => {
        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, makeStore());
        const backing = new Uint8Array([55, 66, 7, 8, 9, 77]);
        const view = new DataView(backing.buffer, 2, 3);
        const failed = await failOnce(client, () => client.put(url, view));

        if (_clientName === 'FetchRetry') {
          expect(failed.encodedBody?.kind).toBe('dataview');
          await client.replay(failed.id);
          expect(Array.from(received[0].body)).toEqual([7, 8, 9]);
        } else {
          // Axios's transformRequest converts DataView to data.buffer before logging.
          expect(failed.encodedBody?.kind).toBe('arraybuffer');
          await client.replay(failed.id);
          expect(Array.from(received[0].body)).toEqual([55, 66, 7, 8, 9, 77]);
        }
      });

      it('replays a Buffer', async () => {
        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, makeStore());
        const buf = Buffer.from([11, 22, 33, 44]).subarray(1, 3);
        const failed = await failOnce(client, () => client.put(url, buf));

        expect(failed.encodedBody?.kind).toBe('buffer');
        await client.replay(failed.id);
        expect(Array.from(received[0].body)).toEqual([22, 33]);
      });

      it('replays FormData preserving order, duplicate keys, filename, MIME type, and regenerating boundary', async () => {
        const store = makeStore();
        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, store);
        const failed = await failOnce(client, () => client.put(url, makeRichFormData()));

        expect(failed.encodedBody?.kind).toBe('formdata');
        expect(failed.bodyNotSerializable).toBeUndefined();

        // Simulate a stale mixed-case Content-Type with an old multipart boundary.
        const staleHeaderEntry: FailedRequest = {
          ...failed,
          headers: {
            ...failed.headers,
            'cOnTeNt-TyPe': 'multipart/form-data; boundary=stale-old-boundary',
          },
        };
        await client.getRetryManager().removeFailedRequest(failed.id);
        if (typeof store === 'string') {
          fs.writeFileSync(store, JSON.stringify([staleHeaderEntry], null, 2));
        } else {
          await store.save(staleHeaderEntry);
        }

        await client.replay(failed.id);

        expect(received).toHaveLength(1);
        const bodyText = received[0].body.toString('utf-8');
        const boundary = /boundary=(.+)$/.exec(received[0].contentType ?? '')?.[1];
        expect(boundary).toBeTruthy();
        expect(boundary).not.toBe('stale-old-boundary');
        expect(bodyText).toContain(`--${boundary}`);
        expect(bodyText).not.toContain('stale-old-boundary');

        const firstIdx = bodyText.indexOf('first');
        const noteIdx = bodyText.indexOf('hello world');
        const secondIdx = bodyText.indexOf('second');
        const fileIdx = bodyText.indexOf('file-bytes');
        expect(firstIdx).toBeGreaterThan(-1);
        expect(noteIdx).toBeGreaterThan(firstIdx);
        expect(secondIdx).toBeGreaterThan(noteIdx);
        expect(fileIdx).toBeGreaterThan(secondIdx);
        expect(bodyText).toContain('filename="report.txt"');
        expect(bodyText).toMatch(/content-type:\s*text\/plain/i);
      });
    });

    it('encodes a body right at maxBinaryBodyBytes and falls back when 1 byte over', async () => {
      const exactClient = new Client(
        { maxRetries: 1, logBinaryBodies: true, maxBinaryBodyBytes: 4 },
        logPath
      );
      const exactFailed = await failOnce(exactClient, () =>
        exactClient.put(url, Buffer.from([1, 2, 3, 4]))
      );
      expect(exactFailed.encodedBody?.kind).toBe('buffer');
      await exactClient.replay(exactFailed.id);
      expect(Array.from(received[0].body)).toEqual([1, 2, 3, 4]);

      status = 503;
      const overClient = new Client(
        { maxRetries: 1, logBinaryBodies: true, maxBinaryBodyBytes: 4 },
        logPath
      );
      const overFailed = await failOnce(overClient, () =>
        overClient.put(url, Buffer.from([1, 2, 3, 4, 5]))
      );
      expect(overFailed.encodedBody).toBeUndefined();
      expect(overFailed.bodyNotSerializable).toBe(true);
      await expect(overClient.replay(overFailed.id)).rejects.toThrow(/could not be saved/);
    });

    it('keeps options.body override taking precedence over encodedBody', async () => {
      const client = new Client({ maxRetries: 1, logBinaryBodies: true }, logPath);
      const failed = await failOnce(client, () => client.put(url, new Uint8Array([1, 2, 3])));

      expect(failed.encodedBody).toBeDefined();
      await client.replay(failed.id, { body: 'override-body' });
      expect(received[0].body.toString()).toBe('override-body');
    });

    it('replays older log entries without encodedBody unchanged', async () => {
      const legacyEntry: FailedRequest = {
        id: 'legacy-1',
        url,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{"legacy":true}',
        error: 'Service Unavailable',
        statusCode: 503,
        attempts: 1,
        totalDuration: 1,
        timestamp: new Date().toISOString(),
      };
      fs.writeFileSync(logPath, JSON.stringify([legacyEntry]));
      status = 200;

      const client = new Client({ maxRetries: 1, logBinaryBodies: true }, logPath);
      await client.replay('legacy-1');
      expect(received[0].body.toString()).toBe('{"legacy":true}');
    });

    it.each([
      ['bad version', { version: 2, kind: 'buffer', data: 'YQ==' }],
      [
        'unknown typed array',
        { version: 1, kind: 'typedarray', arrayType: 'constructor', data: 'YQ==' },
      ],
      ['malformed structure', { version: 1, kind: 'formdata', entries: 'not-an-array' }],
      ['invalid base64', { version: 1, kind: 'arraybuffer', data: '%%%not-base64%%%' }],
    ])(
      'throws with failed.id and keeps the entry for corrupt encodedBody (%s)',
      async (_label, bad) => {
        const entry: FailedRequest = {
          id: 'corrupt-id-123',
          url,
          method: 'PUT',
          encodedBody: bad as any,
          error: 'Service Unavailable',
          statusCode: 503,
          attempts: 1,
          totalDuration: 1,
          timestamp: new Date().toISOString(),
        };
        fs.writeFileSync(logPath, JSON.stringify([entry]));
        status = 200;

        const client = new Client({ maxRetries: 1, logBinaryBodies: true }, logPath);
        await expect(client.replay('corrupt-id-123')).rejects.toThrow(/corrupt-id-123/);
        expect(received).toHaveLength(0);
        expect(await client.getRetryManager().getFailedRequestCount()).toBe(1);
      }
    );
  });

  it('does not call arrayBuffer() when Blob or FormData exceeds maxBinaryBodyBytes', async () => {
    const oversizedBlob = new Blob([new Uint8Array(10)]);
    const blobSpy = jest.spyOn(oversizedBlob, 'arrayBuffer');
    expect(await encodeRequestBody(oversizedBlob, 5)).toBeUndefined();
    expect(blobSpy).not.toHaveBeenCalled();

    // Two 6-byte files: each individually fits inside 10 bytes, combined 12 bytes exceeds 10 bytes.
    const form = new FormData();
    const partA = new Blob([new Uint8Array(6)]);
    const partB = new Blob([new Uint8Array(6)]);
    form.append('a', partA);
    form.append('b', partB);
    const entrySpies = Array.from(
      (form as FormData & { values(): Iterable<FormDataEntryValue> }).values()
    ).map((entry) => jest.spyOn(entry as Blob, 'arrayBuffer'));

    expect(await encodeRequestBody(form, 10)).toBeUndefined();
    for (const spy of entrySpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('leaves URLSearchParams, streams, Request, and SharedArrayBuffer as bodyNotSerializable', async () => {
    const fetchClient = new FetchRetry({ maxRetries: 1, logBinaryBodies: true }, logPath);

    await expect(fetchClient.put(url, new URLSearchParams('a=1'))).rejects.toThrow();
    await expect(
      fetchClient.fetch(new Request(url, { method: 'PUT', body: '{"a":1}' }))
    ).rejects.toThrow();

    const axiosClient = new AxiosRetry({ maxRetries: 1, logBinaryBodies: true }, logPath);
    await expect(axiosClient.put(url, Readable.from(['hi']))).rejects.toThrow();

    const [paramsEntry, reqEntry, streamEntry] = await fetchClient
      .getRetryManager()
      .getFailedRequests();

    for (const entry of [paramsEntry, reqEntry, streamEntry]) {
      expect(entry.bodyNotSerializable).toBe(true);
      expect(entry.encodedBody).toBeUndefined();
    }

    if (typeof SharedArrayBuffer !== 'undefined') {
      expect(await encodeRequestBody(new SharedArrayBuffer(8), 1024)).toBeUndefined();
    }
  });

  it('handles encode/decode edge cases cleanly', async () => {
    expect(await encodeRequestBody(new Uint8Array([1]), 0)).toBeUndefined();
    expect(await encodeRequestBody(new Uint8Array([1]), -5)).toBeUndefined();
    expect(await encodeRequestBody(new Uint8Array([1]), Number.NaN)).toBeUndefined();

    const decodedBuf = decodeRequestBody({ version: 1, kind: 'buffer', data: 'aGk=' }) as Buffer;
    expect(Buffer.isBuffer(decodedBuf)).toBe(true);
    expect(decodedBuf.byteOffset).toBe(0);
    expect(decodedBuf.toString()).toBe('hi');

    const decodedAb = decodeRequestBody({
      version: 1,
      kind: 'arraybuffer',
      data: 'aGk=',
    }) as ArrayBuffer;
    expect(decodedAb.byteLength).toBe(2);

    const backing = new Uint8Array([99, 10, 20, 30, 88]);
    const subView = new Uint8Array(backing.buffer, 1, 3);
    const encodedView = await encodeRequestBody(subView, 3);
    expect(encodedView).toEqual({
      version: 1,
      kind: 'typedarray',
      arrayType: 'Uint8Array',
      data: 'ChQe',
    });
    const decodedView = decodeRequestBody(encodedView) as Uint8Array;
    expect(decodedView).toBeInstanceOf(Uint8Array);
    expect(decodedView.byteOffset).toBe(0);
    expect(Array.from(decodedView)).toEqual([10, 20, 30]);

    const subDataView = new DataView(backing.buffer, 2, 2);
    const encodedDv = await encodeRequestBody(subDataView, 2);
    expect(encodedDv?.kind).toBe('dataview');
    const decodedDv = decodeRequestBody(encodedDv) as DataView;
    expect(decodedDv).toBeInstanceOf(DataView);
    expect(
      Array.from(new Uint8Array(decodedDv.buffer, decodedDv.byteOffset, decodedDv.byteLength))
    ).toEqual([20, 30]);

    expect(() =>
      decodeRequestBody({ version: 1, kind: 'typedarray', arrayType: 'Int32Array', data: 'YQ==' })
    ).toThrow(/multiple of 4/);
    expect(() =>
      decodeRequestBody({ version: 1, kind: 'typedarray', arrayType: 'toString', data: 'YQ==' })
    ).toThrow(/Unsupported typed array type/);
    expect(() => decodeRequestBody({ version: 1, kind: 'unknown' })).toThrow(
      /Unsupported encoded body kind/
    );
  });

  it('CLI replays encoded FormData and Blob entries from disk', async () => {
    const client = new FetchRetry({ maxRetries: 1, logBinaryBodies: true }, logPath);
    await expect(client.put(url, makeRichFormData())).rejects.toThrow();
    await expect(client.put(url, new Blob(['cli-blob'], { type: 'text/plain' }))).rejects.toThrow();
    status = 200;
    received = [];

    const lines: string[] = [];
    const code = await run(['replay', '--all', '--log', logPath], (line) => lines.push(line));

    expect(code).toBe(0);
    expect(lines.filter((l) => l.includes('✓ replayed'))).toHaveLength(2);
    expect(received).toHaveLength(2);
    expect(received[0].body.toString('utf-8')).toContain('filename="report.txt"');
    expect(received[1].body.toString('utf-8')).toBe('cli-blob');
    expect(received[1].contentType).toContain('text/plain');
    expect(await client.getRetryManager().getFailedRequestCount()).toBe(0);
  });
});
