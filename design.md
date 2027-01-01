# Design — glm2api control plane

Active build target: Node.js project at `app/`.
Documented alternative target: Python 3.12 + FastAPI + uvicorn, per the handoff §4.

---

## 1. Architecture overview

The system is a single-tenant control plane. One process serves the dashboard, the role gates, the WebSocket mint socket, and the OpenAI-compatible chat surface. The process keeps sessions, partner sockets, jobs, chat history, and contributed upstream tokens in memory. With `GLM_STATE_FILE`, the people directory and unexpired minted captcha params also survive a restart.

The active build keeps this shape from the existing repo:
- one Node process, runtime dependencies limited to what Node's built-ins cannot do (none today)
- `server/hub.mjs` as the HTTP + WebSocket server
- `server/ws.mjs` as the hand-written WebSocket implementation
- `server/socks5.mjs` as the hand-written SOCKS5 client
- `public/` as the published site
- `GLM_STATE_FILE` as the disk persistence path for people and unexpired minted params

The handoff adds module intent that the active build must carry as new behavior or as a stated next step:
- a captcha module with source architecture, lifecycle, and a priority chain
- an egress module with multiple pools, cooldown, and health derived from error rate
- an 8-tab dashboard replacing the existing `public/` pages
- telemetry integrity fixes: per-model error attribution, tool-call counters, zero-token flagging, and health-from-error-rate
- an upstream pool model layered on top of the existing hub

The Python target is a separate planned build with the same module intent, expressed in FastAPI, uvicorn, and a different file tree.

---

## 2. Component list

### 2.1 Hub

Name: `server/hub.mjs`
Purpose: one process that serves the site, authenticates roles, dispatches mint jobs, keeps the pool, verifies donations, and forwards chat.
Inputs: HTTP requests, WebSocket upgrades, environment variables, `GLM_STATE_FILE`.
Outputs: HTTP responses, WebSocket messages, signed session cookies, `/status` JSON, `/config` JSON. The model catalog (`BASE_MODELS` in `server/hub.mjs`, expanded as `<source>/<base>[-suffix]`) is the three bases in the live chat.z.ai `/api/models` capture `model-id.txt` (`glm-5.3`, `glm-5.4`, `glm-5.3-flash`, 24 ids with two sources and three suffixes); `check-hub.mjs` checks the catalog against that capture (`REQ-24a`), and `/status.models` publishes the same catalog ids the dashboard summarises.
Dependencies: `server/ws.mjs`, `server/socks5.mjs`, `public/`, environment.
State: partners, tokens, donated, people, sessions, jobs, upstream keys, counters.

### 2.2 WebSocket server

Name: `server/ws.mjs`
Purpose: hand-written RFC 6455 WebSocket server so the project needs no WebSocket package.
Inputs: upgrade requests, frames.
Outputs: accepted sockets, text frames, ping/pong, close.
Dependencies: none beyond Node.
State: one socket object per connected minter tab.

### 2.3 SOCKS5 client

Name: `server/socks5.mjs`
Purpose: hand-written SOCKS5 client for routing chat forwards and upstream-key probes.
Inputs: `GLM_EGRESS_ROUTES`, one route per call.
Outputs: tunneled outbound calls or direct fallback, labelled on the reply.
Dependencies: none beyond Node.
State: per-route dead timer.

### 2.4 Dashboard

Name: `public/`
Purpose: the partner and operator surface, reorganized into 8 tabs in 3 groups.
Inputs: hub routes, `/config`, `/status`, `/status/self`, `/v1/models`, `/v1/chat/completions`.
Outputs: pages, role-specific navigation, forms, panels.
Dependencies: hub, `glm-client.js` for the minter flow and the visible sign-in/contribution widgets, `roles.js` for shared login/helpers.
State: browser-local only; the hub holds the real state.

### 2.5 Captcha module

Name: `server/hub.mjs` — `CAPTCHA_SOURCES` (the declared list), `state.captchaRegistry` (mode, pin, order, halted), `captchaChain` / `activeCaptchaSource` / `sourceProblem` / `sourceLive`, `verifyCaptchaParam`, and `POST /captcha/sources`. Folded into the hub rather than a separate file, matching how every other module in this build is settled (`OPEN-01` closed for this module).
Purpose: source architecture, lifecycle, priority chain, auto/manual mode, and the validity-vs-existence distinction (`REQ-29`…`REQ-33`).
Inputs: Aliyun widget config, source states, donation values, verification exchange.
Outputs: minted params into the pool, verified/invalid/unverified statuses, per-source status and counters.
Dependencies: hub pool, Aliyun verify endpoint, browser widget in the active flow.
State: per-source state (`live`/`idle` + `why`), per-source counters (`mints`, `checked`, `valid`, `invalid`, `unverified`), the priority order, the mode, the pin, and the halted set.

#### 2.5.1 Source model

A source is one Aliyun widget **scene** on the shared account: the verify URL, appkey and prefix belong to the account, the scene belongs to the source. The list is declared (`CAPTCHA_SOURCES`), never discovered — a hub cannot probe what an upstream challenges you with without impersonating a consumer — and it cannot be deleted, only halted, so a chain can never silently become "no source".

`aliyun-cn` takes its scene from `GLM_CAPTCHA_SCENE`. `aliyun-zai` takes its scene from `GLM_CAPTCHA_ZAI_SCENE`, which is empty by default: the recorded client mints a guest token with no captcha step in its code path, and absence in what was read is not proof there is none. Empty means **idle** with a reason, not usable.

