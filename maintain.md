# Maintain — glm2api control plane

Active build target: Node.js at `app/`.
Documented alternative target: Python 3.12 + FastAPI + uvicorn, per the handoff §4.

---

## 1. Monitoring

### 1.1 What to watch

Only what `/status` and `/status/self` actually publish. Do not add a line here
for a number the hub does not compute — that is the same rule as not faking an
upstream answer.

- `GET /status` (adminish) — the operator view: `partners`, `pool`, `minter`,
  `chat`, `chatLimit`, `chatLedger`, `donationLimit`, `upstream`, `upstreamKeys`,
  `upstreamAccounts`, `contributedAccounts`,
  `people`, `superadmin`, `captcha`, `egress`, `features`, `models`, `deploy`,
  `authMode`, `wsAuth`, session counters, `uptimeSec`.
- `GET /status/self` (any session) — the caller view: `you` (address as the hub
  observed it, a minter socket from it, captchas it returned), `poolNow`, the
  caller's `myKeys`, and the caller's `myAccounts`.
- Upstream accounts, the two credential kinds: `upstreamAccounts.rows[]` is the
  operator's own env-declared account per source (`configured`, `health`,
  `hasToken`, `relogins`, `coolingUntil`, `loginUrl`); `contributedAccounts.rows[]`
  is what visitors added (`id`, `source`, `addedBy`, `health`, `hasToken`,
  `relogins`, `coolingUntil`). Neither carries an email, a password or a token —
  watch `relogins` climbing for a healthy self-heal, and `coolingUntil` set with
  `health: failing` for a login that is being refused. `x-glm-key: account` on a
  chat reply means an account kind answered.
- `/v1/chat/completions` responses: status, plus `x-glm-pool`
  (`spent`, `refunded`, `supplied` when a caller-solved chat captcha rode the
  call and the pool was untouched, or `empty`), `x-glm-egress` and
  `x-glm-key`. A `captchaParam` the caller supplied is never written to the
  log or `/status` — only the line "used a caller-supplied captcha param (pool
  untouched)".
- Donation statuses: `verifying`, `valid`, `invalid`, `unverified` — where
  `unverified` means "never proven", not "proven good".
- Captcha: `captcha.checked` / `.valid` / `.invalid` (verification counts out of
  `POST /captcha/verify`), plus the source registry — `captcha.sources[]` (each
  with `id`, `state` live/idle, and `why` when idle), `mode`, `pin`, `order`,
  `chain`, `active`, `noLiveSource`, and the pool split
  `poolUnverified` / `poolVerifiedValid` / `poolVerifiedInvalid`. An idle source
  always says why; `noLiveSource` means no page can be asked to mint.
- Chat telemetry: `chat.requests` / `.ok` / `.failed` / `.throttled` /
  `.poolSpent` (flat, since start), plus `chat.byModel[]` — one row per model id
  with the same counts for that id. The buckets' sums equal the flat counters; if
  they ever disagree, the counters are wrong, not the panel. `chat.toolCalls`
  counts `tool_calls` the upstream answered with (relayed verbatim — the hub does
  not execute tools), and `chat.zeroToken` counts `200` answers with
  `usage.total_tokens: 0` and no tool call, i.e. the shape an upstream emits when
  a reply was silently dropped. Each such call also logs `ZERO-TOKEN SUCCESS`.
- Egress: `egress.mode`, `egress.routes`, `egress.dead`, `egress.removed`,
  `egress.lastError` and the hub's own `egress.note`, plus `egress.candidates[]`
  — one row per declared route with `id`, `pool`, `state`
  (`live`/`dead`/`removed`), `health` (`unproven` until
  `GLM_EGRESS_MIN_SAMPLES` calls have landed, then `ok`/`failing` at
  `GLM_EGRESS_ERROR_RATE`), the outcomes kept (`outcomes`/`window`) and `why`
  when removed. A removed route is out of rotation until an operator reinstates
  it (POST /egress/routes) or the hub restarts; a dead one is merely skipped for
  its `GLM_EGRESS_DEAD_MS` window.

### 1.2 How to watch it

- The dashboard's **Settings** and **Debug** tabs each poll `/status` every 5 s
  (`settings.js refresh()`, `debug.js refresh()`).
- The dashboard's **Stats** tab polls `/status/self` every 5 s (`user.js`).
- The chat page polls `/v1/models` for the catalog.
- The minter page connects to `/minter/ws` and logs activity.

### 1.3 Thresholds and alerts

- Pool target and low-water are set by `TOKEN_TARGET` and `TOKEN_LOWWATER`.
- Session lifetime is set by `GLM_SESSION_TTL_MS`.
- Chat concurrency and cooldown are set by `GLM_CHAT_CONCURRENCY` and
  `GLM_CHAT_COOLDOWN_MS`.
