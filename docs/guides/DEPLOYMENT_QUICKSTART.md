# Free-Tier Deployment Quickstart

This guide maps the five gaps in `docs/start/START-HERE.md` to credential sources and local checks. The hub itself has no runtime dependencies; external APIs may charge after a trial or outside their free models. Costs, quotas and console layouts change, so verify them at the linked official sources. Details are in `../research/FREE_TIER_RESEARCH.md`.

| Gap | Need | What is actually free | Verification |
|---|---|---|---|
| 1. chat.z.ai token | Bearer token for `GLM_UPSTREAM_KEY` | Sign up at <https://z.ai/>. A developer key (`https://z.ai/manage-apikey/apikey-list`; the old `https://z.ai/manage/apikey` is 404) talks to `https://api.z.ai/api/paas/v4`, where the Flash models are free (through this hub that base needs `GLM_ZAI_PATH=/chat/completions` and is unproven live). The default `https://chat.z.ai` wire wants a chat.z.ai web session bearer instead - see the probe log. | `node doctor.mjs live` after setting `GLM_UPSTREAM` and `GLM_UPSTREAM_KEY` in the environment. |
| 2. Aliyun scene | Scene id and prefix in the Captcha 2.0 console | No standing free quota. Trial packs may exist at <https://free.aliyun.com>; pay-as-you-go is a fraction of a cent per verification. | Mint a param in a real browser, then use admin `POST /captcha/verify` and read `/status`. |
| 3. Suffix features | Same token as gap 1, one model id per suffix | No extra credential. | `node doctor.mjs live z.ai/glm-5.3-think`, plus the `-search` and `-deepresearch` ids. Record each body and judge whether the feature fired. |
| 4. Minter tab stability | Real browser tab and half an hour | Local test, no credential. | Watch `minter.served` climb with no reconnect lines; check the 390 px layout. |
| 5. chatglm.cn token | Bearer token for `GLM_UPSTREAM_KEY`, used with a `cn/…` model | <https://bigmodel.cn/>; requires +86 phone. Eight or more models were free on 2026-11-26, flagships were 限时免费, a 30-day 体验金 and 5M tokens with real-name auth. Check the current pricing table. | `node doctor.mjs live cn/glm-5.3` after setting the environment. |

## Set environment values before running `doctor.mjs`

`node doctor.mjs live [model]` takes only an optional model id. It reads `GLM_UPSTREAM` and `GLM_UPSTREAM_KEY` from the environment. On Windows PowerShell:

```powershell
$env:GLM_UPSTREAM='https://chat.z.ai'
$env:GLM_UPSTREAM_KEY='<your-key>'
node doctor.mjs live
```

The command starts its own hub, makes one real call and prints `PROVEN` or the refusal it received. It does not see a token contributed through a browser to another hub.

## Optional: the email+password account kind

Tokens are not the only credential the pool takes. An **email+password account**
(`DECISION-09`) lets the hub re-login by itself when the upstream refuses its
session — the password is held in memory and spent only on the login exchange.

A held token is refreshed through `GLM_ZAI_REFRESH_URL` first (POST `{}` with
the token as a bearer and `X-WebUI-CSRF: 1`, no password re-sent); only when
that refuses does the login run, carrying a `captcha_verify_param` from the
minted pool.

Two ways in:

- **As the operator:** set `GLM_ZAI_ACCOUNT_EMAIL` / `GLM_ZAI_ACCOUNT_PASSWORD`
  and declare the exchanges — `GLM_ZAI_LOGIN_URL` (the URL the hub POSTs
  `{email, password, captcha_verify_param}` to), `GLM_ZAI_REFRESH_URL` (the
  URL a held token is renewed at) and `GLM_ZAI_TOKEN_FIELD` (the response
  field the token is read from, flat or under `data`). No vendor login path
  is hardcoded here; the declaration is yours to make, and a source with none
  refuses account contributions with a `501` rather than guessing.
- **As any signed-in visitor:** the dashboard's Accounts tab takes an email and
  a password (throwaway addresses work), then draws a visible captcha widget.
  The credentials are sent only after it solves, with the solved param attached;
  the hub proves them by really calling the source's declared login, spending
  that param rather than a minted pool entry. A login that answers no token
  stores nothing. A visitor brings credentials, never the contract. The widget
  answers once per page load, so a second contribution asks for a reload.

If a visitor reports a **501** on that form, the cause is on this side: that
source has no `GLM_*_LOGIN_URL` set on the running hub. Set it (and restart) —
their email and password were fine, the format checks passed, and nothing was
stored.

If instead they report a **400** whose text mentions a **404** or **405** from
"the declared login URL": the variable is set but that address is not a login
endpoint (a typo, a path that does not exist, the bare origin, or a page that
only accepts another verb). The hub POSTs `{email, password}` (plus
`captcha_verify_param` when a minted entry is available) to exactly that URL
and reads the token field (`GLM_*_TOKEN_FIELD`, default `token`, flat or under
`data`) from the JSON answer. A held token is first sent to `GLM_*_REFRESH_URL`
when that is declared (the chat.z.ai value is
`https://chat.z.ai/api/v1/auths/refresh`); only a refused refresh runs the login. Fix the URL, or the note — nothing about the visitor's credentials
was judged and nothing was stored.

