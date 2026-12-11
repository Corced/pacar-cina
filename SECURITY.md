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
- `GLM_STATE_FILE` contents (contains salted `scrypt` hashes and live single-use captcha parameters)
- Session cookies (`glm_sid`), role keys, or `SESSION_SECRET`
- Upstream bearer tokens (`GLM_UPSTREAM_KEY`) or SOCKS5 proxy credentials (`GLM_EGRESS_ROUTES`)