- Donation verification concurrency is set by `GLM_DONATE_CONCURRENCY`.
- Route dead time is set by `GLM_EGRESS_DEAD_MS` (`0` disables the cooldown).
- Route removal is tuned by `GLM_EGRESS_ERROR_RATE` (the failing share, `0`
  disables removal) and `GLM_EGRESS_MIN_SAMPLES` (the floor before any verdict).
- Minted param lifetime is set by `GLM_TOKEN_TTL_MS`.
- Sign-in attempts are limited per address by `GLM_LOGIN_LIMIT` per
  `GLM_LOGIN_WINDOW_MS`.

Thresholds live in environment. The hub emits no alerts and keeps no metrics
store: it logs a line and refuses with a status code. The maintain document must
not assert numeric alerting that is not wired up.

### 1.4 What is not monitored

- No process supervisor, heartbeat or `/health` endpoint ships. A dead process
  is noticed by whatever runs it, not by this project.
- No error-rate history and no time-series retention. `state.chat` holds counters
  since start (flat and per model) plus a 20-row ledger; nothing samples them
  over time, so a model that failed at 3am looks the same as one that failed
  once. A counter reset is a restart, and nothing marks the reset.
- No per-address, per-person or per-egress-route chat counters. Attribution stops
  at the model id; "who spent the pool" needs the ledger rows, not `/status`.
- The zero-token count is a shape detector, not a diagnosis: it says an upstream
  answered with nothing, not why.
- No disk-size or state-file corruption check beyond `loadState`'s own guard,
  which starts fresh and logs when the file cannot be parsed.

---

## 2. Dependency update protocol

### 2.1 Active build

- The active build limits runtime dependencies: Node's built-ins first, no package today.
- A new runtime `npm` package needs a written reason — the named problem built-ins cannot solve, in the same change (`CHANGELOG.md` + `design.md`, and `REQ-03`).
- Client scripts in `public/` are plain JS with `// @ts-check` JSDoc types; they are not compiled.
- The browser widget SDK URL can be overridden via `GLM_CAPTCHA_SDK_URL` if the documented CDN is unreachable.
- The IP lookup service can be overridden via `GLM_IP_LOOKUP_URL`.
- Captcha widget config can be overridden via the `GLM_CAPTCHA_*` variables.

### 2.2 Python target

- The Python target's dependency set is not pinned here until the Python target is actually started.
- When it is started, treat its dependency list as real code, not a placeholder, and apply the same review discipline as the active build.

---

## 3. Breaking change protocol

- A breaking change is anything that changes a route, a gate, a pool rule, a model-id rule, a session rule, a donation rule, or a dashboard contract.
- Before a breaking change, read `requirements.md` and `design.md` and decide which requirement or decision it affects.
- Before a breaking change, run `npm run check` for the active build.
- After a breaking change, update `CHANGELOG.md` and the affected doc in the same change.
- For the Python target, apply the same discipline once it exists; do not fake a Python runbook before the target exists.

---

## 4. Deprecation protocol

- Deprecate a feature by stating what is deprecated, what replaces it, and what the migration path is.
- Do not remove a route or a dashboard item without updating `requirements.md`, `design.md`, `tasks.md`, and `CHANGELOG.md`.
- For the active build, the 8-tab dashboard has already replaced the three single-purpose pages (`user.html`, `partner.html`, `admin.html`). That is a completed replacement, not a silent removal: content moved to the Accounts, Stats and Settings tabs, and a request for a retired path is a 302 to `/dashboard.html`, not a 404.
- For the Python target, the same discipline applies once it exists.

---

## 5. End of life criteria

- The project should be considered for retirement if:
  - the upstream boundary can no longer be honored, and the adapter cannot target an authorized endpoint
  - the core mint flow no longer has a real captcha source to drive it
  - the project can no longer run on its chosen deployment host
  - the project's honest-degrade rule is repeatedly violated in production
- End of life should be recorded in `CHANGELOG.md` and the decision should be visible in `requirements.md` or `design.md`.
- Replacement path: target a different upstream the operator is authorized to use, or stop forwarding chat; the mint surface and consent surface are separate concerns and should not be lumped together.

---

## 6. Documentation lifecycle

- These documents are not snapshots. They are updated when:
  - a new dependency is added or removed
  - a breaking change lands
  - a feature is added or removed
  - a deployment failure requires a rollback
  - a security issue is identified
  - an architecture decision is reversed or modified
  - a new environment is added
  - the tool type changes, for example the active build gains a major new capability
- The active build's docs must stay aligned with the existing Node.js code and the existing check suite.
- The Python target's docs must stay aligned with the handoff's intent, and must not be asserted to exist before it does.
