# Contributing

Thanks for contributing to `Corced/pacar-cina`. Before making changes, read [`AGENTS.md`](AGENTS.md) and [`docs/reference/codemap.md`](docs/reference/codemap.md) to understand the architecture, entry points, and module boundaries.

## Prerequisites

- **Node.js 20.6+** (required for `--env-file` in `npm run hub:env`; no `npm install` needed).
- **Zero external runtime dependencies** is a strict constraint—do not add runtime packages to `package.json` or introduce a frontend bundler.

## Local Setup

```bash
cp .env.example .env   # optional: configure local env vars
npm run hub            # start on http://127.0.0.1:5082 (.env ignored)
npm run hub:env        # start with .env loaded (Node 20.6+)
node doctor.mjs        # inspect open gaps and local environment state
```

## Coding Standards

- **Frontend (`public/`):** Plain ES5-style JS (`var`/`function`) with `// @ts-check` and JSDoc `@typedef` annotations, verified by `check-types.mjs` (`tsc --strict` when available).
- **Backend (`server/`):** Dependency-free ESM (`.mjs`) using Node built-ins only.
- **Documentation (`docs/`):** Keep documentation in `docs/`, `.env.example`, and `README.md` in sync with code changes so `check-docs.mjs` and `check-doc-links.mjs` stay green.
- **Honest degrade:** Never replace missing credentials or unreachable upstreams with fake success—refuse with the appropriate status (`501`, `401`, `unverified`) and reason.

## Pre-PR Verification

Every pull request must pass the full verification suite with zero errors:

```bash
npm run check
```

This runs HTML validation, internal/doc link checks, JSDoc type checks, hub/multi-partner/config/chat/people behavioral suites, doc-to-code alignment checks, and `doctor.mjs --self-test`.
