# Environment reference

Every variable this repo reads, what each one is for, its default, where a real
value comes from, and whether using it costs money. Two processes, two lists:
the **hub** (`server/hub.mjs`) and **`zai-bridge`**.

Read this with [`README_REFERENCE.md`](README_REFERENCE.md) "Environment
variables" — same values, shorter table — and
[`DEPLOYMENT_QUICKSTART.md`](../guides/DEPLOYMENT_QUICKSTART.md) for the
credential runbooks. Dated third-party facts (prices, quotas) are in
[`FREE_TIER_RESEARCH.md`](../research/FREE_TIER_RESEARCH.md); verify them at the
linked console before relying on them.

**How the file is loaded.** `npm run hub:env` runs
`node --env-file=.env server/hub.mjs`; `npm run hub` ignores `.env` entirely and
reads only the shell. There is no dotenv and no `npm install`. Copy
[`.env.example`](../../.env.example); its header explains which lines are
active (`PORT`, `HOST`) and that a commented line already holds the default —
uncomment only to change it.

**Which are secrets.** `GLM_KEYS`, `GLM_PEOPLE`, `GLM_SUPERADMIN`,
`SESSION_SECRET`, `GLM_UPSTREAM_KEY`, `GLM_CAPTCHA_ACCESS_KEY`,
`GLM_CAPTCHA_SECRET_KEY` and the `*_ACCOUNT_PASSWORD` values are credentials. On
any host, put them in the platform's secret store, not in a committed file. The
Aliyun appkey, scene id and prefix are public by design - the widget ships them
to every browser.

**What you fill in.** Uncomment and give a value to: `GLM_KEYS` (or
`GLM_PEOPLE`/`GLM_SUPERADMIN`), `SESSION_SECRET`, `GLM_UPSTREAM_KEY`,
`GLM_ZAI_ACCOUNT_EMAIL` + `GLM_ZAI_ACCOUNT_PASSWORD` (or the `CN_` pair),
`GLM_CAPTCHA_ACCESS_KEY` + `GLM_CAPTCHA_SECRET_KEY`, and optionally
`GLM_STATE_FILE` and `GLM_EGRESS_ROUTES`. Node's `--env-file` rules:
an unquoted `#` starts a comment even mid-value (quote a value containing `#`),
surrounding quotes are stripped, trailing spaces are trimmed, a variable
already set in the shell wins over the file, and the file is read once at
startup - restart to apply an edit. The account password is trimmed on load.

