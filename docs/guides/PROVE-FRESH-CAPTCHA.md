# Prove whether chat.z.ai accepts a fresh hub-minted captcha param

One question decides whether the captcha work is finished: **does chat.z.ai
accept a captcha param that the hub minted in a browser tab on the hub's own
origin, and sent within Aliyun's 90-second solve-to-verify window?** This guide
is what to run on a live hub and what to send back so the answer is evidence,
not a guess.

Run it after you have pulled a commit that includes `2de496a` ("Cap pool TTL at
Aliyun's 90 s window; mint on demand for waiting chats") or newer.

## What changed in that commit

- Pool entries live at most **90 seconds** after the solve
  (`GLM_TOKEN_TTL_MS`, capped at 90000; `ALIYUN_CAPTCHA_WINDOW_MS`). Older ones
  are swept to `expired` and refunds never return an expired entry. This is
  Aliyun's own window: a verify sent later than 90 s after the solve is refused
  with `F019`, and that is why the pool used to fail with `verify_failed`.
- A chat call that finds the pool empty now **waits up to `GLM_CAPTCHA_WAIT_MS`**
  (default 15000; `0` turns it off) for one fresh mint. Waiters are served
  first come, first served; `refillPool()` asks the idle tab right away, not on
  the next 8 s pump tick. With no live tab, or `GLM_CAPTCHA_WAIT_MS=0`, the
  call goes out with no param instead of waiting (`x-glm-pool: empty`).
- A 200 `FRONTEND_CAPTCHA_REQUIRED` is never retried or refunded; the entry
  stays spent. `x-glm-pool` reflects the **first** attempt only.

## 1. Setup, two machines or one

On the hub machine (`app/` is the repo root):

```powershell
git pull
git log --oneline -1        # expect 2de496a or newer
npm run hub:env             # or: node --env-file=.env server/hub.mjs
```

In the startup lines confirm:

```
hub listening on http://127.0.0.1:5082/
  token target   750 (low water 50, ttl 90s, sweep every 15s)
  upstream: https://chat.z.ai (with a key)      <- or "(no key)", see below
  captcha verify: signed ...                     <- or the WARNING/unsigned line
```

If `ttl` is not `90s` the old code is still running. If the upstream line says
`(no key)`, stop: `x-glm-key: none` means the hub sends no credential and
chat.z.ai answers 401/403 before it ever judges the captcha, so the call
proves nothing. Configure a chat.z.ai bearer token - either via the hub's
Accounts tab / `POST /upstream/keys` (what the hub calls a contributed token),
or via `GLM_UPSTREAM_KEY`, which is a chat.z.ai web bearer token, not an
`api.z.ai` developer key. An `api.z.ai` key would need
`GLM_UPSTREAM=https://api.z.ai/api/paas/v4` and `GLM_ZAI_PATH=/chat/completions`,
which is unrelated to the captcha gate here.

What the other settings should be, for this test:

| Setting | Expectation |
|---|---|
| `GLM_UPSTREAM` | `https://chat.z.ai` (or your live hub's address) |
| upstream credential | contributed token / `GLM_UPSTREAM_KEY`, so `x-glm-key` is not `none` |
| `GLM_CHAT_AUTH` | `required` (default): call with `Authorization: Bearer <hub-key>`; `open` works too but logs a warning |
| `GLM_KEYS` | set, so you can sign in as `partner` (mint tab) and `admin` or `superadmin` (status) |
| `GLM_WS_AUTH` | `required` (default) - leave it; the mint socket needs a signed-in session |
| `GLM_CAPTCHA_WAIT_MS` | unset (15000) or at least as long as it takes a tab to solve |
| `GLM_TOKEN_TTL_MS` | unset, or `<= 90000` |
| `GLM_CAPTCHA_SCENE` | `didk33e0` (default) |
| `GLM_CAPTCHA_ZAI_SCENE` | only if you set it; `aliyun-zai` idle without it is normal |
| `GLM_STATE_FILE` | optional; restarting clears the pool anyway |

You do not need the Aliyun RAM keys (`GLM_CAPTCHA_ACCESS_KEY` /
`GLM_CAPTCHA_SECRET_KEY`) for this test: minting and chat do not require a
signed verify. They only change the `captcha verify:` startup line and
`captcha.sources[].valid` accounting.

## 2. The donor tab (minter)

The hub cannot mint by itself; a real browser tab does it.

1. In a normal, **unminimised** browser window on a machine that can reach
   `chat.z.ai` **and** Aliyun's captcha CDN, open the hub's own origin, e.g.
   `https://<your-hub>/login.html`. The cookie does not cross origins, so a
   minter page served from somewhere other than the hub will be refused.
2. Sign in with the **partner** key (or `user` role with no key, if your hub
   allows it - any signed-in role may open a mint socket by default). If
   `GLM_LOGIN_CAPTCHA=1`, the sign-in also asks you to solve an embed captcha.
3. Open `index.html` from that same origin - the nav "minter" link, or
   `/index.html`. The page connects to `/minter/ws`, sends `hello` and waits
   for jobs. Click the page once so the banner says **Background mode armed**
   (until then a backgrounded tab may be throttled or frozen).
4. **Do not trust the green "Connected. Minting captchas for the pool." text.**
   The page shows the same text when it found **no hub** and fell back to the
   local demo pool (`no hub at <host>/minter/ws (<reason>) - local demo pool` in
   its activity log). What proves a real socket:
   - the activity log shows real `captcha mint` lines (not demo lines), each
     with a duration (~0.5-5 s) and no error;
   - the hub log shows `partner <id> connected as <role> from <ip> (<n> online)`
     when the socket opens, and `mint ok from <id> (...)` for each mint;
   - an admin session's `/status` shows `minter.online >= 1` and
     `minter.served` climbing;
   - `pool.available > 0` (after the first mint);
   - `captcha.sources[aliyun-cn].state` is `live`, `mints > 0`
     (`aliyun-zai` stays `idle` unless `GLM_CAPTCHA_ZAI_SCENE` is set - normal).
5. If the mint fails at `captcha mint timeout` with `GLM_CAPTCHA_SCENE=didk33e0`
   you are hitting the historical gap 2/3 (the z.ai scene is not proven for
   plain node minting; see `DEPLOYMENT_QUICKSTART.md`). Try the scene from your
   own Aliyun console, or another machine/network. Don't proceed until a mint
   actually lands.

If the minter says **Refused by the hub. A session is required...** you are not
signed in on that origin, or `GLM_WS_AUTH=required` and the cookie was lost.

## 3. Read `/status` first (admin)

`/status` is admin/superadmin only (a `glm_sid` session cookie; 401/403
otherwise). Sign in as admin in a second tab (one role per browser profile) and
open the Settings tab, or call:

```powershell
curl.exe -s -b "glm_sid=<admin cookie>" http://127.0.0.1:5082/status | jq ".minter, .captcha.sources, .pool"
```

(`jq` optional; without it, read the JSON or the Settings panel rows.) The
fields this test cares about:

- `pool`: `available, target, lowwater, low, waiters, waitMs, consumed, expired, ttlMs, storage, note`
- `minter`: `online, served, inflight, failed, jobTimeoutMs, minIntervalMs, spread`
- `captcha.sources[]`: `{id: "aliyun-cn"|"aliyun-zai", state: "live"|"idle", why, mints, checked, valid, invalid, unverified}`
- `chat.poolSpent`, `chat.lastStatus`

`GET /config` (no auth) shows `captcha.scene`, `captcha.prefix`,
`captcha.region` - the minter reads its scene and prefix from there. If the
scene or prefix is empty, the minter falls back to a **simulated** demo param
(`sim:...`), which chat.z.ai will refuse; check the activity log before
blaming the pool.

## 4. Make the call

One simple message is enough; use `glm-5.3` (or `glm-5.3-flash`, which is the
one that shows `FRONTEND_CAPTCHA_REQUIRED` most often). From a terminal:

```powershell
curl.exe "http://127.0.0.1:5082/v1/chat/completions" `
  -D headers.txt -o body.txt `
  -H "authorization: Bearer glm-partner-<your hub key>" `
  -H "content-type: application/json" `
  -d '{"model":"z.ai/glm-5.3","stream":false,"messages":[{"role":"user","content":"hello"}]}'
```

or use the hub's own **Chat** page (`chat.html`) signed in as partner/admin.
With `GLM_CHAT_AUTH=open` no Authorization header is needed.

To exercise the empty-pool path on purpose, wait until `pool.available` is 0
(or let it drain), then send. A call made with a warm pool is on-demand too:
it just spends the oldest entry without waiting.

Capture **all** of these for one call (do not filter):

- the response headers `x-glm-pool`, `x-glm-upstream-error` (URL-decoded), `x-glm-key`,
  `x-glm-model-fallback`, `x-glm-egress`, `x-glm-chat`, `x-glm-caller`,
  `x-glm-caller-kind`, and the HTTP status;
- the response body (the folded `chat.completion` for `stream:false`, or the
  raw error frame with `captcha_error_type` / `F019` / `F018` / `F020`);
- the hub's log lines around that call (see below; include the `[HH:MM:SS]`
  timestamps - they are UTC);
- `/status.pool`, `/status.minter` and `/status.captcha.sources` JSON from
  right before and right after the call.

Then **repeat the call within 90 seconds** and capture the same set again. Two
data points turn a single answer into a repeatable observation.

## 5. What the headers and log lines mean

Headers set by the hub on the chat response:

| Header | Meaning |
|---|---|
| `x-glm-pool: spent` | the hub attached a pool entry (or the retry attached a fresh one) - **not** a verdict on whether chat.z.ai accepted it |
| `x-glm-pool: supplied` | you sent a manual `captchaParam` / `captchaVerifyParam`; the pool was not touched |
| `x-glm-pool: empty` | no param was attached (wait timed out, `GLM_CAPTCHA_WAIT_MS=0`, or no live tab) |
| `x-glm-pool: refunded` | the entry was returned to the pool: only on HTTP 401/403/429, and only if it had not expired and was not already spent by a 200-error retry |
| `x-glm-key` | credential kind used (`env`, `account`, `pool`, `pool-unverified`, `none`). `none` = no credential was sent; 401/403 is expected, no captcha verdict |
| `x-glm-upstream-error` | URL-encoded `detail [code]` from a 200 frame that carries an error (e.g. `...%20%5BFRONTEND_CAPTCHA_REQUIRED%5D`). Present even if some text was relayed |
| `x-glm-model-fallback` | the retry switched model to `glm-5.3-flash` |
| `x-glm-egress` | egress route label used for the forward |
| `x-glm-chat` / `x-glm-chat-continued` / `x-glm-chat-supplied` | hub chat id and continuation status |

Because `x-glm-pool` describes the **first** attempt, a 200 error-frame retry
can spend a second entry and leave `x-glm-pool: spent` while one entry was
actually returned. Cross-check with the log lines.

Hub log lines to expect (verbatim formats; `[HH:MM:SS]` is UTC):

```
chat waits up to 15000ms for a fresh captcha param (pool empty, 1 waiting)
mint ok from <partner-id> (0 available, 1 waiting)
mint failed from <partner-id>: <reason>
job <id> timed out on partner <partner-id>
chat -> <model> chats/new answered HTTP <status>; keeping the hub chat id as chat_id
chat -> <entry-id> spent a pool entry (<N> left)
chat -> <entry-id> used a caller-supplied captcha param (pool untouched)
chat -> <entry-id> with an empty pool (no captcha param attached)
chat -> <entry-id> HTTP <status>; pool entry returned unspent
chat -> pool entry expired during the call; not returned to the pool
chat -> <entry-id> answered 200 with an upstream error [FRONTEND_CAPTCHA_REQUIRED]; retrying once on glm-5.3-flash with a fresh pool entry
chat -> <entry-id> answered 200 with an upstream error [FRONTEND_CAPTCHA_REQUIRED]; not retried: the pool is empty, nothing fresh to send
chat -> <entry-id> HTTP <status> with pool key <key-id>; retrying once with <kind>
chat -> <entry-id> lost a caller-supplied captcha param on an unreachable upstream (single-use)
chat <chatId> (<who>) -> <model> ok, <N> turn(s) kept
chat <chatId> (<who>) -> <model> HTTP 200 with an upstream error: <detail> [FRONTEND_CAPTCHA_REQUIRED]
chat <chatId> (<who>) -> <model> HTTP <status>
chat <chatId> (<who>) -> <model> stream cut before its done-phase; the partial reply is not kept
```

`chat -> ...` lines have no chat id; `chat <chatId> (<who>) -> ...` lines do.
`who` is `person:<name>`, `role:<role>` or `ip:<addr>`.

**The line `spent a pool entry` only means the hub attached a pool param.** It
is not an upstream acceptance. Acceptance is `ok, N turn(s) kept` with no
`x-glm-upstream-error`, or the absence of a captcha error in the body.

## 6. Verdict table

| What you see | What it means |
|---|---|
| `x-glm-pool: spent` + HTTP 200 with a complete answer, no `x-glm-upstream-error`, log `ok, N turn(s) kept` | **A fresh hub-minted param was accepted by chat.z.ai.** This is the result we need |
| `x-glm-pool: spent` + `verify_failed` (`F019`) inside 90 s | a fresh param was refused -> origin/session binding (cookie/device), not staleness. Report it as such; do not claim the TTL fix failed |
| `x-glm-pool: spent` or `supplied` + `missing_param` | the param was not attached. The body must carry `captchaParam` or `captchaVerifyParam`; only those two keys are read, and the value must be JSON (`{captchaVerifyParam|param|data}`) or a bare `/^[A-Za-z0-9+/=_.~-]{40,}$/` (a non-captcha-shaped value is a 400 before any spend) |
| `x-glm-pool: empty` | no param was sent: the wait timed out, `GLM_CAPTCHA_WAIT_MS=0`, or no live tab was connected. Check `minter.online` and the log |
| `x-glm-pool: supplied` | you supplied the param manually (`captchaParam`); the pool was untouched |
| `x-glm-pool: refunded` | the upstream refused the credential (401/403/429); this is not a captcha verdict |
| `x-glm-key: none` | no upstream credential was configured; read nothing about captcha from this call |

If the result is `F019` on a fresh param, the remaining suspect is
origin/session binding: chat.z.ai may bind the param to the browser session
cookies/device that solved it. Do **not** fabricate fingerprint fields to work
around that; send the evidence, and we investigate from it.

## 7. If the pool never fills

- `minter.online` is 0: no tab is connected. Check the minter page was opened
  from the hub's own origin and signed in; look for `Refused by the hub` or
  `no hub at` in its activity log.
- `minter.online >= 1` but `served` and `available` stay 0: look at
  `captcha.sources[].why` and `mint failed from ...` in the hub log; `captcha
  mint timeout` on `didk33e0` is the historical gap 2/3 - try another scene or
  machine.
- The entry appears then immediately disappears: `expired` climbing while
  `available` stays 0 means mints are landing more than 90 s apart or the tab
  is too slow to solve; check `minter.jobTimeoutMs`, `minter.minIntervalMs`.
- `captcha.sources[aliyun-cn].state` is `idle` with `why` saying no scene: the
  hub did not get `GLM_CAPTCHA_SCENE` (default `didk33e0` should be live);
  check `GET /config` and the startup line.
- A `sim:` entry in the pool means the minter ran the simulated fallback (no
  scene/prefix from `/config`, or the SDK failed to load); chat.z.ai refuses
  it. Fix the minter tab first.

## 8. What to send back

Copy these into your reply (text, not screenshots if you can):

1. `git log --oneline -1` on the hub machine, and the `token target ...` and
   `upstream:` and `captcha verify:` startup lines.
2. The two calls' response headers (all `x-glm-*` listed above, URL-decoded
   `x-glm-upstream-error`) and bodies, with `stream:false` folded JSON or the
   raw error frame, plus the HTTP status.
