/** @format */

import { FailedRequest, ReplayOptions } from './types';
import { sanitizeLoggedHeaders } from './utils';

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

  const body = options.body ?? failed.body;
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