**What never goes in `.env`.** Entered at runtime instead: contributed upstream
bearer tokens (Accounts tab, `POST /upstream/keys`, memory only), contributed
email+password accounts (`POST /upstream/accounts`, memory only; they inherit
the operator's `GLM_*_LOGIN_URL`/`_REFRESH_URL`/`_TOKEN_FIELD`), people created
by the superadmin (`POST /people`, stored as hashes), donated captcha values
(`POST /tokens`), and the client key a router such as 9Router issues.

---

## 1. Hub: where it listens

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `PORT` | `5082` | TCP port. A platform that injects `PORT` (Render, Koyeb, HF) overrides it; a Docker Space conventionally uses `7860`. | You choose. Free. |
| `HOST` | `127.0.0.1`, or `0.0.0.0` when `NODE_ENV=production` | Listen interface. Loopback so a laptop exposes nothing; a container needs `0.0.0.0` or the platform's router reaches nothing. | You choose. Free. |
| `NODE_ENV` | — | `production` picks `HOST=0.0.0.0` unless `HOST` says otherwise. It changes nothing else. | You choose. Free. |

## 2. Hub: identity and sessions

All of these are invented by you; there is nothing to sign up for.

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `GLM_KEYS` | — (a key per role is generated and printed once) | Role keys as `partner:<secret>,admin:<secret>,superadmin:<secret>`; other role names are ignored. Unpinned keys die with the process, so every restart signs everyone out. | Invent long random strings, e.g. `node -p "require('node:crypto').randomBytes(32).toString('hex')"`. Free. |
| `GLM_SUPERADMIN` | — (generated, printed once) | The seeded superadmin's key — the one account above admin. Pinning it is one way to survive a restart; the state file is the other. | Invent it. Free. |
| `GLM_SUPERADMIN_NAME` | `root` | The seeded superadmin's name, which rides on its sessions, mint sockets and donations. | You choose. Free. |
| `GLM_PEOPLE` | — (no people) | Per-person keys as `name=role:key` triples (`alice=partner:…,bob=admin:…`). The name then rides on that person's sessions. Always wins over the state file, so an env-pinned person cannot be revoked from the panel — remove the variable and restart. | Invent them. Free. |
| `SESSION_SECRET` | — (random per run) | HMAC key for the session cookie. Unset, every restart makes a new one and everyone signs in again; the sessions themselves are memory-only either way. | `node -p "require('node:crypto').randomBytes(32).toString('hex')"`. Free. |
| `GLM_SESSION_TTL_MS` | `86400000` (24 h) | How long one sign-in lasts, enforced server-side on the session's age (the cookie's `Max-Age` is only a hint). | You choose. Free. |
| `GLM_LOGIN_LIMIT` | `15` | Failed key sign-ins from one address allowed per window; the next gets `429` with `retry-after`. | You choose. Free. |
| `GLM_LOGIN_WINDOW_MS` | `60000` | That window, in ms. | You choose. Free. |
| `GLM_LOGIN_CAPTCHA` | off | `1` makes a solved Aliyun widget mandatory on `POST /session` for every role. **Only switch it on with a working Aliyun key pair** — a deploy that cannot reach Aliyun then signs nobody in, including you. Off is key-only sign-in. | Flipping the switch is free; making it pass needs the Aliyun account in §6. |
| `GLM_WS_AUTH` | `required` | `open` allows anonymous mint sockets. The hub logs a loud warning when you do. | You choose. Free. |
| `USER` / `USERNAME` | `operator` | Read only, not set by you: the OS user name shown on `/status`. On Linux `USER`, on Windows `USERNAME`. | Your operating system. Free. |

**State on disk**

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `GLM_STATE_FILE` | — (memory only) | One JSON file holding the people directory, the seeded superadmin and unexpired minted captcha params; written `0600` on every change. It holds names, salts and scrypt hashes — never a key. Keep it **outside** the repo. | A path you own. Lost on restart if you point it at a container's ephemeral disk. Free. |
| `GLM_STATE_DB` | — (no DB) | A local SQLite file that receives the **same** document, for querying without parsing JSON. Written on the same saves as the file (alongside it when both are set, and on its own when only it is set); the newer `savedAt` wins on load and the two are never merged. Needs Node 22.5+ (`node:sqlite`); older runtimes exit at startup with the reason. | A path you own. Free. |
| `GLM_SAVE_DEBOUNCE_MS` | `150` | How long state changes are coalesced before one write. `0` writes immediately on every change (chatty on a slow disk per verify call). | You choose. Free. |

## 3. Hub: the upstream chat relay

