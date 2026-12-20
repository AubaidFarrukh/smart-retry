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

/**
 * Works out the headers and body to replay, and throws if the original body was
 * lost, rather than sending the wrong one.
 */
export function getReplayPayload(
  failed: FailedRequest,
  options: ReplayOptions
): { headers?: Record<string, string>; body: any } {
  const body = options.body ?? failed.body;

  // A store that keeps objects in memory still has the real body, and can replay it.
  const bodyWasLost =
    failed.bodyNotSerializable && (survivesJson(failed.body) || isStream(failed.body));

  if (bodyWasLost && (options.body === undefined || options.body === null)) {
    throw new Error(
      `Cannot replay request "${failed.id}": its body (such as FormData, a Blob, binary data or a ` +
        'stream) could not be saved in the failure log. Call replay() with the original body in ' +
        'the `body` option.'
    );
  }

  if (options.headers) {
    return { headers: options.headers, body };
  }

  const headers = sanitizeLoggedHeaders(failed.headers);
  if (headers && getTag(body) === 'FormData') {
    // The logged multipart boundary belongs to the original request; the client sets a new one.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-type') {
        delete headers[key];
      }
    }
  }
  return { headers, body };
}
