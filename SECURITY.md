# Security Policy

## Supported Versions

| Version / Branch | Supported |
| --- | --- |
| `main` | Yes |
| Older commits / forks | No |

## Reporting a Vulnerability

Please **do not** open public GitHub issues for security vulnerabilities.

Report vulnerabilities privately via GitHub's **Security → Advisories → Report a vulnerability** tab:
- `https://github.com/Corced/pacar-cina/security/advisories/new`

Include a clear description of the issue, steps to reproduce, and any affected routes or environment configurations.

## Credential & State Hygiene

Never commit or paste any of the following into issues, pull requests, or logs:
- `.env` or `.env.*` files (only `.env.example` belongs in git)
- `GLM_STATE_FILE` / `GLM_STATE_DB` contents (contain salted `scrypt` hashes and live single-use captcha parameters)
- Session cookies (`glm_sid`), role keys, or `SESSION_SECRET`
- Upstream bearer tokens (`GLM_UPSTREAM_KEY`) or SOCKS5 proxy credentials (`GLM_EGRESS_ROUTES`)
- Upstream account credentials: `GLM_<SRC>_ACCOUNT_EMAIL` / `…_ACCOUNT_PASSWORD`, a contributed account's email and password, and any held session token — the hub keeps them in memory or environment only, and neither state store, `/status`, `/status/self`, `GET /upstream/accounts` nor the logs ever carry them (`check-people.mjs`'s hygiene section asserts this against a live hub, and fails if a state store, a route view or a log line ever quotes one)
