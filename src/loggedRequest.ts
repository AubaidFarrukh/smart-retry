/** @format */

import { EncodedRequestBody, FailedRequest, FormDataEncodedEntry, ReplayOptions } from './types';
import { sanitizeLoggedHeaders } from './utils';

export const DEFAULT_MAX_BINARY_BODY_BYTES = 1024 * 1024;
const BASE64_CHUNK_SIZE = 32 * 1024;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

type TypedArrayConstructor =
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Uint8ClampedArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Int32ArrayConstructor
  | Uint32ArrayConstructor
  | Float32ArrayConstructor
  | Float64ArrayConstructor
  | BigInt64ArrayConstructor
  | BigUint64ArrayConstructor;

const TYPED_ARRAY_CONSTRUCTORS: Readonly<Record<string, TypedArrayConstructor>> = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
};

const BINARY_OR_FORM_TAGS = new Set([
  'FormData',
  'Blob',
  'File',
  'URLSearchParams',
  'ArrayBuffer',
  'SharedArrayBuffer',
]);

// Compares tags instead of using `instanceof`, so it also works for polyfills
// and on runtimes where some of these classes don't exist.
function getTag(value: unknown): string {
  return Object.prototype.toString.call(value).slice(8, -1);
}

/** A stream can only be read once, so it's already used up by the time it could be replayed. */
function isStream(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  const candidate = body as { pipe?: unknown; getReader?: unknown };
  return (
    typeof candidate.pipe === 'function' ||
    typeof candidate.getReader === 'function' ||
    Symbol.asyncIterator in body
  );
}

/** Whether a body keeps its content when the failure log is written as JSON. */
export function survivesJson(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) {
    return true;
  }
  return !(isStream(body) || ArrayBuffer.isView(body) || BINARY_OR_FORM_TAGS.has(getTag(body)));
}

function encodeBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }

  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function decodeBase64(data: unknown): ArrayBuffer {
  if (typeof data !== 'string' || !BASE64_PATTERN.test(data)) {
    throw new Error('Encoded body data is not valid base64.');
  }

  if (typeof Buffer !== 'undefined') {
    const decoded = Buffer.from(data, 'base64');
    // Copy into a standalone ArrayBuffer so byteOffset is 0 and pooled slabs are never exposed.
    const buffer = new ArrayBuffer(decoded.byteLength);
    new Uint8Array(buffer).set(decoded);
    return buffer;
  }

  const binary = atob(data);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return buffer;
}

function utf8ByteLength(value: string): number {
  if (typeof Buffer !== 'undefined') {
    return Buffer.byteLength(value, 'utf8');
  }
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Encodes `FormData`, `Blob`, `File`, `ArrayBuffer`, `DataView`, `Buffer`, and
 * standard typed arrays into a plain JSON object. Returns `undefined` for
 * unsupported bodies (such as `URLSearchParams`, `SharedArrayBuffer`, or
 * streams) and for bodies whose raw byte size exceeds `maxBytes`.
 */
export async function encodeRequestBody(
  body: unknown,
  maxBytes: number = DEFAULT_MAX_BINARY_BODY_BYTES
): Promise<EncodedRequestBody | undefined> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return undefined;
  }
  if (typeof body !== 'object' || body === null || isStream(body)) {
    return undefined;
  }

  const tag = getTag(body);
  if (tag === 'SharedArrayBuffer' || tag === 'URLSearchParams') {
    return undefined;
  }

  if (tag === 'FormData') {
    // Check total raw size before calling arrayBuffer() on any Blob/File entry.
    const rawEntries: Array<[string, FormDataEntryValue]> = [];
    let totalBytes = 0;
    for (const [name, value] of (
      body as FormData & { entries(): Iterable<[string, FormDataEntryValue]> }
    ).entries()) {
      totalBytes += utf8ByteLength(name);
      if (typeof value === 'string') {
        totalBytes += utf8ByteLength(value);
      } else {
        const valueTag = getTag(value);
        if (valueTag !== 'Blob' && valueTag !== 'File') {
          return undefined;
        }
        totalBytes += value.size;
      }
      if (totalBytes > maxBytes) {
        return undefined;
      }
      rawEntries.push([name, value]);
    }

    const entries: FormDataEncodedEntry[] = [];
    let actualTotal = 0;
    for (const [name, value] of rawEntries) {
      actualTotal += utf8ByteLength(name);
      if (typeof value === 'string') {
        actualTotal += utf8ByteLength(value);
        if (actualTotal > maxBytes) {
          return undefined;
        }
        entries.push({ name, kind: 'string', value });
      } else {
        const bytes = new Uint8Array(await value.arrayBuffer());
        actualTotal += bytes.byteLength;
        if (actualTotal > maxBytes) {
          return undefined;
        }
        const filename =
          getTag(value) === 'File' || typeof (value as File).name === 'string'
            ? (value as File).name
            : undefined;
        entries.push({
          name,
          kind: 'blob',
          mimeType: value.type || '',
          ...(filename !== undefined ? { filename } : {}),
          data: encodeBase64(bytes),
        });
      }
    }

    return { version: 1, kind: 'formdata', entries };
  }

  if (tag === 'File') {
    const file = body as File;
    if (file.size > maxBytes) {
      return undefined;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      return undefined;
    }
    return {
      version: 1,
      kind: 'file',
      name: file.name,
      mimeType: file.type || '',
      ...(typeof file.lastModified === 'number' ? { lastModified: file.lastModified } : {}),
      data: encodeBase64(bytes),
    };
  }

  if (tag === 'Blob') {
    const blob = body as Blob;
    if (blob.size > maxBytes) {
      return undefined;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      return undefined;
    }
    return {
      version: 1,
      kind: 'blob',
      mimeType: blob.type || '',
      data: encodeBase64(bytes),
    };
  }

  if (tag === 'ArrayBuffer') {
    const buffer = body as ArrayBuffer;
    if (buffer.byteLength > maxBytes) {
      return undefined;
    }
    return {
      version: 1,
      kind: 'arraybuffer',
      data: encodeBase64(new Uint8Array(buffer)),
    };
  }

  if (ArrayBuffer.isView(body)) {
    if (body.byteLength > maxBytes) {
      return undefined;
    }
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);

    // Check Buffer before tag because Object.prototype.toString.call(Buffer) is '[object Uint8Array]'.
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) {
      return {
        version: 1,
        kind: 'buffer',
        data: encodeBase64(bytes),
      };
    }

    if (tag === 'DataView') {
      return {
        version: 1,
        kind: 'dataview',
        data: encodeBase64(bytes),
      };
    }

    if (Object.prototype.hasOwnProperty.call(TYPED_ARRAY_CONSTRUCTORS, tag)) {
      return {
        version: 1,
        kind: 'typedarray',
        arrayType: tag,
        data: encodeBase64(bytes),
      };
    }
  }

  return undefined;
}

