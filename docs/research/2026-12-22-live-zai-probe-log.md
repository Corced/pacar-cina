# Live z.ai probe log - 2026-12-22

A dated record of what the live `chat.z.ai` endpoints actually answered, why the
hub's account form and chat call failed against them, and what changed in the
code afterwards. Probes used a guest token and public bundles only; no account
password, session token or Aliyun key appears here.

## 1. Sign-in 400 was a captcha scene mismatch

- `POST https://chat.z.ai/api/v1/auths/signin` with `{email, password}` and
  again with any `captcha_verify_param` answered **400**
  `{"detail":"The captcha verification failed."}`. An empty body answered 422
  naming `AppLoginEnvelope.device_id`, so the shape was right and the captcha
  was being refused.
- The web client's `Vce` posts exactly `{email, password, captcha_verify_param}`
  and carries no `device_id`, which confirms the 400 is the captcha rejection.
- z.ai's frontend `prod-fe-1.2.110`, `captcha-D0LVr3lQ.js`:
  - `36qgs6xb` is the **embed** scene used by the minter (the hub's own
    `GLM_CAPTCHA_SCENE` default, `didk33e0`, is the popup scene z.ai's own
    minter uses).
  - `didk33e0` on `chat.z.ai` (else `xswyjefn`) is the **popup** the sign-in
    page initialises on `#captcha-element` via `q.SCENE_ID`.
  - `1nl1cfkp` is the SMS send-code widget.
- `public/accounts.js` pinned `ACCOUNT_SCENE = { 'z.ai': '36qgs6xb', cn: '' }`,
  so the account form solved the wrong scene and every login was refused.
  **Fix:** `ACCOUNT_SCENE` for `z.ai` is now `didk33e0`.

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

## 5. Not proven live

- No chat success was observed: the contributed bearer held in hub memory was
  an expired chat.z.ai session (`ACCESS_TOKEN_EXPIRED`), and no RAM Aliyun
  AccessKey pair was available, so the signed `VerifyIntelligentCaptcha` call
  and 9Router remain untested against the live services.
