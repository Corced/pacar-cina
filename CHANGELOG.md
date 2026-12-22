# Changelog

This file carries the existing project history and adds the current spec-driven reorg entry.

---

## Existing history

No prior `CHANGELOG.md` exists in this repository's git history, so this section
is built from the project's own commits and the evidence ledger in
[`docs/archive/HANDOFF.md`](docs/archive/HANDOFF.md) — not from invented entries.
Dates are the commit dates; each line names a change that is in the tree.

**2026-11-21 — the minter page and its first backend.**
The captcha minter page, a doctor script, donation concurrency limits and the
first check suites. Donations were proven against a stand-in Aliyun exchange
rather than assumed.

**2026-11-22 — the shape the project still has.**
Environment configuration with a documented `.env.example`; chat continuation
with a kept-turn ledger; JSDoc `@ts-check` typing on the browser scripts;
hand-written SOCKS5 client and the upstream-credential pool; Docker support and
`START-HERE.md`. Login was reworked in the same day: the hub resolves a role from
the key rather than taking the caller's word for it.

**2026-11-27 → 2026-11-29 — documentation.**
Free-tier deployment research, `DEPLOYMENT_QUICKSTART.md`,
`DEPLOYMENT_HUGGINGFACE.md`, and the `docs/` restructure into `start/`, `guides/`,
`reference/`, `research/`, `archive/`.

**2026-12-01 — the hub becomes the backend.**
`server/hub.mjs` takes over: routes, role gates, the mint job board, the pool, the
people directory, and the hand-written WebSocket server in `server/ws.mjs`.
`server/socks5.mjs` routes chat calls.

**2026-12-11 — repo hygiene.**
Community health files, issue templates, and `maintain.md`.

**2026-12-12 — the spec document set.**
`requirements.md`, `design.md`, `tasks.md`, `deploy.md`, `maintain.md`, and the
SD1-shaped `AGENTS.md` for the active build.

**2026-12-14 — the dashboard, the sign-in captcha, and the retired pages.**
See the `0.1.0` entry below.

---

## Unreleased

