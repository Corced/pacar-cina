# Live z.ai probe log - 2026-12-22

A dated record of what the live `chat.z.ai` endpoints actually answered, why the
hub's account form and chat call failed against them, and what changed in the
code afterwards. Probes used a guest token and public bundles only; no account
password, session token or Aliyun key appears here.

## 1. Sign-in 400 was a captcha rejection (and the scene correction)

- `POST https://chat.z.ai/api/v1/auths/signin` with `{email, password}` and
  again with any `captcha_verify_param` (including one minted from the
  `didk33e0` popup scene) answered **400**
  `{"detail":"The captcha verification failed."}`. An empty body answered 422
  naming `AppLoginEnvelope`, so the shape was right and the captcha was being
  refused.
- The web client's `Hce(email, password, captchaParam, mode)` in the
  `prod-fe-1.2.111` bundle (`zai-index-1.2.111.js`) posts exactly
  `{email, password, captcha_verify_param}` to `/api/v1/auths/signin` and adds
  the site's own headers: `X-WebUI-CSRF: 1` with `?session_mode=token_v2` or
  `cookie_v2` (the `C3()` path returns `data.{token,user}`), or a legacy
  `X-Device-ID` (`/^uid_[A-Za-z0-9]{7,}$/` from Local Storage `_arms_uid`).
  Live probes: `?session_mode=token_v2` with no CSRF header answered 403
  `CSRF_HEADER_REQUIRED`, with `X-WebUI-CSRF: 1` and no `Origin` answered 403
  `{"detail":{"code":"CSRF_ORIGIN_REJECTED"}}`, with CSRF **and**
  `Origin: https://chat.z.ai` answered 400 `The captcha verification failed.`
  The refresh path behaves the same: no origin → 403 `CSRF_ORIGIN_REJECTED`,
  with origin → 401 `SESSION_MISSING` for `{}`. A legacy-mode sign-in (no CSRF,
  no `session_mode`, origin only) also answered 400 captcha. `GET` on the
  sign-in path is 405 JSON; `GET /api/v1/auths/signout` is 200.
  **Wired afterwards:** the hub sends the declared URL's origin on the login
  and the refresh, and for a non-legacy mode (`GLM_ZAI_SESSION_MODE`, default
  `token_v2`; `cn` defaults to `legacy`) adds `?session_mode=<mode>` and
  `X-WebUI-CSRF: 1` to the login. A live `token_v2` login with a bogus
  `captcha_verify_param` now reaches the captcha check (400), not a CSRF 403.
- The `prod-fe-1.2.111` `captcha-D0LVr3lQ.js` exports three blocks:
  - `t` (exported as `C`): `SCENE_ID: "36qgs6xb"`, `MODE: "embed"`, prefix
    `no8xfe`, region `sgp`.
  - `i` (exported as `a`): `SCENE_ID: "1nl1cfkp"`, the SMS send-code widget.
  - `a` (exported as `b`): `SCENE_ID` getter `didk33e0` on `chat.z.ai` else
    `xswyjefn`, `MODE: "popup"`, no `MODE` on the SMS block.
  `AuthPage-Dp03Jaih.js` imports `import{C as q,a as a1}` and calls
  `initAliyunCaptcha({SceneId: q.SCENE_ID, mode: q.MODE, element:
  "#captcha-element", ...})` — the sign-in page draws the **embed** scene
  `36qgs6xb` inline, with no `button`. `ChatPage-BPupct0W.js` imports
  `import{b as Ju}` — the `didk33e0` **popup** is the chat-completion captcha,
  not sign-in. (The SMS bug in the `1nl1cfkp` block: it omits `MODE` and
  passes `mode: "popup"` explicitly.)
- An earlier revision of this log read the sign-in import as the popup scene
  and changed `ACCOUNT_SCENE` to `didk33e0`; that was wrong. The account
  form's `doc` was reverted: `public/accounts.js` pins
  `ACCOUNT_SCENE = { 'z.ai': '36qgs6xb', cn: '' }` and draws it with
  `mode: 'embed'` (no trigger button), and `public/glm-client.js` gained a
  `modeOverride` on `mintCaptchaIn` so the minter's popup shape stays default.
  Every live sign-in is still refused with 400 captcha until a real
  browser-solved embed param is sent; the hub's CSRF/session_mode/Origin
  headers were added on 2026-12-23 (see above), but no real solved param has
  been tried yet.

## 2. "200 with unreadable body" was an SSE error envelope

- `POST https://chat.z.ai/api/v2/chat/completions` answers HTTP 200
  `text/event-stream` even when `stream:false`. The body carries
  `type: "chat:completion"` frames:
  - `glm-5.3`, `glm-5.2`, `glm-4.7`, `glm-5`, `glm-4-flash` (guest) ->
    `{"type":"chat:completion","data":{"data":{"error":{"detail":"Model not available for current user level","code":403},"done":true},"error":{...},"done":true}}`.
  - `glm-5.3-flash` (guest) ->
    `{"type":"chat:completion","data":{"data":{"done":true,"error":{"captcha_error_type":"missing_param","code":"FRONTEND_CAPTCHA_REQUIRED","detail":"Please refresh the page to update the app, then try again.","error_code":"FRONTEND_CAPTCHA_REQUIRED"}},"error":{...},"done":true}}`.
  - Other models answered HTTP 500 `text/plain`; no auth -> 403; a bogus Bearer
    -> 401; an expired session -> 401 `ACCESS_TOKEN_EXPIRED`.
