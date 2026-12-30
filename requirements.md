# Requirements — glm2api control plane

Active build target: Node.js project at `app/`.
Documented alternative target: Python 3.12 + FastAPI + uvicorn, per the handoff §4.

This file uses `must` / `must not` only. Options use `can`. Prohibitions use `must not` or `do not`. No `should`.

---

## 1. Functional requirements

### 1.1 Core target

REQ-01: The active build must keep the existing Node.js process at `server/hub.mjs` as the backend.
REQ-02: The active build must serve the existing `public/` directory as the published site.
REQ-03: The active build must limit runtime `npm` dependencies: Node's built-ins come first, and a new package needs a written reason (a named problem they cannot solve) in `design.md` and `CHANGELOG.md`. No package is held today.
REQ-04: The active build must keep `npm run check` as the verification gate and must not introduce a new runtime dependency to satisfy it.

### 1.2 Identity and sessions

REQ-05: A role that carries privilege — `partner`, `admin`, `superadmin` — must need its key to sign in.
REQ-06: The `user` role can be open on purpose, but only if the project still intends an open lending role; otherwise the open door must stay closed.
REQ-07: A session must be an HMAC-signed cookie, `HttpOnly`, with server-side age enforcement.
REQ-08: Revocation must kill the key, live sessions, and open sockets at once.
REQ-09: The people directory must be stored as names, salts, and hashes, never as supplied keys.
REQ-10: A key pinned in the environment must win over the state file and must not be revocable or rotatable through the API.

REQ-10a: A human-captcha loop must apply to all three roles — `admin`, `partner`, `user`.
REQ-10b: The captcha loop must appear at sign-in and on a re-authentication after a session is interrupted, through the same gate.
REQ-10c: The captcha loop must be switchable by the operator, and when off the sign-in body must stay unchanged.
REQ-10d: A captcha ticket must only be issued after the Aliyun exchange answered `valid`, must be single-use, must expire, and must be bound to the address that solved it.
REQ-10e: A hub that cannot reach Aliyun with the gate on must refuse sign-in honestly rather than issue a ticket.

### 1.3 Pool and minting

REQ-11: The pool must hold single-use captcha params, not upstream credentials, in memory by default.
REQ-12: With `GLM_STATE_FILE` set, the people directory and unexpired minted params must survive a restart.
REQ-13: Mint dispatch must pick the least-recently-asked idle partner and must stop at the pool target.
REQ-14: A graceful socket close must take the partner offline and free any held job at once.

### 1.4 Chat forwarding

REQ-15: `/v1/chat/completions` must resolve the model id and refuse with 501 when no upstream is configured.
REQ-16: When an upstream is configured, the source in the model id must pick the path, so `cn/...` keeps its own endpoint.
REQ-17: A chat call must spend one pool entry and must refund it on 401/403/429.
REQ-18: One caller must be limited to `GLM_CHAT_CONCURRENCY` in-flight requests per address and per identity.
REQ-19: A conversation must be attributable to the caller that minted it, and another caller must get 404 for it.
REQ-20: One turn at a time per conversation must be enforced; a second in-flight turn must get 409.

### 1.5 Model ids