3. The full hub log window around each call, with the `[HH:MM:SS]` timestamps.
4. `/status` JSON for `pool`, `minter`, and `captcha.sources` - before and
   after each call.
5. How you called it (curl or the hub Chat page), whether you supplied a
   manual `captchaParam`, and roughly how many seconds passed between the
   minter's `captcha mint` line and the call.
6. The minter page's activity log lines around the mints (real `captcha mint`
   vs demo or errors), and the machine/network notes (fresh browser profile?
   which OS? any proxy/VPN?).
7. Which upstream credential kind was used (`x-glm-key`), without the value.

**Never include secrets**: no bearer tokens, hub keys, session cookies,
`GLM_CAPTCHA_SECRET_KEY`, `.env` contents, or the full `captchaParam` /
`captcha_verify_param` value. Redact them; a prefix and length are plenty.

## 9. Honest limits

- Each param is **single use and valid for 90 seconds** after the solve. One
  minter tab with the default 10 s `GLM_MINT_MIN_INTERVAL_MS` can produce
  roughly 6 params a minute. That caps throughput; it is not a bug.
- Right after sign-in, 2-3 fast mints from a fresh tab can trip Aliyun risk
  control; a `mint failed` line with a captcha reason then is expected - wait
  and let it retry.
- The minter tab must stay open, on the hub's own origin, on a machine that can
  reach chat.z.ai and the Aliyun widget. A closed tab means an empty pool and
  `x-glm-pool: empty` (or a wait that times out).
- Whether chat.z.ai accepts a **hub-origin** minted param inside the 90 s window
  is **live-confirmed** (2027-01-01, probe log §14): a real minter tab on the
  hub's own origin minted params that the hub spent as `captcha_verify_param`,
  and chat.z.ai accepted them on four calls (`z.ai/glm-5.3-flash` and
  `z.ai/glm-5.3`, `x-glm-pool: spent`, full answers). In the same minute a
  supplied non-widget param was refused `FRONTEND_CAPTCHA_REQUIRED
  [verify_failed]` (`F003`), so the gate was live. Not covered: a param solved
  in the page and sent as `captchaParam`, and the signed Aliyun verify (gap 2).

Related: [STEP-BY-STEP.md](STEP-BY-STEP.md),
[INSTRUCTION.md](INSTRUCTION.md),
[DEPLOYMENT_QUICKSTART.md](DEPLOYMENT_QUICKSTART.md),
[2026-12-22-live-zai-probe-log.md](../research/2026-12-22-live-zai-probe-log.md).