- The hub's `replyMeta()` only read OpenAI `choices`, so a 200 error envelope
  became `chat.ok++` with no assistant turn, and `public/chat.js` showed
  "200 - unreadable body".
- The captured original client (`_request`) reads only `chat:completion`
  frames and throws `GLMCaptchaRejected` on `FRONTEND_CAPTCHA_REQUIRED` /
  `CAPTCHA_VERIFICATION_FAILED`, else `GLMError(detail, code)`.
  **Fix:** `replyMeta()` now records `error.detail`/`code` from those frames;
  the hub counts such a call as failed (no turn kept, no `ok++`) and the chat
  page shows the upstream reason. `probeWithKey()` no longer calls a 200 error
  envelope `health:'ok'`.

## 3. Pool growth was the pump filling to `TOKEN_TARGET`

- `/status/self` showed one connected minter tab (`minted: 225, failed: 171,
  inflight: 1, target: 750`). The 8 s pump dispatches while
  `tokens + inflight < TOKEN_TARGET`, while `refillPool()` only asked below
  `TOKEN_LOWWATER`. Chat calls were failing, so nothing was consumed and the
  pool filled to 750 entries with a 30 minute TTL.
- **Fix:** the pump now uses the same low-water rule as `refillPool()`
  (dispatch only while below `TOKEN_LOWWATER`, still capped by `TOKEN_TARGET`),
  and `/status.pool.note` says so.

## 4. Which key kind the hub wants

- `https://z.ai/manage/apikey` answers 404. Developer keys live under
  `https://z.ai/manage-apikey/apikey-list` / `https://z.ai/manage-apikey/apikey`
  and are used against `https://api.z.ai/api/paas/v4` (or
  `/api/coding/paas/v4`), not the web wire.
- Pointing the hub at those bases is unproven live. The hub appends the source
  path to `GLM_UPSTREAM` (`origin.path`, `GLM_ZAI_PATH`), so a developer key
  needs `GLM_UPSTREAM=https://api.z.ai/api/paas/v4` plus
  `GLM_ZAI_PATH=/chat/completions`; it still sends the chat.z.ai-shaped body
  and signature headers. `api.z.ai` checks auth before routing (401 on any
  path without a key), so reachability proves nothing about the call.
- The hub's default `GLM_UPSTREAM=https://chat.z.ai` speaks
  `/api/v2/chat/completions`, so `GLM_UPSTREAM_KEY` must be a **chat.z.ai web
  session bearer** (the Local Storage `token` at chat.z.ai) or a contributed
  bearer, not an `api.z.ai` developer key.
- Guest sessions only reach `glm-5.3-flash`, and only with a captcha param.

## 5. 2026-12-23: `/api/v2/chat/completions` answers a WAF 405 HTML page

- `POST https://chat.z.ai/api/v2/chat/completions` now answers **HTTP 405**
  with an Aliyun WAF HTML page: `<meta name="data-spm" content="a3c0e">`,
  `<title>405</title>`, `<textarea id="aliyun_waf_fa9faf9f45">{"_waf_3d7faf79":…}`
  — for POST and GET, with or without auth. `/api/chat/completions` and
  `/api/agent/v1/chat/completions` answer 404 JSON. The hub relays that page
  verbatim with status 405, logs it as a WAF/edge block, and does not mark any
  credential dead; `public/chat.js` now names an HTML body as a WAF/edge block
  instead of printing "HTTP 405. <!doctype…". A 405 HTML on the declared login
  URL is likewise no longer blamed on the login URL setting (only a JSON/plain
  404/405 is); the login refusal note carries the upstream's own `detail`.
- This WAF block supersedes the earlier 200 SSE observations for reachability:
  the SSE envelope handling from §2 is still what the hub does when such an
  answer arrives, but no chat success has been observed from this machine.

## 6. 2026-12-26: the refresh cookie, and why one popup solve is one message

- **The per-message captcha param is single-use.** With a signed-in browser
  session, one real chat call was captured and replayed five ways against
  `POST https://chat.z.ai/api/v2/chat/completions`:
  1. the captured call verbatim → **200**, a real SSE stream (≈6.3 KB);
  2. the same param replayed → `FRONTEND_CAPTCHA_REQUIRED [verify_failed]`;
  3. a fresh message id with the same param → same refusal;
  4. no query string → same refusal;
  5. no cookie → same refusal.
  One fresh popup solve (`didk33e0`) is therefore needed per chat message — no
  node-side solver, and the hub cannot honestly promise otherwise. Lane 3.