- `live` = not halted **and** has a valid configuration (`REQ-30`). "Not halted" is not enough.
- `idle` = listed, out of the chain, and carrying the reason it is out (halted by the operator / no scene configured).
- The chain is the live sources in the operator's order. `auto` answers from the head; `manual` answers from the pin. Pinning an idle source is **409**, not accepted-and-ignored — a panel must not claim a pin that is not in force.
- An exchange records the source that answered it. Only a passing Aliyun verdict makes a param `valid` (`REQ-33`) — `VerifyIntelligentCaptcha` `VerifyResult: true` with `VerifyCode: T001` when the RAM keys (`GLM_CAPTCHA_ACCESS_KEY`/`GLM_CAPTCHA_SECRET_KEY`) are set, `code 100` on the unsigned fallback; a mint is recorded and enters the pool as unproven, never as valid (`REQ-31`).
- Registry state is deliberately memory-only: a restart returns to the declared order and nothing halted.

The mint chain carries the scene end to end: `dispatchJob` sends `payload.{mint, source, scene}` → `minter.js handleJob` → `GLM.mintCaptchaSerialized(scene)`. Prefix, region and SDK URL stay the account's.

Per-tab mint spacing: `pickPartner()` skips any tab asked less than `GLM_MINT_MIN_INTERVAL_MS` (default 10 s) ago, so one tab cannot burst widget solves from one address until Aliyun's own risk control refuses them (seen live at ~80 on one IP); other tabs - other exit addresses - are still asked at once. With every tab inside its gap, `dispatchJob()` returns false and the pump/sweep tries again on the next tick. `0` disables the gap; `/status.minter.minIntervalMs` publishes the value. Nothing about the mint's exit address changes: the widget runs in the donor's browser, so its IP is the browser's, not the hub's, and `GLM_EGRESS_ROUTES` (chat forward / key probe / `chats/new` only) never touches it.

#### 2.5.2 Sign-in captcha gate

Purpose: put a human in front of every role's sign-in, and in front of a re-auth after a session is interrupted, without giving the hub a second credential model.

Shape in the active build:
- `GLM_LOGIN_CAPTCHA=1` turns it on for `admin`, `partner`, and `user` alike. Off by default, so a checkout, a check suite, and an air-gapped deploy keep the current key-only sign-in.
- `POST /captcha/login/verify` (public; the sign-in page has no session) takes `{param}` from the solved widget and runs the same `verifyCaptchaParam` exchange the donation path uses. A pass mints a ticket and an invalid verdict is **422**; anything Aliyun did not judge (unreachable, an API error, T002/T005) is **503** with no ticket. No route of this shape ever mints a ticket from a claim (`REQ-33a`). One exchange per address at a time, **429** + `retry-after` beyond that — the route is public, so it is capped for the same reason donations are.
- A ticket is single-use, lives 3 minutes, and is bound to `addrOf(req)`. Loopback is treated as one address so a browser and hub on the same machine can sign in.
- `POST /session` checks the gate once, before the key is read, so no role and no open door bypasses it. Missing, spent, expired, or foreign-address ticket → **401** with `captcha: "required"`, which is the signal the page uses to open the widget.
- `GET /config` publishes `captcha.loginRequired` and resolves `captcha.scene` through `activeCaptchaSource()`, so the page builds the widget for the scene the hub would actually exchange.

Re-auth after an interruption takes the same path: a bounced page redirects to `/login.html?next=…`, the key-only POST comes back 401 `captcha: required`, the page solves the widget, and the same POST is replayed once with `captchaTicket`.

Honest ceiling: the ticket proves a solve to this process only, and a deploy that cannot reach Aliyun cannot sign anyone in while the gate is on. That is the operator's trade for switching it on, and the hub says so rather than guessing a `valid`.

### 2.6 Egress module

Name: `server/hub.mjs` — the `EGRESS_*` constants, `pickEgress()` (pool-by-pool round-robin), `noteEgressOutcome()` / `routeHealth()` / `recheckEgressRemoval()` (error-rate health), `egressView()` (the single published shape), `POST /egress/routes`. Folded into the hub like the captcha module (`OPEN-01` closed).
Purpose: multiple pools, round-robin routing, cooldown, and health derived from error rate (`REQ-34`…`REQ-38`).
Inputs: `GLM_EGRESS_ROUTES` (`host:port` or `pool@host:port`), the outcome of every call through a route.
Outputs: the chosen route or a labelled direct fallback, `x-glm-egress`, `/status.egress` with `candidates[]`.
Dependencies: hub chat forward path, `server/socks5.mjs` for routed calls.
State: per-route outcome window (`recent`, 20 entries), `deadUntil`, `removedAt` — all memory-only; a restart returns every route to live and unproven.

Shape in the active build:
- Pools: entries group into named pools; pools are tried in declared order, round-robin inside each. One unnamed list behaves exactly as the pre-module rotation did.
- Two different punishments. A failed handshake is a `dead` window (`GLM_EGRESS_DEAD_MS`, retried after, `0` disables). A route whose recent outcomes fail at `GLM_EGRESS_ERROR_RATE` of `GLM_EGRESS_MIN_SAMPLES`+ is `removed` — out of rotation until an operator reinstates it or the process restarts, never on a timer, because a route the tunnel opens but that delivers nothing would otherwise sit in rotation forever, merely "reachable".
- What an outcome is: a response came back through the route (`ok`), or it did not (`fail` — tunnel refused, request timed out, socket died). An upstream HTTP status is the upstream's answer, not the route's health; switching exits does not fix a 400.
- One source of truth: `egressView()` is read by `GET /status` and echoed by `POST /egress/routes` (`REQ-38`), so the dashboard and the admin surface cannot disagree. Per-call truth stays on `x-glm-egress`.
- What stays direct, on purpose: `POST /captcha/verify` and the donation exchange — the captcha widget breaks behind a proxy.

