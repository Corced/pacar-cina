# glm2api · captcha minter

A small, dependency-light Node service that runs a browser-backed Aliyun captcha minter and an OpenAI-shaped chat relay. The hub serves the pages, API, role gates, WebSocket mint socket and chat endpoints from one process on one port. There is no separate frontend deployment.

Written and maintained by **Corced**.

## Start here

| Goal | Read |
|---|---|
| New to the project? Get the shape, ideas and open gaps | [START-HERE.md](docs/start/START-HERE.md) |
| Install and use: both services, step by step | [INSTALL-AND-USE.md](docs/guides/INSTALL-AND-USE.md) |
| Hands-on walkthrough: sign in, contribute a credential, make a call | [STEP-BY-STEP.md](docs/guides/STEP-BY-STEP.md) |
| Prove whether chat.z.ai accepts a fresh hub-minted captcha param | [PROVE-FRESH-CAPTCHA.md](docs/guides/PROVE-FRESH-CAPTCHA.md) |
| Every role: how to contribute a token, account, captcha value or refresh cookie | [HOW-TO-CONTRIBUTE.md](docs/guides/HOW-TO-CONTRIBUTE.md) |
| Run it locally and understand what to watch for | [INSTRUCTION.md](docs/guides/INSTRUCTION.md) |
| Host frontend and backend together | [DEPLOYMENT.md](docs/guides/DEPLOYMENT.md) |
| Deploy on Hugging Face Spaces (Docker Space; paid plan) | [DEPLOYMENT_HUGGINGFACE.md](docs/guides/DEPLOYMENT_HUGGINGFACE.md) |
| Put the hub behind 9Router on your own machine | [CONNECT-9ROUTER.md](docs/guides/CONNECT-9ROUTER.md) |
| Every environment variable, its default and what costs money | [ENVIRONMENT.md](docs/reference/ENVIRONMENT.md) |
| Get free-tier keys, captcha scene and gap checks | [DEPLOYMENT_QUICKSTART.md](docs/guides/DEPLOYMENT_QUICKSTART.md) |
| Every route, setting, model id and protocol detail | [Reference manual](docs/reference/README_REFERENCE.md) |
| Evidence ledger and historical handoff notes | [HANDOFF.md](docs/archive/HANDOFF.md) |
| Architecture and code maps | [Codemap](docs/reference/codemap.md), [server](docs/reference/server/codemap.md), [public](docs/reference/public/codemap.md) |
| Dated third-party free-tier facts | [FREE_TIER_RESEARCH.md](docs/research/FREE_TIER_RESEARCH.md) |
| Live z.ai probe log: what chat.z.ai answered and what changed | [2026-12-22-live-zai-probe-log.md](docs/research/2026-12-22-live-zai-probe-log.md) |

## Common commands

```bash
npm run build        # optional static copy of public/ into dist/
npm run hub          # start on http://127.0.0.1:5082, .env ignored
npm run hub:env      # start with .env loaded, Node 20.6+
npm run check        # all structural, type and behavioural checks
node doctor.mjs      # report open gaps and what closes them
```

## Deploy shape

One always-on process, one replica, one persistent volume when `GLM_STATE_FILE` is used. Put TLS and forwarded headers in front with a trusted reverse proxy. The hub serves `public/` directly; `dist/` is only a static copy. Read [DEPLOYMENT.md](docs/guides/DEPLOYMENT.md) before putting it online.

## Repository layout

```text
app/
├── public/              browser pages, scripts and styles
├── server/              hub, WebSocket and SOCKS5 implementations
├── zai-bridge/          standalone zero-dep Z.AI API bridge (captcha mint, /v1/chat/completions, /v1/messages, /v1/responses)
├── docs/                all project documentation
│   ├── start/           newcomer orientation
│   ├── guides/          operator, hosting and credential guides
│   ├── reference/       reference manual and code maps
│   ├── research/        dated external service facts
│   └── archive/         historical evidence ledger
├── check-*.mjs          proof suites
├── doctor.mjs           gap report and live upstream probe
└── package.json         no-dependency scripts today
```

No runtime dependencies. No build step between source and browser. No separate frontend process.

## Maintaining this repo

- **Limit dependencies:** Node's built-ins first; do not introduce a runtime `npm` package or a frontend bundler without a written reason in `design.md` and `CHANGELOG.md`. Client scripts in `public/` use plain JS with `// @ts-check` JSDoc types.
- **Run the full suite before committing:** `npm run check` verifies HTML structure, internal/doc links, JSDoc types, hub/chat/people behaviour, and doc-to-code alignment (`check-docs.mjs` also enforces that this `README.md` stays under 6000 bytes).
- **Keep config and docs in sync:** Any new or renamed `GLM_*` environment variable must be reflected in `.env.example` and documented, or `check-docs.mjs` will fail.
- **Closing open gaps:** When closing a gap in [HANDOFF.md](docs/archive/HANDOFF.md), record the date, exact command, and observed output, and lower the numbered-gap floor in `check-docs.mjs` and `doctor.mjs` in the same edit.
- **Local-only and generated files:** Never commit `.env`, `.env.*`, `dist/`, `.slim/`, `node_modules/`, `*.log`, `*.tmp`, or `.playwright-mcp/` (see [.gitignore](.gitignore)). Rebuild `dist/` with `npm run build`.