- **The sign-in captcha can be solved only by a person.** The live sign-in
  form draws the embed scene `36qgs6xb` (`mode: 'embed'`, no button); a
  password login from a hub form cannot pass it without a human solve. This is
  why the hub's account kind is honest that a password login alone is not a
  working chat.z.ai story.
- **The refresh cookie is the durable session.** A signed-in browser holds
  `__Secure-owui_refresh` (HttpOnly, Secure, 43 chars, expires ~30 days out).
  `POST https://chat.z.ai/api/v1/auths/refresh` was probed with the minimal
  header set:
  - `content-type: application/json` + `x-webui-csrf: 1` +
    `origin: https://chat.z.ai` + `cookie: __Secure-owui_refresh=<43>` → **200**,
    `data.token` 522 chars;
  - the same with a stale bearer added → 200 (the bearer is not needed);
  - the bearer alone → 200 (the bearer path still works);
  - without `origin` or `X-WebUI-CSRF` → **403 `CSRF_ORIGIN_REJECTED`**;
  - without the cookie → `SESSION_MISSING`; a garbage 43-char cookie → **401
    `REFRESH_TOKEN_INVALID`**.
  The cookie was not rotated by the refresh. So the hub's refresh-cookie path
  (`GLM_*_REFRESH_COOKIE`, memory only) needs no password and no captcha, and
  the hub renews its own bearer from it.
- **The cookie can be read with zero dependencies.** Chrome's DevTools
  protocol over `--remote-debugging-port=0` + the profile's
  `DevToolsActivePort` file answers `Storage.getCookies` for the signed-in
  profile with the HttpOnly cookie intact; Node 22+'s built-in `WebSocket`
  talks to it (`ws://localhost:<port>/devtools/browser/<id>`; 127.0.0.1 is
  rejected). `browser-login.mjs` is that sidecar: a human signs in, it hands
  the cookie to the hub's admin route.
- **The live client version was `prod-fe-1.2.114`**; the hub's default
  `FE_VERSION` moved from `prod-fe-1.1.79` to match.

## 7. Not proven live

- No chat success was observed: the contributed bearer held in hub memory was
  an expired chat.z.ai session (`ACCESS_TOKEN_EXPIRED`), the current wire is
  blocked by the WAF 405 above, and no RAM Aliyun AccessKey pair was available,
  so the signed `VerifyIntelligentCaptcha` call and 9Router remain untested
  against the live services. No account contribution has succeeded: every live
  sign-in answered 400 "The captcha verification failed."

## 8. 2026-12-27: the wire shape the site's client actually sends

The hub's chat forward and login were missing headers and a query the site's
own client sends. Checked against the public bundles (`ChatPage-*.js`,
`zai-index-1.2.112.js`) and the 2026-12-26 captures:

- **Chat URL carries the signature's timestamp.** The site calls
  `POST /api/v2/chat/completions?<urlParams>&signature_timestamp=<ts>` where
  `<ts>` is the same timestamp the `x-signature` covers (`{signature, timestamp}`
  from `Yoe(sortedPayload, prompt, ts)`) and `urlParams` is a URLSearchParams of
  `timestamp, requestId, user_id, …`. Dropping the query while keeping the same
  param was replay-4's `verify_failed`, so the hub now appends
  `timestamp`, `requestId`, `user_id`, `user_agent`, `language` and
  `signature_timestamp` (`signZai()` returns the query with the signature,
  `signedPath()` appends it). The site's browser-only fields (`screen_*`,
  timezone, `referrer`…) are NOT fabricated — the hub has no browser to read
  them from.
- **Chat headers.** The site sends `origin`, `accept-language`, `accept` and a
  real Chrome `user-agent`; the hub sent only content-type, authorization,
  `x-fe-version`, `x-region`, `x-glm-caller`, `x-signature` (a node fetch's UA
  is `node`). Those three now ride along (`browserShapedHeaders()`); the bearer
  still goes alone — the hub holds no `cookie` jar and the refresh cookie stays
  off chat calls (check-chat §6b-ii).
- **Login headers.** The live sign-in capture (`manual-login.log`) carries
  `origin`, `x-region: overseas`, `x-webui-csrf: 1`, `accept-language` and the
  browser agent. `accountRelogin()` now sends `x-region`, `accept-language`,
  `accept` and the browser agent beside the existing CSRF/origin pair.
- **What did not change.** A guest token (`GET /api/v1/auths/`, 278 chars,
  role `guest`) called with the new wire shape still answered 200 SSE
  `FRONTEND_CAPTCHA_REQUIRED [missing_param]` — the per-message param is the
  gate, and one live param is single-use. No chat success was observed from
  this machine; the wire fix removes hub-side drift, not the captcha gate.
- **Policy note.** `AGENTS.md` / `REQ-03` moved from "zero runtime dependencies"
  to "limit runtime dependencies": Node's built-ins first, a new package needs a
  written reason. No package was added in this pass.

## 9. 2026-12-27: a human-solved chat param rides one message (stub-proven)