REQ-21: A model id must parse as `<source>/<base>[-suffix]`.
REQ-22: The source must be one the hub speaks; an unknown base must start with `glm` unless pinned in `GLM_MODEL_EXTRA`.
REQ-23: The catalog must be a published list, not an allow-list; ids outside it must be served and labelled `known: false`.
REQ-24: Suffixes must rewrite the model id and set the declared feature flags in the request body.
REQ-24a: The default catalog bases must match what chat.z.ai actually serves: the active ids and `default_models` in the committed `/api/models` capture (`model-id.txt`) must appear in `/v1/models` (both sources) and `/config.models.bases`, and the default base list must not drift from that capture. - Met: `BASE_MODELS` is `glm-5.3`, `glm-5.4`, `glm-5.3-flash` (the capture's three active ids); `check-hub.mjs` parses `model-id.txt` and asserts every active id and the default are in the catalog and that `/config.models.bases` is the same set. A stale name still resolves by the `glm*` rule and is labelled `known: false`.

### 1.6 Donations

REQ-25: A token/session donation must keep only a fingerprint, a person, and a status, never the value.
REQ-26: A captcha-shaped donation must be verified against Aliyun on arrival.
REQ-27: One caller must be limited to `GLM_DONATE_CONCURRENCY` verifying exchanges at once; past that, 429 + retry-after, and nothing recorded.
REQ-28: A refused donation must never reach Aliyun and must never be recorded.

### 1.7 Captcha module

REQ-29: The captcha module must implement a source priority chain with a live/idle/halted state per source.
REQ-30: A source must be "live" only if it is not halted and has a valid configuration; "live" must not mean "not halted" alone.
REQ-31: The captcha module must distinguish token validity from "a token exists."
REQ-32: The captcha module must support both auto mode and manual mode, with the current mode visible.
REQ-33: The captcha module must not trust a param because a browser said so; only the Aliyun exchange decides valid/invalid.
REQ-33a: The sign-in captcha must reuse that same exchange and that same rule; no shortcut, demo mode, or "solved" flag may mint a sign-in ticket.

### 1.8 Egress module

REQ-34: The egress module must support multiple pools and round-robin routing with per-route cooldown. — Met: `GLM_EGRESS_ROUTES` accepts `host:port` (pool `default`) or `pool@host:port`; pools are tried in declared order with round-robin inside each, and a route whose handshake fails is skipped for `GLM_EGRESS_DEAD_MS` (`0` disables the window).
REQ-35: Health must be derived from error rate, not from reachability alone. — Met: every call through a route records an outcome (a response came back, or it did not); `/status.egress.candidates[].health` is `unproven` until `GLM_EGRESS_MIN_SAMPLES` outcomes, then `ok`/`failing` at `GLM_EGRESS_ERROR_RATE`. An upstream HTTP status is the upstream's answer, not the route's.
REQ-36: A candidate whose error rate exceeds the threshold must be removed from rotation. — Met: a `failing` route is removed outright (`state: removed`) and is not dialled again until `POST /egress/routes {action:"reinstate"}` or a restart.
REQ-37: Cooldown timers must be enforced unless explicitly disabled. — Met: the dead window is enforced by default and disabled by `GLM_EGRESS_DEAD_MS=0`; removal is independent of the timer and disabled by `GLM_EGRESS_ERROR_RATE=0`.
REQ-38: The egress status must have a single source of truth; the dashboard and the settings surface must not show different answers for the same pool. — Met: `egressView()` is the one function, read by both `GET /status` and the `POST /egress/routes` answer.

### 1.9 Dashboard

REQ-39: The dashboard must be reorganized into 8 tabs in 3 groups: daily-use, configuration, reference.
REQ-40: The dashboard must replace the existing `public/` pages.
REQ-41: Each tab must be a real destination; no navbar item may point to a page that does not exist.

### 1.10 Upstream boundary

REQ-42: The adapter must only use upstream access the operator is authorized to add to the pool.
REQ-43: The upstream boundary must be stated in requirements and design, not implied by the existing hub's current auth model.

### 1.11 Persistence

REQ-44: The active build must persist the people directory and unexpired minted params via `GLM_STATE_FILE`.
REQ-45: The active build must not introduce a `DATABASE_URL` adapter unless that is explicitly in scope.
REQ-46: The Python target can use `DATABASE_URL` primary with a `/data` SQLite fallback, as specified in the handoff §6.

### 1.12 Telemetry

REQ-47: A chat call must be attributed to the model id it resolved to, so per-model error counts exist and sum to the totals. — Met: `state.chat.byModel` buckets each admitted call by resolved model id; `check-chat.mjs` §4a asserts the sums against the flat counters.REQ-48: Tool calls must be counted from what the upstream actually returns, without claiming a bridge the hub does not have. — Met: `replyMeta()` counts `tool_calls` on either reply shape; the hub relays them verbatim and never executes a tool, and `/status.chat.note` says so.
REQ-49: A zero-token success must be counted and flagged, not reported as an ordinary success. — Met: a `200` with `usage.total_tokens: 0` and no tool call bumps `zeroToken` and logs `ZERO-TOKEN SUCCESS`; the flag is deliberately not applied to a tool-call turn.
REQ-50: Telemetry copy must be one source of truth, and a claim the code does not support must be corrected in favour of observed behaviour. — Met: `/status.chat.note` carries the definitions and the sum rule; `maintain.md` §1.4 now states plainly what telemetry does not measure.
REQ-51: The active build can persist its state document to a local SQLite file (`GLM_STATE_DB`) alongside `GLM_STATE_FILE`, without adding a runtime dependency. — Met: `node:sqlite` (built in) stores the same document `saveState()` already builds; both sinks are written on every save, `readStateDoc()` reads the newer one and never merges. `check-people.mjs` proves a hub recovers from the DB with the file deleted, that the two stores hold one document, and that a newer DB beats a stale file.
REQ-52: A second persistence store must not become a second source of truth. — Met: one `buildStateDoc()` feeds both sinks; a recovering hub rewrites the other store so the pair re-converges; nothing merges, because a merge would resurrect a person the other store revoked.
REQ-53: The account kind of the pool model (email+password, `DECISION-09`) must let the hub re-login a dead session through an operator-declared login exchange, without inventing any vendor's login contract. — Met: `GLM_<SRC>_ACCOUNT_EMAIL/PASSWORD` and `…_LOGIN_URL`/`…_REFRESH_URL`/`…_TOKEN_FIELD`/`…_SESSION_MODE` declare the exchanges. With a refresh URL declared and a token held, a refusal first POSTs `{}` to it with the held token as a bearer, `X-WebUI-CSRF: 1` and the URL's origin (no password re-sent); a 2xx carrying the named field flat or under `data` replaces the token and counts a `refresh`. A non-legacy session mode (`z.ai` defaults to `token_v2`) adds `?session_mode=<mode>` and `X-WebUI-CSRF: 1` to the login, and the declared URL's origin always rides along (live chat.z.ai rejects a CSRF-tagged call without `Origin`, 403 `CSRF_ORIGIN_REJECTED`). Only when no refresh is declared or the refresh refuses does the login run: `{email, password}` plus `captcha_verify_param` taken from the call's already-spent pool entry (or the oldest minted one when the login itself is the first need), reading the named field flat or under `data`. A refusal on the account kind heals inline once, cooldown-gated, and the same call can succeed on the fresh token; a failed login cools down and the call falls through to the next credential kind. `check-chat.mjs` §6b proves first-need fetch, the inline refresh, the fallback login with the call's own captcha entry (never two entries a call), the cooldown, the self-heal after it, and that no status view carries the password or a token. REQ-53a: the account kind is open to every signed-in role, like the token pool — a visitor may contribute an email+password account (`POST /upstream/accounts`, throwaway addresses included), proved by the source's declared login answering with a token, and may revoke their own rows. A contributor brings credentials, never a contract: a body `loginUrl` is ignored, and a source with no declared exchange answers `501` with the reason. Contributed accounts sit after the operator's own and before the env key, under the same two-attempt cap. — Met: `check-chat.mjs` §6c (contribution as a real login, contract refusal, dedupe `409`, ownership and revoke, the anonymous `401`s, the operator-login-dead fall-through).
REQ-54: An account credential must never be written down. — Met: the operator's email and password are env-only; a contributed account's are memory-only in `state.contributedAccounts`, which the state writer never reads — there is no code path that could serialise them. The fetched session token lives in memory only (`state.upstreamAccounts`, `state.contributedAccounts`), like the contributed bearer tokens. Neither state store, `/status`, `/status/self`, nor the logs ever carry them; the panel rows show state (`hasToken`, health, re-logins, refreshes), not values.
REQ-55: A refusal delivered as an HTTP 2xx must not be counted as an answer. chat.z.ai answers 200 with an SSE `chat:completion` error envelope (model not available, `FRONTEND_CAPTCHA_REQUIRED`, or its own `INTERNAL_ERROR` after some text); the hub must relay that body verbatim but count the call failed with no assistant turn kept, name the reason in a reply header, and must not treat it as proof that a pool key works (the contribute-time probe records `unverified`). Any error frame is a failure, partial text before it or not, and the chat page reads the same body (`delta_content`, `edit_content` + `edit_index`, `choices`) so the two sides agree. - Met: `replyMeta(text)` reads the body's own shape (one JSON document, else SSE frames, tolerant of leading whitespace); the chat forward sets `chatRow.status = 'upstream_error'`, bumps `chat.failed`, and sets `x-glm-upstream-error` (URL-encoded `detail [code]`) whenever `meta.error` is non-empty; `probeWithKey()` returns `unverified` with the reason; `public/chat.js` `replyFrom()`/`upstreamError()` read the same frames and the page shows the reason (or says the reply was cut by the error) instead of "unreadable body". `check-chat.mjs` asserts the failed count, the empty turn, the header, the verbatim body, a partial-text-then-`INTERNAL_ERROR` frame, a non-SSE error envelope, the non-promotion of a contributed key, and the page-side readers on the same body.
REQ-56: The account kind must revive from a signed-in browser's `__Secure-owui_refresh` cookie without a password or a captcha solve, because chat.z.ai's per-message captcha param is single-use and its sign-in captcha cannot be solved from a hub form (live probe 2026-12-26: the minimal refresh is `content-type` + `X-WebUI-CSRF: 1` + `Origin` + that cookie, answers a fresh bearer, needs no bearer, does not rotate the cookie; replaying one solved param twice → `FRONTEND_CAPTCHA_REQUIRED`). — Met: `GLM_<SRC>_REFRESH_COOKIE` seeds an account (`configured` with no email/password); `accountRefresh()` sends the cookie when held (else the held bearer) and `accountRelogin()` refreshes before any login when a cookie exists, on first need and on refusal; `hasRefreshCookie` is on `/status.upstreamAccounts` / `contributedAccounts` and `/status/self.myAccounts`, never the value; the cookie is memory-only (never in a state store, a chat call, a log, or a route echo); `POST /upstream/accounts/refresh-cookie` is admin-only (`401` anonymous, `403` non-admin, `400` malformed) and `browser-login.mjs` is the optional zero-dep human sign-in sidecar (Chrome DevTools over Node's built-in WebSocket; `--print` for the env line). `check-chat.mjs` §6b-ii, `check-people.mjs` and `browser-login.mjs --self-test` prove it. REQ-56a: the popup per-message param (`didk33e0`) is solved only by a person, never by the hub: the hub sends no popup solve of its own. A solved chat param may be handed in by the caller (`captchaParam`, `REQ-59`); without one the hub sends no chat-scene param of its own and says so. REQ-57: The refresh cookie must be usable from the dashboard by the role it was assigned to, with the role split enforced by the hub: the Settings tab carries an admin-only form (source select, masked paste field, one click that opens chat.z.ai/auth in a new tab, submit to `POST /upstream/accounts/refresh-cookie`), disabled for a non-admin session and answered `403` by the route if posted anyway; every signed-in role may contribute bearer tokens and accounts; captcha donations stay partner/admin. — Met: `public/dashboard.html` (`#rc-form`, `#rc-source`, `#rc-cookie`, `#rc-send`, `#rc-say`), `public/settings.js` `setRefreshCookie()` + `applyRoleGates()` (enabled only for `admin`/`superadmin`), `check-config.mjs` pins the ids and the gate, and `docs/guides/HOW-TO-CONTRIBUTE.md` gives plain-English and technical steps per role.
REQ-58: The chat forward and the login must carry the wire shape chat.z.ai's own client sends, because a missing field is what the upstream answers `verify_failed` for: `x-signature` is paired with a URL query carrying the same timestamp (`timestamp`, `requestId`, `user_id`, `user_agent`, `language`, `signature_timestamp`), and both calls send `origin`, `accept-language`, `accept` and a browser `user-agent` beside `x-region` (`x-region` on the login too). The site's browser-only device fields (`screen_*`, timezone, referrer…) must not be fabricated; the refresh cookie must stay off chat calls and logins. - Met: `signZai()` returns `{signature, timestamp, query}` from one timestamp, `signedPath()` appends the query in the chat forward and `probeWithKey()`, and `browserShapedHeaders()` adds the origin/language/agent to both plus `x-region` to the login. `check-chat.mjs` asserts the query's shape and its `signature_timestamp`, the headers on the forward, the probe's query and the login's `x-region`/`accept-language`/agent. Evidence: probe log §8.
REQ-59: A chat message may carry a captcha param a person just solved on chat.z.ai's chat popup (scene `didk33e0`), because the site gates every message with a single-use popup param the hub cannot mint honestly. The hub accepts an optional `captchaParam` (or `captchaVerifyParam`) on `POST /v1/chat/completions`, parses it with `captchaParamFrom()` (JSON wrapper `captchaVerifyParam`/`param`/`data`, or a bare base64-ish string ≥ 40 chars), attaches it verbatim as `captcha_verify_param`, spends no pool entry, does not count a spend (`chat.poolSpent`), and labels the reply `x-glm-pool: supplied`. A non-empty value that is not captcha-shaped is `400` before a slot is taken or anything is consumed. A supplied param is never handed to the account re-login (that needs the sign-in scene `36qgs6xb`), is never refunded on a 401/403/429 (nothing in the pool; it is single-use either way), and is lost on a transport `502`. It never appears in `/status` or the hub log. — Met: `server/hub.mjs` chat route (`suppliedParam`, `spent.supplied`, `x-glm-pool: supplied`, log line "caller-supplied captcha param (pool untouched)"); `public/chat.js` `solveCaptcha()` + `captchaParam` memory-only single-use field; `public/chat.html` and the dashboard Models tab carry `#cap-solve` / `#cap-host` / `#cap-state`; `check-chat.mjs` §9 proves the wrapped/bare/alias shapes, the verbatim `captcha_verify_param`, pool untouched, the 400, the 401 and 200-SSE-error labels, and that the value never appears in `/status` or the log.
REQ-60: The chat forward must ask chat.z.ai for a stream the way the site's own client does - `stream: true` on the upstream body regardless of the caller's `stream` - because a second live run after REQ-55 still showed the page's "the upstream cut the reply with an error ... [INTERNAL_ERROR]" banner: the hub had sent `stream: false`, the upstream answered a 200 SSE body that carried partial text and then its own `INTERNAL_ERROR` frame, and the hub counted it failed (`upstream error after partial text`). The site's client always sends `stream: true` (`ChatPage`: `params.stream_response ?? true`), and a reference chat.z.ai client sends it too; whether `stream: false` is what triggers the abort is unproven. The done-phase gate must read the body's own shape (`replyMeta().sawDone`, where one whole JSON document counts complete), not the caller's `stream` flag, so a plain JSON answer is still an answer. - Met: `server/hub.mjs` chat payload literal `stream: true`; the success gate `if (!meta.sawDone)`; `check-chat.mjs` §1 asserts `sent.body.stream === true` for a caller that sent no `stream`, §4 asserts a non-SSE JSON answer with no done-phase is counted ok with no error header.
REQ-61: A 200 whose body carries an upstream error frame must be retried once, on `glm-5.3-flash` when the requested base is not already flash, and the substitution must be labelled rather than passed off as the requested model. The retry uses the same credential, a fresh single-use pool entry (the first entry rode a call the upstream answered, so it stays spent), and a new request id; two upstream calls per request at most, shared with the credential-refusal retry. A second error relays the second body verbatim, counts failed once under the requested model's bucket and leaves the fallback label and the final `x-glm-upstream-error` in place; a retry that answers is kept and counted ok with no error header. A caller-supplied `captchaParam` has no fresh twin and is never retried, an empty pool has nothing fresh to send so the retry is skipped (the first error body is relayed, `x-glm-pool: empty`, no `x-glm-model-fallback`), a captcha refusal (`FRONTEND_CAPTCHA_REQUIRED` or any error code containing `CAPTCHA`) is not retried because the same call and pool would be refused again, and a stream cut with no error frame is not an "error frame". - Met: `server/hub.mjs` chat route (`attempt < 2` loop, `retriedError`, `refusedCaptcha` + `state.tokens.length > 0`, `consumeToken()` on retry, `payload.model = 'glm-5.3-flash'`, `payload.id = randomUuid()`, `x-glm-model-fallback`); `public/chat.js` names the fallback and the failed retry in its reply note, and says a supplied param was not retried; `check-chat.mjs` 4 (`error`, `captcha`, `fallback-ok`, `flaky` stub modes), 5 (empty pool), 9 (supplied param not retried).

REQ-62: The chat forward body and conversation setup must follow the live chat.z.ai 1.2.126 v2 client: the hub's old body (top-level sampling, `web_search: true`, no thread ids, no registered chat) was the cause of the 200 `INTERNAL_ERROR` frame after partial text (probe log 13, live-confirmed 2026-12-30). The body carries `params` (catalog defaults `max_tokens: 128000, temperature: 1, top_p: 0.95`, caller sampling values overlaid there), `extra: {}`, `variables: {}`, `session_id` (one random uuid per process), `current_user_message_id` (the new user turn's uuid) and `current_user_message_parent_id` (the previous completed answer's request id, `null` on a first turn), `background_tasks: {title_generation: true, tags_generation: true}` only on a first turn, `features.web_search: false` always with `auto_web_search` carrying the search intent, `vlm_tools_enable`/`vlm_web_search_enable`/`vlm_website_mode: false`, no `stream_options`/`model_item`, and `mcp_servers: ["advanced-search"]` only when search is on. A new z.ai conversation is registered with `POST /api/v1/chats/new` (`{chat:{id,title,models}}`, same credential and egress route) and the server-issued uuid becomes the completion's `chat_id` and is reused on continuations; a refused or unreachable registration logs and falls back to the hub's own `chat-…` id without failing the call, and `cn/` is untouched. `FE_VERSION` default is the live `prod-fe-1.2.126`. The post-generation error interpretation (that an error frame after content is a persistence error the site ignores) stays unproven and the error gate is unchanged. - Met: `server/hub.mjs` (`ZAI_CHAT_PARAMS`, `ZAI_SESSION_ID`, `registerZaiChat`, payload literal, `chatRow.assistantId`/`upstreamChatId`); `check-chat.mjs` 1 (body shape, registration, server id as `chat_id`, `params` overlay), 4c (continuation reuses the upstream id, no second registration, parent id), 4d (registration refused/unreachable falls back to the hub id); `check-config.mjs` `CAPTURED.feVersion`.

REQ-63: A caller that did not ask for a stream must receive one JSON `chat.completion` document from `POST /v1/chat/completions`, not the upstream's SSE frames: chat.z.ai answers only `text/event-stream` (REQ-60), so a non-stream caller (TauriTavern / SillyTavern's Custom OpenAI: `parse` of the 200 body) was handed SSE text and failed before reading anything ("model.upstream_invalid_response: Custom OpenAI returned status 200 non-JSON body (generate): expected value at line 1 column 1"). Upstream is still always asked to stream (`stream: true`), the caller's `stream` flag never changes the forward; when the upstream 200 body is `text/event-stream` with no error frame and the caller did not send `stream: true`, the hub folds what `replyMeta()` read out of the frames into `{id: "chatcmpl-<uuid>", object: "chat.completion", created, model, choices: [{index: 0, message: {role: "assistant", content, tool_calls?}, finish_reason: "tool_calls"|"stop"}]}` and sends `content-type: application/json`. Tool-call deltas are merged by their `index` and the delta-only `index` key is dropped; `finish_reason` is `tool_calls` when any call was carried, else `stop`. No `usage` is invented. A body that is already one JSON document passes through verbatim (tool_calls and usage included, no envelope), an error body or an error status (including a 200 error frame) is relayed verbatim as before, a caller that sent `stream: true` still gets the SSE frames verbatim, and frames that yielded no content and no tool call are relayed as-is rather than answered with an empty message. - Met: `server/hub.mjs` `nonStreamBody()` and the reply block in the chat route (`fold`); `check-chat.mjs` 4 ("a non-stream caller gets a JSON chat.completion folded from the SSE answer", "upstream is still asked to stream for a non-stream caller", "a caller that asked for stream:true still gets the SSE frames verbatim", "a whole JSON answer (tool_calls included) reaches a non-stream caller untouched", "a streamed tool call is folded into one chat.completion with finish_reason tool_calls").

---

## 2. Non-functional requirements

NFR-01: The active build must run on Node 18+ for the hub; the checks prefer Node 22. `GLM_STATE_DB` can require Node 22.5+ (`node:sqlite`), so a hub that sets it on an older Node refuses at startup with a reason and exits rather than running without the store it was told to use. Leaving `GLM_STATE_DB` unset keeps the Node 18+ floor.
NFR-02: The active build must stay deployable on Hugging Face Spaces with the Docker SDK on port 7860.
NFR-03: The active build must keep one process, one replica, one volume when `GLM_STATE_FILE` is used.
NFR-04: The active build must serve TLS in front when anyone signs in from another machine.
NFR-05: The Python target must run on Python 3.12 with FastAPI and uvicorn on port 7860.
NFR-06: The Python target must bind `0.0.0.0` and can run as a non-root user such as UID 1000 in a container.
NFR-07: Neither target may invent fake numbers, fake testimonials, fake security claims, or fake upstream answers.

---

## 3. Out of scope

OOS-01: A public, unauthenticated minter is out of scope unless the operator explicitly retains it behind admin auth.
OOS-02: A second replica, load balancer, serverless, or overlapping rolling deploy is out of scope for the active build.
OOS-03: A `DATABASE_URL` adapter — a server-URL database — is out of scope for the active build. A local SQLite file via `GLM_STATE_DB` is in scope, because `node:sqlite` ships with the runtime and needs no dependency; the server-URL story stays the Python target's (`REQ-46`).
OOS-04: A full upstream impersonation of the consumer web product is out of scope.
OOS-05: A UI polish pass that does not change the 8-tab structure is out of scope unless separately requested.

---

## 4. Open requirements

OPEN-01: Settled: the captcha module and the egress module are both folded into `server/hub.mjs` (the captcha registry, `egressView()` and `POST /egress/routes` live there), and the 8-tab dashboard is `public/dashboard.html` with one script per tab. Recorded here rather than deleted, so the decision is not quietly reopened.
OPEN-02: Settled: the upstream pool model carries both kinds — console session tokens and email+password accounts — with the captcha re-login loop for the account kind. Which sources are default vs overridable stays the operator's declaration, not a decision this file needs. Recorded here rather than deleted; DECISION-09 is the statement.
OPEN-03: Settled: the 8-tab dashboard reuses the hub's static serving and its `<!--nav-->` slot, filled server-side by `withNav`. Recorded here rather than deleted, so the decision is not quietly reopened.
OPEN-04: Settled with `OPEN-02`: the pool does include captcha re-login and minted-token pooling, because the account kind cannot survive an expired session without it. The contributed-bearer-token pool the hub already has stays as the token kind's storage. Not built yet — stated so the next build starts from a decision, not a gap.
OPEN-05: Settled: the Python target's file tree is written in `design.md` §4.2, with `DATABASE_URL` primary and a `/data` SQLite fallback as the specified Python story. The adapter is named for that target only; the active build's `GLM_STATE_DB` is its own, narrower story (`DECISION-08`).