### Fixed
- One click on the Accounts tab's upstream-token form (`#uk-form`) sent two POSTs: `dashboard.js` and `accounts.js` both listened for the submit (a fragment of the form-wiring code was left in the shell after the page reorg), so the second request met the first with `409 already contributed`. `accounts.js` is now the only owner of the Accounts-tab forms; `dashboard.js` is a shell only and `user.js` is stats-only (no key form, no write calls). A busy flag also blocks a double tap on the email+password form while its widget is up.
- The email+password account form now draws a **visible** Aliyun widget inline (`GLM.mintCaptchaIn(#ua-captcha, scene)`) and sends credentials only after it solves, attaching the solved param as `captchaParam`; the hub hands it to the declared login as `captcha_verify_param` and spends no minted pool entry. A non-empty `captchaParam` that is not captcha-shaped is `400` before any login attempt. For `z.ai` the widget uses z.ai's own sign-in scene (`36qgs6xb`) rather than the hub's mint scene (`didk33e0`); `window.GLM_MINT_SCENE.scene` still wins. The SDK answers once per page load, so `mintCaptchaIn` now rejects a second call with "reload it to solve another" instead of hanging, and cleans up its elements after a failure.
- The `-search` and `-deepresearch` suffixes now shape the request the way chat.z.ai's own client does: search adds `mcp_servers: ["advanced-search"]`, and deep research sets `features.flags: ["deep_research"]` and turns search on with it. Both the hub forward and `zai-bridge`'s `newZAIRequestBody` previously sent a top-level `deep_research: true`, a key the shipped frontend bundle does not have; it is gone. The effect is still upstream-gated per account (the site only offers these controls when the account's plan carries the advanced-search server), so the feature stays labelled `declared_only` in `GET /v1/models`.
- The default `GLM_CAPTCHA_VERIFY_URL` pointed at `captcha.aliyun.com`, which no longer resolves (NXDOMAIN on the operator's network and on Google/Cloudflare DNS, while other Aliyun names resolve). It now points at the live Aliyun captcha API host, `https://captcha.aliyuncs.com/captcha/v3/verify`. An unsigned exchange there is refused by Aliyun, so the hub still records `unverified` with the reason rather than a verdict.
- Captcha widget defaults now match the z.ai widget instead of a demo: scene `didk33e0`, prefix `no8xfe`, appkey `3795d28242a11619bc25f786f84e53d4` (the `sgp` key in the SDK's own `Mt` table). The previous values were swapped (scene/prefix) and used Aliyun's public demo appkey, which belongs to no scene.
- `glm-client.js` sets `window.AliyunCaptchaConfig = {region, prefix}` before loading the SDK, as the site's own widget does. The SDK reads it at script load to choose its region, appkey and device endpoints; passing region/prefix to `initAliyunCaptcha()` afterwards is too late for that first pass.
- `glm-client.js` clicks the widget's trigger button after init (bounded retries, not a loop). Popup mode binds the challenge to `button.onclick` only after its async init settles, so without a click every mint sat idle until `captcha mint timeout`. Proved in a browser: the live SDK now answers with a `certifyId` param through `GLM.mintCaptchaIn`, where it used to time out.
- A minted param is no longer double-encoded: the SDK hands back a JSON string, so it is passed through unchanged and only an object is `JSON.stringify`-ed.
- A streamed answer that z.ai rewrites with `edit_content` (+ `edit_index`) is remembered from the rewritten text, not from appended deltas. Appending would store a garbled mix of pre- and post-edit fragments; the index is UTF-16 code units, like the frontend's `substring()`.
- A stream that ends without z.ai's done-phase (`[DONE]` or `phase: "done"`) is counted failed and its partial reply is not remembered as the assistant turn. The caller still received the partial text as it arrived; the hub just no longer records it as a completed answer.
- Usage reported under `data.usage` (the shape z.ai sends) is now read, so the zero-token detector no longer misses a silently-dropped answer that carries its usage there.
- An HTML body from the upstream (an edge/WAF page) is logged as a block, not as the model's answer, and it no longer marks the pool or account credential dead: no credential was judged. The upstream status is still passed through unchanged.

### Added
- Documentation for running the hub elsewhere and every environment variable. New `docs/reference/ENVIRONMENT.md` explains every hub-read variable and every `zai-bridge` variable: default, what it does, where a real value comes from, and a "Free, and not free" table (Aliyun Captcha 2.0 verdicts are pay-as-you-go; a Hugging Face Docker Space needs a paid plan; the hub, the free z.ai Flash models and a local-only setup cost nothing). New `docs/guides/CONNECT-9ROUTER.md` wires the hub into 9Router as an OpenAI-compatible provider (Base URL `http://127.0.0.1:5082/v1`, Chat Completions, hub key as the connection's API Key, nested model ids `glm2api/z.ai/glm-5.3`, manual add for the free Flash ids, buffered streaming and shared per-caller limits). `docs/guides/DEPLOYMENT_HUGGINGFACE.md` rewritten against the current Spaces docs: Docker Spaces need a paid plan, the container disk is ephemeral (Storage Bucket volume), outbound ports are 80/443/8080, the Space README's YAML header and `app_port` must be restored after pushing `app/`, Secrets vs Variables, `GLM_PUBLIC_URL=https://<owner>-<space>.hf.space`, and a troubleshooting table. `deploy.md` §3.1, `INSTALL-AND-USE.md` (§2.6), `README.md`, `AGENTS.md` and the `README_REFERENCE.md` env table updated to match. `.env.example` header now points at `ENVIRONMENT.md` and names the six hub-read variables it lacked (`GLM_CHAT_AUTH`, `GLM_LOGIN_LIMIT`, `GLM_LOGIN_WINDOW_MS`, `GLM_PARTNER_GONE_TTL_MS`, `GLM_SAVE_DEBOUNCE_MS`, `GLM_CAPTCHA_ZAI_SCENE`). No code changes.
- Signed Aliyun captcha verification (`VerifyIntelligentCaptcha`, 2023-03-05, RPC, ACS3-HMAC-SHA256). With `GLM_CAPTCHA_ACCESS_KEY` + `GLM_CAPTCHA_SECRET_KEY` set (a RAM user carrying `AliyunYundunAFSFullAccess`), `verifyCaptchaParam` posts `CaptchaVerifyParam` and `SceneId` to `https://captcha.ap-southeast-1.aliyuncs.com/` for `GLM_CAPTCHA_REGION=sgp` or `https://captcha.cn-shanghai.aliyuncs.com/` for `cn` (`GLM_CAPTCHA_VERIFY_HOST` overrides for a stub), signed by the new zero-dependency `server/aliyun-sign.mjs`. Verdicts: only `Success: true`, `VerifyResult: true` and `VerifyCode: T001` is `valid`; `VerifyResult: false` (T002/T005/F0xx — never a pass) is `invalid`; a non-T001 pass, an API-level error, a non-2xx status (403 permission, 500) or an 8 s timeout is `unverified` (503 on `/captcha/login/verify`, no ticket). The unsigned legacy POST to `GLM_CAPTCHA_VERIFY_URL` stays as the no-keys fallback so local stubs keep working; half a key pair or both keys with an unknown region turns signing off and lists the source idle with the reason. `/status.captcha` publishes `signed`, `verifyHost` and `api`; `/config.captcha` publishes `verifySigned`; no key material is published or logged. `check-config.mjs` proves the ACS3 worked example (canonical hash, signature, Authorization shape, query sorting), the signed request shape against a local stand-in (body hash, signed header list, nonce, recomputed signature), the verdict branches, the unverified cases and the region mapping; documented in `.env.example`, `README_REFERENCE.md`, `DEPLOYMENT_QUICKSTART.md` gap 2 and `FREE_TIER_RESEARCH.md` §1. Not yet run against the real endpoint with real keys — that is gap 2.
- The email+password account kind can now renew a held session through a declared refresh exchange (`GLM_<SRC>_REFRESH_URL`) before falling back to its declared login: `POST {}` with the held token as a bearer and `X-WebUI-CSRF: 1`, reading the named token field flat or under `data`. Our stock login does not silently spend a password again when a refresh will do. The fallback login sends `captcha_verify_param` taken from the call's already-spent pool entry, so one call never burns two entries. Public `upstreamAccounts`/contributedAccounts rows carry `refreshUrl` and `refreshes` (state only, never credentials).
- The `zai-bridge` service has its own defaults (`AUTH_TOKEN=zai-local`, dashboard title `zai-bridge`) and its third-party notices live in `zai-bridge/NOTICE`.
- The `zai-bridge` service (formerly `example-js-captcha`, promoted from example to a standalone module at `zai-bridge/`) now speaks the OpenAI Responses API on `POST /v1/responses` (Codex CLI): string or item-array `input` conversion (messages, `developer` role, `instructions`, function calls and outputs, skipped reasoning items), flat tool mapping, `message` / `function_call` output items, and the Responses SSE event sequence with `sequence_number` (stateless: `previous_response_id` is a 400). `vision.js` uploads image inputs (`image_url` / Anthropic `image` blocks / Responses `input_image`, data URLs and http URLs) to Z.AI `/api/v1/files/` and rewrites them to file ids, sending the `files` attachment records in the request body on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`; guest tokens get an honest 401 error. `tools.js` gained the agent tool-call stream interceptor and marker cleanup (`<<<TOOL_CALL>>>` blocks, `repairJSONQuotes`, naked tool JSON). Tests: `responses.test.js` + `vision.test.js` + new server cases, zai-bridge suite at 151 tests.
- The `zai-bridge` service (formerly `example-js-captcha`) now also speaks the Anthropic Messages API on `POST /v1/messages` (Claude Desktop / Claude Code): Claude↔GLM model mapping, block→OpenAI conversion, tool framing with the `input_json_delta` streaming contract, auxiliary-prompt tool stripping, `CLAUDE_DESKTOP` model renaming. `models.js` ported `fetchModelsFromZAI`: live `/api/models` catalog with the `glm-4.7` cutoff, 5-minute cache, WAF-aware failure backoff, static fallback, and `GET /admin/models` capability stats. Tests: `anthropic.test.js` + `models.test.js`, server suite grows to 27.
- The `zai-bridge` service (formerly `example-js-captcha`) is a zero-dependency Node bridge built for `model.js` (aliases, catalog, request body), `server.js` (a `node:http` OpenAI-compatible endpoint: `/v1/models`, `/v1/chat/completions` stream/non-stream/tools, `/prompt`, `/features`, `/healthz`, `/status`, `/admin/*`), `tools.js` and `dashboard.js`, with a test per module (`node --test zai-bridge/*.test.js`, 64 tests, loopback stubs only) wired into `npm run check`. `config.js` no longer needs `dotenv` (`node --env-file=.env` instead); `zai.js`/`collector.js` treat proxy agents and browser packages as optional and refuse honestly when absent, keeping `zai-bridge/` zero-dependency. `ZAI_BASE_URL` overrides the upstream origin for tests.
- The completion payload carries a per-request `id` (a fresh UUID, distinct from `chat_id`), as the site's client sends; z.ai keys its answer frames on it.

### Removed
- The `repos.html` page, its stylesheet and `fetch-repos.mjs`: the reference-project comparison is gone from the app, the docs and the build.

### Changed
- `GET /config`'s `captcha.scene` still resolves through `activeCaptchaSource()`, so the `aliyun-cn` source now reports `didk33e0`.
- The z.ai widget's own values replace the demo's; the appkey is still public by design.

---

## 0.1.0 — spec-driven reorg

### Added
- `requirements.md`, `design.md`, `tasks.md`, `deploy.md`, `maintain.md`, and an SD1-shaped `AGENTS.md` for the active build.
- Captcha module and egress module added to scope, per the handoff §10 and §11.
- 8-tab dashboard shape added to scope, replacing the existing `public/` pages.
- Telemetry integrity fixes added to scope, per the handoff §13.
- Upstream boundary requirement added: the adapter must only use upstream access the operator is authorized to add to the pool, and must not impersonate the upstream's consumer web product.
- Python 3.12 + FastAPI + uvicorn recorded as a documented alternative target, per the handoff §4.
- Human-captcha sign-in gate (`TASK-02b`): `GLM_LOGIN_CAPTCHA=1` requires a solved Aliyun widget on `POST /session` for `admin`, `partner`, and `user` alike, and on a re-auth after an interrupted session. `POST /captcha/login/verify` trades a solved param for a single-use, 3-minute, address-bound ticket; only an Aliyun `code 100` mints one. Off by default, so a bare `{key}` sign-in is unchanged. `GET /config` publishes `captcha.loginRequired` and `check-config.mjs` proves both modes against a stand-in Aliyun.
- Captcha source registry (`TASK-02`): `CAPTCHA_SOURCES` declares one source per Aliyun widget scene — `aliyun-cn` from `GLM_CAPTCHA_SCENE`, `aliyun-zai` from the new `GLM_CAPTCHA_ZAI_SCENE` (empty by default, so it is listed idle with the reason rather than counted as usable). A source is `live` only when it is neither halted nor misconfigured. `auto` answers from the head of the chain, `manual` from the pin; pinning an idle source is a 409, not an accepted-and-ignored setting.
- `POST /captcha/sources` (admin session): `halt`, `order`, and `mode` verbs for the registry. Unknown id is 404, unknown action is 400, and a sloppy `order` is repaired to every known source exactly once so a chain can never lose a source. Registry state is memory-only; a restart returns to the declared order and nothing halted.
- `/status.captcha` now publishes `sources[]` (id, label, scene, state, why, per-source `mints`/`checked`/`valid`/`invalid`/`unverified`), `mode`, `pin`, `order`, `chain`, `active`, `noLiveSource`, and the pool split `poolUnverified` / `poolVerifiedValid` / `poolVerifiedInvalid`. Pool entries carry `source` and `verified`, so a mint is recorded as unproven instead of being implied good.
- Egress module (`TASK-03`): `GLM_EGRESS_ROUTES` takes `pool@host:port` to group routes into named pools (tried pool by pool, round-robin inside each; a plain list behaves exactly as before). Every call through a route records an outcome, and a route whose recent outcomes fail at `GLM_EGRESS_ERROR_RATE` of `GLM_EGRESS_MIN_SAMPLES` is removed from rotation outright — not merely timed out — until an operator reinstates it or the hub restarts. An upstream HTTP status never counts against a route; only "no response came back through it" does. `GLM_EGRESS_DEAD_MS=0` disables the dead window; `GLM_EGRESS_ERROR_RATE=0` disables removal.
- `POST /egress/routes` (admin session): `{action:"reinstate", id}` puts a removed route back with a cleared history (it starts unproven). **404** unknown id, **409** when not removed, **400** unknown action. Routes are declared in `GLM_EGRESS_ROUTES` and cannot be added or deleted at runtime.
- `/status.egress` now publishes `removed` and `candidates[]` (per-route `pool`, `state` live/dead/removed, `health` unproven/ok/failing, the outcomes kept, and `why` when removed) from one `egressView()` that both the dashboard and the admin answer read.
- Telemetry integrity (`TASK-04`): `/status.chat` carries `byModel[]` — one bucket per resolved model id with its own `requests`/`ok`/`failed`/`throttled` — whose sums equal the flat counters (asserted by the suite, so drift fails a run). `chat.toolCalls` counts the `tool_calls` the upstream answered with, relayed verbatim; the hub carries them, it does not execute them. `chat.zeroToken` counts `200` answers whose `usage.total_tokens` was `0` with no tool call — the silent-drop shape — and each logs `ZERO-TOKEN SUCCESS`; a tool-call turn is not flagged, because work to do is not silence. `/status.chat.note` states the definitions and the sum rule, making the counters' copy one source.

- `/status.chat` now carries `byModel[]`, `toolCalls` and `zeroToken` with a `note` stating what each counts and the sum rule the buckets must satisfy.
- `GLM_STATE_DB` (optional): a local SQLite file receives the same state document as `GLM_STATE_FILE`, written alongside it on every save. `node:sqlite` is built into the runtime, so this adds no dependency. On load the newer `savedAt` wins and the two stores are never merged — a merge would resurrect a person the other store revoked. A hub that recovers from one store rewrites the other, so the pair re-converges on its own. Needs Node 22.5+; a hub that sets it on an older runtime exits at startup with the reason.
- `/status.people.storage` and `/status.pool.storage` describe every configured store, so the panel names the file, the DB, or both.
- The Python target's file tree and persistence story are written down in `design.md` §4.2 (`DATABASE_URL` primary, `/data` SQLite fallback, for that target only), closing the doc set's last missing section. The upstream pool model is stated as both credential kinds — console session tokens and email+password accounts with the captcha re-login loop — in `design.md` `DECISION-09`; it is stated, not built.
- The account kind of the pool model (`DECISION-09`, `TASK-11`): `GLM_<SRC>_ACCOUNT_EMAIL`/`…_PASSWORD` declare an email+password account per source, and `GLM_<SRC>_LOGIN_URL`/`…_TOKEN_FIELD` declare the login exchange — the hub POSTs `{email, password}` to that URL and reads the named response field. No vendor login contract is known or invented; unset, the account holds nothing and says so. Nothing logs in at startup: a token is fetched on first need. A 401/403 on the account credential tries the login inline once and the same call can succeed on the fresh token (`x-glm-key: account`); the cooldown counts only from a FAILED login, so a dead login endpoint cannot be hammered while a healthy one heals a call in one round trip. The login call is direct — never through a SOCKS5 egress route. Credentials stay in the environment and the held token in memory; neither goes into a state store, `/status`, or a log. `/status.upstreamAccounts` and a new Accounts-tab table show state only.
- Contributed accounts: the token pool's open door, opened for the email+password kind too. Any signed-in role may `POST /upstream/accounts` with an email and a password — a throwaway address works — and the hub proves the credentials by really calling that source's declared login; a login that answers no token stores nothing, and a contributor-supplied `loginUrl` in the body is ignored, because the contract stays the operator's. Contributed accounts are held in a separate memory-only store (many per source, one row per credentials-hash), spent after the operator's own account and before `GLM_UPSTREAM_KEY`, revocable by their contributor or an admin, and are cleared by a restart like contributed tokens. `/status.contributedAccounts` and `myAccounts` on `/status/self` publish state without the email, password or token; the Accounts tab gains the contribution form and the owner's table.
- `docs/guides/STEP-BY-STEP.md`: a task-first walkthrough — start the hub, read the startup keys, sign in, the three Accounts-tab cards, lend a bearer token, lend an email+password account, make a chat call, check a contribution, prove one end to end, and a symptom table. Linked from `README.md` and `INSTRUCTION.md`. Every step names the real endpoint, status code and header (`x-glm-key`, `x-glm-egress`), and records that `node doctor.mjs live` proves the `GLM_UPSTREAM_KEY` path only (it spawns a throwaway hub with no state file and an empty pool).

### Changed
- The Accounts tab's copy no longer uses "token" for two unrelated things. It opens with a table saying which of the three cards takes a captcha donation, a z.ai/chatglm.cn bearer token, or an email+password account, and what the hub does with each; the captcha card is headed as a donation, not a chat credential; the two upstream cards name their site and kind; the "Tokens/Sessions added" counters read as captcha values; and the stale "Pool allowance these unlock: 0 accounts" row is gone, since a contributed token or account now adds real chat capacity and there is no unlock policy to raise.
- The 8-tab dashboard is now the signed-in home for every role: `ROLE_HOME` in `server/hub.mjs` and `ROLES.HOME` in `public/roles.js` both send `user`, `partner`, `admin` and `superadmin` to `/dashboard.html`, and `/` follows the same map.
- `public/settings.js` says why a sign-in was refused when the hub answers `captcha: "required"`, pointing at `/login.html` rather than reporting a good key as a bad one.
- The Settings tab's upstream-token card reads `up-*` ids of its own: it and the Accounts form had both been declared with `uk-*`, so a page could only ever bind the first one.
- Active build persistence stays on `GLM_STATE_FILE` for people and unexpired minted params.
- The Settings tab's static "Captcha sources" table is now live wiring: it reads `/status.captcha.sources` and drives `POST /captcha/sources` (halt/resume and ↑/↓ per row, a mode + pin apply). No row is drawn for a source the hub does not list, and an idle row repeats the hub's reason instead of a generic "off".
- A mint job carries the source's scene end to end: `dispatchJob` sends `payload.{mint, source, scene}`, `minter.js` passes it to `GLM.mintCaptchaSerialized(scene)`, so a minted param belongs to the scene the hub will exchange it against. Prefix, region and SDK URL stay account-level.
- `GET /config`'s `captcha.scene` resolves through `activeCaptchaSource()`, so the widget a page builds is the scene the hub would actually verify.
- Chat telemetry reads one pass, not two: `replyOf()` (which saw only `choices[0].message.content`) is replaced by `replyMeta()`, which answers the conversation reply and the tool-call/usage counters from the same body, so the history and the counters cannot disagree about what an answer said.
- The Settings tab's egress card is no longer read-only: it lists every declared route with its state and health, and offers Reinstate on a removed one. The mode and the route list stay the hub's environment — nothing on the page changes those.
- Active build stays on the existing Node.js stack and zero-runtime-dependency constraint.

### Fixed
- `GET /upstream/accounts` no longer returns the contributed account's email. The route's own documentation promised "never the email"; the response contradicted it, and the secret-hygiene checks added with this entry caught it. The id is the handle for a row — the email has no use after the contribution is proved, so it is no longer published to anyone, owner or admin.
- The **501** on `POST /upstream/accounts` for a source with no declared login exchange read as a complaint about the caller's input: four fragments joined by middots (a format check, a duplicate check, `login: not attempted`), with the actual cause — this hub has no `GLM_*_LOGIN_URL` — buried in one bracket. It now says in one sentence that the hub cannot take that credential kind for this source yet, that the operator sets the variable, that the hub invents no exchange, and that the format checks passed and nothing was attempted or stored. The Accounts tab stops rendering the passing checks on a 501 (they only buried the reason), each account card states that an undeclared source answers 501 so a visitor does not hunt for a typo, `DEPLOYMENT_QUICKSTART.md` tells the operator a visitor's 501 is theirs to fix, and the `check-chat.mjs` assertion for this path pins the new wording.
- Three stale "dead is a 429 hold" notes (Accounts, Settings, Retry rules) now say what the code does: a `dead` row is a 10-minute hold after the upstream refused the token (401, 403 or 429).
- An **unverified** contributed upstream token could never become anything else. It was probed exactly once, at contribution time; if that probe got no clear answer (no upstream configured on the hub, a timeout, a 5xx) the row was labelled `unverified` forever — even after real chat calls answered through it. A successful chat call now promotes an `unverified` pool row to `ok`; the reply's `x-glm-key` still names what was spent (`pool-unverified`), and the promote is pinned by two assertions in `check-chat.mjs` (a 5xx probe stores `unverified`; a real 2xx call turns it `ok`). The three status notes on the tokens cards, `STEP-BY-STEP.md`, `README_REFERENCE.md` and `HANDOFF.md` say how a row becomes `ok` and why an `unverified` row is not a failure.
- A declared **login URL that answers 404/405** was reported as "the declared login did not answer these credentials with a token" — blaming the visitor for an operator setting. A 404 means the URL is not a login endpoint at all (a typo, a missing path, the bare origin), so nothing about the email and password was judged. `POST /upstream/accounts` now answers 400 with a headline naming `GLM_*_LOGIN_URL`, marks the body `operatorFix: true`, and says the credentials were not judged and nothing was stored; the Accounts tab drops its passing format checks on that flag, as it does on the 501; the account record's own note (on `/status.upstreamAccounts` after a live re-login fails the same way) says it in the same terms. Pinned by a `check-chat.mjs` assertion that stages a 404 login stub.
- No other behavior fixed in this entry; this entry records scope, not closed gaps.

### Deprecated
- No feature deprecated in this entry.

### Removed
- `public/admin.html`, `public/partner.html` and `public/user.html` with `public/admin.js` and `public/admin.css`, once their content was proved to live in the dashboard: the Accounts tab carries the donation form and this address's upstream keys, the Stats tab carries the `/status/self` proof, and the Settings tab carries the operator panel, the gap table and the Roles table. A stale bookmark to any of the three is a 302 to `/dashboard.html`, not a 404.
- The cross-role page redirect (`PAGE_ROLE`, `roleFitsPage`, `?wrongrole=`) — with one page there is no page another role could open. The retired-page redirect above replaces it.
- `roles.js`'s partner/user/admin page mounts, with the helpers only they used: the page now only sign in needs.

### Security
- Upstream boundary added to requirements and design.
- No new credential or secret handling invented; the active build keeps its existing role-key, session, and `GLM_STATE_FILE` model.

---

## Rules for this file

- Every doc update gets a commit.
- Commit message format: `docs(<file>): <what changed and why>`.
- Never update a doc without updating `CHANGELOG.md`.
- Do not claim a gap closed unless it is recorded in `docs/archive/HANDOFF.md` or the project's own evidence ledger.
