# Tasks — glm2api control plane

Active build target: Node.js at `app/`.
Documented alternative target: Python 3.12 + FastAPI + uvicorn, per the handoff §4.

Status legend: NOT STARTED, IN PROGRESS, BLOCKED, DONE.

---

## Current phase

This is the spec-and-reorg phase for the active build, with the Python target recorded as a documented alternative.

---

## Tasks

TASK-01
Status: DONE
Priority: P1
Depends on: NONE
Description: Replace the existing `public/` pages with the 8-tab dashboard from the handoff §7. The 8 tabs are 5 daily-use, 3 configuration, 2 reference.
Acceptance criteria:
1. The dashboard has exactly 8 tabs in 3 groups, matching the handoff §7 table. — Met: Overview, Accounts, Models, Stats, Debug, Prompts, Retry rules, Settings.
2. The existing `public/` pages are replaced, not kept alongside. — Met: `admin.html`, `partner.html` and `user.html` are deleted, with `admin.js` and `admin.css`. Every block that had no tab equivalent was ported into the Settings tab first (the gap table with its plain-words list, the captcha-sources table, the Roles table). A request for a retired path is a 302 to `/dashboard.html` instead of a 404.
3. Every navbar item points to a real page that exists. — Met.
4. The page gate still requires a session for `.html` pages and keeps the login page public. — Met, asserted for `dashboard.html` itself.
5. The navigation bar is still written per role and is still a map, not a lock. — Met.
Notes: **Done.** `check-config.mjs` asserts the gate, the 8 tabs in order, a panel per tab, every tab script, the nav slot, the per-role bars on the one page, and that the plain-words gap text still ships. The Settings tab's upstream-token card was given its own `up-*` ids while porting: it and the Accounts form had both been declared `uk-*`, so only the first form could ever be bound.

TASK-02
Status: NOT STARTED
Priority: P1
Depends on: NONE
Description: Add the captcha module from the handoff §10: source architecture, lifecycle, priority chain, auto/manual mode, and the token-validity-vs-existence distinction.
Acceptance criteria:
1. Each captcha source has a clear live/idle/halted state.
2. A source is "live" only if it is not halted and has a valid configuration.
3. Token validity is distinguished from "a token exists."
4. The priority chain is reorderable and haltable.
5. The module does not trust a param because a browser said so.
Notes: exact file location for the captcha module in the active build is [MISSING — AUTHOR INPUT NEEDED]. The upstream pool model shape that feeds it is [MISSING — AUTHOR INPUT NEEDED].

TASK-02b
Status: DONE
Priority: P1
Depends on: NONE
Description: Human-captcha loop on sign-in for all three roles, including the re-auth path after an interrupted session.
Acceptance criteria:
1. `GLM_LOGIN_CAPTCHA=1` makes `admin`, `partner`, and `user` sign-in each require a solved widget. — Met.
2. A ticket is minted only from an Aliyun `valid`, is single-use, expires in 3 minutes, and is bound to the caller's address. — Met.
3. A missing, spent, expired, or foreign ticket answers **401** with `captcha: "required"`, which the page reads to open the widget. — Met.
4. The gate is off by default, so `npm run check` and an air-gapped deploy keep the current key-only sign-in. — Met.
5. The page says the gate is on, via `GET /config` → `captcha.loginRequired`. — Met.
6. A hub that cannot reach Aliyun refuses sign-in instead of issuing a ticket. — Met.
Notes: implemented in `server/hub.mjs` (ticket store, `/captcha/login/verify`, the `/session` gate), `public/roles.js`, and `public/login.html`. Covered by the B0 section of `check-config.mjs` against a stand-in Aliyun that answers `code 100` for one param and `110` for the rest.

TASK-03
Status: NOT STARTED
Priority: P1
Depends on: NONE
Description: Add the egress module from the handoff §11: multiple pools, round-robin, cooldown, and health derived from error rate.
Acceptance criteria:
1. The egress module supports multiple pools with round-robin routing.
2. Health is derived from error rate, not reachability alone.
3. A candidate above the error threshold is removed from rotation.
4. Cooldown timers are enforced unless explicitly disabled.
5. The egress status has one source of truth across the dashboard and the settings surface.
Notes: exact file location for the egress module in the active build is [MISSING — AUTHOR INPUT NEEDED].

TASK-04
Status: NOT STARTED
Priority: P1
Depends on: NONE
Description: Apply the telemetry integrity fixes from the handoff §13: per-model error attribution, tool-call counters, zero-token flagging, and health-from-error-rate.
Acceptance criteria:
1. Per-model error counters sum to the total.
2. Tool-call counters are wired to the tool-calling bridge.
3. Zero-token successes are counted and flagged.
4. Telemetry copy is a single source of truth; contradictions are resolved in favor of observed behavior.
5. Existing check suites still pass or are reconciled explicitly when a behavior changes.
Notes: some of these behaviors are already asserted by existing `check-*` suites; the task is to reconcile the spec and tests, not to assume the existing code is incomplete.

