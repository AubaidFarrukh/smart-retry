<!-- @format -->

# smart-retry

**Stop losing failed API requests.** smart-retry retries your Axios and Fetch calls, saves the ones that still fail, and lets you replay them once the service is back.

[![CI](https://github.com/AubaidFarrukh/smart-retry/actions/workflows/ci.yml/badge.svg)](https://github.com/AubaidFarrukh/smart-retry/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40aubaid%2Fsmart-retry.svg)](https://www.npmjs.com/package/@aubaid/smart-retry)
[![npm downloads](https://img.shields.io/npm/dm/%40aubaid%2Fsmart-retry.svg)](https://www.npmjs.com/package/@aubaid/smart-retry)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

```typescript
import { createFetchRetry } from '@aubaid/smart-retry';

const client = createFetchRetry({ maxRetries: 3, idempotent: true });

await client.post('https://api.example.com/orders', { orderId: 42 });
```

The API is down, so all three attempts fail. The request is saved instead of lost:

```console
$ npx smart-retry replay list
9266dd8a-0221-4ff2-be76-5fbfaa13ef5d  POST   https://api.example.com/orders  [503]  3 attempt(s)  2026-12-20T17:19:51.461Z
```

When the API is back, send it again:

```console
$ npx smart-retry replay --all --force
✓ replayed POST https://api.example.com/orders (9266dd8a-0221-4ff2-be76-5fbfaa13ef5d)
```

`idempotent: true` allows a POST to be retried, and `--force` allows it to be replayed. Both are off by default, because sending a POST twice can create a duplicate, such as a second order.

## Contents

- [Why smart-retry](#why-smart-retry)
- [Comparison](#comparison)
- [Features](#features)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [API Reference](#api-reference)
- [Advanced Usage](#advanced-usage)
- [CLI](#cli)
- [How It Works](#how-it-works)
- [Backoff Strategies](#backoff-strategies)
- [FAQ](#faq)
- [Contributing](#contributing)
- [License](#license)
- [Links](#links)

## Why smart-retry

Retries handle short outages. When an outage lasts longer than your retries, most libraries throw an error and the request is gone. smart-retry keeps it:

- **Failed requests are saved** with their URL, method, headers, body and error, to a JSON file or [your own storage](#custom-failure-storage).
- **You can replay them**, one at a time or all at once, from code or the [command line](#cli).
- **Axios and Fetch clients are included**, so there's nothing to wire up.

It suits webhooks, third-party APIs, scheduled jobs and any other call where losing a request matters. JSON and text bodies are saved in full; for file uploads and other binary bodies, [you pass the body again](#replay-failed-requests) when you replay.

> **Note:** saved requests include headers and bodies, which can contain access tokens or personal data. Set `redactHeaders: true` to [keep credentials out of the log](#keep-credentials-out-of-the-log), and keep the file private and out of version control.

## Comparison

|                                         | smart-retry                                                       | [axios-retry](https://github.com/softonic/axios-retry) | [p-retry](https://github.com/sindresorhus/p-retry) | [fetch-retry](https://github.com/jonbern/fetch-retry) |
| --------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------- |
| Works with                              | Axios, Fetch, any async function                                  | Axios                                                  | Any async function                                 | Fetch                                                 |
| Saves failed requests                   | Yes                                                               | No                                                     | No                                                 | No                                                    |
| Replays them from code or a CLI         | Yes                                                               | No                                                     | No                                                 | No                                                    |
| Circuit breaker                         | Yes                                                               | No                                                     | No                                                 | No                                                    |
| Different retry settings per call       | [Planned](https://github.com/AubaidFarrukh/smart-retry/issues/45) | Yes                                                    | Yes                                                | Yes                                                   |
| Cancel with `AbortSignal` while waiting | [Planned](https://github.com/AubaidFarrukh/smart-retry/issues/46) | Not documented                                         | Yes                                                | Not documented                                        |

Based on each project's documentation in December 2026. Corrections are welcome.

**When to use something else:** if you only need retries, the others are more widely used and tested. Choose `axios-retry` to add retries to an existing Axios instance, `p-retry` for general async functions, or `fetch-retry` for a light wrapper around `fetch`.

## Features

- **Smart retry logic** with exponential, linear, or fixed backoff
- **Automatic failure logging** to disk for later replay
- **Selective retries** — only retry transient errors (5xx, timeouts, network issues)
- **Easy integration** with Axios and Fetch
- **TypeScript support** with full type definitions
- **Hooks and callbacks** for monitoring retry attempts
- **Circuit breaker** to fail fast against a service that's fully down instead of retrying into it
- **Replay failed requests** programmatically or via the `smart-retry replay` CLI

## Installation

```bash
npm install @aubaid/smart-retry
```

## Quick Start

### Simple Function Retry

```typescript
import { smartRetry } from '@aubaid/smart-retry';

const result = await smartRetry(() => fetchDataFromAPI(), {
  maxRetries: 5,
  delay: 2000,
  backoff: 'exponential',
});

if (result.success) {
  console.log('Data:', result.data);
} else {
  console.error('Failed after retries:', result.error);
}
```

### Axios Integration

`axios` is an optional peer dependency — install it if you want to use `createAxiosRetry`:

```bash
npm install axios
```

```typescript
import { createAxiosRetry } from '@aubaid/smart-retry';

const axiosRetry = createAxiosRetry({
  maxRetries: 5,
  delay: 2000,
  backoff: 'exponential',
});

const response = await axiosRetry.get('https://api.example.com/users');
console.log(response.data);
```

### Fetch Integration

```typescript
import { createFetchRetry } from '@aubaid/smart-retry';

const fetchRetry = createFetchRetry({
  maxRetries: 3,
  delay: 1000,
});

const response = await fetchRetry.get('https://api.example.com/data');
const data = await response.json();
```

## API Reference

### `smartRetry(fn, config?)`

Retry any async function.

**Parameters:**

- `fn: () => Promise<T>` - Function to retry
- `config?: RetryConfig` - Optional configuration

**Returns:** `Promise<RetryResult<T>>`

### `createAxiosRetry(config?, storeOrPath?)`

Create an Axios client with retry support.

**Methods:**

- `get(url, config?)`
- `post(url, data?, config?)`
- `put(url, data?, config?)`
- `delete(url, config?)`
- `patch(url, data?, config?)`

### `createFetchRetry(config?, storeOrPath?)`

Create a Fetch client with retry support.

**Methods:**

- `fetch(input, init?)`
- `get(url, init?)`
- `post(url, body?, init?)`
- `put(url, body?, init?)`
- `delete(url, init?)`
- `patch(url, body?, init?)`

### Configuration Options

```typescript
interface RetryConfig {
  maxRetries?: number; // Default: 3 — total attempts, including the first call
  delay?: number; // Default: 2000ms
  maxDelay?: number; // Default: 300000ms (5 minutes) — longest wait between attempts
  backoff?: 'exponential' | 'linear' | 'none'; // Default: 'exponential'
  shouldRetry?: (error: any) => boolean;
  onRetry?: (attempt: number, error: any) => void;
  idempotent?: boolean; // Default: false — see "Which errors get retried by default?" below
  jitter?: boolean | 'full' | 'equal'; // Default: false; true/'equal': 50-100%, 'full': 0-100%
  circuitBreaker?: CircuitBreakerConfig; // Off by default — see "Circuit Breaker" below
  redactHeaders?: boolean | string[]; // Default: false — see "Keep Credentials Out of the Log" below
  logBody?: boolean; // Default: true — false leaves request bodies out of the failure log
  logBinaryBodies?: boolean; // Default: false — save FormData/Blob/binary bodies as base64
  maxBinaryBodyBytes?: number; // Default: 1048576 (1 MiB) — raw byte cap for logBinaryBodies
}

interface CircuitBreakerConfig {
  failureThreshold?: number; // Default: 5
  cooldownMs?: number; // Default: 30000ms
  onOpen?: () => void; // Called the moment the circuit trips open
  onClose?: () => void; // Called the moment the circuit recovers to closed
}
```

## Advanced Usage

### Custom Retry Logic

```typescript
import { createAxiosRetry } from '@aubaid/smart-retry';

const axiosRetry = createAxiosRetry({
  maxRetries: 5,
  delay: 3000,
  backoff: 'exponential',
  shouldRetry: (error) => {
    const status = error.response?.status;
    return status === 429 || status >= 500;
  },
  onRetry: (attempt, error) => {
    console.log(`Retry ${attempt}: ${error.message}`);
  },
});
```

### Access Failed Requests

```typescript
const axiosRetry = createAxiosRetry();

try {
  await axiosRetry.get('https://flaky-api.com/data');
} catch (error) {
  const manager = axiosRetry.getRetryManager();
  const failed = await manager.getFailedRequests();

  console.log(`${failed.length} requests logged`);
  console.log('Log file:', manager.getLogFilePath());
}
```

### Manage Failure Log

```typescript
const manager = retry.getRetryManager();

const all = await manager.getFailedRequests();

const count = await manager.getFailedRequestCount();

await manager.clearFailedRequests();

const removed = await manager.removeFailedRequest('request-id');
```

### Keep Credentials Out of the Log

By default, headers and bodies are saved exactly as they were sent, so that requests can be replayed. If yours contain secrets, turn on redaction:

```typescript
const client = createFetchRetry({
  redactHeaders: true, // or ['X-Signature'] to hide more headers as well as the defaults
  logBody: false, // optional: leave request bodies out too
});
```

`redactHeaders` replaces the values of `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, `Api-Key`, `X-Auth-Token` and `X-Access-Token` with `[REDACTED]`. The request itself is still sent with the real values.

`replay()` won't send a request with missing credentials. Pass them again with `addHeaders`, which keeps the other saved headers (`headers` replaces them all):

```typescript
await client.replayAll({ addHeaders: { Authorization: `Bearer ${token}` } });
```

With `logBody: false`, pass the original `body` to `replay()` as well.

Redaction doesn't cover URLs or bodies, so secrets in a query string such as `?api_key=...` are still saved. Entries saved before you turned it on aren't changed. Either way, add `smart-retry-log*.json` to your `.gitignore`.

### Using the Log From Several Processes

Within one process, writes to the log file are queued, so concurrent failures are safe. The file **isn't locked between processes**. If two processes change it at the same moment, one can overwrite the other's change and an entry can be lost or come back. This includes:

- several workers, such as a cluster or PM2, sharing one log file
- running `smart-retry replay` while your app is saving failures

To avoid it, give each process its own log file, replay from inside your app, or stop the app before using the CLI. If several processes need to share one log, use a [custom store](#custom-failure-storage) backed by a database.

### Log Rotation

The failure log grows without limit by default. Pass a `FileStoreConfig` as the third argument to `createRetryManager` to rotate it by size:

```typescript
import { createRetryManager } from '@aubaid/smart-retry';

const manager = createRetryManager({ maxRetries: 3 }, './failures.json', {
  maxFileSizeBytes: 5 * 1024 * 1024, // rotate once the log reaches 5 MB (default: never)
  maxFiles: 5, // rotated files to keep (default: 5)
});
```

When a failure is about to be saved and the log has reached `maxFileSizeBytes`, `failures.json` becomes `failures.1.json`, older files shift up (`.1` → `.2`), and the oldest is deleted once there are `maxFiles` of them.

- `getFailedRequests()`, `replayAll()` and the CLI read only the current file. To replay an older one, pass its path, e.g. `--log ./failures.1.json`.
- The log's folder must already exist; it isn't created for you, and logging is skipped if it's missing.
- The size is checked before each save, so a file can end up slightly over the limit.
- Rotation isn't available through `createAxiosRetry` or `createFetchRetry` yet.

### Custom Failure Storage

By default, exhausted failures are saved to `smart-retry-log.json` on disk using `FileStore`. You can provide a custom storage backend (such as an in-memory store, database, or external cache) by implementing the `FailureStore` interface:

```typescript
export interface FailureStore {
  save(request: FailedRequest): Promise<void>;
  loadAll(): Promise<FailedRequest[]>;
  findById(id: string): Promise<FailedRequest | undefined>;
  remove(id: string): Promise<boolean>;
  clear(): Promise<void>;
  count(): Promise<number>;
}
```

Pass a custom store instance as the second argument to `createAxiosRetry`, `createFetchRetry`, `createRetryManager`, or directly to `new RetryManager(...)`:

```typescript
import { createFetchRetry, FailureStore, FailedRequest } from '@aubaid/smart-retry';

class InMemoryStore implements FailureStore {
  private requests: FailedRequest[] = [];

  async save(request: FailedRequest): Promise<void> {
    this.requests.push(request);
  }

  async loadAll(): Promise<FailedRequest[]> {
    return [...this.requests];
  }

  async findById(id: string): Promise<FailedRequest | undefined> {
    return this.requests.find((r) => r.id === id);
  }

  async remove(id: string): Promise<boolean> {
    const prevCount = this.requests.length;
    this.requests = this.requests.filter((r) => r.id !== id);
    return this.requests.length < prevCount;
  }

  async clear(): Promise<void> {
    this.requests = [];
  }

  async count(): Promise<number> {
    return this.requests.length;
  }
}

const store = new InMemoryStore();
const client = createFetchRetry({ maxRetries: 3 }, store);
// or: const manager = createRetryManager({ maxRetries: 3 }, store);
// or: const manager = new RetryManager({ maxRetries: 3 }, store);
```

Key behaviors to note:

- **Best-effort logging:** `RetryManager` wraps `store.save()` in a `try/catch`. If a custom store's `save()` rejects, the error is swallowed and will never cause `execute()` to throw. Read, remove, and count delegation methods (`getFailedRequests`, `getFailedRequest`, `removeFailedRequest`, `getFailedRequestCount`) still propagate errors to callers unchanged.
- **Log file path:** Calling `getLogFilePath()` on a manager using a custom (non-file) store returns `undefined`.
- **Concurrency:** Implementations own their concurrency safety for concurrent `save()` calls; read-modify-write stores must serialize internally.

### Replay Failed Requests

Failures are logged with everything needed to retry them later — so you don't have to just know something failed, you can actually re-fire it:

```typescript
const client = createAxiosRetry();

// Replay one logged failure by id, using the stored url/headers/body
const response = await client.replay('failed-request-id');

// Replay every logged failure at once
const results = await client.replayAll();
// [{ id, url, method, success: true }, { id, url, method, success: false, error }, ...]
```

Non-idempotent requests (POST, PATCH) are refused by default — the original request may have already been processed by the server before it was logged as failed, so blindly replaying it risks duplicating a side effect (a double charge, a duplicate order). Pass `force: true` once you've confirmed it's safe:

```typescript
await client.replay('failed-request-id', { force: true });

// replayAll supports the same options, plus filtering and a dry run:
await client.replayAll({
  method: 'GET',
  statusCode: 503,
  dryRun: true, // report what would be replayed without making any requests
});
```

A successfully replayed request is removed from the failure log by default (`removeOnSuccess: true`); a failed replay keeps its original entry so it isn't lost, and doesn't add a second one, so running `replayAll()` repeatedly never grows the log.

Logged headers leave out transport headers (`Content-Length`, `Transfer-Encoding`, `Host`, `Connection`), so a replay with a different `body` is still well-formed. Axios failures are logged with the full URL, including `baseURL` and query `params`.

The log is JSON, so by default it can't hold `FormData`, `Blob`, binary, stream, `URLSearchParams` (with Fetch) or `Request` object bodies. Those entries have `bodyNotSerializable: true`, and `replay()` refuses them rather than sending the wrong body. Pass the original body to replay one:

```typescript
await client.replay('failed-request-id', { force: true, body: formData });
```

To save and replay `FormData`, `Blob`, `File`, `ArrayBuffer`, `DataView`, `Buffer`, and typed-array bodies from a JSON store automatically, opt in with `logBinaryBodies: true`:

```typescript
const client = createFetchRetry({
  logBinaryBodies: true,
  maxBinaryBodyBytes: 1024 * 1024, // Default: 1 MiB (raw bytes before base64 encoding)
});
```

- Entries encoded this way are stored under `encodedBody` as base64 JSON and decoded back on `replay()` (including from the CLI). Rebuilt `FormData` bodies strip any logged `Content-Type` header so a fresh multipart boundary is generated.
- Bodies larger than `maxBinaryBodyBytes`, as well as `URLSearchParams`, `SharedArrayBuffer`, streams, and `Request` object bodies, still fall back to `bodyNotSerializable: true`.
- `logBody: false` takes precedence over `logBinaryBodies: true`.
- **Privacy:** `logBinaryBodies: true` writes raw uploaded files and binary data directly to the failure log, and fields inside `FormData` bodies are not redacted. Keep the log file private.

### Circuit Breaker

Retrying with backoff is meant for transient blips — but if a service is fully down, retrying just keeps hammering it. Enabling a circuit breaker tracks consecutive failures and, once a threshold is hit, fails fast (no attempts made at all) for a cooldown period instead of retrying, then lets a single trial request through to check if the service has recovered:

```typescript
const client = createAxiosRetry({
  maxRetries: 3,
  circuitBreaker: {
    failureThreshold: 5, // open the circuit after 5 consecutive failures
    cooldownMs: 30000, // stay open for 30s before trying again
    onOpen: () => alertOnCall('downstream service looks down'),
    onClose: () => alertOnCall('downstream service recovered'),
  },
});

try {
  await client.get('https://flaky-api.com/data');
} catch (error) {
  if (error.circuitOpen) {
    // failed instantly, no request was actually attempted
  }
}

client.getRetryManager().getCircuitState(); // 'closed' | 'open' | 'half-open'
```

Only signs of an unhealthy service count as failures: network errors, timeouts, 5xx, 408 and 429. Other 4xx responses (such as 400, 401 or 404) mean the service is up and answered, so they reset the failure count instead.

The circuit is scoped to the `RetryManager` instance (i.e. per client), not per URL — if a single client calls several different endpoints, failures across all of them count toward the same breaker. Create separate clients per endpoint if you need independent breakers.

## CLI

Installing smart-retry also installs a `smart-retry` CLI for inspecting and replaying a failure log from the command line — handy for replaying failures after a deploy or an incident, without writing a script.

Install `@aubaid/smart-retry` in your project before using `npx smart-retry`. Otherwise `npx` downloads a different, unrelated package that is also called `smart-retry`.

```bash
# List logged failures
npx smart-retry replay list
npx smart-retry replay list --method POST --status 503
npx smart-retry replay list --json

# Replay one, by id
npx smart-retry replay <id>
npx smart-retry replay <id> --dry-run   # preview without making the request
npx smart-retry replay <id> --force     # required for a logged POST/PATCH

# Replay everything (optionally filtered)
npx smart-retry replay --all
npx smart-retry replay --all --method GET --status 503

# Pass back a header hidden by redactHeaders (can be repeated)
npx smart-retry replay --all --header "Authorization: Bearer $API_TOKEN"
```

If your app is still running and saving failures to the same file, read [Using the Log From Several Processes](#using-the-log-from-several-processes) first.

By default it reads `smart-retry-log.json` in the current directory; pass `--log <path>` to point at a different file. The replay itself goes through the same retry/backoff machinery as the rest of the library — `--max-retries`, `--delay`, `--backoff`, and `--idempotent` configure that policy for the replay, same meaning as the matching `RetryConfig` options. Run `smart-retry replay --help` for the full list.

The CLI replays over `fetch`, so it needs a Node version with built-in `fetch`, regardless of which client (`AxiosRetry` or `FetchRetry`) originally logged the failure. The package is tested on Node 20, 22 and 24. Older versions may still work but aren't tested.

## How It Works

1. **Executes your function** with automatic retry on failure
2. **Detects transient errors** (5xx, timeouts, network issues)
3. **Waits with backoff** before retrying (exponential by default)
4. **Logs failures** to `smart-retry-log.json` after all retries exhausted
5. **Returns result** with metadata (attempts, duration, success status)

## Backoff Strategies

The delays below are the base values before jitter is applied. With `jitter: true`
or `jitter: 'equal'`, each delay is randomized to 50–100% of the corresponding
backoff delay. Use `jitter: 'full'` to randomize from 0–100%, spreading retries
over the full interval. Omit `jitter` or pass `false` for deterministic delays.

`maxRetries` counts attempts, not retries, so the tables below use the default
`maxRetries: 3`: three attempts in total and therefore two delays. Raise
`maxRetries` to get more attempts.

**Exponential (default):**

```
Attempt 1: runs immediately
Attempt 2: 2s after attempt 1 fails
Attempt 3: 4s after attempt 2 fails
```

**Linear:**

```
Attempt 1: runs immediately
Attempt 2: 2s after attempt 1 fails
Attempt 3: 4s after attempt 2 fails
```

With only two delays, linear and exponential produce the same values; they
diverge from the third delay (8s for exponential, 6s for linear).

**None:**

```
Every retry waits 2s, so with the default maxRetries: 3 there are two 2s delays
```

## FAQ

**Does smart-retry work with both Axios and Fetch?**
Yes — `createAxiosRetry` wraps Axios, `createFetchRetry` wraps the native `fetch` API. Both share the same retry, backoff, and failure-logging behavior.

**Does it work in the browser or on edge runtimes (Vercel Edge, Cloudflare Workers)?**
The retry and backoff logic works anywhere. The failure-logging feature writes to disk via Node's `fs` module, which isn't available in browsers or most edge runtimes; in those environments it degrades to a no-op instead of throwing, so `createFetchRetry` still works for the request itself — you just won't get an on-disk failure log.

**Which errors get retried by default?**
Network errors (`ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`, `ECONNRESET`), HTTP 408, 429, and 5xx responses. 4xx client errors (except 408/429) and errors without a recognizable network/HTTP signal are not retried by default — override this with the `shouldRetry` config option.

For Fetch requests, when a retryable response includes a valid `Retry-After` header, the server-provided delay takes precedence over the configured backoff delay. Both delay-seconds (for example, `Retry-After: 2`) and HTTP-date values are supported. If the header asks for longer than `maxDelay`, the request fails straight away with the original error instead of waiting.

**Why isn't my POST/PATCH request retrying?**
By design. If a POST or PATCH fails after the server may have already processed it (a lost response, a mid-request network drop), blindly retrying can cause a duplicate side effect — a double charge, a duplicate order, and so on. GET, PUT, DELETE, HEAD, and OPTIONS are safe to retry and do so by default; POST and PATCH don't, unless you pass `idempotent: true` in `RetryConfig` (e.g. because your endpoint is safe to call more than once, such as via an idempotency key) or supply your own `shouldRetry`.

**Where does the failure log get written?**
To `smart-retry-log.json` in the current working directory by default, or to a custom path passed as the second argument to `createAxiosRetry`/`createFetchRetry`/`createRetryManager`. If a custom `FailureStore` is provided, failures are handled by that store instead of disk.

**Is there a CLI to replay failed requests?**
Yes — see the [CLI](#cli) section above (`npx smart-retry replay`), or use `replay()`/`replayAll()` programmatically (see [Replay Failed Requests](#replay-failed-requests)).

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for the dev setup, commit conventions, and PR process. Please also review the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

MIT © Aubaid Farrukh

## Links

- [npm package](https://www.npmjs.com/package/@aubaid/smart-retry)
- [GitHub repository](https://github.com/AubaidFarrukh/smart-retry)
- [Report issues](https://github.com/AubaidFarrukh/smart-retry/issues)