Without `GLM_UPSTREAM`, `/v1/chat/completions` answers `501` with the reason.
That is the design, not a misconfiguration.

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `GLM_UPSTREAM` | — (chat 501s) | Where chat forwards — the origin replaces the captured one for **both** sources; the source in the model id still picks the path, so `cn/…` keeps `/api/v1` whatever the origin. | `https://chat.z.ai` for z.ai, `https://chatglm.cn` for bigmodel.cn. Free to set. |
| `GLM_UPSTREAM_KEY` | - (no auth header) | Bearer credential for the upstream. A live pool token wins over it for its own source; `x-glm-key` on the reply says which credential answered. The default origin `https://chat.z.ai` speaks `/api/v2/chat/completions`, so there the key is a chat.z.ai web session bearer (the `token` in the site's Local Storage) or a contributed bearer, **not** an `api.z.ai` developer key; guest sessions only reach `glm-5.3-flash`. | Developer keys: <https://z.ai/manage-apikey/apikey-list> (the old `https://z.ai/manage/apikey` answers 404), used against `https://api.z.ai/api/paas/v4` or `/api/coding/paas/v4`. The hub appends the source path, so that base needs `GLM_UPSTREAM=https://api.z.ai/api/paas/v4` **and** `GLM_ZAI_PATH=/chat/completions`; unproven live (the hub still sends the chat.z.ai-shaped body and signature headers). bigmodel.cn key is `id.secret` and needs a +86 phone. Free models free, the rest metered; see `docs/research/2026-12-22-live-zai-probe-log.md`. |
| `GLM_UPSTREAM_TIMEOUT` | `30000` | Upstream deadline in ms. A timeout is relayed as `502` with `timed out after Nms`. | You choose. Free. |
| `GLM_CHAT_AUTH` | `required` | `required` means `/v1/chat/completions` needs `Authorization: Bearer <hub key>` or a signed-in cookie. `open` drops that check and logs a warning — never on the open internet. | You choose. Free. |
| `GLM_CHAT_CONCURRENCY` | `4` | In-flight chat calls one address may hold, plus one identity (person or role) on top; the next gets `429`. | You choose. Free. |
| `GLM_CHAT_COOLDOWN_MS` | `5000` | Wait after a refusal before that caller may try again; `0` leaves only the concurrency cap. | You choose. Free. |
| `GLM_CHAT_KEEP_CHARS` | `6000` | Characters of one conversation the hub replays when a caller continues it with only a new message. | You choose. Free. |
| `GLM_IP_LOOKUP_URL` | `https://api.ipify.org?format=json` | Where the pages look up a visitor's public egress address. Point it at your own service, or set it empty to stop looking up. | ipify's free endpoint, or your own. Free. |
| `GLM_SIGN_SALT` | the salt chat.z.ai's own client ships | HMAC salt for the upstream `x-signature`. Override only for a different origin. | Captured, not obtained. Free. |
| `FE_VERSION` | `prod-fe-1.2.126` | The `X-FE-Version` value sent upstream and reported on `/status` (the live bundle's version on 2026-12-30). | Captured. Free. |
| `GLM_REGION` | `overseas` | Advertised as `upstream.region` on `/config` and `/status`; the `x-region` sent upstream comes from the per-source value below. | You choose. Free. |
| `GLM_ZAI_ORIGIN` / `GLM_ZAI_PATH` / `GLM_ZAI_REGION` | `https://chat.z.ai` / `/api/v2/chat/completions` / `overseas` | Where `z.ai/…` ids go and the `x-region` sent with them. | Captured; change only if the site moves. Free. |
| `GLM_CN_ORIGIN` / `GLM_CN_PATH` / `GLM_CN_REGION` | `https://chatglm.cn` / `/api/v1/chat/completions` / `cn` | Same three for `cn/…` ids. | Captured. Free. |
| `GLM_MODEL_EXTRA` | - (the three captured bases) | Extra model bases, comma-separated, appended to the catalog and matched exactly - the way to pin a name that would otherwise be re-split as base + suffix. | You choose. Free. |

**The email+password account kind (`DECISION-09`).** One operator account per
source. Credentials are environment-only: never in the state file, never logged,
never on `/status`. The login exchange is *your* declaration — no vendor login
path is hardcoded, and a source with none refuses a contributed account with
`501` rather than guessing.

**The durable way in is the refresh cookie, not the password.** chat.z.ai's
sign-in requires an Aliyun captcha whose per-message param is single-use (live
replay 2026-12-26: one solve, one message, then `FRONTEND_CAPTCHA_REQUIRED` —
even with a fresh id or no cookie change), so a password login from a hub form
cannot pass it honestly. A signed-in browser holds `__Secure-owui_refresh`
(HttpOnly, Secure, 43 chars, ~30 days) and with it `POST {}` to
`/api/v1/auths/refresh` with content-type, `X-WebUI-CSRF: 1`, `Origin` and that
cookie answers a fresh bearer — no bearer, no password, no captcha, and the
cookie is not rotated. `node browser-login.mjs --hub <hub> --key <admin key>`
opens Chrome for you to sign in by hand, reads the cookie over Chrome's DevTools
protocol (Node's built-in `WebSocket`, zero dependencies) and hands it to the
hub's memory through the admin-only `POST /upstream/accounts/refresh-cookie`;
`--print` prints the `.env` line instead. Memory only: a restart forgets both.

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `GLM_ZAI_ACCOUNT_EMAIL` / `GLM_CN_ACCOUNT_EMAIL` | — (no account) | The account's e-mail. | An account you already own at <https://chat.z.ai/> or <https://chatglm.cn/>. Free to set. |
| `GLM_ZAI_ACCOUNT_PASSWORD` / `GLM_CN_ACCOUNT_PASSWORD` | — (no account) | Its password, spent only on the login exchange and kept in memory. | Same account. Free. |
| `GLM_ZAI_REFRESH_COOKIE` / `GLM_CN_REFRESH_COOKIE` | — (no cookie) | The signed-in browser's `__Secure-owui_refresh` value (the cookie name may be included and is stripped). With it the refresh URL is called with the cookie and no bearer; no password or captcha is needed. Held in memory only; `/status` shows only `hasRefreshCookie`. Get it with `node browser-login.mjs`. | The cookie a real sign-in at chat.z.ai sets; ~30 days. Treat it as a credential. Free. |
| `GLM_ZAI_LOGIN_URL` / `GLM_CN_LOGIN_URL` | — (no login) | The URL the hub POSTs `{email, password}` to (plus `captcha_verify_param` when a param is available) and reads the token from. The Origin header on the call is this URL's origin. | The site's own sign-in endpoint; for chat.z.ai `https://chat.z.ai/api/v1/auths/signin`. Free. |
| `GLM_ZAI_REFRESH_URL` / `GLM_CN_REFRESH_URL` | — (no refresh) | A refusal first POSTs `{}` here with the refresh cookie (preferred) or the held token as a bearer, plus `X-WebUI-CSRF: 1` and the URL's origin, so no password is re-sent; a refused refresh falls back to the login. | The site's refresh endpoint; chat.z.ai is `https://chat.z.ai/api/v1/auths/refresh`. Free. |
| `GLM_ZAI_TOKEN_FIELD` / `GLM_CN_TOKEN_FIELD` | `token` | The response field the token is read from, flat or under `data`. | You declare it. Free. |
| `GLM_ZAI_SESSION_MODE` / `GLM_CN_SESSION_MODE` | `token_v2` (z.ai) / `legacy` (cn) | Which chat.z.ai session shape the login asks for: `token_v2`/`cookie_v2` append `?session_mode=<mode>` and send `X-WebUI-CSRF: 1`; `legacy` sends neither. The declared URL's origin always rides along. An unknown value is logged and ignored. | The live `/api/config` lists `legacy`, `cookie_v2`, `token_v2`; set `legacy` for a site that rejects the CSRF path. Free. |
| `GLM_ACCOUNT_RELOGIN_COOLDOWN_MS` | `300000` | How long a **failed** login waits before it is retried; inside the cooldown the account credential is skipped so one call cannot hammer the login. | You choose. Free. |

## 4. Hub: egress routing (SOCKS5)

Chat forwards and the upstream-key probe can be tunnelled; captcha verification
and donations always stay direct.

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `GLM_EGRESS_ROUTES` | — (direct) | Comma-separated SOCKS5 endpoints, no auth: `host:port`, or `pool@host:port` to group routes into a named pool (pools tried in order, round-robin inside each). A route that fails its handshake is skipped for `GLM_EGRESS_DEAD_MS`. | Run your own: Tor's default `127.0.0.1:9050`, or `ssh -D`. Free. Public proxy lists are unreliable and sniffable. |
| `GLM_EGRESS_MODE` | `proxy` when routes exist, else `direct` | `direct` forces routing off even with routes configured; `tor` uses the same client and only changes the label. | You choose. Free. |
| `GLM_EGRESS_DEAD_MS` | `60000` | How long a route that failed its handshake is skipped; `0` disables the dead window. | You choose. Free. |
| `GLM_EGRESS_ERROR_RATE` | `0.5` | Share of recent calls a route must fail to be removed from rotation outright; `0` disables removal. An upstream HTTP status never counts against a route. | You choose. Free. |
| `GLM_EGRESS_MIN_SAMPLES` | `8` | Outcomes required before a route's health is judged; below this it reads `unproven` and cannot be removed. | You choose. Free. |

## 5. Hub: the minted pool and the minter socket

The pool holds single-use Aliyun captcha params minted by open browser tabs — not
upstream credentials. None of this section costs anything by itself.

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `TOKEN_TARGET` | `750` | The pool stops asking for mints at this count (in-flight jobs count against it). | You choose. Free. |
| `TOKEN_LOWWATER` | `50` | Below this the hub asks connected partners for more - the pump timer, the sweep, a consume and a finished mint all use this same rule. A chat actually waiting on an empty pool also asks for one job per waiter regardless of this mark (never above `TOKEN_TARGET`). | You choose. Free. |
| `JOB_TIMEOUT_MS` | `45000` | How long one mint job may sit with a partner before it is failed and the partner returns to `idle`. | You choose. Free. |
| `GLM_MINT_MIN_INTERVAL_MS` | `10000` | Minimum gap between two mint jobs asked of the **same** browser tab. Without it the hub asks the next job the moment a tab reports idle, so one tab can burst widget solves from one address until Aliyun's own risk control refuses them (seen live at ~80). Other tabs (other exit addresses) are still asked at once. `0` disables the gap. | You choose. Free. |
| `PUMP_MS` | `8000` | How often the pump timer fires. Each tick refills only while the pool is below `TOKEN_LOWWATER` or someone is waiting (still capped by `TOKEN_TARGET` with in-flight jobs counted), so a connected tab does not mint entries that expire unconsumed. | You choose. Free. |
| `GLM_TOKEN_TTL_MS` | `90000` (90 s) | How long a pool entry stays usable; the sweep then moves it to `expired` instead of silently dropping it, and an entry older than the current TTL is dropped on load even when a state file's stored `expiresAt` is later. Capped at 90000: Aliyun V3 refuses a verify sent more than 90 s after the challenge was solved (F019). You may shorten it, never lengthen it. | You choose. Free. |
| `GLM_CAPTCHA_WAIT_MS` | `15000` | How long a chat that finds the pool empty waits for a donor tab to mint a fresh param before it goes out without one (`x-glm-pool: empty`). One idle tab inside its 10 s gap is still asked in time. With no connected tab or a captcha source missing, the chat forwards at once. `0` never waits. Fairness is FIFO and the chat holds its per-caller slot while waiting. | You choose. Free. |
| `GLM_SWEEP_MS` | `15000` | How often the pool is swept for expiry and topped up, and stale sessions are cleared. | You choose. Free. |
| `GLM_PARTNER_GONE_TTL_MS` | `300000` | How long a disconnected partner stays listed as `gone` before it is dropped from `/status`. | You choose. Free. |
| `GLM_DONATE_CONCURRENCY` | `4` | Captcha-shaped donations one caller may have verifying against Aliyun at once; the next gets `429`. Each one is an outbound exchange. | You choose. Free (the Aliyun call itself is in §6). |

## 6. Hub: the Aliyun captcha widget and real verdicts

The widget renders with the defaults below because they are z.ai's own scene,
read from its `AliyunCaptcha.js`. A **real verdict** — the only thing that makes a
mint `valid` — needs a key pair from your own Aliyun account. This is the one
paid dependency in the project.

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `GLM_CAPTCHA_SCENE` | `didk33e0` | The scene the widget is built with and the `aliyun-cn` source's scene. | A scene id from your Captcha 2.0 console. Creating it is free; **verifying** is pay-as-you-go (§ below). |
| `GLM_CAPTCHA_ZAI_SCENE` | — (source idle) | The scene for the `aliyun-zai` source. Empty lists it `idle` ("no scene configured") instead of pretending it works. Set it only to a scene you have actually seen a challenge on. | Your console. Free to set. |
| `GLM_CAPTCHA_PREFIX` | `no8xfe` | The widget's element-id prefix. | Ships with the widget/scene. Free. |
| `GLM_CAPTCHA_APPKEY` | `3795d28242a11619bc25f786f84e53d4` | The public Aliyun appkey (public by design — every browser gets it). | Public value. Free. |
| `GLM_CAPTCHA_REGION` | `sgp` | Widget region; with the RAM keys set it also picks the signed verify endpoint: `sgp` or `ap-southeast-1` → `captcha.ap-southeast-1.aliyuncs.com`, `cn` or `cn-shanghai` → `captcha.cn-shanghai.aliyuncs.com`. Any other value leaves the signed call unaimed unless `GLM_CAPTCHA_VERIFY_HOST` is set. | Must match your scene's region. Free. |
| `GLM_CAPTCHA_LANG` | `en` | Widget language. | You choose. Free. |
| `GLM_CAPTCHA_SDK_URL` | the documented alicdn URL | Where the browser loads `AliyunCaptcha.js` from (override for an air-gapped deploy). | Aliyun's CDN. Free. |
| `GLM_CAPTCHA_ACCESS_KEY` | — (unsigned fallback) | Aliyun RAM AccessKey id of a user carrying `AliyunYundunAFSFullAccess`. With both keys the hub calls the signed `VerifyIntelligentCaptcha` (2023-03-05, ACS3-HMAC-SHA256). Never published or logged. | Aliyun RAM console (never the root AccessKey). The API is billed per verification. |
| `GLM_CAPTCHA_SECRET_KEY` | — (unsigned fallback) | The matching AccessKey secret. Setting only one of the pair turns signing off and leaves every source idle with the reason. | Same RAM user. Billed as above. |
| `GLM_CAPTCHA_VERIFY_HOST` | — (derived from `GLM_CAPTCHA_REGION`) | Overrides the signed endpoint host (scheme optional), for a local stub or a non-standard deployment; the request is signed against this host. | Yours. Free. |
| `GLM_CAPTCHA_VERIFY_URL` | `https://captcha.aliyuncs.com/captcha/v3/verify` | The **unsigned** legacy verify endpoint, used only when the RAM keys are absent. Aliyun refuses the live host unsigned, so an exchange records `unverified`, never `valid`. | Aliyun. Free to call; it just does not produce a verdict. |

**What the Aliyun account costs.** Captcha 2.0 is billed **pay-as-you-go per
verification**; there is no standing free quota. New accounts sometimes get trial
resource packs at <https://free.aliyun.com>. Leaving the keys unset is free and
honest: the hub runs, minting works, and every verification records `unverified`.
An overdue account can lose its Captcha configs after seven days. Console:
<https://www.alibabacloud.com/product/captcha>, steps in
[`DEPLOYMENT_QUICKSTART.md`](../guides/DEPLOYMENT_QUICKSTART.md) gap 2.

## 7. Hub: deployment identity

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `GLM_PUBLIC_URL` | — (derived from the request) | The address this hub is reached at, e.g. `https://glm.example.com`. Set it behind a proxy or tunnel: every page, snippet and `/config` answer uses it, and the session cookie gains `Secure` from its scheme. | Wherever you host it (on HF Spaces, `https://<owner>-<space>.hf.space`). Free. |
| `GLM_TRUST_PROXY` | `0` | `1` makes the hub believe `X-Forwarded-Host`/`-Proto`/`-For` — behind your own proxy only. Exposed directly, a visitor could make the panel print an address of their choosing, and per-caller limits would key on a forged address. | You choose. Free. |

---

## 8. `zai-bridge`

A separate process with its own `.env`
([`zai-bridge/.env.example`](../../zai-bridge/.env.example)), started with
`node --env-file=.env server.js`. It speaks `chat.z.ai` directly with its own
device-token pool. The two required values are the same Aliyun account as §6.

| Variable | Default | What it does | Where it comes from / cost |
|---|---|---|---|
| `CAPTCHA_ACCESS_KEY` | — (refuses to mint) | RAM AccessKey id used to sign `InitCaptchaV3`/`VerifyCaptchaV3`. | Aliyun RAM user with `AliyunYundunAFSFullAccess`. Pay-as-you-go per verification; no free quota. |
| `CAPTCHA_SECRET_KEY` | — (refuses to mint) | The matching secret. | Same RAM user. |
| `CAPTCHA_SCENE_ID` | `didk33e0` | Widget identifier, not a credential; the default is z.ai's own scene. A scene of your own needs the matching prefix/region changed in `captcha.js` today. | Ships with the code. Free. |
| `HOST` | `0.0.0.0` | Listen interface. | You choose. Free. |
| `PORT` | `8080` | Listen port. | You choose. Free. |
| `AUTH_TOKEN` | `zai-local` | The API key clients send as `Authorization: Bearer …`. `AUTH_ENABLED=false`, or an empty/`none`/`false` value, disables auth. | Invent it for anything reachable from another machine. Free. |
| `ZAI_TOKEN` | — (guest session) | A logged-in `chat.z.ai` bearer token. Without it the bridge opens a guest session, which only gets `glm-5.3-flash` upstream and cannot upload images. | Your own chat.z.ai session. Free. |
| `DB_PATH` | `tokens.sqlite` | The device-token pool. Not pre-filled: run `node collector.js --count 150` or insert rows yourself. Empty pool = an honest `captcha verification failed - check tokens.sqlite`. | Local file. Free. |
| `LOG_LEVEL` | `info` | `debug` is the only level that changes behaviour (it logs request bodies' sizes and captcha internals). | You choose. Free. |
| `TIMEOUT` | `300000` | Parsed into `config.timeout`; the bridge's own request paths do not read it today (the upstream call in `zai.js` hardcodes 90 s). | You choose. Free. |
| `TOKEN_BATCH` | `150` | How many tokens one collector batch takes. | You choose. Free. |
| `TOKEN_TARGET` / `TOKEN_LOWWATER` | `750` / `50` | When the background worker replenishes the pool. | You choose. Free. |
| `HTTP_PROXY` / `HTTPS_PROXY` (also `http_proxy`/`https_proxy`) | — (direct) | Egress proxy for upstream and collector calls. Needs a proxy agent package installed to actually be used; the bridge stays zero-dependency without one. | Your own proxy. Free/paid, yours. |
| `ZAI_BASE_URL` | `https://chat.z.ai` | Upstream origin; the tests point it at a loopback stub. | The site. Free. |
| `CLAUDE_DESKTOP` | `false` | `true` makes `/v1/models` announce Anthropic ids (`claude-opus-4-7` …) so Claude Desktop/Code can pick them. | You choose. Free. |
| `CLAUDE_DESKTOP_PREFER_1M` | `false` | Appends `[1m]` to the announced ids. | You choose. Free. |
| `CLAUDE_DESKTOP_FORCE_GLM` | — | Pins one GLM model for every Anthropic request. | You choose. Free. |
| `ANTHROPIC_ZAI_MIN_MS` | `1500` | Minimum gap between consecutive upstream calls on the Anthropic path. | You choose. Free. |
| `CHROME_PATH` / `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | detected (Chrome, then Edge) | Read only by `collector.js`: which browser binary to drive. On Windows the detection also looks under `LOCALAPPDATA`, read only, not set by you. | Whatever you have installed. Free. |

---

## 9. Free, and not free

| Thing | Free? |
|---|---|
| The hub, its pages, its checks, `doctor.mjs`, this documentation | Free. No runtime dependency, no account, no build. |
| A hub with no Aliyun keys | Free. Minting runs; verdicts stay `unverified`, and `GLM_LOGIN_CAPTCHA=1` would lock everyone out — leave it unset. |
| Sign-in with a role key, the dashboard, `/v1/models`, an empty pool | Free. |
| z.ai Flash models (`GLM-4.7-Flash`, `GLM-4.5-Flash`, `GLM-4.6V-Flash`) | Free, no card, through the developer API (<https://z.ai/manage-apikey/apikey-list>, `glm-...` base at `https://api.z.ai/api/paas/v4`). On the default chat.z.ai web wire guests only reach `glm-5.3-flash` and other models answer 200 with a "Model not available for current user level" error envelope. Paid z.ai models bill per token. |
| `zai-bridge` on a guest session | Free; guests only reach `glm-5.3-flash` upstream. |
| Aliyun Captcha 2.0 verifications (real mints/verdicts) | **Paid**, pay-as-you-go per verification. Trial packs sometimes. |
| A Hugging Face **Docker** Space | **Paid plan** (PRO personal, Team/Enterprise org). Static Spaces are free but cannot run this hub. |
| Oracle Always Free VM, your own machine, a tunnel | Free. See [`DEPLOYMENT.md`](../guides/DEPLOYMENT.md). |
| Tor / SOCKS5 egress routing | Free; exit IPs are widely blocked. |

Bridging the hub into a router such as 9Router changes none of the above — it is
another local process: [`CONNECT-9ROUTER.md`](../guides/CONNECT-9ROUTER.md).
