# Free-Tier Research: GLM2API Deployment Dependencies

Researched 2026-11-26; reviewed against the implementation on 2026-11-27; chat.z.ai credential kind re-probed 2026-12-23 (see [`2026-12-22-live-zai-probe-log.md`](2026-12-22-live-zai-probe-log.md)). External prices, quotas and console layouts change without notice. Verify them at the linked official sources before relying on them.

This file records third-party facts and how they meet this repo. It is not an operator runbook. For commands and environment values, read [`DEPLOYMENT_QUICKSTART.md`](../guides/DEPLOYMENT_QUICKSTART.md) and [`README_REFERENCE.md`](../reference/README_REFERENCE.md).

Services covered:

1. [Aliyun Captcha 2.0](#1-aliyun-captcha-20)
2. [chat.z.ai OpenAI-compatible API](#2-chatzai-openai-compatible-api)
3. [chatglm.cn / Zhipu bigmodel.cn token](#3-chatglmcn--zhipu-bigmodelcn)
4. [Tor / SOCKS5 proxies for outbound routing](#4-tor--socks5-proxies)

---

## 1. Aliyun Captcha 2.0

**What it is:** Alibaba Cloud's managed CAPTCHA service (slider / intelligent captcha). The browser widget mints a serialized captcha param; the hub can send that param to Aliyun for verification.

**Official signup / console:** <https://www.alibabacloud.com/product/captcha> - activation page: <https://common-buy.alibabacloud.com/?commodityCode=waf_captchav2_public_intl>

**Free tier facts:**

- Billed **pay-as-you-go** by verification count; resource plans are pre-paid packs. There is **no permanent free quota**. Low volume costs a fraction of a cent per verification, but it is not free.
  - Billing overview: <https://www.alibabacloud.com/help/en/captcha/captcha2-0/billing-of-captcha-2-0>
  - Resource plans: <https://www.alibabacloud.com/help/en/captcha/captcha2-0/purchase-resource-plans>
- New accounts may receive **free trial resource packs** at <https://free.aliyun.com> (search "Captcha 2.0"). Terms vary by campaign.
- If payment is overdue by more than 7 days, Captcha 2.0 configs may be deleted with no recovery (billing page above).
- Existing resource plans remain valid when a new one is bought; the new plan starts after the old one expires.

**What this repo actually uses:**

| Env var | Looks like | Notes |
|---|---|---|
| `GLM_CAPTCHA_APPKEY` | `3795d28242a11619bc25f786f84e53d4` | The Aliyun appkey the z.ai SDK uses for `sgp`, read from its own `Mt` table in `AliyunCaptcha.js`. Public by design: it ships to every browser. |
| `GLM_CAPTCHA_SCENE` | `didk33e0` | The z.ai chat-completion popup scene used by the hub's minter/widget (`ChatPage` imports it; verified 2026-12-23). A scene id created in your own console also works. The Accounts-tab email+password form draws the **sign-in** embed scene `36qgs6xb` (`AuthPage` imports it, mode `embed`, no button; pinned in `public/accounts.js` over `GLM_MINT_SCENE`); a param solved for another scene is refused by the site that asked for it. `1nl1cfkp` is the SMS send-code widget. |
| `GLM_CAPTCHA_PREFIX` | `no8xfe` | Widget element-id prefix. |
| `GLM_CAPTCHA_REGION` | `sgp` | Widget region: `cn-hangzhou` or `sgp`. With the RAM keys set it also picks the signed verify endpoint: `sgp` → `captcha.ap-southeast-1.aliyuncs.com`, `cn` → `captcha.cn-shanghai.aliyuncs.com`. |
| `GLM_CAPTCHA_ACCESS_KEY` / `GLM_CAPTCHA_SECRET_KEY` | RAM AccessKey pair | Optional. A RAM user carrying `AliyunYundunAFSFullAccess`. With both set the hub signs `VerifyIntelligentCaptcha` (2023-03-05, ACS3-HMAC-SHA256) with `server/aliyun-sign.mjs`. Unset or half-set: signing is off. |
| `GLM_CAPTCHA_VERIFY_HOST` | — | Overrides the signed endpoint host (scheme optional), e.g. a local stub. |
| `GLM_CAPTCHA_VERIFY_URL` | `https://captcha.aliyuncs.com/captcha/v3/verify` | The **unsigned** legacy fallback, used only when the RAM keys are absent: POSTs `{sceneId, appkey, data}`. The old `captcha.aliyun.com` host is NXDOMAIN; the live host refuses an unsigned call, so it answers `unverified`, never a verdict. |

`verifyCaptchaParam()` in `server/hub.mjs` picks one of two transports by configuration, never by guesswork. With both RAM keys set it calls `VerifyIntelligentCaptcha` (ACS3-HMAC-SHA256) at the endpoint for `GLM_CAPTCHA_REGION`, sending `CaptchaVerifyParam` and `SceneId` as form fields, and counts a value valid only when `Success === true`, `VerifyResult === true` and `VerifyCode === 'T001'`; `VerifyResult: false` (T002, T005, F0xx) is `invalid`, and a non-T001 pass, an API error, a non-2xx status (403 RAM/account, 500) or an 8 s timeout is `unverified` — the hub does not follow Aliyun's "fail open on 5xx" advice for a login gate. Without the keys it POSTs `{sceneId, appkey, data}` to `GLM_CAPTCHA_VERIFY_URL` and treats code `100` as valid, which is what the local stubs answer. The unsigned path is a fallback, not a verdict against the live host.

**Gotchas:**

- Intl and China editions have separate consoles and configs. `sgp` is intl-only. A scene id and `GLM_CAPTCHA_REGION` must agree.
- An overdue account can lose its configs. Set a balance alert if you rely on pay-as-you-go.
- A `500 InternalError` from Aliyun leaves the donation `unverified`; the hub does not silently treat it as valid.

RAM policy docs, for reference: <https://www.alibabacloud.com/help/en/captcha/captcha2-0/grant-permissions-to-a-ram-user>. Signed server-side verify API: <https://www.alibabacloud.com/help/en/captcha/captcha2-0/integrate-server-side-verification-code>.

---

## 2. chat.z.ai OpenAI-compatible API

**What it is:** Z.ai's hosted GLM models, exposed through an OpenAI-compatible API. This repo's `z.ai/…` model ids target `https://chat.z.ai/api/v2/chat/completions` by default.

**Official docs:** <https://docs.z.ai/> - pricing: <https://docs.z.ai/guides/overview/pricing> - API keys: <https://z.ai/manage-apikey/apikey-list> (`https://z.ai/manage/apikey` answers 404, checked 2026-12-23)

**Free tier facts, as researched on 2026-11-26:**

| Model | Price (in / out per 1M tokens) |
|---|---|
| GLM-4.7-Flash | **Free** |
| GLM-4.5-Flash | **Free** |
| GLM-4.6V-Flash | **Free** |
| GLM-5.3-Flash | $0.15 / $0.50 |
| GLM-5.3-FlashX | $0.37 / $1.25 |
| GLM-5.3 | $1.40 / $4.40 |

- Cached-input storage is limited-time free on paid models.
- Sign-up credit is campaign-based; it is not a standing free tier.

**GLM Coding Plan** is a subscription, not free. Legacy Plan V2 quotas: Lite about 80 prompts / 5 h and 400 / week; Pro about 400 / 5 h and 2,000 / week; Max about 1,600 / 5 h and 8,000 / week. Peak hours count more; off-peak counts less. Promo Nov 24 to Dec 24 2026 halves GLM-5.3-Flash consumption.
- Docs: <https://docs.z.ai/devpack/overview> - quotas: <https://docs.z.ai/devpack/tool/quota-consumption>

**Credential format:**

- A developer API key from <https://z.ai/manage-apikey/apikey-list> is sent as `Authorization: Bearer <key>` to the developer API bases below, not to the chat.z.ai web wire: the web wire (`/api/v2/chat/completions`) wants a chat.z.ai web session bearer (the `token` in the site's Local Storage). This repo sends `GLM_UPSTREAM_KEY` as a bearer token to `GLM_UPSTREAM`, plus `x-fe-version`, `x-region` and a request signature from `GLM_SIGN_SALT`. It does not carry a chat.z.ai web session cookie.
- Live probe 2026-12-23 (guest token, captured frames in [`2026-12-22-live-zai-probe-log.md`](2026-12-22-live-zai-probe-log.md)): `POST https://chat.z.ai/api/v2/chat/completions` answered **HTTP 200 `text/event-stream` even for `stream:false`**. Refusals arrived as a `type: "chat:completion"` error envelope: `glm-5.3`/`glm-5.2`/`glm-4.7`/`glm-5`/`glm-4-flash` on a guest answer `{"detail":"Model not available for current user level","code":403}`, and `glm-5.3-flash` answers `FRONTEND_CAPTCHA_REQUIRED` (`captcha_error_type: missing_param`) unless a valid `captcha_verify_param` is attached. Other model ids answered HTTP 500 `text/plain`; no auth -> 403, a bogus bearer -> 401, an expired session -> 401 `ACCESS_TOKEN_EXPIRED`. The hub reads that envelope, counts the call failed with no turn kept, names the reason in `x-glm-upstream-error`, and the contribute-time probe records such a 200 as `unverified`, never `ok`. Later on 2026-12-23 the same path answered **HTTP 405 with an Aliyun WAF HTML page** (`data-spm="a3c0e"`), for POST and GET with or without auth; `/api/chat/completions` and `/api/agent/v1/chat/completions` answered 404 JSON. The hub relays an HTML answer verbatim as a WAF/edge block, never blames a credential for it, and `public/chat.js` says so.
- Official API bases are `https://api.z.ai/api/paas/v4` (standard) and `https://api.z.ai/api/coding/paas/v4` (Coding Plan). The Coding Plan URL bills the account balance without an active plan. Source: <https://docs.z.ai/devpack/tool/coding-plan-endpoint>.
- Pointing this hub at those bases is unproven live. The hub appends the source path to `GLM_UPSTREAM` (`origin.path`, `GLM_ZAI_PATH`), so a developer key needs `GLM_UPSTREAM=https://api.z.ai/api/paas/v4` plus `GLM_ZAI_PATH=/chat/completions`; it still sends the chat.z.ai-shaped body and signature headers (`x-fe-version`, `x-region`, `x-signature`). A live call without a key is refused at auth (401) before routing, so the path is reachable but not exercised end to end here.
- `chat.z.ai` and `api.z.ai` have separate sessions and terms. The default origin here is the web origin, with no SLA.

**Error codes from the official docs** (<https://docs.z.ai/api-reference/overview/error-code>): 1302 rate limit, 1308 usage limit, 1310 weekly or monthly cap, 1313 fair-usage frequency limit.

**Gotchas:**

- The three Flash models are the standing free tier on z.ai. GLM-5.3-Flash is paid there despite being free on bigmodel.cn at the time of research.
- Weekly and fair-use caps apply to paid accounts too.
- The web-origin path can change without notice.

---

## 3. chatglm.cn / Zhipu bigmodel.cn

**What it is:** Zhipu AI's China-facing platform (`bigmodel.cn`, `open.bigmodel.cn`) and its chat product `chatglm.cn`. This repo's `cn/…` model ids target `https://chatglm.cn/api/v1/chat/completions` by default.

**Official docs:** <https://docs.bigmodel.cn/> - pricing: <https://docs.bigmodel.cn/cn/guide/start/model-overview> - keys: <https://bigmodel.cn/usercenter/proj-mgmt/apikeys>

**Free tier facts, as researched on 2026-11-26:**

- Outright free (免费): GLM-4.7-Flash, GLM-4-Flash-250414, GLM-Z1-Flash, GLM-4.6V-Flash, GLM-4V-Flash, GLM-4.1V-Thinking-Flash, CogView-3-Flash, CogVideoX-Flash.
- Limited-time free (限时免费): GLM-5.3, GLM-5.3-Flash, GLM-5.3-FlashX, GLM-5.2, GLM-5.1, GLM-5-Turbo, GLM-5, GLM-4.7, GLM-4.5-Air, GLM-4.6V, GLM-OCR. These can revert to paid at any time. Cache-hit pricing is already paid even while generation is 限时免费.
- Trial credit (体验金) is valid for 30 days by default and can only be spent on model API calls. Source: <https://docs.bigmodel.cn/cn/terms/recharge-agreement> (section 2.3).
- Real-name verification grants 5 million free tokens and is required for Batch API. Source: <https://docs.bigmodel.cn/cn/faq/batch-api-issues>. Regular API calls do not require it: <https://docs.bigmodel.cn/cn/faq/authentication-issues>.
- Account balance is consumed in this order: trial credit, resource packs, cash.

**Credential format:**

- An API key from <https://bigmodel.cn/usercenter/proj-mgmt/apikeys> has the form `id.secret` and is sent as `Authorization: Bearer <key>`.
- Since 2026-10-16, standard keys and GLM Coding Plan keys are separate. Using the wrong type returns error 1315. Source: <https://docs.bigmodel.cn/cn/guide/start/api-key>.
- Official API bases: `https://open.bigmodel.cn/api/paas/v4` (standard), `https://open.bigmodel.cn/api/coding/paas/v4` (Coding Plan), `https://open.bigmodel.cn/api/anthropic`. The repo's default `cn/` origin is the web origin, not these API bases.
- Signup needs a +86 phone number in practice. Overseas users usually use z.ai instead.
- Per-model concurrency is account-specific: <https://bigmodel.cn/usercenter/proj-mgmt/rate-limits>.

---

## 4. Tor / SOCKS5 proxies

**What it is:** Tor exposes a free local SOCKS5 endpoint. This repo can route selected outbound calls through SOCKS5 endpoints listed in `GLM_EGRESS_ROUTES`.

**Official docs:**

- Tor manual: <https://2019.www.torproject.org/docs/tor-manual.html.en> (2019 snapshot)
- Circumvention / bridges: <https://support.torproject.org/censorship/>
- Download: <https://www.torproject.org/download/>

**Free tier facts:**

- Tor is free and open source. No account and no quota.
- Default SOCKS5 port is `9050` on 127.0.0.1 (`SocksPort 9050`).
- Multiple `SocksPort` lines create separate circuits. `HTTPTunnelPort 8118` serves clients that only speak HTTP CONNECT.

**Repo configuration:**

```bash
GLM_EGRESS_ROUTES=127.0.0.1:9050
GLM_EGRESS_MODE=proxy
```

`GLM_EGRESS_ROUTES` is a comma-separated list of bare `host:port` values. There is no `socks5://` scheme and there is no `GLM_PROXY_URL`. One route is picked per call, round-robin. A failed handshake marks that route dead for `GLM_EGRESS_DEAD_MS` and the call falls back to direct with `x-glm-egress: direct-fallback`.

Only chat forwards and the shared upstream-key probe are routed. Captcha verification, the donation exchange and `/status`-style calls stay direct. `server/hub.mjs` states this in `/status.egress.note`.

**Bridges and obfs4, when Tor itself is blocked:**

```tor
UseBridges 1
Bridge obfs4 <ip>:<port> <fingerprint> cert=<cert> iat-mode=0
ClientTransportPlugin obfs4 exec /usr/bin/obfs4proxy
```

- Bridge generator: <https://bridges.torproject.org> or `bridges@torproject.org`.
- obfs4: <https://community.torproject.org/pluggable-transports/obfs4/>

**Gotchas:**

- Tor exit IPs are heavily blocked by anti-abuse systems. Expect captchas and 403s on chat.z.ai; Aliyun captcha verification stays direct.
- Circuit routing adds latency.
- Tor SOCKS5 proxies TCP streams only.
- Windows Tor Expert Bundle: <https://www.torproject.org/download/tor/>.
- Running a Tor client is legal in most jurisdictions. Running an exit relay from a cloud provider usually violates the provider's acceptable-use policy.
- Public free proxy lists are unreliable and sniffable. For production, a paid SOCKS5 service is safer than either.

---

## Summary table

| Service | Free tier | Key credential | Repo integration | Primary gotcha |
|---|---|---|---|---|
| Aliyun Captcha 2.0 | Pay-as-you-go, no standing free quota; trial packs may exist | Public appkey + scene id | Browser mints, hub POSTs appkey/scene/param to the verify URL | Region mismatch; captured scene times out |
| chat.z.ai | GLM-4.7-Flash / 4.5-Flash / 4.6V-Flash are free | Bearer API key | `GLM_UPSTREAM`, `GLM_UPSTREAM_KEY`, `x-signature` | 429 codes 1302/1308/1310/1313; no SLA on web origin |
| bigmodel.cn | 8+ models free; flagships 限时免费; 30-day 体验金; 5M tokens with real-name | Bearer key `id.secret` | Same env vars with a `cn/…` model id | Needs +86 phone; error 1315 for wrong key type |
| Tor SOCKS5 | Free, unlimited | None | `GLM_EGRESS_ROUTES=127.0.0.1:9050` | Exit IPs blocked; only chat and key probes are routed |