TASK-05
Status: NOT STARTED
Priority: P2
Depends on: TASK-01
Description: Reconcile the upstream pool model from the handoff with the existing hub's auth model.
Acceptance criteria:
1. The requirements state what the adapter must not do: impersonate the upstream's consumer web product.
2. The requirements state what "authorized" upstream access means as an open requirement until the author decides.
3. The design separates the existing hub's role-key + contributed-bearer-token model from the handoff's upstream pool model.
4. The dashboard and docs do not claim the existing hub already has captcha re-login and minted-token pooling unless that is explicitly in scope.
Notes: upstream pool model shape is [MISSING — AUTHOR INPUT NEEDED].

TASK-06
Status: NOT STARTED
Priority: P2
Depends on: NONE
Description: Record the Python target as a documented alternative with its own file tree and persistence story.
Acceptance criteria:
1. The design and deploy docs name Python 3.12 + FastAPI + uvicorn as the documented alternative.
2. The Python target's file tree is stated as the handoff §14 shape, for that target only.
3. The Python target's persistence is stated as `DATABASE_URL` primary with a `/data` fallback, for that target only.
4. The Python target is clearly marked as not the active build.
Notes: whether the Python target is actually started later is a later decision; this task only records it.

TASK-07
Status: NOT STARTED
Priority: P2
Depends on: TASK-01, TASK-02, TASK-03
Description: Update `AGENTS.md` to the SD1 AI instruction file shape for this project.
Acceptance criteria:
1. `AGENTS.md` states what the project is in one paragraph.
2. `AGENTS.md` states how to work on it, where to look first, and what not to touch.
3. `AGENTS.md` states the critical constraints, including zero runtime dependencies and the existing check suite.
4. `AGENTS.md` points at `requirements.md`, `design.md`, and `tasks.md` for the relevant questions.
5. The existing repo-map-only `AGENTS.md` is replaced by this SD1 version.
Notes: the existing `AGENTS.md` is a repo map; this task overwrites it.

TASK-08
Status: NOT STARTED
Priority: P3
Depends on: TASK-01, TASK-02, TASK-03, TASK-04, TASK-05, TASK-07
Description: Add a rebuild entry to `CHANGELOG.md` and carry the existing history.
Acceptance criteria:
1. The existing changelog history is preserved.
2. A rebuild entry is added describing the active-build reorg and the module work in scope.
3. The entry does not claim closed gaps that are still open.
Notes: exact wording of the entry is [MISSING — AUTHOR INPUT NEEDED] until the scope is final.

TASK-09
Status: NOT STARTED
Priority: P3
Depends on: TASK-07
Description: Update `deploy.md` to cover both targets without confusing them.
Acceptance criteria:
1. The active build deploy steps use the existing repo's deploy shape and `GLM_STATE_FILE`.
2. The Python target deploy steps are stated as the handoff shape, for that target only.
3. The Hugging Face Space steps are consistent with the existing `DEPLOYMENT_HUGGINGFACE.md` pattern.
4. The two targets are not conflated in the same runbook.
Notes: the existing `DEPLOYMENT_HUGGINGFACE.md` already covers the active build's Space shape.

TASK-10
Status: NOT STARTED
Priority: P3
Depends on: TASK-07
Description: Update `maintain.md` to match the actual monitoring, dependency, and lifecycle story once the build settles.
Acceptance criteria:
1. Monitoring items match what the hub actually exposes.
2. The dependency update protocol respects the zero-runtime-dependency constraint for the active build.
3. The breaking-change and deprecation protocols do not assert a monitoring setup that does not exist yet.
Notes: this task is placeholder-grade until the build settles; it must not invent monitoring that is not present.

---

## Blocked

BLOCKED-01
Status: BLOCKED
Priority: P1
Blocking reason: The exact file layout for the captcha module, egress module, and 8-tab dashboard in the active build is not decided.
Affected: TASK-01, TASK-02, TASK-03.

BLOCKED-02
Status: BLOCKED
Priority: P1
Blocking reason: The upstream pool model shape is not decided.
Affected: TASK-02, TASK-05.

BLOCKED-03
Status: BLOCKED
Priority: P2
Blocking reason: Persistence scope for the active build is partly decided (`GLM_STATE_FILE` kept), but the external-DB question is not fully closed.
Affected: TASK-06, and any later adapter work.

BLOCKED-04
Status: BLOCKED
Priority: P2
Blocking reason: Whether the 8-tab dashboard reuses the existing static-serving and nav-slot mechanism is not decided.
Affected: TASK-01, TASK-07.