### 2.7a Upstream account pool

Name: `UPSTREAM_ACCOUNTS` (env-declared), `state.upstreamAccounts`, `accountRefresh()`, `accountRelogin()`, `markAccountRefused()` in `server/hub.mjs`.
Purpose: the email+password kind of the pool model (`DECISION-09`, `REQ-53`) — a source whose session token can be replaced through a login exchange when the upstream refuses the held one.
Inputs: the operator's declaration per source — `GLM_<SRC>_ACCOUNT_EMAIL`, `…_ACCOUNT_PASSWORD`, `…_REFRESH_COOKIE`, `…_LOGIN_URL`, `…_REFRESH_URL`, `…_TOKEN_FIELD` — plus the upstream's 401/403 refusals.
Outputs: one credential in the chat credential chain (`x-glm-key: account`), `/status.upstreamAccounts` (state only), re-login and refresh counts and cooldowns.
Dependencies: the chat forward path's credential loop; `browser-login.mjs` (the optional zero-dep human sign-in sidecar); no new runtime dependency.
State: the live session token and the refresh cookie, in memory only. The email, password and cookie are env-only (or handed over the admin route) and are never written to the state file, the DB, `/status`, a route echo or a log line.

Shape in the active build:
- The exchanges are declared, not known. The hub POSTs `{email, password}` (plus `captcha_verify_param` when a pool entry is sent) to the login URL the operator set and reads the token from the named response field, flat or under `data`. With a refresh URL set and either a refresh cookie or a held token, a refusal first POSTs `{}` to it with the refresh cookie when one is held (otherwise the held token as a bearer), `X-WebUI-CSRF: 1` and the URL's origin (the chat.z.ai client's refresh call), so a dead access token is renewed without re-sending the password; only when that refresh refuses does the login run. A declared session mode (`GLM_<SRC>_SESSION_MODE`; `token_v2` default for `z.ai`, `legacy` for `cn`) adds `?session_mode=<mode>` and `X-WebUI-CSRF: 1` to the login when it is not `legacy`; the URL's origin always rides along because live chat.z.ai answers 403 `CSRF_ORIGIN_REJECTED` otherwise. Beside those, the login carries what the live sign-in capture (2026-12-26) shows the site's own client sending: `x-region` (the source's region, `overseas` for `z.ai`), `accept-language`, `accept` and a browser `user-agent` (`browserShapedHeaders()`), because a node fetch sends none of them. No vendor's login contract is hardcoded here, and inventing one would break the upstream boundary (`DECISION-06`); unset, the account holds nothing and `/status` says exactly that.
- The refresh cookie is the durable session, because the password path cannot be (`REQ-56`). chat.z.ai's sign-in draws a captcha only a person can solve, and one solved popup param (`didk33e0`) is good for exactly one chat message: replaying it → `FRONTEND_CAPTCHA_REQUIRED`, even with a fresh message id or no cookie change (probe log 2026-12-26). The signed-in browser's `__Secure-owui_refresh` cookie (~30 days, HttpOnly, Secure) mints a fresh bearer on its own: `POST {}` to `/api/v1/auths/refresh` with content-type, `X-WebUI-CSRF: 1`, Origin and that cookie is the whole call — no bearer, no password, no captcha — and the cookie is not rotated. `GLM_<SRC>_REFRESH_COOKIE` (or the admin-only `POST /upstream/accounts/refresh-cookie`) seeds it; `browser-login.mjs` is the optional zero-dep sidecar that opens the operator's own Chrome for a human sign-in, reads the cookie over Chrome's DevTools protocol via Node's built-in `WebSocket`, and hands it to the hub's memory (`--print` prints the `.env` line instead). The cookie is memory only, never echoed, and `/status` shows only `hasRefreshCookie`. The per-message popup param is never minted or faked by the hub; a person solves it on the chat page and the hub attaches the solved value (`REQ-59`, §2.7b).
- Tokens are fetched on first need, never at startup. A login sends credentials somewhere, so nothing may attempt one before the operator's deployment actually needs it — the first call that has no held token is that need.
- One call, at most one login. The cooldown starts only from a FAILED login (success resets it), so the inline heal — refused upstream, refresh or re-login, retry the same call on the fresh token — is one round trip, while a dead login endpoint cannot be hammered by callers in a loop. A successful refresh resets the cooldown and leaves `relogins` unchanged.
- One captcha entry per call. The call's already-spent pool entry is the `captcha_verify_param` an inline fallback login presents, so the login never consumes a second entry; an entry the login takes itself on first need is refunded when the login fails to reach the endpoint. A call whose refresh needs no captcha, or whose login never obtained a token, gets its own entry back unspent. A contribution from the Accounts-tab form is the exception on purpose: its login presents the param the person just solved there, so it spends no pool entry at all.
- Refusal marks, the same way pool tokens mark. 401/403 on the account kind try the refresh then the login inline; a fresh token is spliced in as the next attempt under the two-attempt cap the pool tokens already live under.
- The exchange calls are direct. Like `/captcha/verify` and donations, they never ride a SOCKS5 egress route — routing chat traffic is what routes are for, not routing a login through another country silently.
- Two sources of accounts, one kind. The operator's own account is env-declared (`UPSTREAM_ACCOUNTS`); visitors may additionally add accounts of their own (`state.contributedAccounts`, keyed by a hash of email+password, many per source), because the pool's model is credentials freely given and a throwaway address is as good as a bearer token. Both live in one credential chain: operator account first, then contributed rows, then `GLM_UPSTREAM_KEY`.
- A visitor brings credentials, never a contract. `POST /upstream/accounts` takes email and password (plus an optional `captchaParam` solved on the visible widget, which becomes the login's `captcha_verify_param` instead of a minted pool entry; a non-empty value that is not captcha-shaped is `400` before any login call) and nothing else that matters - a `loginUrl` in the body is ignored. The Accounts-tab form draws the widget inline (`GLM.mintCaptchaIn(#ua-captcha, scene, mode)`, z.ai's sign-in embed scene `36qgs6xb` with `mode: 'embed'` for `z.ai`, pinned over `GLM_MINT_SCENE`; `didk33e0` is the chat-completion popup scene, not sign-in) and sends the credentials only after it verifies; the SDK answers once per page load, so a second contribution asks for a reload. The proof is the source's declared login, called for real; a login that answers no token stores nothing, and a source with no declared exchange is `501` with the reason. Otherwise the endpoint would be a credential relay rather than a pool (`OOS-04`).
- Contributed passwords are memory-only by construction, not by discipline. They live in `state.contributedAccounts`, which `buildStateDoc()` never reads, so there is no code path that could write one to a state store. `/status` and `/status/self` publish rows without the email or password.
- Breadth is fallback, not depth. The whole chain stays capped at two attempts per call, so extra rows widen what a refusal can fall through to; they never multiply retries.
- The refresh cookie has a dashboard entry point (`REQ-57`). The Settings tab's "Email+password accounts" card carries `#rc-form` (source select, password-typed paste field, a link that opens `https://chat.z.ai/auth`, and submit to `POST /upstream/accounts/refresh-cookie`). `applyRoleGates()` enables it only for `admin`/`superadmin`; the route still answers `401`/`403` on its own, because a hidden button is not a gate. The value is cleared from the field before the POST is sent and never echoed; on success the panel calls `refresh()` so the `Cookie held` column flips. The form sets the cookie on `state.upstreamAccounts` (the declared account) only — contributed accounts keep login-only renewal.

### 2.7 Telemetry

Name: `server/hub.mjs` — `state.chat` (flat totals) plus `state.chat.byModel` buckets, `modelBucket()`, `replyMeta()`, and the `/status.chat` view.
Purpose: per-model error attribution, tool-call counters, zero-token flagging (`REQ-47`…`REQ-50`).
Inputs: every admitted chat call (its resolved model id) and every upstream answer body.
Outputs: `/status.chat` — the flat counters, `byModel[]` (one row per model id), `toolCalls`, `zeroToken`, and a `note` stating what each means and what must sum to what.
Dependencies: the chat forward path; no new module, no new dependency.
State: counters since process start, memory-only — a restart zeros them, which is why `/status.chat` is a since-start view and not a billing record.

Shape in the active build:
- Two levels, one invariant. `state.chat.requests/ok/failed/throttled` stay flat for every existing reader, and each call also bumps the bucket for the model id it resolved to. The buckets' sums equal the flat counters; `check-chat.mjs` §4a asserts it, so a counter that drifts is a failing run rather than a plausible panel.
- What each counter means. `requests` counts admitted calls (a `429` is `throttled`, never a request). `failed` includes an upstream non-2xx *and* a transport error, because both are "the call did not answer". `poolSpent` stays flat-only — the spend is a pool fact, not a model fact.
- `toolCalls` is a relay count, not a bridge. The hub does not execute tools and has no tool-calling bridge; it re-encodes an upstream SSE answer into OpenAI `chat.completion.chunk` frames for a caller that asked for a stream (or one JSON document when the body is already JSON), and a non-stream caller gets the same answer folded into one JSON `chat.completion` (REQ-63). What is counted is the `tool_calls` the upstream *answered with*, which is what makes "the caller got work to do" observable without the hub pretending to run it.
- A 200 is not automatically `ok`. `replyMeta(text)` reads the body's own shape: one JSON document first, otherwise SSE frames matched with optional leading whitespace (`/^\s*data:/`), with `[DONE]` or `phase: "done"` as the done marker. It reads `error` from the OpenAI envelope and from chat.z.ai's SSE `chat:completion` envelope (`data.error`, `data.data.error`, `data.data.data.error`). A 200 whose frames carry **any** error is counted failed (no `ok++`, no assistant turn kept) - even when text streamed before the error frame (`INTERNAL_ERROR`, "Oops, something went wrong"), because a reply the upstream cut with an error is not an answer. The body is relayed verbatim (to a `stream: true` caller; a non-stream caller gets the folded JSON `chat.completion` of REQ-63) and the URL-encoded reason rides `x-glm-upstream-error` whenever `meta.error` is set; a pool key is not promoted to `ok` by it, and the contribute-time probe records such an answer `unverified` with the upstream's reason in its note. A `401/403/429` refund is labelled `x-glm-pool: refunded`, not `spent`.
- Retry on a 200 error frame. An error frame (`meta.error`) on the first attempt, with a pool entry (not a caller-supplied param), is retried once anywhere inside the same two-call budget as the credential-refusal retry: same credential, `consumeToken()` for a fresh entry (plus `state.chat.poolSpent++`; the first entry was sent, so it is not refunded), `payload.id = randomUuid()`, and `payload.model = 'glm-5.3-flash'` unless the base already is flash. The substitution rides `x-glm-model-fallback: glm-5.3-flash`; the page names it in its reply note, and a retry that errors again shows the fallback tried next to the final `x-glm-upstream-error`. `x-glm-upstream-error` is set from the final `meta` only, so a successful retry clears it. `x-glm-pool` is `spent` when either attempt spent a pool entry, even if the final HTTP status is a refundable one. Counters stay per requested model: `requests` 1, one final `ok` or `failed`, so the sum rule holds. A stream cut with no error frame is not retried; a supplied param is not retried, nor is a captcha refusal (`meta.errorCode` containing `CAPTCHA`, e.g. `FRONTEND_CAPTCHA_REQUIRED` - refused again on the same pool) or an error frame when the pool holds nothing fresh to send (`state.tokens.length === 0`: the first body is relayed, `x-glm-pool: empty`, no `x-glm-model-fallback`). The page says a supplied param was not retried (`check-chat.mjs` 4, 5, 9).
- Page parity. `public/chat.js` `replyFrom()` reads the same shapes as `replyMeta()` (one JSON document or SSE frames: `choices[0].message` / `choices[0].delta.content`, `data.delta_content`, `data.edit_content` + `edit_index` in UTF-16 code units, a `choices` content-part array), and `upstreamError()` scans the same frames. A 200 with an error frame shows the error (and says the reply was cut by it when partial text was present); with no reply and no error it says the hub found none either. Reading only `choices[0].message.content` made the page report "upstream error" for every z.ai SSE body the hub had kept.
- Non-stream callers get JSON (`REQ-63`). The forward is always `stream: true` upstream, but the caller's own `stream` flag decides the response shape: a caller that did not send `stream: true` (TauriTavern/SillyTavern "Custom OpenAI" parses the 200 body as JSON) gets one `chat.completion` document folded by `nonStreamBody()` from what `replyMeta()` read - `{id: "chatcmpl-<uuid>", object: "chat.completion", created, model, choices: [{index: 0, message: {role: "assistant", content, tool_calls?}, finish_reason}]}` with `content-type: application/json`. Streamed tool-call deltas are merged by `index` (id/name from the first frame, `arguments` concatenated) and the delta marker `index` is dropped. No `usage` is invented: a document or a stream carries the stream's own positive totals (`data.usage`) and nothing else, a whole JSON body passes through verbatim, an error body/status is relayed verbatim (the SSE error frame is still relayed as SSE with `x-glm-upstream-error`), a caller that sent `stream: true` gets OpenAI `chat.completion.chunk` frames from `openAIStream()` (thinking frames as `reasoning_content`, answer frames as `content`, tool calls by `index`, usage only when the stream reported a positive total), never the upstream's own `delta_content` frames, and frames that read as no content and no tool call are relayed as-is. The hub still buffers the whole upstream body, so even `stream: true` arrives in one piece (`CONNECT-9ROUTER.md`).
- Wire shape. The site's own client pairs `x-signature` with a query on the URL — `?timestamp=<ts>&requestId=<id>&user_id=<id>&user_agent=<ua>&language=en-US&signature_timestamp=<ts>` — where `<ts>` is the timestamp the signature covers; a browser-captured param replayed without the query was refused `verify_failed` (probe log §6, §8). `signZai()` returns `{signature, timestamp, query}` from one timestamp and `signedPath()` appends the query, so the signature and the query cannot drift; both the chat forward and `probeWithKey()` use it. Beside the signature the forward and the login send what the site's fetch sends and a node fetch does not: `origin` (the upstream's), `accept-language: en-US`, `accept: */*` and a Chrome `user-agent` (`browserShapedHeaders()`). The site's browser-only device fields (`screen_*`, timezone, referrer…) are not fabricated. The bearer still travels alone: no cookie jar, and the refresh cookie never rides a chat call or a login. The forward always sends `stream: true` on the upstream body, as the site's client does (`stream_response ?? true`); chat.z.ai answers a 200 SSE body even for `stream: false`, and a second live run with `stream: false` showed partial text cut by the upstream's own `INTERNAL_ERROR` frame (probe log §11). The done-phase gate (`!meta.sawDone`) reads the body's shape, not the caller's flag: a whole JSON document counts complete. The forward body follows the live 1.2.126 v2 client (read 2026-12-30, probe log 13): `features.web_search` is pinned `false` and the search intent rides `auto_web_search` (plus `mcp_servers: ["advanced-search"]`), the `vlm_*` flags are `false`, sampling values sit under `params` (the catalog's defaults `max_tokens: 128000, temperature: 1, top_p: 0.95` unless the caller overrides), `extra` and `variables` are `{}`, `session_id` is one random uuid per process, `current_user_message_id` is the new user turn's uuid and `current_user_message_parent_id` is the previous completed answer's request id (`null` on a first turn), `background_tasks` (title/tags generation) rides only a first turn, and no `stream_options`/`model_item` is sent. A new z.ai conversation is registered first with `POST /api/v1/chats/new` (`{chat:{id,title,models}}`) on the same credential and egress route; the server's uuid is then the completion's `chat_id` and is reused on continuations, while a failed registration falls back to the hub's own `chat-…` id (probe log 13).
- `zeroToken` is the silent-drop shape. An upstream that returns `200`, `usage.total_tokens: 0`, and no tool call has answered with nothing; the hub cannot know why, so it counts the shape and logs `ZERO-TOKEN SUCCESS` instead of reporting a plain success. A tool-call turn with `total_tokens: 0` is deliberately *not* flagged — it carried work.
- Copy is one source. `/status.chat.note` carries the definitions and the sum rule, so the panel, the docs and the check suite describe the same counters. Where the old prose claimed a capability the hub did not have (a tool-calling bridge), the copy says what the code does instead.

### 2.7b Human-in-the-loop chat captcha

Name: the optional `captchaParam` / `captchaVerifyParam` field on `POST /v1/chat/completions`, parsed by `captchaParamFrom()`, plus `solveCaptcha()` in `public/chat.js` and the `#cap-solve` / `#cap-host` / `#cap-state` controls on `public/chat.html` and the dashboard Models tab.
Purpose: chat.z.ai gates every chat message with a single-use popup param (scene `didk33e0`), so a person solves the widget and the hub sends that one solved value instead of pretending it can mint one (`REQ-59`).
Inputs: an optional JSON body field; the Aliyun widget in the page (loaded by `glm-client.js` via `GLM.mintCaptchaIn(host, 'didk33e0', 'popup')`).
Outputs: the upstream body carries `captcha_verify_param` verbatim; the reply carries `x-glm-pool: supplied`; no pool entry moves; nothing about the value is logged or published.
Dependencies: the chat route's `consumeToken()` choice, `public/glm-client.js`, no new module, no new dependency.
State: the solved value lives in `chat.js`'s closure only — never local storage, session storage or a cookie — and is cleared before the fetch leaves (single-use). One solve per page load (the SDK answers once per document).

Shape in the active build:
- Precedence: a supplied param is used verbatim (`spent = { param, supplied: true }`), `consumeToken()` is skipped, `state.consumed` and `chat.poolSpent` are not touched, and the log line says "used a caller-supplied captcha param (pool untouched)".
- Shape guard: a non-empty value that `captchaParamFrom()` rejects is `400` with `captchaParam` in the message, before a slot is taken and before anything is consumed; the slot taken for an invalid call is never held.
- Never refunded, never handed to login: there is no pool entry to return on 401/403/429, and the chat-scene param is not the sign-in embed scene (`36qgs6xb`), so `accountRelogin()` / `markAccountRefused()` receive `''` on a supplied-param call. A transport throw costs the param (single-use; the page says so); the hub log notes it.
- Page: `chat.js` holds `captchaParam` in memory, disables `cap-solve` while solving or while a param is held, clears it at send time, and re-holds it only when the hub refused before forwarding (401/404/409/429 with no `x-glm-pool`). The 400 branch distinguishes a refused captcha param from an unknown model; the 502 branch no longer claims a pool entry was kept when a supplied param rode the call; a 200 SSE error naming a captcha says the solve is spent and a reload is needed.
- Honest limit: a param solved on the hub's origin (not chat.z.ai's) has not been proven accepted upstream; the copy says so and the page reports exactly what came back.

### 2.7c The 90 s captcha window and demand-driven minting

Name: `ALIYUN_CAPTCHA_WINDOW_MS`, `TOKEN_TTL_MS`, `CAPTCHA_WAIT_MS`, `state.waiters`, `claimCaptchaForChat()`, `handToWaiter()`, `refillPool()` in `server/hub.mjs`.
Purpose: a pool entry is only accepted by Aliyun inside the solve-to-verify window, and a chat that arrives when the pool is empty should trigger a fresh mint instead of going out bare (`REQ-65`).
Inputs: `GLM_TOKEN_TTL_MS` (shorten-only), `GLM_CAPTCHA_WAIT_MS` (default 15000, `0` off), mint completions from `/minter/ws`, chat arrivals.
Outputs: entries past TTL move to `expired` (sweep, consume, load, refund); a fresh mint goes straight to the first waiter; `/status.pool.waiters` / `.waitMs` publish the queue.
Dependencies: the existing pool, `pickPartner()`/`dispatchJob()`/`finishJob()`, `captchaChain()`, no new module or dependency.

Shape in the active build:
- Window: Aliyun V3 documentation (`F019`) refuses a business verify sent more than 90 s after the behaviour challenge was solved. `TOKEN_TTL_MS = min(GLM_TOKEN_TTL_MS || 90000, 90000)`; the load-time filter also recomputes `min(stored expiresAt, at + TOKEN_TTL_MS)`, so a file written under the old 30-minute TTL cannot resurrect a dead param. A refund on 401/403/429 or on a transport throw puts the entry back only while it is still inside its TTL; otherwise it is counted `expired` and `x-glm-pool` reads `spent`.
- Demand: on an empty pool `claimCaptchaForChat()` returns a waiter promise when `CAPTCHA_WAIT_MS > 0`, at least one live partner socket exists and `captchaChain()` is non-empty; with no tab or the knob off it returns `null` at once (the previous behaviour). The chat holds its concurrency slot through the wait.
- Fairness: `state.waiters` is FIFO; `refillPool()` keeps the low-water rule for the timer but dispatches up to one job per waiter (never above `TOKEN_TARGET`, still gated by `pickPartner()`'s per-tab gap), so waiting chats are what a busy pool answers. `finishJob()` hands the entry straight to the head waiter (`handToWaiter()`: `consumed++`, save); a mint with no waiter joins the pool as before and the oldest-first `consumeToken()` still applies. On timeout the waiter leaves the queue and takes any entry that landed meanwhile, else `null`.
- A 200 error frame that carries a captcha refusal (`FRONTEND_CAPTCHA_REQUIRED`) is not refunded and never retried; the entry stays spent (`state.tokens` is not touched because the entry was consumed, not put back).
- Honest limit: params are single-use and live 90 s, so a single tab with a 10 s gap can serve at most ~6 chats a minute; non-minting callers depend on donor tabs and the concurrency cap bounds how many can wait at once.

### 2.8 Persistence

Name: `GLM_STATE_FILE` and `GLM_STATE_DB` in the active build — `saveState()` / `buildStateDoc()` / `readStateDoc()` / `openStateDb()` in `server/hub.mjs`.
Purpose: keep the people directory and unexpired minted captcha params across restarts (`REQ-44`, `REQ-51`).
Inputs: changes to people, minted params, revoke/rotate events.
Outputs: one JSON document, written on every change; to the file, to the SQLite row, or both, depending on what is configured.
Dependencies: `server/hub.mjs` state write path; `node:sqlite` (built in, Node 22.5+) for the DB sink only.
State: names, salts, scrypt hashes, minted params inside their TTL, seeded superadmin — and nothing else: sessions, jobs, chat and the ledger die with the process on purpose.

Shape in the active build:
- One document, one builder. `buildStateDoc()` composes it; the JSON file and the SQLite row both receive that exact object, so two configured sinks cannot disagree about what the state is.
- Reads prefer the newer. `readStateDoc()` reads the file and the DB, compares `savedAt`, and returns the newer. Never merges: a merge would resurrect a person one store deliberately revoked. A recovering hub rewrites the other sink on its next save, so the pair re-converges without anyone copying files.
- The DB is a local file, not a server. `GLM_STATE_DB` takes a path; `node:sqlite` opens it and creates one `state` table with one row. A `DATABASE_URL` server database stays out of scope for the active build (`OOS-03`); that story belongs to the Python target.
- Failure is logged, not fatal. A sink that cannot be written says so and the hub keeps serving from memory — refusing the whole site over a persistence error loses more than a stale file does. The one exception is `GLM_STATE_DB` on a Node without `node:sqlite`: that exits at startup with the reason, because running silently without the store it was told to use is the failure worth refusing.
- Neither sink holds a credential. A person's key is a scrypt hash with a per-person salt; a pool `param` is a single-use Aliyun answer, not an upstream key. Contributed upstream tokens are never written to either store.

---

## 3. ASCII architecture diagram

```
browser (partner / operator)        active build (Node)            internet
├ index.html + minter.js ──WS──────▶ server/hub.mjs ──▶ Aliyun verify
│   glm-client.js                   server/ws.mjs
│   roles.js                        server/socks5.mjs ──▶ z.ai / chatglm.cn
├ login/chat/dashboard ──HTTP──────────▶  /session /status
│   roles.js                        pool: minted params + donations
│   dashboard.js + 8 tab scripts    people: scrypt hashes + salts
│   chat.js                         sessions, jobs, chat ledger
│   user.js                         stats only: /status/self poll
│                                   GLM_STATE_FILE: people + unexpired params
│
Python target (documented alternative):
├ dashboard (8 tabs) ──▶ FastAPI + uvicorn
│   captcha module
│   egress module
│   DATABASE_URL primary, /data SQLite fallback
│   same module intent as the active build
```

---

## 4. Data storage

### 4.1 Active build

- Memory: sessions, partner sockets, jobs, chat ledger, contributed upstream tokens, counters.
- Disk, when `GLM_STATE_FILE` is set: people directory, seeded superadmin, unexpired minted captcha params.
- The disk file is written on every change and reloaded on start. It holds names, salts, and hashes, never supplied keys. Minted params are stored only while they are inside their TTL.
- A restart still signs everyone out and empties sessions, jobs, donations, and the chat ledger.

### 4.2 Python target

- Persistence follows the handoff §6: `DATABASE_URL` primary, with a `/data` SQLite file as the fallback when no URL is configured. The active build's `GLM_STATE_FILE` story is not reused there; the state document is the same shape so a migration is a copy, not a rewrite.
- The target is not started. The adapter is named here so the shape is decided, not so it can be claimed as built.
- File tree (this target only; the active build does not have it):
  ```
  glm2api/
    app/
      main.py            FastAPI app, startup/shutdown, router includes
      config.py          environment -> settings, no behaviour
      deps.py            session dependency, role gates (partner/admin/superadmin)
      models.py          pydantic request/response shapes
      routers/
        session.py       POST/GET /session, the captcha sign-in gate
        status.py        GET /status, /status/self
        pool.py          the mint socket, jobs, pool spend/refund
        chat.py          /v1/models, /v1/chat/completions, the conversation ledger
        captcha.py       /captcha/verify, /captcha/login/verify, /captcha/sources
        egress.py        /egress/routes, route health
        people.py        /people, revoke, rotate
        upstream.py      /upstream/keys, donations
      services/
        captcha/         sources.py (registry, chain), verify.py (Aliyun exchange)
        egress/          client.py (SOCKS5), health.py (outcome window), routes.py
        telemetry.py     per-model counters, tool-call relay, zero-token flag
        state.py         persistence: DATABASE_URL primary, /data SQLite fallback
        ws.py            the mint socket (one websockets server, same protocol)
    static/              the same `public/` tree, served as-is
    tests/               the check suite, ported from the .mjs files
    requirements.txt     fastapi, uvicorn, httpx, pydantic, websockets, sqlalchemy
    Dockerfile           python:3.12-slim, port 7860
  ```

  The split is by route group and by the module boundaries the active build already has, so the two targets can be read side by side: `routers/` is what `hub.mjs`'s route chain is, `services/captcha` and `services/egress` are the two modules the active build folded into `hub.mjs`.
- What is deliberately not decided here: the exact `DATABASE_URL` dialect support (SQLite and Postgres both? one only?), and whether `requirements.txt` pins versions. Both wait for the target to actually be started.

---

## 5. External dependencies

- Node.js for the active build. No runtime `npm` packages.
- `AliyunCaptcha.js` from the documented CDN for the browser widget, overridable via `GLM_CAPTCHA_SDK_URL`.
- Aliyun verify endpoint for donation and captcha verification.
- Upstream chat origin configured by `GLM_UPSTREAM`, with `z.ai/` and `cn/` model sources.
- IP lookup service, default `api.ipify.org`, overridable via `GLM_IP_LOOKUP_URL`.
- For the Python target: Python 3.12, FastAPI, uvicorn. Exact versions are not pinned here until the Python target is actually started.

---

## 6. Design decisions

DECISION-01: Keep the existing Node.js process as the active build, not the handoff's Python stack.
Reason: this conversation chose Option A and the existing repo already proves the core behaviors.
Alternative considered: adopt the handoff's Python target as the active build.
Tradeoff: the active build keeps the existing check suite and provenance; the Python target is deferred to a documented second target.

DECISION-02: Keep `GLM_STATE_FILE` as the active build's persistence story.
Reason: that is what the repo already has and what the existing suites already prove.
Alternative considered: add a `DATABASE_URL` adapter now.
Tradeoff: adding an external DB adapter is a new module, not a reuse of the existing state story; it is left as a missing decision for the active build and recorded as the specified Python story.

DECISION-03: Carry the upstream pool model as new behavior on top of the existing hub, not as if the existing hub already has it.
Reason: the existing hub has role keys and contributed bearer tokens, not a captcha re-login / email-password pool.
Alternative considered: describe the existing hub as already fulfilling the handoff's upstream pool model.
Tradeoff: that would be inaccurate; the doc set states the existing model and the handoff model separately.

DECISION-04: Replace `public/` with the 8-tab dashboard.
Reason: this conversation asked for the 8-tab reorganization from the handoff.
Alternative considered: keep the existing pages alongside the new ones.
Tradeoff: that would leave two surfaces and the handoff explicitly criticized the flat-tab clutter; replacement is the requested shape.

DECISION-05: Record the Python/FastAPI stack as a documented alternative target, not as the active build.
Reason: both targets are documented, but only one is the active build.
Alternative considered: merge both stacks into one project.
Tradeoff: one project cannot be both Node.js and Python/FastAPI without choosing a primary; this doc set names Node.js as primary and Python as the specified alternative.

DECISION-06: State the upstream boundary explicitly in requirements and design.
Reason: the handoff §5 and point 4 here are not the same statement; the doc set must carry both without silently dropping either.
Alternative considered: leave the boundary implied by the existing hub's auth model.
Tradeoff: that would hide the conflict between "authorized pool" and "do not impersonate the consumer web product."

DECISION-07: Mark several module-layout and upstream-shape questions as missing rather than invent them.
Reason: the handoff gives intent, not the exact active-build wiring.
Alternative considered: invent a concrete layout and upstream model.
Tradeoff: that would make the doc set assert decisions the author has not made. (Superseded in part: the module layout settled as folded-into-hub, and the pool model is now stated in DECISION-09.)

DECISION-08: Persist the active build to `GLM_STATE_FILE`, with `GLM_STATE_DB` as an optional second sink for the same document.
Reason: an operator asked for a queryable store without giving up the file; `node:sqlite` ships with the runtime, so the second sink costs no dependency.
Alternative considered: make the DB primary with the file as a fallback, or migrate one onto the other.
Tradeoff: one store is simpler, but the file is what the existing suites prove and the operator asked for alongside, not instead. Both sinks carry one document, `readStateDoc()` reads the newest, and nothing merges — a merge would resurrect a person the other store revoked.
Consequence: both stores are written on every save; a hub that recovers from one rewrites the other, so the pair re-converges on its own. `OOS-03` is narrowed accordingly: `DATABASE_URL` (a server URL) stays out of scope for the active build; a local SQLite file does not need one.

DECISION-09: The upstream pool model carries both credential kinds the handoff names — console session tokens and email+password accounts — with the captcha re-login story the email+password kind requires.
Reason: the author chose "both". Session tokens are the cheap kind (paste a token, spend it until it dies); email+password accounts are the durable kind (the hub can re-login through the captcha chain when a session dies). One without the other loses either the easy onboarding or the durability.
Alternative considered: pick one kind and keep the model small.
Tradeoff: a tokens-only pool cannot survive upstream session expiry; an accounts-only pool makes onboarding a per-source chore.
Status: built for the account kind (`check-chat.mjs` §6b/§6c), with the session-token kind being the already-running contributed-bearer pool (`POST /upstream/keys`). The build order held: the account store and re-login loop first, session tokens as the kind that never needed building. Both kinds are open to every signed-in role: visitors contribute bearer tokens and email+password accounts alike (§6c), inheriting the operator's declared login exchange rather than bringing one. `OPEN-02`/`OPEN-04` closed as decided.

DECISION-10: The per-message chat captcha is human-in-the-loop, not hub-minted.
Reason: the site's chat popup param (scene `didk33e0`) is single-use and the hub cannot mint or fake one honestly; a person solving the widget on the chat page is the only real source of a param that could pass (`REQ-56a`, `REQ-59`).
Alternative considered: a node-side or hidden-iframe popup solver (probed: the widget draws on another origin but only a person completes it; headless gets no param), or an Aliyun V3 device-token pool (unproven against chat.z.ai, needs RAM keys).
Tradeoff: one solve per message and one per page load; the hub spends no pool entry for it and the minted pool stays for messages without a solve. The minted pool behind it was live-confirmed on 2027-01-01 (probe log §14: hub-origin minted params accepted on four calls inside the 90 s window, so no origin binding blocks the hub's pool param); a param solved in the page and sent as `captchaParam` is still stub-only.
Consequence: `x-glm-pool: supplied` is a new reply label; a supplied param is never refunded, never handed to the account login, and never logged or published.