Verify either way on `/status` (admin): the `upstreamAccounts` row flips to
`hasToken: true` on first use, `refreshes` climbing means a held token was
renewed without re-sending the password, and `relogins` climbing means the
account fell back to its declared login.

## Gap 1 and gap 3: chat.z.ai

1. Sign up at <https://z.ai/model-api>. No payment card is needed for the free models.
2. Two origins, two key kinds. `https://z.ai/manage/apikey` answers 404; developer keys are at <https://z.ai/manage-apikey/apikey-list> and are used against `https://api.z.ai/api/paas/v4` (or `/api/coding/paas/v4`), so set `GLM_UPSTREAM` to that base and `GLM_ZAI_PATH=/chat/completions` if you bring a developer key - the hub appends the source path (`origin.path`) to `GLM_UPSTREAM`, and that combination is unproven live (the body and signature headers are still chat.z.ai-shaped). For the default `GLM_UPSTREAM=https://chat.z.ai` the key is a chat.z.ai web session bearer (the `token` in the site's Local Storage) or a contributed bearer - not an `api.z.ai` developer key. Guest sessions only reach `glm-5.3-flash`, and only with a captcha param. See `../research/2026-12-22-live-zai-probe-log.md`.
3. Set `GLM_UPSTREAM` and `GLM_UPSTREAM_KEY=<key>` in the shell or `.env`.
4. Run `node doctor.mjs live`. A pass prints `PROVEN` and a 200 completion body. Note that chat.z.ai answers HTTP 200 with an SSE error envelope (e.g. "Model not available for current user level" code 403) when it refuses; the hub counts that as a failure, names it in `x-glm-upstream-error`, and `doctor.mjs live` reports the reason rather than a pass.
5. Repeat with `node doctor.mjs live z.ai/glm-5.3-think`, `z.ai/glm-5.3-search` and `z.ai/glm-5.3-deepresearch`. Record each response body and decide whether the suffix visibly did anything. The hub sets a feature flag; it cannot prove the upstream acted on it.

There is no `GLM_CHAT_SUFFIX` variable. A suffix is part of the model id.

## Gap 2: Aliyun Captcha

1. Sign up at <https://www.alibabacloud.com/product/captcha>. Check <https://free.aliyun.com> for current trial packs. Pricing is pay-as-you-go; there is no standing free quota.
2. In the Captcha 2.0 console, create a Scene in the region you will use. For the intl edition that is Singapore (`sgp`). Record the Scene ID and client prefix. The z.ai values observed in its SDK are scene `didk33e0` and prefix `no8xfe` for the chat popup, and scene `36qgs6xb` for the sign-in embed widget; the Accounts-tab account form pins `36qgs6xb` with `mode 'embed'` for `z.ai`.
3. Put those values in `.env`. Add a RAM user's AccessKey pair (policy `AliyunYundunAFSFullAccess`) from the Aliyun console so the hub calls the signed `VerifyIntelligentCaptcha` API instead of the unsigned fallback Aliyun refuses:

   ```bash
   GLM_CAPTCHA_SCENE=<your-scene-id>
   GLM_CAPTCHA_PREFIX=<your-prefix>
   GLM_CAPTCHA_REGION=sgp
   GLM_CAPTCHA_ACCESS_KEY=<RAM AccessKey id>
   GLM_CAPTCHA_SECRET_KEY=<RAM AccessKey secret>
   ```

4. Start the hub with `npm run hub:env`, sign in as admin, open a real minter tab and wait for a minted param to enter the pool. The startup line should read `captcha verify: signed VerifyIntelligentCaptcha (ACS3-HMAC-SHA256) at captcha.ap-southeast-1.aliyuncs.com — region sgp`; a line saying `WARNING` means the keys were not read.
5. Sign in as admin and `POST /captcha/verify` with `{fp, value}` from `/tokens?all=1`, or `{param}` with the serialized value. The route requires an admin session. `/status` reports the captcha counters.

With both RAM keys set, the hub signs a `VerifyIntelligentCaptcha` call (2023-03-05, ACS3-HMAC-SHA256, `server/aliyun-sign.mjs`) against the endpoint that matches `GLM_CAPTCHA_REGION` (`sgp` → `captcha.ap-southeast-1.aliyuncs.com`, `cn` → `captcha.cn-shanghai.aliyuncs.com`; `GLM_CAPTCHA_VERIFY_HOST` overrides it for a stub). Only `VerifyResult: true` with `VerifyCode: T001` counts as valid; `T002`/`T005` and an API error or timeout leave the value `unverified`, never valid. With the keys unset the hub falls back to an unsigned POST of `{sceneId, appkey, data}` to `GLM_CAPTCHA_VERIFY_URL`, which the live Aliyun host refuses; that path stays for local stubs. Setting only one of the pair turns signing off and leaves every source idle with the reason. The keys are never published on `/status` or `/config`, nor logged. See `../research/FREE_TIER_RESEARCH.md` §1.