- **The gap.** Every chat message to chat.z.ai is gated by a single-use popup
  param (scene didk33e0); the hub cannot mint or fake one (§6). The site's own
  chat flow sends no captcha_verify_param first and asks the popup only after
  FRONTEND_CAPTCHA_REQUIRED.
- **What the hub does now.** POST /v1/chat/completions accepts an optional
  captchaParam / captchaVerifyParam (a person's popup solve), parses it
  with captchaParamFrom() and attaches it verbatim as captcha_verify_param,
  skips the minted pool, labels the reply x-glm-pool: supplied, and never
  logs or publishes the value. A non-captcha-shaped value is 400 before a
  slot is taken. A supplied param is never refunded on 401/403/429 and never
  handed to the account re-login (that needs the sign-in embed scene
  36qgs6xb).
- **Proven against the local stub** (check-chat.mjs §9, 15 checks): wrapped,
  bare and alias shapes; verbatim captcha_verify_param; pool.consumed and
  chat.poolSpent unchanged; chat.requests + 1; the malformed 400 and slot
  release; the 401 and 200-SSE-error labels; no leak into /status or the hub
  log.
- **Not proven live.** Whether a param solved on the hub's origin
  (127.0.0.1, page origin ≠ chat.z.ai) is accepted upstream as
  captcha_verify_param; whether the forward needs the browser's cookie beside
  the bearer; whether x-device-id is needed on chat. A live check needs a
  signed-in bearer (or the refresh cookie) plus one visible popup solve on
  chat.html / the Models tab: if the answer is a real completion, record the
  date and header values here; if it is FRONTEND_CAPTCHA_REQUIRED, record the
  code and detail.
- **Page limits.** One popup solve per page load (the Aliyun SDK answers once
  per document; glm-client.js refuses a second solve on the same page and
  asks for a reload) and one message per solve (single-use). The value lives in
  page memory only.

## 10. 2026-12-27 (later): the page could not read the SSE reply the hub kept

- **Report.** A live hub run (through the page, one pool-spent call and one
  caller-supplied-param call, `ok, 2 turn(s) kept` and `ok, 4 turn(s) kept` in
  the hub log) showed on the chat page: "The upstream refused the request even
  though the hub relayed HTTP 200: Oops, something went wrong. Please refresh
  the page or try again later. [INTERNAL_ERROR]. Nothing was answered…".
- **What the body was.** chat.z.ai's own backend error frame, sent inside an
  HTTP 200 SSE stream: `data: {"data":{"content":"","done":true,"error":{"code":
  "INTERNAL_ERROR","detail":"Oops, something went wrong. Please refresh the
  page or try again later."}},"type":"chat:completion"}` (the same frame is
  seen in the wild, e.g. izaart95-jpg/GLM-Free-API#11). It is not the captcha
  gate (`FRONTEND_CAPTCHA_REQUIRED` is) and not the WAF; the site's own client
  maps an unrecognised code without detail to that same "Oops" text. It can
  arrive after some text has streamed; when it did, `replyMeta()` held both
  `content` and `error`, and the old `error && !content` gate counted the call
  ok, kept the partial turn and logged `ok, N turn(s) kept` (`2 turn(s)` is
  the user turn plus a kept reply; `4` is two such exchanges). The old gate's
  other blind spot - no `data:` line at column 0 - would have logged ok with
  no reply kept at all. The exact body of the reported run was not captured,
  so which of the two happened there is not recorded; both are closed.
- **What the page was.** `public/chat.js` `replyText()` read only
  `choices[0].message.content`; a z.ai SSE body is never that, so the page
  found no reply in every z.ai answer, fell into its error branch, and
  `upstreamError()` found the upstream's frame. The hub reading SSE and the
  page reading only OpenAI JSON is the whole contradiction.
- **What changed (stub-proven, `check-chat.mjs` §4, 9 new checks).** Any error
  frame in a 200 body is a failure, partial text or not (no `ok++`, no turn
  kept, `x-glm-upstream-error` always set); `replyMeta(text)` reads the body's
  own shape (one JSON document, else SSE frames, tolerant of leading space) and
  no longer depends on the caller's `stream` flag; `chat.js` `replyFrom()` /
  `upstreamError()` read the same frames (`delta_content`, `edit_content` +
  `edit_index`, `choices[].delta.content`, `choices[0].message`) and the page
  says the reply was cut by the error when text preceded it.
- **Live status after the log lines above.** The hub log's `ok, N turn(s) kept`
  lines came from the old gate, so they do not prove a complete answer; the
  pool-spent and supplied-param calls both reached chat.z.ai with a real bearer
  and got a 200 body back. The page showed the upstream's `INTERNAL_ERROR`
  frame from a 200 body, which is not `FRONTEND_CAPTCHA_REQUIRED` - evidence
  that the captcha check was passed on the call that answered that way.
  Whether a param solved on the hub's origin is accepted as
  `captcha_verify_param` every time is still unproven.
- **Not changed.** `chat.js` still asks for `stream: false` and the hub still
  relays the upstream body verbatim; the page now reads that body.

## 11. 2026-12-28: still INTERNAL_ERROR after partial text - the hub asked for stream:false

- **Report.** After the §10 fix, the chat page still showed the banner "The
  upstream cut the reply with an error (relayed as HTTP 200): Oops, something
  went wrong. Please refresh the page or try again later. [INTERNAL_ERROR]. The
  partial text was not kept here or on the hub." with `last error 200 · upstream
  error after partial text`, pool spent. That text is the page branch for a 200
  body that carried some reply text and then an error frame, so the fix is doing
  what it was meant to: the page and the hub now agree, and the turn was
  correctly not kept. What is left is the upstream itself cutting the
  generation.
- **What the hub sent.** The chat payload carried `stream: Boolean(body.stream)`;
  the page asks for `stream: false`, so every live hub call asked chat.z.ai for a
  non-stream completion. chat.z.ai answered with a 200 SSE body anyway (partial
  `delta_content`, then the `INTERNAL_ERROR` frame). The site's own client
  always sends `stream: true` (`ChatPage`: `params.stream_response ?? true`),
  and so does a reference chat.z.ai client (xaoLiu1222/zai-openai-proxy).
- **What changed (stub-proven, `check-chat.mjs` §1 and §4).** The forward
  always sends `stream: true` on the upstream body, whatever the caller asked
  for; the hub reads the whole body either way. The done-phase gate now reads
  the parsed body (`!meta.sawDone`, and one whole JSON document counts complete)
  instead of `body.stream`, so a plain JSON answer is still an answer.
- **Not proven live.** Whether `stream: false` is what triggers chat.z.ai's
  mid-answer abort. Other differences from the site payload that were looked at
  and left alone: `params`, `variables`, `session_id` (the site sends the
  browser's), `stream_options` (only when the model declares `usage`),
  `background_tasks` (title/tags generation on a new single-turn chat), and the
  `x-fe-version` value (hub `prod-fe-1.2.114`, captured bundles `1.2.112`). No
  live body of the failing response was captured, so the upstream's own logs are
  the only way to know why it aborts.

## 12. 2026-12-29: retry once on a 200 error frame, flash fallback, labelled

- **Chosen policy.** When chat.z.ai answers a 200 whose body carries an upstream
  error frame (`meta.error` - `INTERNAL_ERROR` after partial text, a model
  refusal), the hub retries once: same credential, a fresh single-use pool entry
  (the entry that rode the failed call was sent, so it stays spent), a new
  request id, and `glm-5.3-flash` on the body unless flash was the base asked
  for. If the second call errors too, the second body is relayed verbatim and
  counted failed; if it answers, the reply is kept and counted ok.
- **Labelled.** A flash substitute sets `x-glm-model-fallback: glm-5.3-flash`;
  the chat page names it in its reply note ("the reply came from glm-5.3-flash
  instead - not the model you asked for"). A retry that errors again leaves the
  fallback header and the final `x-glm-upstream-error` in place, and the page
  says the hub retried once on flash. A request that already asked for
  `glm-5.3-flash` retries on the same base with no fallback header.
- **Not retried.** A caller-supplied `captchaParam` (single-use, nothing fresh
  to spend; `seen === 1` in the check); an empty pool (nothing fresh to send,
  the first body is relayed with `x-glm-pool: empty`); a captcha refusal
  (`meta.errorCode` containing `CAPTCHA`, e.g. the live 2026-12-29
  `FRONTEND_CAPTCHA_REQUIRED` - same call and same pool would be refused
  again, so a retry would only spend a second entry and claim a fallback that
  never ran); a stream cut with no error frame (`!meta.sawDone`, no error to
  react to); non-2xx HTTP statuses (the existing credential refusal path,
  unchanged).
- **Cap.** Two upstream calls per request in every path (one credential retry
  or one error-frame retry, not both). A retry on an error frame can spend two
  pool entries; the flat `chat.requests` counts 1 and the outcome (`ok` or
  `failed`) once, under the requested model's bucket, so the sum rule holds.
- **Stub-proven only.** `check-chat.mjs` 4: `error` (double error -> two calls,
  second on flash, two entries, failed), `fallback-ok` (partial text + error ->
  retry on flash answers -> ok, turns kept, `x-glm-upstream-error` absent,
  `x-glm-model-fallback` set), `flaky` (requested flash -> retries on flash, no
  fallback header), 9 (supplied param on an error frame: not retried), and the
  live 2026-12-29 `FRONTEND_CAPTCHA_REQUIRED` refusal (not retried: one call,
  no fallback header, one entry spent) plus an error frame on an empty pool
  (not retried, `x-glm-pool: empty`).
- **Live 2026-12-29 probe.** The retry did run live on the pre-fix code:
  `POST /v1/chat/completions` `z.ai/glm-5.3`, empty pool, signed in as the open
  `user` role, answered 200 in 658 ms with `x-glm-key: pool-unverified`,
  `x-glm-pool: empty`, `x-glm-model-fallback: glm-5.3-flash` and
  `x-glm-upstream-error: Please refresh the page to update the app, then try
  again. [FRONTEND_CAPTCHA_REQUIRED]`; the body held two
  `{"error":{"captcha_error_type":"missing_param","code":"FRONTEND_CAPTCHA_REQUIRED"}}`
  frames and no text. Both attempts were captcha-gated because the pool was
  empty. `FRONTEND_CAPTCHA_REQUIRED` is a captcha refusal, not a capacity
  error, and an empty pool has nothing fresh to send, so the hub now skips the
  retry in both cases (keeps the first body, no `x-glm-model-fallback`). The
  page also says when a supplied `captchaParam` was not retried. Still no
  complete live z.ai answer observed: the pool must be refilled first.

## 13. 2026-12-30: the live 1.2.126 client's v2 body, and `POST /api/v1/chats/new`

- **What was read.** `https://chat.z.ai/` on 2026-12-30 served
  `prod-fe-1.2.126`; its `index-*.js` carries the asset table,
  `ChatPage-*.js` builds the v2 completion body, `useChatSession-*.js` the
  defaults, and `GET /api/config` answered `completion_version: "2"`,
  `default_models: "glm-5.3"`, `recommended_model: "glm-5.4"`,
  `features.enable_captcha: true`, `client_captcha.enabled: true`. The site's
  own `model-id.txt` catalog lists, for all three bases, the same
  `info.params: {max_tokens: 128000, temperature: 1, top_p: 0.95}`, and
  capabilities `reasoning_effort: true, think: true, web_search: true,
  usage: false` (`glm-5.3-flash` `mcp: false`, the other two `mcp: true`,
  all three `vlm_*: false`).
- **The v2 body the site builds** (`ChatPage-*.js`, `mn`): `{stream, model,
  messages, signature_prompt, params: {...params, format, keep_alive, stop},
  extra, files (omitted if empty), mcp_servers (omitted if empty),
  features: {image_generation, web_search: false, preview_mode, flags,
  auto_web_search, vlm_tools_enable, vlm_web_search_enable, vlm_website_mode,
  enable_thinking, reasoning_effort?}, variables, session_id, chat_id, id,
  current_user_message_id, current_user_message_parent_id, background_tasks?,
  stream_options?}`. `web_search` is pinned `false` for every model and the
  search intent rides `auto_web_search`; `stream_options` only when the model
  declares `usage` (none of the three does); `model_item` and `stream_protocol`
  are v1 / site-mode only; `background_tasks: {title_generation: true,
  tags_generation: true}` only when the chat holds one user turn (or system +
  user).
- **Thread ids (`Fs[2]`).** `current_user_message_id` is the new user turn's
  uuid; `current_user_message_parent_id` is `null` on a fresh chat and the
  prior assistant message id when continuing. The site's first-send path does
  call `POST /api/v1/chats/new` before the first completion.
- **`POST /api/v1/chats/new` live probes (guest bearer from
  `GET /api/v1/auths/`, 200, role guest).** Without a bearer 403
  `{"detail":"Not authenticated"}`, bad bearer 401. The site's full body
  answered 200; the minimal `{chat:{id,title,models}}` answered 200, and with
  only four headers (`accept, content-type, accept-language, authorization`)
  also 200: the server replaces the client `id` with its own uuid in `id` and
  `chat.id`. A wrong body shape (`{"title":...}`) is a 400 (bleed-ai PR #1
  defect 9). Response keys: `id, user_id, title, chat, updated_at, created_at,
  share_id, archived, pinned, meta, folder_id, message_version, type,
  project_id, im_context`.
- **Earlier evidence pointing the same way.** GLM-Free-API issue #42
  (`web_search` always false, `auto_web_search` the working toggle, advanced
  search = `mcp_servers: ["advanced-search"]`), issue #11 (search errors with
  `web_search: true`; "plausible that one cause is that we call the api
  directly without creating a new chat session"), and `zai-bridge/zai.js`
  L385-397: a post-generation persistence error after content is ignored
  (`// Post-generation persistence error on guest account - ignore since
  content is received`). Magpie #3346 (z.ai mid-reply 502/reset) records the
  same z.ai-side failure class. A browser-captured chat param replayed
  verbatim from node (2026-12-29, `chat-replay.log`) answered `200,
  text/event-stream, bytes: 6346, no error code`, so a node call can pass the
  captcha gate when the param is fresh.
- **Stub-proven, live-confirmed 2026-12-30.** `check-chat.mjs` 1, 3, 3b, 4c, 4d prove the
  body, thread-id and registration shapes on the stub; the user's own hub chat page on
  `bad51a2` then answered completely (see the last bullet). What the hub sends: `params`
  with the catalog defaults, caller sampling overlaid there; `extra: {}`;
  `variables: {}`; one `session_id` uuid per process; thread ids from
  `chatRow.assistantId` (set only when an answer completes) and a per-turn
  user uuid; first-turn `background_tasks`; `web_search: false`,
  `auto_web_search: search`, the `vlm_*` false flags; no `stream_options` or
  `model_item`; `FE_VERSION` default `prod-fe-1.2.126`. A new z.ai chat is
  registered at `/api/v1/chats/new` with the completion credential and the
  egress route, and the server's uuid is the completion's `chat_id` (reused on
  continuations); a refused or unreachable registration falls back to the
  hub's own `chat-<uuid>` id.
- **Live-confirmed 2026-12-30.** The user restarted the hub on `bad51a2` and sent a
  message from their own chat page on 127.0.0.1:5082: "Yep it works" - a complete
  answer where the old body got the 200 partial-text `INTERNAL_ERROR` frame. The
  body/registration alignment was the fix; the error gate was not touched and the
  post-generation persistence reading was not needed.

## 14. 2027-01-01: a fresh hub-minted param is accepted by chat.z.ai (live-confirmed)

- **Setup.** The operator's own hub (`npm run hub:env`, `2de496a` code) on
  `http://127.0.0.1:5082`, a refreshed real minter tab on the hub's own origin
  signed in as `user` (open role), `GET /status/self` showing `online: 1`,
  8 mints since before the first call, `failed: 0`, `tokens: 6`. Pool TTL
  90 s (`GLM_TOKEN_TTL_MS` unset, default cap), `GLM_CAPTCHA_WAIT_MS` unset
  (15000). Upstream `https://chat.z.ai`, `GLM_CHAT_AUTH=open`,
  `GLM_UPSTREAM_KEY` set; `x-glm-key` reported `pool-unverified` on the first
  call and `pool` on the next three (the first answer promoted a contributed
  pool key to `ok`).
- **Four live calls, all `POST /v1/chat/completions` from the hub page**
  (`fetch`, `stream: false`, one short user message, `captchaParam` not sent):
  1. `z.ai/glm-5.3-flash` - HTTP 200, `x-glm-pool: spent`, `x-glm-key: pool-unverified`,
     `x-glm-egress: direct`, no `x-glm-upstream-error`, full folded
     `chat.completion` answer (`"lembas proof ok"`); `tokens` 6 -> 6 (one
     spent, one minted).
  2. `z.ai/glm-5.3-flash` - HTTP 200, `x-glm-pool: spent`, `x-glm-key: pool`,
     full answer (`"proof two"`), 2224 ms; `tokens` 7 -> 5.
  3. `z.ai/glm-5.3` - HTTP 200, `x-glm-pool: spent`, `x-glm-key: pool`,
     full answer (`"proof two"`), 1911 ms; `tokens` 5 -> 4.
  4. after the negative control below: `z.ai/glm-5.3-flash` - HTTP 200,
     `x-glm-pool: spent`, `x-glm-key: pool`, full answer (`"proof three"`),
     2097 ms; `tokens` 7 -> 6.
  All four: no `x-glm-upstream-error`, no `x-glm-model-fallback`, no captcha
  error in the body. `minter.served`/mints climbed 8 -> 10 -> 11 -> 13 with
  `failed: 0` throughout.
- **Negative control.** The same call with a supplied non-widget value
  (`captchaParam: "AAAA..."`, 80 chars, captcha-shaped) answered HTTP 200 with
  `x-glm-pool: supplied`, `x-glm-key: pool`, and
  `x-glm-upstream-error: Captcha verification failed. Please verify again and retry. [FRONTEND_CAPTCHA_REQUIRED]`;
  the body frame carried `captcha_error_type: "verify_failed"`,
  `code: "FRONTEND_CAPTCHA_REQUIRED"`, `verify_code: "F003"`. So the live
  origin was enforcing the gate at the time of the passing calls, and an
  invalid param is refused as `verify_failed`.
- **What this settles.** A param minted in a real browser tab on the hub's own
  origin, held in the pool under the 90 s TTL, attached by the hub as
  `captcha_verify_param` and sent within the window, is accepted by chat.z.ai
  for `glm-5.3-flash` and `glm-5.3` (4 of 4). It does not show what happens when
  a **manually supplied** popup param is sent from a different origin (not
  tested here), nor does it test the signed Aliyun `VerifyIntelligentCaptcha`
  exchange (no RAM keys set, gap 2's signed-verify pass is still open).
- **Hub log.** Not captured for this run: the hub ran in the interactive
  `npm run hub:env` terminal (PID 13648), so `chat -> ... spent a pool entry` /
  `ok, N turn(s) kept` lines were only on that console. The headers and
  `/status/self` snapshots above are the evidence. `docs/guides/PROVE-FRESH-CAPTCHA.md`
  stays the runbook for anyone who needs the log capture.

## 15. 2027-01-01: the stream was z.ai's own shape, not OpenAI's (reported from Tavo)

- **Report.** A Tavo client (OpenAI SDK, `stream: true`, `stream_options.include_usage:
  true`) got `{"type":"chat.completion","data":{"delta_content":"…","phase":"thinking"}}`
  lines back instead of `chat.completion.chunk` frames, so it saw no answer at all.
  A client that replays its own history (Tavo / SillyTavern prepends the whole
  character card) also sends a body past 64 KB.
- **Cause, two in one place.** The hub relayed a `stream: true` caller's body
  verbatim, and chat.z.ai's 200 is its own SSE (`delta_content`, a `phase` per
  frame, `edit_content` + `edit_index` rewrites) - not an OpenAI stream. And
  `replyMeta()` appended every frame's text to one string, `phase: "thinking"`
  included, so a non-stream caller was handed the model's reasoning as the reply.
  The 64 KB `readBody()` cap made the large history a `400 bad json`.
- **What changed (stub-proven, `check-chat.mjs` 4/5, 265 -> 269).**
  `replyMeta()` keeps `thinking` and `content` apart (phase `"thinking"` vs the
  rest; a `choices` content-part array is text too), records a compact frame log
  and the last positive `data.usage`. `openAIStream()` re-encodes an SSE 200 (no
  error frame, not a whole JSON document) into `chat.completion.chunk` frames for
  a `stream: true` caller: a role chunk, `reasoning_content` for thinking,
  `content` for the answer, tool calls merged by `index`, the stream's own
  positive usage on a final empty-choices chunk, `finish_reason`, `[DONE]`.
  `nonStreamBody()` returns the answer without the reasoning and carries the
  real `usage` when it is positive. A `1 MB` chat body ceiling
  (`readBody(req, CHAT_BODY_LIMIT)`) takes the caller's replayed history.
  An error status, a 200 error frame, a whole JSON body and a body with no
  readable text are still relayed as before.
- **Not proven live.** No live Tavo-shaped call has been made through the new
  encoder since the change (the live hub runs `2de496a`+docs; this is a new
  commit). The chunk shape is the OpenAI documented one and is asserted against
  the stub; `phase: "thinking"` -> `reasoning_content` is the observed live frame
  shape from the report above.
- **Not changed.** The
  upstream body still asks for `stream: true` (REQ-60), and the hub still reads
  the whole upstream body before answering - even `stream: true` arrives in one
  piece, it is not an incremental proxy.

## 16. 2027-01-01: `stop` and the penalties, sent the site's way and tested live

- **What the site's client does.** `ChatPage` (prod-hk 1.2.118-1.2.131) builds
  `params: {...params, format, keep_alive, stop: stops.map(decodeURIComponent)}`
  and puts `reasoning_effort` inside `features` beside `enable_thinking`, never
  at the body top level (`capabilities.reasoning_effort: true` for all three
  models, the client's own default `"max"`). No client bundle read carries
  `presence_penalty`/`frequency_penalty` anywhere, and the catalog's
  `info.params` lists only `max_tokens, temperature, top_p`.
- **What changed (stub-proven, `check-chat.mjs` 269 -> 276).** A caller `stop`
  (string or array) is normalized to the array the site sends and put at
  `params.stop`; an empty list sends nothing. A finite `presence_penalty` /
  `frequency_penalty` rides `params` as sent; a non-number is dropped rather
  than stringified onto the wire. `reasoning_effort` rides `features`, and
  `none`/`minimal` turn thinking off while any other value turns it on.
- **Live test, through a second hub on the same code (port 5083, `.env`, browser
  minter tab, guest token contributed).** The live pool in that hub is the one
  witness available: `GLM_UPSTREAM_KEY` in `.env` is `#`-commented out, so
  `node --env-file` parses it as empty and the hub has no key except a
  contributed one.
  1. `stop` attached: `z.ai/glm-5.3-flash`, "Count 1..10", `stop: ["9"]` ->
     HTTP 200, no upstream error, **the whole `1, 2, 3, 4, 5, 6, 7, 8, 9, 10`
     came back**; the same with `stop: ["5"]`, `["gamma"]`, `["BANANA"]`,
     `["END"]`, `["\n"]`, and on `z.ai/glm-5.3` and on a `stream: true` call.
     Each was compared with the same prompt and no `stop` in the same session:
     identical answers. chat.z.ai **accepts** `params.stop` and **does not
     truncate on it**.
  2. Penalties: a call with `presence_penalty: 0` / `frequency_penalty: 0` was
     refused by the captcha gate (`verify_failed`, its own single-use window),
     with the same result for one attempt on `reasoning_effort: "low"` before
     the guest account hit `FEATURE_QUOTA_EXCEEDED`. So the penalty wire shape
     is **not** live-confirmed either way: unknown rather than wrong.
- **What this settles, and what it does not.** The hub copies the caller's
  values onto the site's own field names, which is all a proxy can honestly do;
  a value chat.z.ai chooses to ignore is the upstream's decision, and nothing
  here re-applies a stop cut itself (that would be editing an answer). Effort
  remains declared, not proven in effect.
- **Tooling note.** `.env` is an `*_FILE`-free list of 17 names where
  `GLM_UPSTREAM_KEY`, `GLM_CHAT_AUTH`, `GLM_ZAI_REFRESH_COOKIE` and
  `GLM_ZAI_SESSION_MODE` are `#`-commented out; `node --env-file` treats a
  commented-out key as an empty string rather than absent (`GLM_CHAT_AUTH`
  parses as `''`). A run that needs a key needs one contributed through
  `/upstream/keys` or an uncommented line.
