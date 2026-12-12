# Maintain — glm2api control plane

Active build target: Node.js at `app/`.
Documented alternative target: Python 3.12 + FastAPI + uvicorn, per the handoff §4.

---

## 1. Monitoring

### 1.1 What to watch

- `GET /status` for the operator view: partners, pool, features, egress, upstream keys, donations.
- `GET /status/self` for the signed-in caller view.
- `/v1/chat/completions` responses: status, pool label, egress label, key label.
- Donation verification statuses: valid, invalid, unverified.
- Captcha source status: live, idle, halted, and whether "live" means what the design says it means.
- Egress status: per-pool and per-candidate health, cooldown timers, removed candidates.

### 1.2 How to watch it

- The admin dashboard polls `/status` every 5 seconds.
- The user page polls `/status/self` every 5 seconds.
- The chat page polls `/v1/models` for the catalog.
- The minter page connects to `/minter/ws` and logs activity.

### 1.3 Thresholds and alerts

- Pool target and low-water are set by `TOKEN_TARGET` and `TOKEN_LOWWATER`.
- Session lifetime is set by `GLM_SESSION_TTL_MS`.
- Chat concurrency is set by `GLM_CHAT_CONCURRENCY`.
- Donation verification concurrency is set by `GLM_DONATE_CONCURRENCY`.
- Route dead time is set by `GLM_EGRESS_DEAD_MS`.
- Minted param lifetime is set by `GLM_TOKEN_TTL_MS`.

Thresholds live in environment. The maintain document must not assert numeric alerts that are not actually wired up.

---

## 2. Dependency update protocol

### 2.1 Active build

- The active build has zero runtime dependencies by constraint.
- Do not introduce a runtime `npm` package to solve a maintenance problem; that violates the project's premise.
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
- For the active build, the 8-tab dashboard replaces the existing `public/` pages; that is a replacement, not a silent removal.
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