The z.ai scene (`didk33e0`) ends real mints at `captcha mint timeout` in this repo. A scene from your own console is part of what closes this gap. The Account form pins the sign-in embed scene `36qgs6xb` for `z.ai` (`public/accounts.js`); it is not claimed to mint in the minter page.

To test whether chat.z.ai accepts a param minted by the hub's own minter tab (within Aliyun's 90 s window), follow [PROVE-FRESH-CAPTCHA.md](PROVE-FRESH-CAPTCHA.md).

## Gap 4: minter tab stability

No credential needed. Start the hub with `npm run hub:env`, open `http://127.0.0.1:5082/` in a real unminimised tab, sign in and open the minter. Watch `minter.served` in `/status` or the panel for 30 minutes. Reconnect lines mean a failed run. Capture a 390 px screenshot and name the elements that differ from the desktop layout, as described in `docs/archive/HANDOFF.md` gap 4.

## Gap 5: chatglm.cn

1. Sign up at <https://bigmodel.cn/> with a +86 phone number.
2. Create a standard API key at <https://bigmodel.cn/usercenter/proj-mgmt/apikeys>. It has the form `id.secret`. A GLM Coding Plan key returns error 1315 here.
3. Check the pricing table at <https://docs.bigmodel.cn/cn/guide/start/model-overview>. Limited-time free models may revert to paid.
4. Set the environment before the check:

   ```powershell
   $env:GLM_UPSTREAM='https://chatglm.cn'
   $env:GLM_UPSTREAM_KEY='id.secret'
   node doctor.mjs live cn/glm-5.3
   ```

   Use a dot in the model id (`cn/glm-5.3`, not `cn/glm-5-3`). A pass prints `PROVEN` and a 200 body.

## Commands worth knowing

```bash
node doctor.mjs                  # what this machine has and what each gap needs
node doctor.mjs live             # one real z.ai call
node doctor.mjs live cn/glm-5.3  # one real chatglm.cn call
npm run check                    # structural, type and behavioural checks
```

There is no `npm run doctor` or `npm run doctor:live` script. `npm run hub:env` starts the hub from `.env`; `npm run hub` ignores `.env`.

## `.env` template

```bash
# Choose the upstream whose key you are using.
GLM_UPSTREAM=https://chat.z.ai
GLM_UPSTREAM_KEY=<key>

GLM_CAPTCHA_SCENE=<your-scene-id>
GLM_CAPTCHA_PREFIX=<your-prefix>
GLM_CAPTCHA_REGION=sgp

# Optional. Bare host:port, no socks5:// scheme.
# Chat forwards and the upstream-key probe use these routes; captcha calls stay direct.
# GLM_EGRESS_ROUTES=127.0.0.1:9050
# GLM_EGRESS_MODE=proxy

# Optional. Keep the people directory and unexpired minted params across restarts.
# GLM_STATE_FILE=../glm-state/people.json
```

Pin role keys, `SESSION_SECRET`, `GLM_PUBLIC_URL` and `GLM_TRUST_PROXY` for a longer-lived deployment. The annotated list is in `.env.example`; the reasons are in `README_REFERENCE.md` under "Deploying it".

## Gotchas

- z.ai rate limits return 1302, 1308, 1310 or 1313. Free models have modest concurrency.
- GLM-5.3-Flash is free on bigmodel.cn at the time of research but paid on z.ai.
- Aliyun has no standing free quota. Overdue payment by more than 7 days can delete configs.
- Scene region and `GLM_CAPTCHA_REGION` must agree.
- chatglm.cn needs +86 SMS verification. Overseas users generally use chat.z.ai.
- A generated role key lasts one process lifetime. Pin `GLM_KEYS` or use a state file for identity that survives restarts.
- Tor SOCKS5 routes are free but exit IPs are widely blocked. The repo routes only chat forwards and the shared-token probe.

## After the gaps close

The five gaps cover credentials and observation. They do not turn the hub into a hosted service. You still choose one always-on process, one volume and a TLS terminator; see [`DEPLOYMENT.md`](DEPLOYMENT.md) for host-by-host steps and the reference manual "Deploying it" section for the reasons, then read the checked evidence in [`HANDOFF.md`](../archive/HANDOFF.md). This ledger is historical; newer practical guidance lives in `docs/guides/`. `docs/guides/INSTRUCTION.md` has the operator checklist.

Research source: `docs/research/FREE_TIER_RESEARCH.md`. Verification: `node doctor.mjs` and `node doctor.mjs live`. For the system itself, read `docs/start/START-HERE.md`, `docs/archive/HANDOFF.md` and `docs/reference/README_REFERENCE.md`.
