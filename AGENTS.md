# Repository Map

The full codemap is at `docs/reference/codemap.md`. For status, read
`docs/archive/HANDOFF.md`; for operator commands, read
`docs/guides/INSTRUCTION.md`.

## What this project is

One Node process that serves the dashboard, role gates, WebSocket
mint socket, and an OpenAI-compatible chat surface from one port. The hub keeps
the real state; the browser pages are the surface. The minted pool is single-use
captcha params, not upstream credentials. Sessions are HMAC-signed cookies with
server-side age enforcement.

## How to work on this project

Read `docs/reference/codemap.md` first for the architecture and entry points.
Read `docs/reference/server/codemap.md` or `docs/reference/public/codemap.md`
when you touch one folder deeply.

Work from the existing check suite. Run `npm run check` before and after any
change. The suites are the proof; a plausible-looking edit without a passing
suite is not done.

Do not add a runtime `npm` dependency unless a named problem cannot be solved with
Node's built-ins, and say why in the same change (CHANGELOG + `design.md`). Most
needs are covered without one — the hub, its socket, its SOCKS5 client and
`browser-login.mjs` are all built-ins only. "Limit dependencies" is the rule;
zero is the default state, not a dogma.

Do not fake an upstream answer. The hub refuses honestly when it cannot do
something: 501 with a reason, `unverified` instead of `valid`, a labelled demo
instead of a mint claim. Several checks fail if that erodes.

Keep `public/` and `server/` aligned. The mint protocol is a contract between
`server/hub.mjs` and `public/minter.js`; the two must move together. The nav bar
is written by the hub into `<!--nav-->`, not by a script, and hiding a link is
not access control.

## Where things are

- `server/hub.mjs` — the whole backend: config, identity, pool, job board, routes, nav, static serving.
- `server/ws.mjs` — hand-written RFC 6455 WebSocket server.
- `server/socks5.mjs` — hand-written SOCKS5 client for routed chat calls.
- `public/` — the published site; the 8-tab dashboard replaces the existing pages.
- `docs/start/START-HERE.md` — newcomer orientation.
- `docs/guides/INSTRUCTION.md` — operator guide.
- `docs/guides/DEPLOYMENT.md` — host setup.
- `docs/guides/DEPLOYMENT_QUICKSTART.md` — credential runbooks.
- `docs/guides/DEPLOYMENT_HUGGINGFACE.md` — Hugging Face Spaces deployment.
- `docs/guides/CONNECT-9ROUTER.md` — putting the hub behind 9Router on one machine.
- `docs/reference/ENVIRONMENT.md` — every environment variable, its default and what is free.
- `docs/reference/README_REFERENCE.md` — every route, setting, model id, protocol.
- `docs/reference/codemap.md`, `server/codemap.md`, `public/codemap.md` — architecture maps.
- `docs/research/FREE_TIER_RESEARCH.md` — dated third-party facts.
- `docs/archive/HANDOFF.md` — evidence ledger and open gaps.
- `requirements.md` — functional and non-functional requirements.
- `design.md` — architecture, components, decisions.
- `tasks.md` — current work and blocked items.
- `deploy.md` — deployment steps for both targets.
- `maintain.md` — monitoring, dependency, change, and lifecycle rules.
- `CHANGELOG.md` — history and current entry.
- `package.json` — dependency-limited scripts (none today)

## Critical constraints

DO NOT add a runtime `npm` dependency without a written reason — limit dependencies, prefer Node's built-ins.
DO NOT fake an upstream answer; refuse honestly when the hub cannot do something.
DO NOT move a permission check into the navigation; every route enforces its own role.
DO NOT remove or rename a route, gate, pool rule, or dashboard item without updating `requirements.md`, `design.md`, `tasks.md`, and `CHANGELOG.md`.
DO NOT conflate the active Node.js build with the documented Python/FastAPI target in one runbook.

## How to get help

Ask scope questions from `requirements.md`.
Ask architecture questions from `design.md`.
Ask priority and blocked-item questions from `tasks.md`.
Ask deployment questions from `deploy.md` and `docs/guides/DEPLOYMENT.md`.
Ask honest-status and gap questions from `docs/archive/HANDOFF.md`.
If the existing docs cannot answer it, say so instead of inventing an answer.

## Targets

Active build: the existing Node.js project at `app/`, extended with the handoff module intent.
Documented alternative: Python 3.12 + FastAPI + uvicorn, per the handoff §4. It is recorded as the documented alternative, not the active build.