/**
 * Reconstructs a previously encoded request body, validating its structure and
 * restricting typed arrays to the built-in allowlist.
 */
export function decodeRequestBody(encoded: unknown): unknown {
  if (typeof encoded !== 'object' || encoded === null) {
    throw new Error('Encoded body must be an object.');
  }

  const record = encoded as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error(`Unsupported encoded body version: ${String(record.version)}.`);
  }

  switch (record.kind) {
    case 'blob': {
      if (typeof record.mimeType !== 'string') {
        throw new Error('Invalid encoded Blob body: mimeType must be a string.');
      }
      const buffer = decodeBase64(record.data);
      return new Blob([buffer], { type: record.mimeType });
    }
    case 'file': {
      if (typeof record.name !== 'string' || typeof record.mimeType !== 'string') {
        throw new Error('Invalid encoded File body: name and mimeType must be strings.');
      }
      if (record.lastModified !== undefined && typeof record.lastModified !== 'number') {
        throw new Error('Invalid encoded File body: lastModified must be a number.');
      }
      const buffer = decodeBase64(record.data);
      if (typeof File !== 'undefined') {
        return new File([buffer], record.name, {
          type: record.mimeType,
          ...(record.lastModified !== undefined ? { lastModified: record.lastModified } : {}),
        });
      }
      return new Blob([buffer], { type: record.mimeType });
    }
    case 'arraybuffer': {
      return decodeBase64(record.data);
    }
    case 'buffer': {
      const buffer = decodeBase64(record.data);
      return typeof Buffer !== 'undefined'
        ? Buffer.from(buffer, 0, buffer.byteLength)
        : new Uint8Array(buffer);
    }
    case 'dataview': {
      const buffer = decodeBase64(record.data);
      return new DataView(buffer, 0, buffer.byteLength);
    }
    case 'typedarray': {
      if (
        typeof record.arrayType !== 'string' ||
        !Object.prototype.hasOwnProperty.call(TYPED_ARRAY_CONSTRUCTORS, record.arrayType)
      ) {
        throw new Error(`Unsupported typed array type: ${String(record.arrayType)}.`);
      }
      const Ctor = TYPED_ARRAY_CONSTRUCTORS[record.arrayType];
      const buffer = decodeBase64(record.data);
      if (buffer.byteLength % Ctor.BYTES_PER_ELEMENT !== 0) {
        throw new Error(
          `Invalid encoded ${record.arrayType} body: byte length ${buffer.byteLength} is not a ` +
            `multiple of ${Ctor.BYTES_PER_ELEMENT}.`
        );
      }
      return new Ctor(buffer, 0, buffer.byteLength / Ctor.BYTES_PER_ELEMENT);
    }
    case 'formdata': {
      if (!Array.isArray(record.entries)) {
        throw new Error('Invalid encoded FormData body: entries must be an array.');
      }
      const form = new FormData();
      for (const item of record.entries) {
        if (typeof item !== 'object' || item === null) {
          throw new Error('Invalid encoded FormData entry: entry must be an object.');
        }
        const entry = item as Record<string, unknown>;
        if (typeof entry.name !== 'string') {
          throw new Error('Invalid encoded FormData entry: name must be a string.');
        }
        if (entry.kind === 'string') {
          if (typeof entry.value !== 'string') {
            throw new Error('Invalid encoded FormData string entry: value must be a string.');
          }
          form.append(entry.name, entry.value);
        } else if (entry.kind === 'blob') {
          if (typeof entry.mimeType !== 'string') {
            throw new Error('Invalid encoded FormData blob entry: mimeType must be a string.');
          }
          if (entry.filename !== undefined && typeof entry.filename !== 'string') {
            throw new Error('Invalid encoded FormData blob entry: filename must be a string.');
          }
          const buffer = decodeBase64(entry.data);
          const blob = new Blob([buffer], { type: entry.mimeType });
          if (entry.filename !== undefined) {
            form.append(entry.name, blob, entry.filename);
          } else {
            form.append(entry.name, blob);
          }
        } else {
          throw new Error(`Unsupported encoded FormData entry kind: ${String(entry.kind)}.`);
        }
      }
      return form;
    }
    default:
      throw new Error(`Unsupported encoded body kind: ${String(record.kind)}.`);
  }
}

