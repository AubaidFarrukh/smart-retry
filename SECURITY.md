# Security Policy

## Supported versions

Security fixes are released for the latest published version of `@aubaid/smart-retry`.

## Reporting a vulnerability

Please don't open a public issue for a security problem. Report it privately through
[GitHub's private vulnerability reporting](https://github.com/AubaidFarrukh/smart-retry/security/advisories/new)
instead, with:

- the affected version
- what an attacker could do
- steps or a short snippet to reproduce it

## Failure logs can contain sensitive data

Failed requests are saved with their headers and body so they can be replayed. Treat the
log file as sensitive: set `redactHeaders: true` to hide credentials in headers, keep it out of version control (`smart-retry-log*.json` in your
`.gitignore`) and restrict who can read it.
