# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows
[Semantic Versioning](https://semver.org/).

## [1.6.0] - 2026-12-20

### Added

- `redactHeaders` option that keeps the values of `Authorization`, `Cookie`, `X-Api-Key` and
  similar headers out of the failure log. Off by default. ([#106](https://github.com/AubaidFarrukh/smart-retry/pull/106))
- `logBody: false` leaves request bodies out of the failure log. ([#106](https://github.com/AubaidFarrukh/smart-retry/pull/106))
- `addHeaders` option for `replay()` and `replayAll()`, and a `--header` flag for the CLI. They
  add or replace individual headers and keep the other saved ones. ([#106](https://github.com/AubaidFarrukh/smart-retry/pull/106))

### Documentation

- Explained that the log file isn't locked between processes, and how to avoid losing
  entries. ([#106](https://github.com/AubaidFarrukh/smart-retry/pull/106))

## [1.5.1] - 2026-12-20

### Fixed

- Replaying a request with a `FormData`, `Blob`, binary, stream or `Request` body no longer
  sends the wrong body and deletes the log entry. Entries whose body can't be stored as JSON
  are marked with `bodyNotSerializable`, and `replay()` throws until the body is passed in the
  `body` option. Stores that keep the original object can still replay it, except for streams.
  With `FetchRetry` this also applies to `URLSearchParams`.
  ([#103](https://github.com/AubaidFarrukh/smart-retry/pull/103))
- Replaying a `FormData` body no longer reuses the original multipart boundary.
  ([#103](https://github.com/AubaidFarrukh/smart-retry/pull/103))

### Documentation

- The README now opens with saving and replaying failed requests, and compares smart-retry
  with other libraries. ([#104](https://github.com/AubaidFarrukh/smart-retry/pull/104))

## [1.5.0] - 2026-12-20

### Added

- Pluggable failure-log storage: pass your own `FailureStore` in place of a file path.
  ([#74](https://github.com/AubaidFarrukh/smart-retry/pull/74), thanks @AdityaxDeore)
- `maxDelay` option that caps the wait between attempts. Default: 5 minutes.
  ([#91](https://github.com/AubaidFarrukh/smart-retry/pull/91))
- `jitter` also accepts `'full'` (0–100% of the delay) and `'equal'` (50–100%, same as `true`).
  ([#63](https://github.com/AubaidFarrukh/smart-retry/pull/63), thanks @GreedyC)
- `RetryManager.execute()` accepts an optional second argument, `ExecuteOptions`
  (`logFailure`, `describeRequest`). ([#86](https://github.com/AubaidFarrukh/smart-retry/pull/86))
- Exported helpers `sanitizeLoggedHeaders()`, `isAbortError()` and `isServiceAnswer()`.

### Changed

- If `Retry-After` asks for longer than `maxDelay`, the request fails straight away
  instead of waiting. Raise `maxDelay` to allow longer waits. ([#91](https://github.com/AubaidFarrukh/smart-retry/pull/91))
- `getLogFilePath()` returns `undefined` when a custom store is used, so its type is now
  `string | undefined`. ([#74](https://github.com/AubaidFarrukh/smart-retry/pull/74))
- Now tested on Node 20, 22 and 24. Node 18 is no longer tested. The `engines` range is
  unchanged, so installing on Node 18 still works. ([#98](https://github.com/AubaidFarrukh/smart-retry/pull/98))

### Fixed

- A replay that fails again no longer adds a duplicate entry to the failure log.
  ([#86](https://github.com/AubaidFarrukh/smart-retry/pull/86))
- Axios replays keep `baseURL` and query `params`, and work with a new `body`.
  ([#86](https://github.com/AubaidFarrukh/smart-retry/pull/86))
- `execute()` no longer rejects when the function throws `undefined` or `null`.
  ([#86](https://github.com/AubaidFarrukh/smart-retry/pull/86))
- Cancelled requests are no longer retried, logged, or counted by the circuit breaker.
  ([#87](https://github.com/AubaidFarrukh/smart-retry/pull/87))
- A damaged log file is backed up instead of overwritten, and a crash mid-write can no
  longer truncate the log. ([#88](https://github.com/AubaidFarrukh/smart-retry/pull/88))
- 4xx responses other than 408 and 429 no longer open the circuit breaker.
  ([#97](https://github.com/AubaidFarrukh/smart-retry/pull/97))

### Documentation

- Documented log rotation. ([#90](https://github.com/AubaidFarrukh/smart-retry/pull/90))
- Clarified that `maxRetries` counts total attempts.
  ([#84](https://github.com/AubaidFarrukh/smart-retry/pull/84), thanks @kandarlubis31)

## [1.4.0] - 2026-11-12

### Added

- `FetchRetry` honours the `Retry-After` header (seconds or HTTP date) on retryable
  responses, in place of the configured backoff delay.
  ([#70](https://github.com/AubaidFarrukh/smart-retry/pull/70), thanks @PrathamShenoy14)

### Fixed

- `FetchRetry` now retries network errors on Node.js. Node's built-in `fetch` reports
  connection failures as `TypeError('fetch failed')` with the error code on `cause`, so
  `ECONNREFUSED`, `ECONNRESET` and undici timeouts were previously never retried.
  ([#75](https://github.com/AubaidFarrukh/smart-retry/pull/75))
- `FetchRetry.fetch()` reads the method and headers from a `Request` object. A `POST`
  passed as a `Request` is no longer treated as `GET` (retried and logged as `GET`), and
  retrying a `Request` with a body no longer fails with "Request object has already been
  used". ([#75](https://github.com/AubaidFarrukh/smart-retry/pull/75))
- `maxRetries: 0` (or a negative value) no longer throws a `TypeError`. At least one
  attempt is always made. ([#75](https://github.com/AubaidFarrukh/smart-retry/pull/75))
- Axios timeouts (`ECONNABORTED`) are now retried by default.
  ([#50](https://github.com/AubaidFarrukh/smart-retry/pull/50), thanks @ghzhost)
- Concurrent failures no longer overwrite each other in the failure log. Writes to the
  same log file are now serialized.
  ([#71](https://github.com/AubaidFarrukh/smart-retry/pull/71), thanks @AdityaxDeore)

### Changed

- Updated dependencies to resolve `npm audit` findings.
  ([#62](https://github.com/AubaidFarrukh/smart-retry/pull/62))
- Files are checked out with LF line endings on every platform (`.gitattributes`).

## [1.3.0] - 2026-10-01

- Added `replay()` / `replayAll()` and the `smart-retry` CLI for replaying logged
  failures. For earlier releases, see the
  [commit history](https://github.com/AubaidFarrukh/smart-retry/commits/main).

[1.6.0]: https://github.com/AubaidFarrukh/smart-retry/compare/v1.5.1...v1.6.0
[1.5.1]: https://github.com/AubaidFarrukh/smart-retry/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/AubaidFarrukh/smart-retry/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/AubaidFarrukh/smart-retry/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/AubaidFarrukh/smart-retry/compare/v1.2.0...v1.3.0