const REDACTED = '[REDACTED]';

const SENSITIVE_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
];

/** Hides the values of sensitive headers before they're saved. Names are kept. */
export function redactHeaders(
  headers: Record<string, string> | undefined,
  setting: boolean | string[]
): Record<string, string> | undefined {
  if (!headers || setting === false) {
    return headers;
  }

  const extra = Array.isArray(setting) ? setting.map((name) => name.toLowerCase()) : [];
  const sensitive = new Set([...SENSITIVE_HEADERS, ...extra]);

  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      sensitive.has(name.toLowerCase()) ? REDACTED : value,
    ])
  );
}

function getReplayHeaders(
  failed: FailedRequest,
  options: ReplayOptions
): Record<string, string> | undefined {
  const base = options.headers ?? sanitizeLoggedHeaders(failed.headers);
  if (!base && !options.addHeaders) {
    return undefined;
  }

  const added = options.addHeaders ?? {};
  const addedNames = new Set(Object.keys(added).map((name) => name.toLowerCase()));
  const kept = Object.entries(base ?? {}).filter(([name]) => !addedNames.has(name.toLowerCase()));
  const hidden = kept.filter(([, value]) => value === REDACTED).map(([name]) => name);

  // `headers` replaces everything, so whatever is missing from it was left out on purpose.
  if (hidden.length > 0 && !options.headers) {
    throw new Error(
      `Cannot replay request "${failed.id}": these headers were redacted in the failure log: ` +
        `${hidden.join(', ')}. Pass them again in the \`addHeaders\` option, or with --header ` +
        'on the command line.'
    );
  }

  return { ...Object.fromEntries(kept.filter(([, value]) => value !== REDACTED)), ...added };
}

function assertBodyAvailable(failed: FailedRequest, options: ReplayOptions): void {
  if (options.body !== undefined && options.body !== null) {
    return;
  }

  if (failed.bodyOmitted) {
    throw new Error(
      `Cannot replay request "${failed.id}": its body was not saved because \`logBody\` is off. ` +
        'Call replay() with the original body in the `body` option.'
    );
  }

  if (failed.encodedBody !== undefined) {
    return;
  }

  // A store that keeps objects in memory still has the real body, and can replay it.
  if (failed.bodyNotSerializable && (survivesJson(failed.body) || isStream(failed.body))) {
    throw new Error(
      `Cannot replay request "${failed.id}": its body (such as FormData, a Blob, binary data or a ` +
        'stream) could not be saved in the failure log. Call replay() with the original body in ' +
        'the `body` option.'
    );
  }
}

/**
 * Works out the headers and body to replay, and throws if part of the original
 * request is missing, rather than sending the wrong one.
 */
export function getReplayPayload(
  failed: FailedRequest,
  options: ReplayOptions
): { headers?: Record<string, string>; body: any } {
  assertBodyAvailable(failed, options);

  let body: any;
  if (options.body !== undefined && options.body !== null) {
    body = options.body;
  } else if (failed.encodedBody !== undefined) {
    try {
      body = decodeRequestBody(failed.encodedBody);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot replay request "${failed.id}": ${message}`);
    }
  } else {
    body = failed.body;
  }
  const headers = getReplayHeaders(failed, options);

  if (headers && !options.headers && getTag(body) === 'FormData') {
    // The logged multipart boundary belongs to the original request; the client sets a new one.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-type') {
        delete headers[key];
      }
    }
  }
  return { headers, body };
}
