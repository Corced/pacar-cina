# Tasks — glm2api control plane

Active build target: Node.js at `app/`.
Documented alternative target: Python 3.12 + FastAPI + uvicorn, per the handoff §4.

Status legend: NOT STARTED, IN PROGRESS, BLOCKED, DONE.

---

## Current phase

Spec-and-reorg phase complete for the active build: the 8-tab dashboard is every
role's home, the three single-purpose pages are retired, the sign-in captcha gate
ships behind `GLM_LOGIN_CAPTCHA`, the captcha source registry and the error-rate
egress module are live, chat telemetry is attributed per model with tool-call and
zero-token counters, and the doc set matches the code. Every module from the
handoff that the active build can honestly carry is implemented, and the three
questions that were open as author decisions are decided: the pool model carries
both credential kinds, the Python target's file tree is written down, and the
active build persists to a local SQLite file alongside `GLM_STATE_FILE`. No
blocked item remains. The Python target is recorded as a documented alternative
and is not started.

The account pool (`DECISION-09`'s implementation) is now built: `TASK-11` carries
it. The pool model is no longer stated-not-built — the email+password kind runs
behind an operator-declared login exchange, and the session-token kind was the
contributed-bearer pool all along.

Open decisions, not defects: none. `OPEN-01`…`OPEN-05` are all settled (module
layout folded into the hub, pool model both-kinds, Python tree written, static
serving reused). Nothing is left open or unbuilt on the active build.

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
Status: DONE
Priority: P1
Depends on: NONE
Description: Add the captcha module from the handoff §10: source architecture, lifecycle, priority chain, auto/manual mode, and the token-validity-vs-existence distinction.
Acceptance criteria:
1. Each captcha source has a clear live/idle/halted state. — Met: `/status.captcha.sources[]` carries `state` (`live` or `idle`) and, when idle, the `why` that put it there; a halted source reads idle with "halted by the operator", an unconfigured one with "no scene configured". The halt set itself is published as the `halted[]` list on every `POST /captcha/sources` answer.
2. A source is "live" only if it is not halted and has a valid configuration. — Met: `sourceLive()` is `!halted && !sourceProblem()`; `sourceProblem()` names the missing scene per source.
3. Token validity is distinguished from "a token exists." — Met: a mint is recorded as `verified: null` and counted in `poolUnverified`; only a passing Aliyun answer at exchange time (`VerifyIntelligentCaptcha` `VerifyResult: true` + `VerifyCode: T001` when the RAM keys are set, `code 100` on the unsigned fallback) makes an entry `valid`, and `/status.captcha` publishes `poolUnverified` / `poolVerifiedValid` / `poolVerifiedInvalid` separately.
4. The priority chain is reorderable and haltable. — Met: `POST /captcha/sources` takes `halt`, `order` and `mode` verbs, and the Settings tab drives them (halt/resume per row, ↑/↓ per row, a mode + pin apply). A sloppy `order` (unknown ids, duplicates) is repaired to every known source exactly once rather than dropping one.
5. The module does not trust a param because a browser said so. — Met: the exchange is the only verdict; a job's scene rides the mint request, and `/config.captcha.scene` now resolves through `activeCaptchaSource()` so the widget the page builds is the source the hub would exchange.
Notes: **Done.** The module is folded into `server/hub.mjs` (`CAPTCHA_SOURCES`, `state.captchaRegistry`, `captchaChain`/`activeCaptchaSource`/`exchangeCaptcha`, `POST /captcha/sources`) — settled that way for `OPEN-01`, and recorded in `design.md` §2.5. State is memory-only by design: a restart returns to the declared order with nothing halted. `aliyun-zai` ships idle because the recorded client has no captcha step in its path, and "not seen in the code" is not proof there is none; `GLM_CAPTCHA_ZAI_SCENE` turns it live. Covered by the B0b section of `check-config.mjs` (26 assertions) against a stand-in Aliyun: halted source leaves the chain, unconfigured source is idle not live, order honoured, pin overrides the chain, 409 on pinning an idle source, no live source means `noLiveSource` and an `unverified` exchange.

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
Status: DONE
Priority: P1
Depends on: NONE
Description: Add the egress module from the handoff §11: multiple pools, round-robin, cooldown, and health derived from error rate.
Acceptance criteria:
1. The egress module supports multiple pools with round-robin routing. — Met: `GLM_EGRESS_ROUTES` takes `host:port` (pool `default`) or `pool@host:port`; pools are tried in declared order, round-robin inside each, so one unnamed list keeps the old behaviour exactly.
2. Health is derived from error rate, not reachability alone. — Met: every call through a route records an outcome (a response came back, or it did not). `candidates[].health` is `unproven` below `GLM_EGRESS_MIN_SAMPLES`, then `ok`/`failing` at `GLM_EGRESS_ERROR_RATE`. An upstream HTTP status is deliberately not a route failure.
3. A candidate above the error threshold is removed from rotation. — Met: a `failing` route becomes `state: "removed"`, is never picked again, and the call falls back direct labelled `direct-fallback` rather than failing.
4. Cooldown timers are enforced unless explicitly disabled. — Met: the `dead` window is enforced by default and turned off with `GLM_EGRESS_DEAD_MS=0` (asserted: with `0` the failing route really is re-dialled, which is what proves removal separately from the timer). Removal is separately disabled by `GLM_EGRESS_ERROR_RATE=0`.
5. The egress status has one source of truth across the dashboard and the settings surface. — Met: `egressView()` is the only shape, read by `GET /status` and echoed by `POST /egress/routes`.
Notes: **Done.** Folded into `server/hub.mjs` with the captcha module, settling `OPEN-01`. Removal is memory-only and permanent until an operator acts: `POST /egress/routes {action:"reinstate", id}` clears the outcome window so the route starts unproven rather than being re-judged by the history that removed it. Routes cannot be added or deleted at runtime — `GLM_EGRESS_ROUTES` is the operator's declaration, and a runtime edit would make `/status` describe a deployment that does not exist. Covered by section 8 of `check-chat.mjs` (18 assertions) against a live SOCKS5 stub and a route that accepts TCP and then dies.

TASK-04
Status: DONE
Priority: P1
Depends on: NONE
Description: Apply the telemetry integrity fixes from the handoff §13: per-model error attribution, tool-call counters, zero-token flagging, and health-from-error-rate.
Acceptance criteria:
1. Per-model error counters sum to the total. — Met: `state.chat.byModel` buckets every admitted call by resolved model id (`/status.chat.byModel[]`), and `check-chat.mjs` §4a asserts the buckets' `requests`/`ok`/`failed` sums equal the flat counters.
2. Tool-call counters are wired to the tool-calling bridge. — Met as far as the hub's shape allows, and the criterion's premise corrected: the hub has no tool-calling bridge and is not one — it relays the upstream body verbatim and executes nothing. `replyMeta()` counts the `tool_calls` the upstream *answered with*, on both the buffered and the SSE shape, so "the caller got work to do" is observable; `/status.chat.note` states the distinction.
3. Zero-token successes are counted and flagged. — Met: a `200` whose `usage.total_tokens` is `0` and which carried no tool call bumps `chat.zeroToken` (and the model's) and logs `ZERO-TOKEN SUCCESS`. A tool-call turn with zero tokens is deliberately not flagged: it answered with work, not silence.
4. Telemetry copy is a single source of truth; contradictions are resolved in favor of observed behavior. — Met: `/status.chat.note` carries the counter definitions and the sum rule; `design.md` §2.7, `maintain.md` §1.1/§1.4 and `README_REFERENCE.md` describe the same counters, and the old "tool-calling bridge" claim is replaced by what the code does.
5. Existing check suites still pass or are reconciled explicitly when a behavior changes. — Met: `npm run check` exit 0, harness green, chat at 126 assertions (was 116).
Notes: **Done.** Folded into `server/hub.mjs` beside `state.chat` — no new module. `replyOf()` was replaced by `replyMeta()`, which answers the conversation reply and the telemetry questions in one pass, so the two can no longer disagree about what a body said. Counters are memory-only and reset on restart, which is why `/status.chat` is a since-start view and `maintain.md` §1.4 says so. Covered by §4a of `check-chat.mjs` (10 assertions) with the stub's answer body overridden to the three shapes (tool call, bare zero-token, token-ful).

TASK-05
Status: DONE
Priority: P2
Depends on: TASK-01
Description: Reconcile the upstream pool model from the handoff with the existing hub's auth model.
Acceptance criteria:
1. The requirements state what the adapter must not do: impersonate the upstream's consumer web product. — Met: OOS-04.
2. The requirements state what "authorized" upstream access means as an open requirement until the author decides. — Met: REQ-42 states the boundary, OPEN-02/OPEN-04 carry the undecided shape.
3. The design separates the existing hub's role-key + contributed-bearer-token model from the handoff's upstream pool model. — Met: DECISION-03, and `design.md` §2.1's state line lists "upstream keys: memory only".
4. The dashboard and docs do not claim the existing hub already has captcha re-login and minted-token pooling unless that is explicitly in scope. — Met: `maintain.md` §1.4 and the `upstreamKeys` note in `/status` both say the pool holds contracted bearer tokens, not re-logged-in accounts.
Notes: the pool's *shape* stays open by design (OPEN-02, OPEN-04); this task reconciled the statement, not the feature.

TASK-06
Status: DONE
Priority: P2
Depends on: NONE
Description: Record the Python target as a documented alternative with its own file tree and persistence story.
Acceptance criteria:
1. The design and deploy docs name Python 3.12 + FastAPI + uvicorn as the documented alternative. — Met (`design.md` L4/L27, `deploy.md` L4/L17-22).
2. The Python target's file tree is stated as the handoff §14 shape, for that target only. — Met, with the source named honestly: the in-repo handoff has no §14 (BLOCKED-05), so the tree in `design.md` §4.2 is the author-approved shape derived from the active build's module boundaries — routers per route group, services for captcha/egress/telemetry/state — not a copy of a section that does not exist.
3. The Python target's persistence is stated as `DATABASE_URL` primary with a `/data` fallback, for that target only. — Met (`design.md` §4.2, `REQ-46`, `deploy.md` L22).
4. The Python target is clearly marked as not the active build. — Met everywhere it is named.
Notes: **Done.** Criterion 2 was the blocker and the author settled it by approving a drafted tree rather than waiting on a handoff section that is not in the tree. `design.md` §4.2 also names what is deliberately *not* decided for that target (which `DATABASE_URL` dialects, whether versions pin) so the tree is not read as more committed than it is. The active build gained its own, narrower persistence store in the same pass (`GLM_STATE_DB`, `DECISION-08`) — same idea, one SQLite file, no server URL.

TASK-07
Status: DONE
Priority: P2
Depends on: TASK-01, TASK-02, TASK-03
Description: Update `AGENTS.md` to the SD1 AI instruction file shape for this project.
Acceptance criteria:
1. `AGENTS.md` states what the project is in one paragraph. — Met: "What this project is".
2. `AGENTS.md` states how to work on it, where to look first, and what not to touch. — Met: "How to work on this project".
3. `AGENTS.md` states the critical constraints, including zero runtime dependencies and the existing check suite. — Met: "Critical constraints".
4. `AGENTS.md` points at `requirements.md`, `design.md`, and `tasks.md` for the relevant questions. — Met: "How to get help".
5. The existing repo-map-only `AGENTS.md` is replaced by this SD1 version. — Met.
Notes: done on 2026-12-12 and still accurate after the page retirement; the repo map it opens with now names `dashboard.html` and the 8 tab scripts.

TASK-08
Status: DONE
Priority: P3
Depends on: TASK-01, TASK-02, TASK-03, TASK-04, TASK-05, TASK-07
Description: Add a rebuild entry to `CHANGELOG.md` and carry the existing history.
Acceptance criteria:
1. The existing changelog history is preserved. — Met: no prior `CHANGELOG.md` exists in git history, so the "Existing history" section is built from the repository's own commits and `HANDOFF.md` milestones, each dated and named.
2. A rebuild entry is added describing the active-build reorg and the module work in scope. — Met: the `0.1.0 — spec-driven reorg` entry.
3. The entry does not claim closed gaps that are still open. — Met: captcha, egress and telemetry are written as scope and as what shipped (the sign-in gate, round-robin egress), never as completed modules. The captcha-source registry and error-rate health are named as absent in `tasks.md` TASK-02/TASK-03.

TASK-09
Status: DONE
Priority: P3
Depends on: TASK-07
Description: Update `deploy.md` to cover both targets without confusing them.
Acceptance criteria:
1. The active build deploy steps use the existing repo's deploy shape and `GLM_STATE_FILE`. — Met: §3.1/§3.2 both set `GLM_STATE_FILE`.
2. The Python target deploy steps are stated as the handoff shape, for that target only. — Met: §3.3, headed "when it exists".
3. The Hugging Face Space steps are consistent with the existing `DEPLOYMENT_HUGGINGFACE.md` pattern. — Met: Docker SDK, port 7860, `/data` mount.
4. The two targets are not conflated in the same runbook. — Met: §6 is the explicit rule, and every step is headed with its target.
Notes: §5.1's health check now says `/dashboard.html` rather than "its role page".

TASK-10
Status: DONE
Priority: P3
Depends on: TASK-07
Description: Update `maintain.md` to match the actual monitoring, dependency, and lifecycle story once the build settles.
Acceptance criteria:
1. Monitoring items match what the hub actually exposes. — Met: §1.1 now lists only `/status` and `/status/self` fields that exist, and strips the invented captcha live/idle/halted state and per-pool egress health.
2. The dependency update protocol respects the zero-runtime-dependency constraint for the active build. — Met: §2.1.
3. The breaking-change and deprecation protocols do not assert a monitoring setup that does not exist yet. — Met: §1.4 now states what is *not* monitored (no supervisor, no `/health`, no error-rate history, no time series).
Notes: this was the stale-doc fix, not new work. `maintain.md` had claimed a source registry and per-candidate health that `server/hub.mjs` never had.

TASK-11
Status: DONE
Priority: P1
Depends on: TASK-02 (captcha chain), TASK-03 (egress), TASK-05 (pool boundary)
Description: Build the account kind of the upstream pool model (`DECISION-09`): an email+password account per source whose dead session token is replaced through a declared refresh (held token, no password) and then a declared re-login, with no invented upstream login contract.
Acceptance criteria:
1. The account credentials come from the environment and are never written down. — Met: `GLM_<SRC>_ACCOUNT_EMAIL`/`…_PASSWORD` are env-only; the fetched token lives in `state.upstreamAccounts` (memory only); neither state store, `/status`, nor a log line ever carries them (asserted by §6b's full-body scans).
2. The exchanges are operator-declared, never guessed. — Met: `GLM_<SRC>_LOGIN_URL` is the URL the hub POSTs `{email, password, captcha_verify_param}` to; `…_REFRESH_URL` is the URL a held token is renewed at (`POST {}` with the token as a bearer, `X-WebUI-CSRF: 1` and the URL's origin); `…_TOKEN_FIELD` names the response field (flat or under `data`). `GLM_<SRC>_SESSION_MODE` (`token_v2` for `z.ai`, `legacy` for `cn`) adds `?session_mode=<mode>` + `X-WebUI-CSRF: 1` to the login when not `legacy`, and the declared URL's origin always rides along (live chat.z.ai rejects a CSRF-tagged call without `Origin`: 403 `CSRF_ORIGIN_REJECTED`). No vendor login contract is recorded in this repo, and the hub invents none (`DECISION-06`, `OOS-04`); an account with no declared URL holds nothing and `/status` says so.
3. Nothing logs in before the deployment needs it. — Met: no login at startup (asserted), the first call with no held token fetches one ("first need").
4. An upstream refusal on the account kind heals inline when the refresh or login answers. — Met: 401/403 on the account credential try the declared refresh first when a token is held, then the declared login; a fresh token is spliced in as the next attempt under the same two-attempt cap the pool tokens live under, and the SAME call succeeds (`x-glm-key: account`). A successful refresh resets the cooldown and leaves `relogins` unchanged; the fallback login presents the call's own spent pool entry as `captcha_verify_param`, so one call never burns two entries.
5. A failed login cools down instead of being hammered. — Met: the cooldown starts only from a FAILED login (success resets it); inside it the account credential is skipped and the call falls through to the next kind; `coolingUntil` is visible on `/status.upstreamAccounts`.
6. The re-login call is direct. — Met: like `/captcha/verify` and donations, it never rides a SOCKS5 egress route.
7. The panel shows the account kind's state. — Met: `/status.upstreamAccounts` (state only, with `refreshUrl` and `refreshes`) and an Accounts-tab table in `dashboard.html` (`ua-body`), filled by `settings.js`.
8. Every signed-in role may contribute an account, like the token pool. — Met: `POST /upstream/accounts` gates on a session only; a throwaway address is accepted; the proof is the source's declared login answering a token, so a login that fails stores nothing. A body `loginUrl` is ignored — the contract stays the operator's — and a source with no declared exchange is `501`. Contributors see and revoke their own rows; an admin sees and revokes everything. `/status.contributedAccounts` and `GET /upstream/accounts` publish state only. The Accounts-tab form first draws the Aliyun widget inline (`#ua-captcha`, z.ai sign-in embed scene `36qgs6xb` with `mode: 'embed'` for `z.ai`, pinned over `GLM_MINT_SCENE`; `didk33e0` is the chat-completion popup scene, not sign-in) and sends credentials only after it solves, attaching the solved param as `captchaParam`; the hub passes it to the login as `captcha_verify_param` and spends no pool entry; a non-empty `captchaParam` that is not captcha-shaped is `400` before any login attempt.
Notes: **Done.** The account-kind blocks of `check-chat.mjs` §6b/§6c prove refresh-first (held token, no password), the fallback login reusing the call's own spent captcha entry, cooldown and self-heal, contributed accounts and the form-supplied captcha param spending no pool entry; the suite carries 191 assertions (including a 200 with an upstream SSE error envelope counted failed, no turn kept, its reason in `x-glm-upstream-error`, and the same answer leaving a contributed key `unverified`). The session-token kind needed no build: it is the contributed-bearer pool `POST /upstream/keys` has always been, ordered ahead of the account kind. What is deliberately NOT here: no hardcoded vendor login path, no background token refresh scheduler (refusal- and first-need-driven only — an unused token is not refreshed), and no contributor-supplied login URL (that would make the hub a credential relay). Contributions are memory-only: a restart clears every contributed account, like a contributed bearer token. Contributed rows are capped by the same two-attempt chain, so breadth is fallback capacity rather than retry depth. The login-captcha gate (`GLM_LOGIN_CAPTCHA=1`) uses the signed `VerifyIntelligentCaptcha` exchange when `GLM_CAPTCHA_ACCESS_KEY`/`GLM_CAPTCHA_SECRET_KEY` are set and falls back to the unsigned legacy POST otherwise; the contribution form does not depend on that gate.

TASK-12
Status: DONE
Priority: P2
Depends on: none
Description: Make the default model catalog verifiable against what chat.z.ai actually serves: commit the captured `/api/models` answer (`model-id.txt`) as a fixture and tie the hub's `BASE_MODELS` and the suites to it.
Acceptance criteria:
1. The default catalog bases are the live ids, not stale names. - Met: `BASE_MODELS` is `glm-5.3`, `glm-5.4`, `glm-5.3-flash` (the three active ids in `model-id.txt`, `default_models: ["glm-5.3"]`), 24 catalog ids over two sources and three suffixes.
2. A check fails if the catalog drifts from the capture. - Met: `check-hub.mjs` parses `model-id.txt` and asserts every active id and the default model are in `/v1/models` (both sources) and that `/config.models.bases` is the same base set; `check-config.mjs` pins the three bases and the 24-id / 24+16 counts.
3. The probe and the dashboard report the live catalog. - Met: `probeWithKey` probes with `glm-5.3`; `/status.models` is `CATALOG.map(m => m.id)` instead of a stale hardcoded array.
Notes: **Done.** `check-hub.mjs` carries 76 assertions, `check-config.mjs` 196; docs and `doctor.mjs` examples updated to the live bases (`REQ-24a`, `design.md` §2.1).

TASK-13
Status: DONE
Priority: P1
Depends on: TASK-11 (the account kind)
Description: Make the account kind honest and working for chat.z.ai's real session: a signed-in browser's `__Secure-owui_refresh` cookie renews the hub's bearer with no password and no captcha solve (`REQ-56`), and a zero-dep sidecar hands that cookie over after a human sign-in.
Acceptance criteria:
1. The refresh cookie revives a bearer on its own. - Met: `accountRefresh()` sends `content-type`, `X-WebUI-CSRF: 1`, the URL's origin and `cookie: __Secure-owui_refresh=<value>` (no bearer needed, per the live 2026-12-26 probe); `accountRelogin()` refreshes first when a cookie is held, on first need and on refusal; a refused refresh falls back to the login only when email/password are configured. `check-chat.mjs` §6b-ii proves first-need and refusal revive with zero logins.
2. The cookie is memory-only and never shown. - Met: `GLM_<SRC>_REFRESH_COOKIE` seeds it; the cookie lives on the account row in memory, `buildStateDoc()` never reads it, `/status` shows `hasRefreshCookie` only, the admin route never echoes it, and a chat call never carries it. `check-people.mjs` asserts it absent from both state stores, every route view and the log, and gone after a restart.
3. The admin route is gated and shape-checked. - Met: `POST /upstream/accounts/refresh-cookie` is `401` anonymous, `403` non-admin, `400` malformed (`check-chat.mjs` §6b-ii).
4. A zero-dep sidecar gets the cookie from a real browser sign-in. - Met: `browser-login.mjs` opens the operator's Chrome with `--remote-debugging-port=0`, reads `__Secure-owui_refresh` over Chrome's DevTools protocol through Node's built-in `WebSocket`, and posts it to the admin route (or `--print` for the env line); `browser-login.mjs --self-test` proves the picker and the route, and stays in `npm run check`.
5. The docs stop claiming a password login can pass chat.z.ai's sign-in captcha. - Met: `ENVIRONMENT.md`, `README_REFERENCE.md`, `.env.example`, `dashboard.html` copy and the probe log say so, with the single-use popup param proof (Lane 3 out of scope).
Notes: **Done.** `check-chat.mjs` 197 assertions, `check-people.mjs` 78, `browser-login.mjs --self-test` 4; `FE_VERSION` default bumped to the live `prod-fe-1.2.114`.

TASK-14
Status: DONE
Priority: P1
Depends on: TASK-13 (the refresh cookie and admin route)
Description: Put the refresh cookie in the dashboard for the role it belongs to (`REQ-57`): an admin-only form on the Settings tab's account card (source, masked paste field, a click that opens chat.z.ai/auth, submit to the admin route), gated by role, plus one guide (`docs/guides/HOW-TO-CONTRIBUTE.md`) that tells each role — in plain English and technically — how to contribute a bearer token, an email+password account, a captcha donation, or the refresh cookie.
Acceptance criteria:
1. The Settings tab has the form and it is wired to the admin route. - Met: `public/dashboard.html` `#rc-form` (`#rc-source`, `#rc-cookie`, `#rc-send`, `#rc-say`, link to `https://chat.z.ai/auth`), `public/settings.js` `setRefreshCookie()`; `check-config.mjs` pins the ids and the link.
2. Only admin/superadmin can use it. - Met: `applyRoleGates()` enables the controls only for `admin`/`superadmin`; `POST /upstream/accounts/refresh-cookie` still answers `401`/`403` itself (`check-chat.mjs` §6b-ii).
3. Every role is told what it may contribute, in two versions. - Met: `docs/guides/HOW-TO-CONTRIBUTE.md` (plain-English part, technical part, role table), linked from `README.md`, `START-HERE.md`, `README_REFERENCE.md`.
Notes: **Done.** `check-config.mjs` 197 assertions (one new check for the refresh-cookie form), ledger updated to 557; `INSTALL-AND-USE.md` and the `README_REFERENCE.md` roles table corrected while there.

TASK-15
Status: DONE
Priority: P1
Depends on: TASK-14 (the refresh-cookie form)
Description: Put the walkthrough in the hub itself: the Overview tab's first card ("Start here — what to do next") tells any visitor, immediately on sign-in, what their role may contribute and how — bearer token (F12 → Local Storage → Accounts tab), email+password account, captcha donation (partner/admin), refresh cookie (admin, Settings tab) — plus what happens afterwards (shared pool, memory-only, restart forgets) and the two honest limits (no solver, single-use per-message param). Role-filtered in the page via `data-for`, while every route keeps enforcing its own gate. The markdown guides stay; this card is the short version a visitor reads without leaving the hub.
Acceptance criteria:
1. The card exists on the Overview tab and opens Accounts in one click. - Met: `public/dashboard.html` `#start-here` with `data-goto="tab-accounts"` shortcuts; `dashboard.js` `goto()` uses the same pick/remember path as the tab bar.
2. The steps match the reader's role. - Met: `applyStartHere(role)` from the `/session` poll hides steps the role may not take (`data-for="signed-in|partner admin superadmin|admin superadmin|user"`); the page says a hidden step is a signpost, not the gate.
3. The card is pinned by a check. - Met: `check-config.mjs` asserts the card, the role filter and the shortcut (198 assertions, ledger 558).
Notes: **Done.** `docs/guides/HOW-TO-CONTRIBUTE.md` and `STEP-BY-STEP.md` remain the full versions and are named in the card's closing hint.

TASK-16
Status: DONE
Priority: P1
Depends on: none
Description: Close the gap between the hub's chat forward / login and the wire shape chat.z.ai's own client sends: pair `x-signature` with the `signature_timestamp` URL query (`timestamp`, `requestId`, `user_id`, `user_agent`, `language`), and send `origin`, `accept-language`, `accept`, a browser `user-agent` and (on the login) `x-region` beside the existing headers. Do not fabricate the site's browser-only device fields, and keep the refresh cookie off chat calls and logins.
Acceptance criteria:
1. The signature and the query come from one timestamp. - Met: `signZai()` returns `{signature, timestamp, query}`; `signedPath()` appends it in the chat forward and `probeWithKey()`.
2. The headers the site sends and a node fetch does not are present on both calls, and the login carries `x-region`. - Met: `browserShapedHeaders(origin)` + `x-region` in `accountRelogin()`; `check-chat.mjs` asserts all of them.
3. The check suite pins the shape. - Met: `check-chat.mjs` 200 assertions, ledger 561; probe log §8 records the live guest answer (`FRONTEND_CAPTCHA_REQUIRED [missing_param]`, unchanged — no chat success observed).
Notes: **Done.** Docs: `design.md` §2.7/§2.7a, `requirements.md` REQ-58, `docs/reference/server/codemap.md`, `CHANGELOG.md`. Same pass: dependency policy reworded to "limit dependencies" (`AGENTS.md`, `REQ-03`, `maintain.md`, `design.md`, `README.md`, `START-HERE.md`, `codemap.md`).

---

TASK-17
Status: DONE
Priority: P1
Depends on: TASK-16 (the browser-shaped forward)
Description: Human-in-the-loop chat captcha (`REQ-59`). chat.z.ai gates every chat message with a single-use popup param (scene `didk33e0`), so the hub accepts a solved param from the caller (`captchaParam` / `captchaVerifyParam`) on `POST /v1/chat/completions`, attaches it verbatim as `captcha_verify_param`, spends no pool entry, and labels the reply `x-glm-pool: supplied`. The chat page and the dashboard Models tab offer "Solve captcha for the next message" (`GLM.mintCaptchaIn(host, 'didk33e0', 'popup')`), hold the solved value in memory for one message only, and report exactly what the hub and the upstream answered.
Acceptance criteria:
1. A supplied param rides verbatim and the pool is untouched. - Met: `server/hub.mjs` chat route (`suppliedParam`, `spent = { param, supplied: true }`, `consumeToken()` skipped, `poolSpent` not bumped, `x-glm-pool: supplied`, log "caller-supplied captcha param (pool untouched)"); `check-chat.mjs` §9 asserts the wrapped, bare and alias shapes, the verbatim `captcha_verify_param`, unchanged `pool.consumed` / `chat.poolSpent`, and `chat.requests + 1`.
2. A non-captcha-shaped value is refused before anything is spent, and a supplied param is never refunded or handed to login. - Met: `400` with `captchaParam` in the message before the slot; `refunded` excludes `spent.supplied`; `accountRelogin()` / `markAccountRefused()` get `''` on a supplied-param call; `check-chat.mjs` §9 asserts the 400 (nothing sent, slot released), the 401 label, the 200-SSE-error label, and that the value never appears in `/status` or the hub log.
3. The page lets a person solve the chat popup and carries the solved value on the next message only. - Met: `public/chat.js` `solveCaptcha()` + memory-only single-use `captchaParam`; `public/chat.html` and `public/dashboard.html` (Models tab) carry `#cap-solve` / `#cap-host` / `#cap-state`; `chat.html` loads `glm-client.js`; the 400/502/200-error branches say what actually happened to a supplied param.
Notes: **Done** for the stub-proven lane; a live accepted param from the hub's origin is still unproven (probe log §9, HANDOFF gap 1). Docs: `design.md` §2.7b + DECISION-10, `requirements.md` REQ-56a/REQ-59, `CHANGELOG.md`.

---

TASK-18
Status: DONE
Priority: P1
Depends on: TASK-17 (the supplied-param lane)
Description: Reconcile the hub's reply reader and the chat page's reader after the 2026-12-27 live report: the hub logged `ok, N turn(s) kept` while the page showed "the upstream refused the request ... [INTERNAL_ERROR]". Any error frame in a 200 body is a failure (even after partial text), the body's shape decides how it is parsed (one JSON document, else SSE frames), `x-glm-upstream-error` is set whenever an error is present, and the page reads the same shapes the hub does.
Acceptance criteria:
1. Partial text followed by chat.z.ai's `INTERNAL_ERROR` frame is counted failed, keeps no assistant turn, and carries `x-glm-upstream-error`. - Met: `server/hub.mjs` chat forward (`meta.error` gate without `!meta.content`), `check-chat.mjs` §4 (`partial-error` stub mode).
2. A non-SSE 200 error envelope (plain JSON, no `data:` line) is flagged too, whatever the caller's `stream` flag. - Met: `replyMeta(text)` tries JSON first and then SSE; `check-chat.mjs` §4 (`error-json` stub mode).
3. The page reads `delta_content`, `edit_content` + `edit_index` and `choices` from the same body and shows the error frame's detail and code. - Met: `public/chat.js` `replyFrom()`/`upstreamError()` exported on `CHAT`; `check-chat.mjs` §4 loads `chat.js` in `node:vm` and checks the readers; `check-config.mjs` pins the shapes.
Notes: **Done.** Docs: `design.md` 2.7, `requirements.md` REQ-55, probe log 10, `CHANGELOG.md`.

TASK-19
Status: DONE (stub-proven; live effect unproven)
Priority: P1
Depends on: TASK-18
Description: A second live run after TASK-18 still showed the page's "the upstream cut the reply with an error (relayed as HTTP 200): Oops, something went wrong ... [INTERNAL_ERROR]" banner with `last error 200 · upstream error after partial text`. The page/hub agreement was fixed; the upstream itself aborted after partial text. The hub sent `stream: false` while the site's client always sends `stream: true`, and the done-phase gate keyed on the caller's `stream` flag. Ask the upstream for a stream the way the site does, and let the body decide completion.
Acceptance criteria:
1. The upstream body always carries `stream: true`, whatever the caller sent. - Met: `server/hub.mjs` chat payload literal; `check-chat.mjs` §1 asserts it on a caller with no `stream`.
2. The done-phase gate reads the parsed body (`meta.sawDone`), not the caller's flag; a plain JSON answer still counts ok. - Met: `server/hub.mjs` success gate `if (!meta.sawDone)`; `check-chat.mjs` §4 (non-SSE JSON answer counted ok, no error header).
Notes: **Done, stub-proven.** Docs: `design.md` 2.7, `requirements.md` REQ-60, probe log 11, `CHANGELOG.md`. Live effect unproven: needs one live message on a restarted hub.

TASK-20
Status: DONE (stub-proven; live effect unproven)
Priority: P1
Depends on: TASK-19
Description: chat.z.ai still answers HTTP 200 with an error frame after partial text (or a refusal). Retry once on the error frame with a fresh pool entry and a new request id, and fall back to `glm-5.3-flash` unless flash was already asked for; label the substitution (`x-glm-model-fallback`, page note) rather than passing it off as the requested model. Bounded by the same two-call budget as the credential-refusal retry; a caller-supplied captcha param is never retried.
Acceptance criteria:
1. A 200 error frame on attempt 1 with a pool entry is retried once: second call on `glm-5.3-flash` (or the requested flash base), fresh `captcha_verify_param`, new request id. - Met: `server/hub.mjs` chat loop; `check-chat.mjs` 4 (`error`, `flaky`).
2. A retry that answers is kept and counted ok once, with no `x-glm-upstream-error` and `x-glm-model-fallback: glm-5.3-flash`; a retry that errors again is counted failed once and keeps the fallback label beside the final reason. - Met: `check-chat.mjs` 4 (`fallback-ok`, `error`).
3. A caller-supplied `captchaParam` is not retried; two attempts spend two pool entries at most; flat counters and the requested model's bucket still sum. - Met: `check-chat.mjs` 9, 4 and 4a.
4. A captcha refusal (`FRONTEND_CAPTCHA_REQUIRED`, any error code containing `CAPTCHA`) and an error frame on an empty pool are not retried: one upstream call, no `x-glm-model-fallback`, the first body relayed. - Met: `check-chat.mjs` 4 (`captcha`), 5 (empty pool).
Notes: **Done, stub-proven.** Docs: `design.md` 2.7, `requirements.md` REQ-61, probe log 12, `CHANGELOG.md`. Live probe 2026-12-29 (probe log 12): the retry ran on the pre-fix code with an empty pool and both attempts got `FRONTEND_CAPTCHA_REQUIRED`; the retry is now skipped for captcha refusals and an empty pool. No complete live answer yet: refill the pool first.

TASK-21
Status: DONE (stub-proven; live-confirmed 2026-12-30)
Priority: P1
Depends on: TASK-20
Description: The 200 partial-text `INTERNAL_ERROR` frame from the user's own supplied-param calls (2026-12-29) persisted after the retry and streaming fixes. Read the live chat.z.ai 1.2.126 client and align the forward body with its v2 shape: `web_search` pinned false with `auto_web_search` as the search intent plus the false `vlm_*` flags, sampling under `params`, `extra`/`variables`/`session_id`, thread ids (`current_user_message_id`/`current_user_message_parent_id`), first-turn `background_tasks`, no `stream_options`/`model_item`; register a new conversation with `POST /api/v1/chats/new` and use the server-issued uuid as `chat_id` (reused on continuations, hub id fallback on failure); bump `FE_VERSION` to the live `prod-fe-1.2.126`.
Acceptance criteria:
1. A fresh z.ai chat registers at `/api/v1/chats/new` with the completion credential, no signature, `{chat:{id,title,models}}`; the completion carries the stub-issued uuid as `chat_id`; a continuation sends no second registration and reuses the id. - Met: `server/hub.mjs` `registerZaiChat`; `check-chat.mjs` 1, 4c.
2. A refused (400) or unreachable (no answer) registration still lets the completion go out with the hub's `chat-…` id. - Met: `check-chat.mjs` 4d.
3. The body carries `params` (catalog defaults, caller values overlaid there), `extra`, `variables`, `session_id`, `current_user_message_id`, `current_user_message_parent_id` (null first turn, previous answer id after), first-turn `background_tasks`, `web_search: false`, `auto_web_search`, the `vlm_*` false flags, no `stream_options`/`model_item`; `-search`/default search set `auto_web_search` + `mcp_servers`; `-deepresearch` sets `flags` + search. - Met: `check-chat.mjs` 1, 3, 3b.
4. `FE_VERSION` default is `prod-fe-1.2.126` and `/config` reports it. - Met: `check-config.mjs` `CAPTURED.feVersion`.
Notes: **Done, stub-proven.** Docs: `design.md` 2.7, `requirements.md` REQ-62, probe log 13, `CHANGELOG.md`. Live 2026-12-30: the user ran the restarted hub (`bad51a2`) on their own chat page and reports it works - a complete answer where the old body got the 200 partial-text `INTERNAL_ERROR` frame - so the body/registration alignment is the fix. The error gate is unchanged (the post-generation persistence reading was only a hypothesis and was not needed).

TASK-22
Status: DONE (stub-proven; live confirmation pending)
Priority: P1
Depends on: TASK-21
Description: A TauriTavern (SillyTavern-compatible) client pointed at the hub with its "Custom OpenAI" source failed on the first generate with `model.upstream_invalid_response: Custom OpenAI returned status 200 non-JSON body (generate): expected value at line 1 column 1`. The hub relays the upstream body verbatim and chat.z.ai only ever answers `text/event-stream` (REQ-60), so a caller that did not send `stream: true` was handed SSE frames where it expected one `chat.completion` document. Fold the stream the hub already reads into that document for non-stream callers, without changing what goes upstream.
Acceptance criteria:
1. A caller that sent no `stream` and gets a 200 SSE answer receives `content-type: application/json` with `{object: "chat.completion", choices:[{index:0, message:{role:"assistant", content}, finish_reason}]}`; the upstream body still carried `stream: true`. - Met: `server/hub.mjs` `nonStreamBody()` + `fold`; `check-chat.mjs` 4.
2. A caller that sent `stream: true` still gets the frames verbatim (`text/event-stream`, `data:` lines, `[DONE]`). - Met: `check-chat.mjs` 4.
3. A whole JSON answer passes through verbatim (no envelope, `tool_calls`/`usage` untouched); a 200 error frame, an error status and a non-JSON error body are relayed verbatim as before. - Met: `check-chat.mjs` 4 plus the unchanged error-envelope checks.
4. Streamed tool-call deltas are merged by `index` into one `tool_calls` entry (`function.arguments` concatenated, the delta `index` dropped) with `finish_reason: "tool_calls"`; no `usage` is invented. - Met: `check-chat.mjs` 4 (stub mode `tool`).
Notes: **Done, stub-proven.** Docs: `design.md` 2.7, `requirements.md` REQ-63, `CHANGELOG.md`. The hub still buffers the whole upstream body, so an incremental stream is not offered (`CONNECT-9ROUTER.md` says so); this only fixes the shape a non-stream caller is owed. Live confirmation: one generate from TauriTavern's Custom OpenAI source against the restarted hub.

---

TASK-23
Status: DONE (stub-proven; live confirmation pending)
Priority: P1
Depends on: none
Description: One browser tab could mint a burst (80+ widget solves from one address) because `dispatchJob()` asked the next job the moment the tab reported idle; Aliyun's own risk control then refused every later challenge. Add `GLM_MINT_MIN_INTERVAL_MS` (default 10000, `0` off) and have `pickPartner()` skip tabs asked inside that gap. Other tabs (other exit addresses) are still asked at once. Mints still leave from the donor's browser, so egress routes do not cover them.
Acceptance criteria:
1. `/status.minter.minIntervalMs` publishes the configured gap. - Met: `check-config.mjs` D3.
2. One tab inside its gap is asked once, not in a burst. - Met: `check-config.mjs` D3 (`GLM_MINT_MIN_INTERVAL_MS=1500`).
3. A second tab is asked immediately while the first is in its gap; the first is asked again once the gap passes. - Met: `check-config.mjs` D3.
Notes: **Done, stub-proven.** Docs: `design.md` 2.5.1, `requirements.md` REQ-64, `CHANGELOG.md`. Live confirmation: one tab, one job per 10 s (default), no refusals after ~80.

---

TASK-24
Status: DONE (stub-proven; live-confirmed 2027-01-01, probe log §14)
Priority: P0
Depends on: TASK-23
Description: Live chat calls failed with `FRONTEND_CAPTCHA_REQUIRED [verify_failed]` (Aliyun `F019`: the business verify came more than 90 s after the behaviour challenge was solved) because pool entries lived 30 minutes and were spent oldest-first, and a chat arriving on an empty pool went out with no param while only the slow pump asked tabs for mints. Cap the pool TTL at the 90 s window and mint on demand, fairly, when a chat finds the pool empty.
Acceptance criteria:
1. `GLM_TOKEN_TTL_MS` can shorten the TTL but not stretch it past 90000 ms; `/status.pool.ttlMs` reports the effective value. - Met: `check-config.mjs` H (`GLM_TOKEN_TTL_MS=99999999` -> `ttlMs=90000`).
2. An entry older than the current TTL is dropped on load even when its stored `expiresAt` is in the future, counted in `expired`. - Met: `check-config.mjs` G (`tok-stale`).
3. The sweep moves an entry past `ttlMs` out of `available` into `expired` without consuming it. - Met: `check-config.mjs` H (short TTL, sweep to `expired`, `consumed=0`).
4. Two chats on an empty pool both wait; the hub asks the idle tab at once (one job), the first waiter gets the fresh param and the second waiter gets its own later mint. - Met: `check-chat.mjs` 10.
5. A chat whose job is not answered waits at most `GLM_CAPTCHA_WAIT_MS`, then forwards with `x-glm-pool: empty`; with no connected tab it forwards at once. - Met: `check-chat.mjs` 10.
6. A 200 `FRONTEND_CAPTCHA_REQUIRED` refusal is labelled `spent` and leaves nothing in the pool for the next caller. - Met: `check-chat.mjs` 10.
Notes: **Done, stub-proven and live-confirmed 2027-01-01.** Docs: `design.md` 2.7c, `requirements.md` REQ-65, `CHANGELOG.md`. Live confirmation (probe log §14): four calls on `2de496a` code with a real minter tab on the hub's own origin answered 200 in full with `x-glm-pool: spent` (`z.ai/glm-5.3-flash` and `z.ai/glm-5.3`), no `verify_failed F019`; a supplied non-widget param in the same minute was refused `FRONTEND_CAPTCHA_REQUIRED [verify_failed]` (`F003`), so the gate was live. Origin/session binding is therefore not blocking a hub-minted param; the signed Aliyun verify pass stays open as gap 2.

---

## Blocked

BLOCKED-01
Status: RESOLVED
Priority: P1
Blocking reason: Was: the exact file layout for the captcha and egress modules in the active build was not decided.
Resolution: Both are folded into `server/hub.mjs` — the captcha registry (TASK-02) and the egress module with `egressView()` and `POST /egress/routes` (TASK-03). The dashboard half was already settled: the 8 tabs live in `public/dashboard.html` with one script per tab and the hub's existing static serving. `OPEN-01` records the decision.
Affected: TASK-02 (done), TASK-03 (done).

BLOCKED-02
Status: RESOLVED
Priority: P1
Blocking reason: Was: the upstream pool model shape was not decided.
Resolution: Decided as "both" — console session tokens and email+password accounts, with the captcha re-login loop for the account kind. Stated in `DECISION-09`; `OPEN-02`/`OPEN-04` close with it. It is stated, not built: the account store and re-login loop are the next real build when the operator starts it.
Affected: TASK-05 (done, boundary only), and the follow-on adapter work this unblocks.

BLOCKED-03
Status: RESOLVED
Priority: P2
Blocking reason: Was: persistence scope for the active build was partly decided (`GLM_STATE_FILE` kept) but the external-DB question was not closed.
Resolution: Closed as "alongside, not instead". `GLM_STATE_DB` writes the same state document to a local SQLite file via the built-in `node:sqlite`, alongside `GLM_STATE_FILE`; one `buildStateDoc()` feeds both, the newer `savedAt` wins on load, and nothing merges. A server-URL database (`DATABASE_URL`) stays out of scope for the active build — that story belongs to the Python target. See `DECISION-08`, `REQ-51`/`REQ-52`, and the DB section of `check-people.mjs`.
Affected: TASK-06 (done), `design.md` §2.8/§4, `deploy.md`, `maintain.md`.

BLOCKED-04
Status: RESOLVED
Priority: P2
Blocking reason: Was: whether the 8-tab dashboard reuses the existing static-serving and nav-slot mechanism.
Resolution: It does. `dashboard.html` carries one `<div class="nav" id="d-nav">` slot filled by `hub.mjs`'s `withNav`, the same mechanism the other pages use, and the tab scripts mount through `registerDashEnter`. Settled when TASK-01 landed.
Affected: TASK-01 (done), TASK-07 (done).

BLOCKED-05
Status: RESOLVED
Priority: P2
Blocking reason: Was: the docs cite `handoff §4/§6/§7/§10/§11/§13/§14`, but the handoff in this repository has no numbered sections — its headings stop at "5. Only one token source is modelled end to end". The citations point at a document that is not in the tree, so the Python target's file tree (`TASK-06` criterion 2) could not be copied from it.
Resolution: the author approved a drafted tree instead of waiting on a section that does not exist. `design.md` §4.2 now carries it, and says plainly that it is derived from the active build's module boundaries rather than copied from `§14`. The remaining section citations in the docs stay as provenance for the handoff's intent, not as pointers to text in this tree.
Affected: TASK-06 (done).
