ANCHOR: `x-glm-model-fallback` (the chat page names it) and two upstream calls stay # glm2api · captcha minter — clean-room rebuild

A captcha minter page — the page partners keep open so their browsers mint
Aliyun captcha solutions for a shared pool — plus the backend it implies: a
hub that spreads the mint work across every connected browser, knows who is
contributing, and refuses strangers.

Nothing here was copied from another codebase: no original code, no logos, no
long passages.

Written and maintained by **Corced**.

**Taking over the project?** [`START-HERE.md`](../start/START-HERE.md) is the shortest
orientation: the shape of the system, the four ideas that explain the code, what
is proven, and a separate table of the gaps that need a person (a credential, a
real browser, half an hour) rather than a commit. Then
[`HANDOFF.md`](../archive/HANDOFF.md) - it states what is proven and what is not, and lists
the traps that have already caught someone. This file is the reference: every
route, every setting, the protocol in full. If you only want to start it and poke
at it, [`INSTRUCTION.md`](../guides/INSTRUCTION.md) is the one-page operator guide.

---

## Is the "session donation" finished?

**Yes for the part the whole project exists for — with honest edges.**
"Session donation" here means three different things, and they are in
different states:

| What is donated                                                                                            | State                                                                                                                                                                                                                                                                           | Proven by                                                                |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **A browser's mint work** - a partner keeps a tab open; the hub sends it captcha jobs; the browser answers | **Finished and proven.** Key-gated socket, real job round trip, even spread across partners, pool stops exactly at its target, entries expire and the pool refills itself; a graceful close takes the partner offline and frees a job it was holding instead of leaving it busy | `check-hub.mjs` (73 assertions) + `check-hub-multi.mjs` (9), all green |
| **Tokens / sessions pasted into the Accounts tab**                                                        | **Accepted and verified on arrival.** The form POSTs to `POST /tokens`; the hub keeps only a SHA-256 fingerprint, checks the value with Aliyun straight away, and records valid / invalid / unverified — never the value                                                        | `check-hub.mjs` (donation expectations)                                  |
| **An IP as an egress point** (the Stats tab)                                                               | **Reported, not routed.** The tab shows what the hub can prove about this address (is a minter socket from it open, how many captchas that address returned) and nothing it cannot; no traffic is routed through it                                                                 | `check-hub.mjs` (`/status/self` expectations)                            |

So: open the hub, sign in as a partner, open the minter tab — that flow works
end to end today, and the values it runs on (captcha scene, appkey, FE version,
upstream origins, model list) come from the environment rather than the source.
Routing traffic through volunteer IPs is documented on its page as not-yet-real
rather than faked.

---

## Quick start

```bash
npm run build        # optional: copies public/ into dist/ for a static copy
npm run hub          # starts the backend on http://127.0.0.1:5082
```

The hub prints its keys on start, e.g.:

```
  superadmin key (printed once): glm-superadmin-…
  partner key (generated this run): glm-partner-…
  admin key (generated this run): glm-admin-…
  set GLM_KEYS=partner:<key>,admin:<key> to keep a key across restarts
```

Then, in a browser:

1. Open `http://127.0.0.1:5082/` — with no session it redirects to
   `login.html`; with one it goes to `dashboard.html`, the 8-tab shell every
   role shares. `/` is not the minter; the minter is `index.html`, one click
   away in the nav bar.
2. Sign in as **partner** with the partner key. You land on `dashboard.html`,
   on the Accounts tab, whose "lend accounts" card is the token/session form.
3. Click **minter** in the nav bar. `index.html` connects, shows **LIVE**, and
   starts receiving mint jobs from the hub.
4. For the operator view: sign in as **admin** with the admin key; the same
   `dashboard.html` opens, and the Settings tab is the operator panel — it polls
   `/status` every 5 s and shows connected partners, their egress IPs, the pool
   count and the feature toggles.

Two browser profiles (or two machines) make steps 2 and 4 nicer, because the
session cookie is one role at a time per browser.

---

## The pages

| Page    | File                       | What it is                                                                                                                                                                                                                                                      |
| ------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Minter  | `index.html` + `minter.js` | The page a partner keeps open. Connects to `/minter/ws`, answers mint jobs, shows status/mints/in-flight and a 40-line activity log. This is a rebuild of the original page and keeps its exact contract.                                                       |
| Chat    | `chat.html` + `chat.js`    | The one page every signed-in role gets. Model picker from `GET /v1/models`, a transcript, one turn at a time; it keeps the `x-glm-chat` id and hands it back, so a follow-up continues the topic. Text lives in the tab only — a reload starts a clean transcript while the hub keeps the conversation. Every refusal (400/404/409/429/501/502) is quoted, not smoothed over. Carries a "Solve captcha for the next message" control (`#cap-solve` / `#cap-host` / `#cap-state`; `glm-client.js` draws chat.z.ai's chat popup scene `didk33e0`): one solve rides the next message as `captchaParam` (single-use, memory only, never stored), the hub labels the reply `x-glm-pool: supplied` and spends no pool entry; one solve per page load. |
| Sign in | `login.html`               | **The front door.** `/` redirects here (or to the dashboard if you are already signed in). One field: a key. The page names no roles and shows no capability table - the key itself says which role it is (the hub resolves it against the people registry, then the role keys), and a key that matches nothing is refused rather than quietly made a `user`. A visitor with no key continues as **user**, the open role that grants only lending an address. |
| Dashboard | `dashboard.html` + `dashboard.js` + 8 tab scripts | **The home every role lands on, and the only page with the panels.** One shell, one hub-filled nav, 8 tab panels in 3 groups: Overview, Accounts, Models, Stats, Debug, Prompts, Retry rules, Settings. Which tab does something is decided by the route behind it, not by the page: Settings and the Accounts write paths are admin/partner routes and refuse a `user` session honestly. |

The three single-purpose pages this project used to serve — `user.html`,
`partner.html`, `admin.html` — were removed once their content was proved to
live in dashboard tabs: the Accounts tab carries the donation form, the Stats
tab carries this address's proof, and the Settings tab carries the operator
panel. A stale bookmark to any of them is a 302 to `dashboard.html`, not a 404.

All pages are narrow by design (minter 640 px, repos 700 px, dashboard 940 px)
and use the dark GitHub-style theme with the recorded design tokens
(`--bg #0d1117`, `--fg #e6edf3`, `--acc #2ea043`).

---

## The roles

| Role           | Key?                     | What it may contribute                              | What it may see                                            |
| -------------- | ------------------------ | --------------------------------------------------- | ---------------------------------------------------------- |
| **user**       | no key — open on purpose | mints captchas; may lend a bearer token or an email+password account (`POST /upstream/keys`, `/upstream/accounts`); may offer its IP as an egress point | its own counters only                                      |
| **partner**    | needs its key            | everything above, plus the captcha donation form (`POST /tokens`) | `/status/self` (its own role, the pool shape)              |
| **admin**      | needs its key            | everything above, plus the refresh-cookie form (`POST /upstream/accounts/refresh-cookie`) | `/status` — every partner, egress IP, pool count, features |
| **superadmin** | its own seeded key       | everything admin does                               | everything admin does, plus the people directory           |

Every contribution is shared: a lent token or account joins the pool for its source and is spent on any caller's chat call. `HOW-TO-CONTRIBUTE.md` has the step-by-step for each role.

`user` being keyless is deliberate: lending your own IP grants no access to
anyone else's browser or pool, so there is nothing to protect with a key.

`superadmin` is one account seeded at startup, above admin, and it is the only
role meant to manage the directory. Pin it with
`GLM_SUPERADMIN=<key>` (and optionally `GLM_SUPERADMIN_NAME=<name>`, default
`root`); with nothing set the hub generates a key and prints it once, so the
default is unguessable rather than a blank account anyone can claim. The account
itself is stored in `GLM_STATE_FILE` — as a salt and a hash, like everyone
else's — so a restart keeps the same key instead of printing a new one. Without
a state file only `GLM_SUPERADMIN` survives a restart.

Keys are never stored: the hub keeps a `scrypt` hash with a per-person salt, so
a copy of the state file is a list of names and a place to guess at hashes, not
a set of working credentials. Rotation replaces the hash and the response is the
only time the new key exists in plaintext. That protects the store, not the
wire — a key still crosses the network in the `/session` request body, so serve
this over TLS (a proxy in front, or `GLM_PUBLIC_URL` pointing at one) before
anyone signs in from another machine.

A session is an HMAC-signed cookie (`glm_sid`), `HttpOnly` so scripts cannot
read it, `SameSite=Lax`, one day. It is only granted after a constant-time key
check, and a forged or edited cookie is rejected.

**Every page needs a session, and `/` is the sign-in page.** Opening any page
while signed out redirects to `login.html?next=…`, and the login page sends you
on to where you were headed — or to `dashboard.html`, the one page every role
owns, if you came in through the front door. So the first thing a visitor sees
is the sign-in page, never a page whose job is unclear.
`/index.html` (the captured minter) is still there for anyone who signs in; only
the front door moved.
Only the login page, and the CSS, scripts and icons a page needs to render,
stay public — a purely static deploy with no hub has nothing to gate with, and
the pages say so.

**One page, role-gated tabs.** The hub writes a navigation bar into each page
(`<!--nav-->` in the HTML is the slot) listing only that role's links: a partner
and an admin get the dashboard and the minter, and nothing more. The bar is written server-side, so the
right links are in the first paint and no script can show the wrong menu. It is
a map, not a lock: every route still enforces its own role. Which tabs do
something is decided by the route behind each one, so a `user` that opens the
Settings tab gets honest refusals from `/status`, not a hidden page.

Keys are still **per-role, not per-person** for partner and admin: two people
holding the partner key are indistinguishable. `GLM_PEOPLE=name=role:key` adds
named people whose sessions, mint sockets and donations carry the name.

---

## How a donation flows (the mint protocol)

This is the contract the original page spoke, and the hub implements it exactly:

```
browser                              hub
   │ ── GET /minter/ws (upgrade) ─────▶│  no session cookie? → 401, socket closed
   │ ◀────────────── upgrade ──────────│  with a session: accepted
   │ ── {type:"hello", ip:"…", proto:2}▶│  ip from api.ipify.org; hub records
   │                                    │  partner {id, ip, role, mints, state}
   │ ◀── {type:"job", id:"…", payload:{mint:true}}
   │                                    │  sent to the least-recently-asked
   │                                    │  partner; only while
   │                                    │  pool + in-flight < target
   │   (page calls GLM.mintCaptchaSerialized())
   │ ── {type:"captcha", id:"…", param:"…"}▶│  recorded; pool.served++
   │      or {type:"error", …}          │  pool.failed++
   │ ◀── {type:"ping"} / ── {type:"pong"}│  every 25 s, from both sides
   │ ◀── {type:"bye"}                    │  on POST /admin/session/clear
```

While the tab is in the background the page arms a **silent audio oscillator**
(30 Hz, gain 0.01) on the first tap/keypress, which keeps the browser from
throttling it; until then a red banner asks for a tap. That technique is
reproduced from the original's code — that it keeps a tab alive for hours is
_not_ verified.

If the socket is refused, the page probes `/status/self`: a JSON answer means
“a hub is here and refused you — sign in”; anything else means “no hub on this
origin” and the page falls back to a **local demo pool** so a static host still
shows a working page. Demo mints never leave the browser and the page says so.

---

## The hub (`server/`)

One Node process, **zero dependencies**. `server/hub.mjs` is the HTTP + WebSocket
server; `server/ws.mjs` is a hand-written RFC 6455 WebSocket implementation
(handshake, text frames, fragmentation, ping/pong, close) so no package is
needed. It serves the built site from `public/` on the same origin as the
socket, which is why the pages need no configuration.

### Routes

| Route                       | Auth                             | What it is                                                                                                                                                                                                                         |
| --------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WS /minter/ws`             | session required                 | the mint socket (protocol above)                                                                                                                                                                                                   |
| `POST /session`             | key for partner/admin/superadmin | issue the signed session cookie. A bare `{key}` with no role resolves the role from the key. When `GLM_LOGIN_CAPTCHA` is on, **every** role (including the open `user`) also needs `captchaTicket` from `POST /captcha/login/verify`: **401** with `captcha:"required"` when it is missing, spent, expired or from another address. With the gate off the body is unchanged |
| `GET /session`              | session                          | say which role the caller is                                                                                                                                                                                                       |
| `GET /config`               | **open**                         | the deployment values the browser needs (captcha scene/prefix/appkey/region/lang/sdkUrl + `loginRequired` + `verifySigned`, FE version, upstream origins, model bases) - env-driven, with the captured originals as defaults                                          |
| `POST /tokens`              | partner or admin session         | accept a token/session donation, then verify it on arrival; keeps a fingerprint, a person and a status, never the value; **429** + `retry-after` past `GLM_DONATE_CONCURRENCY` for one caller                                |
| `GET /tokens`               | partner or admin session         | donation counts by status; `?mine=1` yours, `?all=1` the admin's full list                                                                                                                                                         |
| `POST /captcha/verify`      | admin session                    | re-run the Aliyun exchange on a donated value by hand; the answer names the `source` that exchanged it                                                                                                                                 |
| `POST /captcha/sources`     | admin session                    | the source registry: `{action:"halt", id, halted}` parks or restores one source, `{action:"order", order:[…]}` sets the priority chain, `{action:"mode", mode:"auto"\|"manual", pin?}` picks automatic or a pinned source. **404** for an unknown id, **409** when pinning a source that is idle rather than live (with the reason), **400** for an unknown action. State is memory-only: a restart returns to the declared order and nothing halted |
| `POST /egress/routes`       | admin session                    | the egress control: `{action:"reinstate", id}` puts a route removed for error rate back in rotation and clears its outcome window (it starts unproven again). **404** for an unknown id, **409** when the route is not removed, **400** for an unknown action. Routes themselves are declared in `GLM_EGRESS_ROUTES` and cannot be added or deleted at runtime |
| `POST /captcha/login/verify`| public (no session yet)          | `{param}` from a solved widget → `{ticket}`, single-use for 3 min and bound to the caller's address. Only a passing Aliyun verdict mints one — signed `VerifyResult: true` with `VerifyCode: T001`, or `code 100` on the unsigned fallback: **422** for an invalid answer, **503** when Aliyun could not judge it (unreachable, an API error, T002/T005), **429** + `retry-after` when this address already has an exchange in flight. Only consulted when `GLM_LOGIN_CAPTCHA` is on |
| `GET /people`               | admin session                    | the per-person registry (names, roles, usage, pinned flag), never the keys; also says whether the directory is file-backed                                                                                                         |
| `POST /people`              | **superadmin** session           | create a person: `{name, role, key?}` → 201 with the key **once**                                                                                                                                                                  |
| `POST /people/revoke`       | admin session                    | `{name}` → drop the person, their key, live sessions and open sockets, now                                                                                                                                                         |
| `POST /people/rotate`       | admin session                    | `{name}` → new key returned once, old key and sessions dead immediately                                                                                                                                                            |
| `POST /upstream/keys`       | any signed-in role               | contribute a bearer token for `z.ai` or `cn`: shape, then JWT claims offline, then one 5 s probe that signs its own prompt. Kept **in memory only**; **409** for a token already held; **400** with the reason for expired, malformed or refused ones; the token is never echoed, logged or written down |
| `GET /upstream/keys`        | any signed-in role               | metadata rows only — 8-char id, source, contributor, uses, last use, health. Your own rows, or every row as admin. A token never appears here or anywhere else |
| `POST /upstream/keys/revoke`| the contributor or an admin      | `{id}` → drop that token now; **404** unknown id, **403** somebody else's |
| `POST /upstream/accounts`  | any signed-in role               | contribute an **email+password account** the way you may contribute a bearer token — a throwaway address included. The proof is the source's **operator-declared login**, called for real: a login that answers no token stores nothing, and a source with no declared exchange is **501** with the reason (the body names the unset `GLM_*_LOGIN_URL` and says the format checks passed). An optional `captchaParam` solved on the visible widget travels with this login as `captcha_verify_param` and spends no pool entry; a non-empty `captchaParam` that is not captcha-shaped is **400** before any login call. A declared URL that answers **404/405** with a non-HTML body is **400** with `operatorFix: true` and a headline naming `GLM_*_LOGIN_URL` — not a login endpoint, the credentials were not judged, nothing stored. An HTML body (an edge/WAF 405 block page) is not that: the headline stays "did not answer these credentials with a token" and the checks line says the upstream answered with an HTML page and quotes its `detail` when JSON carries one. A `loginUrl` in the body is ignored — a contributor brings credentials, never a contract. The password is held in memory only. **409** for credentials already held |
| `GET /upstream/accounts`   | any signed-in role               | metadata rows only — 8-char id, source, contributor, health, re-logins, refreshes, cooldown. A contributor sees their own rows, an admin every row. Never the email, never the password, never the token |
| `POST /upstream/accounts/refresh-cookie` | admin session | `{source, cookie}` → stores that source's `__Secure-owui_refresh` value in memory (20–4096 chars, no whitespace/`;`); `400` malformed, `403` non-admin, `401` anonymous. Answers `{ok, source, hasRefreshCookie}` and never echoes the cookie. Intended caller: `browser-login.mjs` |
| `POST /upstream/accounts/revoke` | the contributor or an admin | `{id}` → drop that account and its live session now; **404** unknown id, **403** somebody else's |
| `GET /status`               | **admin** session                | the full JSON the Settings and Debug tabs poll. The `chat` block carries the flat counters, `byModel[]` (one row per model id), `toolCalls`, `zeroToken` and a `note` stating what each means and what must sum to what; the sums are asserted by the check suite, so a drifted counter fails a run instead of looking plausible |
| `GET /status/self`          | any signed-in role               | the public half: role, port, socket path, pool target, plus `you` (this caller's address, whether a minter socket from it is connected, and how many captchas it returned) and `poolNow` (live tokens/in-flight/online/minted) - what the Stats tab polls every 5 s |
| `POST /features`            | admin session                    | default feature flags applied to **every** chat request; a model suffix turns one on for a single call. `persist_history` is deliberately absent - the hub keeps no conversation store, so a switch for it could never do anything |
| `POST /admin/session/clear` | admin session                    | close every connected partner socket (this is a disconnect, not a logout)                                                                                                                                                          |
| `GET /v1/models`            | open                             | the model list                                                                                                                                                                                                                     |
| `POST /v1/chat/completions` | open                             | forwards when `GLM_UPSTREAM` is set, otherwise **501** with the reason; **429** + `retry-after` past `GLM_CHAT_CONCURRENCY` for one address or identity; **404** for a `chat_id` that is not this caller's; **409** while that conversation already has a turn in flight; **400** when a non-empty `captchaParam` is not captcha-shaped; an optional `captchaParam` / `captchaVerifyParam` (a chat popup solve) rides verbatim as `captcha_verify_param`, spends no pool entry and is labelled `x-glm-pool: supplied`; a caller that did not send `stream: true` gets one JSON `chat.completion` folded from the upstream SSE answer (a `stream: true` caller gets OpenAI `chat.completion.chunk` frames re-encoded from it, with `phase: "thinking"` frames as `reasoning_content`); `temperature`/`top_p`/`max_tokens`/`presence_penalty`/`frequency_penalty`/`stop` ride `params` and `reasoning_effort` rides `features` (chat.z.ai accepts `params.stop` but does not truncate on it, live 2027-01-01); replies carry `x-glm-chat` / `x-glm-caller`      |
| `GET /status` → `upstreamAccounts` | **admin** session             | the account kind's state per source: `configured`, `health`, `hasToken`, `hasRefreshCookie`, `relogins`, `refreshes`, `coolingUntil`, the declared `loginUrl` and `refreshUrl`, and a note. Never the password, never the token, never the cookie |
| `GET /status` → `contributedAccounts` | **admin** session          | the visitor-contributed accounts' state per row: `id`, `source`, `addedBy`, `health`, `hasToken`, `relogins`, `refreshes`, `coolingUntil`, `at`. State only — no email, no password, no token. `GET /status/self` carries the same rows for the caller as `myAccounts` |
| `GET /…`                    | **session** for `.html`          | serves `public/`; signed out, pages redirect to `login.html?next=…`, while CSS/JS/icons stay public. Path traversal is refused with 403                                                                                            |

### Environment variables

Every value below that the browser needs is also published by `GET /config`,
so the page and the client library take their settings from the hub rather than
carrying a copy. **With nothing set, the hub answers with the values the
original capture used**, so a plain checkout behaves as recorded.

Copy `.env.example` to `.env` and run `npm run hub:env` — Node loads the file
with `--env-file`, and `npm run hub` never reads it, so a shell-only setup is
unchanged. `.env` is git-ignored, which is where real keys belong; the people
state file belongs outside the repo for the same reason.

Row-by-row explanation of every variable — what it does, its default, where a
real value comes from, and whether using it costs money — is in
[`ENVIRONMENT.md`](ENVIRONMENT.md), which also covers `zai-bridge`'s variables
and the free-vs-paid table.

| Variable                          | Default                                           | Meaning                                                                                                                                                                                                                                                        |
| --------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                            | `5082`                                            | listen port                                                                                                                                                                                                                                                    |
| `HOST`                            | `127.0.0.1` (`0.0.0.0` when `NODE_ENV=production`) | listen interface. Loopback by default so a laptop exposes nothing; a container needs `0.0.0.0`, or the platform's router and health check reach nothing while the process looks healthy                                                                         |
| `NODE_ENV`                        | —                                                 | `production` binds `0.0.0.0` unless `HOST` says otherwise; it changes nothing else                                                                                                                                                                             |
| `GLM_KEYS`                        | — (keys generated)                                | `partner:secret,admin:secret,superadmin:secret`; other role names are ignored                                                                                                                                                                                  |
| `GLM_SUPERADMIN`                  | - (key generated, printed once)                   | the seeded superadmin's key; pinning it is one way to survive a restart - the state file is the other                                                                                                                                                           |
| `GLM_SUPERADMIN_NAME`             | `root`                                            | the seeded superadmin's name, which rides on its sessions and donations                                                                                                                                                                                        |
| `GLM_PEOPLE`                      | — (no people)                                     | per-person keys as `name=role:key` triples, e.g. `alice=partner:s3cret,bob=admin:s3cret2`; a person's name then rides on their sessions, mint sockets and donations. Always wins over `GLM_STATE_FILE`, so an env-pinned person cannot be revoked from the API |
| `GLM_STATE_FILE`                  | - (memory only)                                   | a JSON file the people directory, the seeded superadmin and the minted-token pool are written to on every change and read on start. A revoked person stays revoked and unexpired pool entries come back across a restart. It holds names, salts and scrypt hashes - never a person's key - plus single-use captcha params while they live, and is written `0600`                |
| `GLM_STATE_DB`                    | - (no DB)                                          | a local SQLite file that receives the **same** state document as `GLM_STATE_FILE`, for an operator who wants to query the directory without parsing JSON. Written on the same saves as the file (alongside it when both are set, on its own when only it is set); on load the newer `savedAt` wins and the two are never merged. Needs Node 22.5+ for the built-in `node:sqlite` - a hub that sets it on an older runtime exits at startup with the reason. A `DATABASE_URL` server database is a different story and belongs to the Python target |
| `GLM_SAVE_DEBOUNCE_MS`            | `150`                                             | how long state changes are coalesced before one write; `0` writes immediately on every change |
| `GLM_CAPTCHA_SCENE`               | `didk33e0`                                        | the Aliyun scene id the widget is built with, and the `aliyun-cn` source's scene                                                                                                                                                                                |
| `GLM_CAPTCHA_ZAI_SCENE`           | - (none)                                          | the scene id for the `aliyun-zai` source. Empty means that source is listed **idle** ("no scene configured") instead of being dropped or silently counted as usable. Set it only to a scene an operator has actually seen a challenge on                                 |
| `GLM_CAPTCHA_PREFIX`              | `no8xfe`                                          | the widget's element-id prefix                                                                                                                                                                                                                                 |
| `GLM_CAPTCHA_APPKEY`              | `3795d28242a11619bc25f786f84e53d4`                | the public Aliyun appkey (public by design - the widget ships it to every browser)                                                                                                                                                                             |
| `GLM_CAPTCHA_REGION`              | `sgp`                                             | widget region, and with the RAM keys set it also picks the signed verify endpoint: `sgp` → `captcha.ap-southeast-1.aliyuncs.com`, `cn` → `captcha.cn-shanghai.aliyuncs.com`. Any other value leaves the signed call unaimed (sources idle) unless `GLM_CAPTCHA_VERIFY_HOST` is set                                                                                    |
| `GLM_CAPTCHA_LANG`                | `en`                                              | widget language                                                                                                                                                                                                                                                |
| `GLM_CAPTCHA_SDK_URL`             | the documented alicdn URL                         | where the browser loads `AliyunCaptcha.js` from (override for an air-gapped deploy)                                                                                                                                                                            |
| `GLM_CAPTCHA_ACCESS_KEY`          | — (unsigned fallback)                             | Aliyun RAM AccessKey id of a user carrying `AliyunYundunAFSFullAccess`. With both keys set the hub calls the signed `VerifyIntelligentCaptcha` API (2023-03-05, ACS3-HMAC-SHA256). Never published on `/status`, `/config` or in a log                                                                                        |
| `GLM_CAPTCHA_SECRET_KEY`          | — (unsigned fallback)                             | the matching AccessKey secret. Setting only one of the pair turns signing off and leaves every source idle with the reason                                                                                                                                    |
| `GLM_CAPTCHA_VERIFY_HOST`         | — (from `GLM_CAPTCHA_REGION`)                     | overrides the signed endpoint host (scheme optional), for a local stub or a non-standard deployment; the signed request is signed against this host                                                                                                            |
| `GLM_CAPTCHA_VERIFY_URL`          | `https://captcha.aliyuncs.com/captcha/v3/verify`  | the **unsigned** legacy verify endpoint, used only when the RAM keys are absent (the old `captcha.aliyun.com` no longer resolves). Aliyun refuses the live host unsigned, so without the RAM keys an exchange records `unverified`, never a verdict                       |
| `FE_VERSION`                      | `prod-fe-1.2.126`                                 | the `X-FE-Version` header sent upstream (the live bundle's version on 2026-12-30), and what `/status` reports                                                                                                   |
| `GLM_REGION`                      | `overseas`                                        | the `X-Region` header sent upstream                                                                                                                                                                                                                            |
| `GLM_ZAI_ORIGIN` / `GLM_ZAI_PATH` | `https://chat.z.ai` / `/api/v2/chat/completions`  | where `z.ai/…` ids go                                                                                                                                                                                                                                          |
| `GLM_CN_ORIGIN` / `GLM_CN_PATH`   | `https://chatglm.cn` / `/api/v1/chat/completions` | where `cn/…` ids go                                                                                                                                                                                                                                            |
| `GLM_ZAI_REGION` / `GLM_CN_REGION` | `overseas` / `cn`                                | the `x-region` header sent upstream with `z.ai/…` and `cn/…` ids                                                                                                                                                                                               |
| `GLM_MODEL_EXTRA`                 | - (the three captured bases)                      | extra model bases, comma-separated; they are appended after the captured three (glm-5.3, glm-5.4, glm-5.3-flash, from model-id.txt) and expand into the catalog                                                                                               |
| `GLM_UPSTREAM`                    | — (chat 501s)                                     | where `/v1/chat/completions` forwards; the source in the model id still picks the path, so `cn/…` keeps `/api/v1` whatever the origin                                                                                                                          |
| `GLM_UPSTREAM_KEY`                | - (no header)                                     | optional bearer credential for the upstream - for the default `https://chat.z.ai` web wire that is a chat.z.ai web session bearer or a contributed bearer, not an `api.z.ai` developer key (developer keys: `https://z.ai/manage-apikey/apikey-list`, used with `https://api.z.ai/api/paas/v4` plus `GLM_ZAI_PATH=/chat/completions`, since the hub appends the source path; unproven live); a verified token in the shared pool wins over it for its own source, and `x-glm-key` says which one answered                                                                                                                                                                       |
| `GLM_UPSTREAM_TIMEOUT`            | `30000`                                           | upstream call deadline in ms                                                                                                                                                                                                                                   |
| `GLM_CHAT_AUTH`                   | `required`                                        | `required` makes `/v1/chat/completions` need a hub key (`Authorization: Bearer <hub key>`) or a signed-in session cookie; `open` drops that check and logs a warning at startup (never on the open internet)                                                 |
| `GLM_ZAI_ACCOUNT_EMAIL`           | — (no account)                                    | the account kind (DECISION-09): the email for the `z.ai` source. Paired with `GLM_ZAI_ACCOUNT_PASSWORD`, it lets the hub re-login when the session token dies. Environment only — never written to the state file or the DB, never logged, never shown on `/status`. This is the **operator's own** account; visitors may add accounts of their own through `POST /upstream/accounts`, which inherit this source's declared `GLM_*_LOGIN_URL` and are spent after it. A password login cannot pass chat.z.ai's sign-in captcha from a hub form — use `GLM_ZAI_REFRESH_COOKIE` for that source |
| `GLM_ZAI_ACCOUNT_PASSWORD`        | — (no account)                                    | the password for the `z.ai` account, by environment variable; the hub keeps no copy on disk |
| `GLM_ZAI_REFRESH_COOKIE`          | — (no cookie)                                     | the signed-in browser's `__Secure-owui_refresh` value (the cookie name is accepted and stripped). With it a refresh POSTs `{}` to `GLM_ZAI_REFRESH_URL` with content-type, `X-WebUI-CSRF: 1`, origin and that cookie — no bearer, no password, no captcha; the live 200 answers a fresh bearer and the cookie is not rotated. Memory only, never written/logged/listed; `/status.upstreamAccounts` shows only `hasRefreshCookie`. Get it with `node browser-login.mjs --hub <hub> --key <admin key>` (Chrome sign-in by hand, cookie read over DevTools, handed to the admin-only `POST /upstream/accounts/refresh-cookie`), or `--print` for the `.env` line. Treat as a credential |
| `GLM_CN_REFRESH_COOKIE`           | — (no cookie)                                     | same as `GLM_ZAI_REFRESH_COOKIE`, for the `cn` source |
| `GLM_ZAI_LOGIN_URL`               | — (no login)                                      | the login exchange, declared by the operator: the hub POSTs `{email, password}` (plus `captcha_verify_param` from the minted pool, from the call's own spent entry, or a `captchaParam` supplied on the contribution form) here and reads the token from the response. For chat.z.ai that is `https://chat.z.ai/api/v1/auths/signin`. The contribution form draws a visible widget using z.ai's sign-in embed scene `36qgs6xb` for `z.ai` (`mode: 'embed'`, pinned over `GLM_MINT_SCENE`; `didk33e0` is the chat-completion popup scene, not sign-in). No vendor login contract is hardcoded, so unset means the account cannot re-login and `/status` says so. Called direct, never through a SOCKS5 route |
| `GLM_ZAI_REFRESH_URL`             | — (no refresh)                                    | the refresh exchange, declared by the operator: a refusal first POSTs `{}` here with the refresh cookie when one is held, otherwise the held token as a bearer, plus `X-WebUI-CSRF: 1` and the URL's origin (what the chat.z.ai client sends; without the origin a live chat.z.ai answers 403 CSRF_ORIGIN_REJECTED) and reads the named field flat or under `data`; no password is re-sent. For chat.z.ai that is `https://chat.z.ai/api/v1/auths/refresh`. A refused refresh falls back to the declared login. Contributed rows inherit it. Called direct |
| `GLM_CN_REFRESH_URL`              | — (no refresh)                                    | same as `GLM_ZAI_REFRESH_URL`, for the `cn` source |
| `GLM_ZAI_TOKEN_FIELD`             | `token`                                           | the response field the login and refresh tokens are read from, flat or under `data` (`token`, `access_token`, …) |
| `GLM_ZAI_SESSION_MODE`            | `token_v2`                                        | the chat.z.ai session shape the login asks for: `token_v2`/`cookie_v2` add `?session_mode=<mode>` to the login URL and send `X-WebUI-CSRF: 1`; `legacy` sends neither. The declared URL's origin is always sent. Unknown values are logged and ignored |
| `GLM_CN_SESSION_MODE`             | `legacy`                                          | same as `GLM_ZAI_SESSION_MODE`, for the `cn` source |
| `GLM_CN_ACCOUNT_EMAIL`            | — (no account)                                    | same as `GLM_ZAI_ACCOUNT_EMAIL`, for the `cn` source |
| `GLM_CN_ACCOUNT_PASSWORD`         | — (no account)                                    | same as `GLM_ZAI_ACCOUNT_PASSWORD`, for the `cn` source |
| `GLM_CN_LOGIN_URL`                | — (no login)                                      | same as `GLM_ZAI_LOGIN_URL`, for the `cn` source |
| `GLM_CN_TOKEN_FIELD`              | `token`                                           | same as `GLM_ZAI_TOKEN_FIELD`, for the `cn` source |
| `GLM_ACCOUNT_RELOGIN_COOLDOWN_MS` | `300000`                                          | how long a FAILED login waits before it is retried (ms). One call is at most one login; inside the cooldown the account credential is skipped so the call falls through to the other credential kinds instead of hammering the login endpoint. A successful refresh leaves `relogins` unchanged and resets the cooldown |
| `GLM_EGRESS_ROUTES`               | — (direct)                                        | comma-separated SOCKS5 endpoints (no auth) for the chat forward and the upstream-key probe; empty means every call goes direct. Each entry is `host:port` (pool `default`) or `pool@host:port` to group routes into a named pool; pools are tried in the order they first appear, round-robin inside each. Captcha verification and donations always stay direct |
| `GLM_EGRESS_MODE`                 | `proxy` when routes exist, else `direct`          | `direct` forces routing off even with routes configured; `tor` uses the same client and only changes the label and the address                                                                                                                                  |
| `GLM_EGRESS_DEAD_MS`              | `60000`                                           | how long a route that failed its handshake is skipped before it is tried again. `0` disables the dead-window entirely — the failing route is dialled again on the next call, which is what makes error-rate removal observable on its own                                                                                       |
| `GLM_EGRESS_ERROR_RATE`           | `0.5`                                             | the share of recent calls a route must fail to be removed from rotation outright. `0` disables removal — a route is then only ever skipped for its dead window. An upstream HTTP status never counts against a route; only "no response came back through it" does                                                               |
| `GLM_EGRESS_MIN_SAMPLES`          | `8`                                               | outcomes required before a route's health is judged at all; below this it reads `unproven` and cannot be removed                                                                                                                                               |
| `GLM_CHAT_CONCURRENCY`            | `4`                                               | how many `/v1/chat/completions` one address may hold at once, and one identity on top of that; the next one gets **429**                                                                                                                                                                         |
| `GLM_CHAT_COOLDOWN_MS`            | `5000`                                            | how long a caller waits after being refused, in ms; `0` turns the wait off and leaves only the concurrency cap                                                                                                                                                 |
| `GLM_CHAT_KEEP_CHARS`             | `6000`                                            | characters of one conversation the hub replays when a caller continues it with only a new message; the oldest turns fall off first                                                                                                                             |
| `GLM_DONATE_CONCURRENCY`          | `4`                                               | how many captcha-shaped donations one caller may have verifying against Aliyun at once; the next gets **429**                                                                                                                                                  |
| `GLM_SIGN_SALT`                   | the salt chat.z.ai's client ships                 | the HMAC salt for the upstream `x-signature`; override it only for a different origin                                                                                                                                                                          |
| `SESSION_SECRET`                  | ephemeral                                         | HMAC key for session cookies; unset = new every restart, so all sessions die                                                                                                                                                                                   |
| `TOKEN_TARGET`                    | `750`                                             | pool stops asking for mints at this count (in-flight jobs count against it)                                                                                                                                                                                    |
| `TOKEN_LOWWATER`                  | `50`                                              | below this the hub asks connected partners for more - pump tick, sweep, after a consume and after a mint all use this rule; a chat waiting on an empty pool also asks one job per waiter (never above `TOKEN_TARGET`) |
| `JOB_TIMEOUT_MS`                  | `45000`                                           | how long one mint job may sit with a partner before it is failed and the partner returns to `idle`                                                                                                                                                            |
| `GLM_MINT_MIN_INTERVAL_MS`        | `10000`                                           | minimum gap between two mint jobs asked of the same browser tab; other tabs are still asked immediately; `0` disables the gap                                                                                                                                    |
| `PUMP_MS`                         | `8000`                                            | how often the pump timer fires; a tick refills only while the pool is below `TOKEN_LOWWATER` (still capped by `TOKEN_TARGET` with in-flight jobs counted)                                                                                                                                       |
| `GLM_TOKEN_TTL_MS`                | `90000` (90 s)                                    | how long a pool entry stays usable; after that the sweep moves it to `expired`; capped at 90000 because Aliyun V3 refuses a verify sent more than 90 s after the solve (F019) - shorten only                                                                                                                         |
| `GLM_CAPTCHA_WAIT_MS`             | `15000`                                           | how long a chat on an empty pool waits for a donor tab to mint a fresh param before forwarding without one; FIFO queue, slot held; `0` never waits                                                                                                                         |
| `GLM_SWEEP_MS`                    | `15000`                                           | how often the pool is swept for expiry and topped up, and stale sessions are cleared                                                                                                                                                                           |
| `GLM_PARTNER_GONE_TTL_MS`         | `300000`                                          | how long a disconnected partner stays listed as `gone` before it is dropped from `/status`                                                                                                                                                                     |
| `GLM_WS_AUTH`                     | `required`                                        | set `open` to allow anonymous mint sockets — the hub logs a loud warning when you do                                                                                                                                                                           |
| `GLM_LOGIN_CAPTCHA`               | off                                               | `1` makes a solved Aliyun widget mandatory on `POST /session` for every role — first sign-in and a re-auth after an interruption alike. The page solves it and trades the param at `POST /captcha/login/verify` for a single-use ticket. **Off means today's key-only sign-in.** An air-gapped or unkeyed deploy cannot sign anyone in with it on: a signed `VerifyIntelligentCaptcha` pass (`VerifyResult: true`, `VerifyCode: T001`) mints a ticket, and the unsigned fallback needs `code 100`, which the live Aliyun host refuses |
| `GLM_SESSION_TTL_MS`              | `86400000` (24 h)                                 | how long a sign-in lasts. Enforced **server-side** on the session's age — the cookie's `Max-Age` is only a hint, so replaying a raw cookie header past the TTL is refused. Expired sessions are swept and counted in `expiredSessions`                         |
| `GLM_LOGIN_LIMIT`                 | `15`                                              | failed key sign-ins from one address allowed per window; the next gets **429** with `retry-after`                                                                                                                                                             |
| `GLM_LOGIN_WINDOW_MS`             | `60000`                                           | that sign-in failure window, in ms                                                                                                                                                                                                                             |
| `GLM_PUBLIC_URL`                  | — (derived from the request)                      | the address this hub is reached at, e.g. `https://glm.example.com`; set it when a reverse proxy or tunnel hides the real name, and every page, snippet and `/config` answer uses it                                                                            |
| `GLM_TRUST_PROXY`                 | `0`                                               | set `1` behind a reverse proxy so `X-Forwarded-Host`/`-Proto` are believed; leave it off when exposed directly, or a visitor can make the panel print an address of their choosing                                                                             |
| `GLM_IP_LOOKUP_URL`               | `https://api.ipify.org?format=json`               | where the pages look up a visitor's public IP; point it at your own service when that third party is unreachable, or set it empty to stop looking up at all                                                                                                    |

### Deploying it

**Hosting the hub and browser pages?** See [`DEPLOYMENT.md`](../guides/DEPLOYMENT.md) for an end-to-end guide: one process, Docker or systemd, TLS, persistent state, host checks and free-tier hosting limits. **Hugging Face Spaces?** See [`DEPLOYMENT_HUGGINGFACE.md`](../guides/DEPLOYMENT_HUGGINGFACE.md) for the Docker Space shape (paid plan required), Storage Bucket volume, `README.md` YAML header and secrets. **Wiring the hub into 9Router?** See [`CONNECT-9ROUTER.md`](../guides/CONNECT-9ROUTER.md). **Every variable explained, and what is free?** See [`ENVIRONMENT.md`](ENVIRONMENT.md). **Getting free-tier credentials?** See [`DEPLOYMENT_QUICKSTART.md`](../guides/DEPLOYMENT_QUICKSTART.md) for step-by-step runbooks, with current source facts in [`FREE_TIER_RESEARCH.md`](../research/FREE_TIER_RESEARCH.md).

**One always-on process, one replica, one volume.** The partner sockets, sessions,
minted pool, chat ledger and contributed upstream tokens all live in that
process's memory, so a second replica behind a load balancer would split them
between two hubs — sticky sessions do not help, because `/minter/ws` is a
long-lived upgrade. That rules out serverless (no long-lived listener, no
WebSocket upgrades, no `setInterval` sweeps) and rolling deploys that overlap.

A `Dockerfile` is in the repo: `docker build -t glm2api . && docker run -p 5082:5082 -v glmdata:/data -e GLM_STATE_FILE=/data/state.json -e GLM_KEYS=admin:<key> glm2api`.
`npm start` runs the same command the image does. `npm run build` is **not**
part of deploying — it only makes a static copy of `public/` in `dist/`; the hub
serves `public/` directly.

Behind the platform's TLS and router, set `GLM_TRUST_PROXY=1` (so
`X-Forwarded-*` are believed and per-caller limits key on the real address rather
than the proxy's) and `GLM_PUBLIC_URL=https://…` (so `/config`, snippets and
`/status` name the outside address). The session cookie gains `Secure` by itself
whenever the request arrives as https. Expect every restart to sign everyone
out: the session rows are in memory, so `SESSION_SECRET` only keeps the
signature stable, not the sessions.

### Model ids

Every model id is `<source>/<base>[-suffix]`:

- **Source** — `z.ai/` routes to chat.z.ai (overseas, `/api/v2/chat/completions`);
  `cn/` routes to chatglm.cn (`/api/v1/chat/completions`).
- **Base** - `glm-5.3`, `glm-5.4`, `glm-5.3-flash` (the live chat.z.ai
  `/api/models` capture in `model-id.txt`; `check-hub.mjs` fails if the catalog
  drifts from it).
- **Suffix** - `-think` (thinking), `-search` (web search),
  `-deepresearch` (deep research); at most one of each, order as written.

So `z.ai/glm-5.3-think` and `cn/glm-5.3-search` are both valid, and bare names
like `glm-5.4` keep working as aliases for their z.ai id. `GET /v1/models`
lists all 24 catalog ids with each one's declared features - declared, not
exercised: what a suffix actually does on the wire depends on the upstream.
The hub rewrites the model id to the source's plain base name, sets the
declared feature in the shape chat.z.ai's own client sends (`-search` →
`mcp_servers: ["advanced-search"]`; `-deepresearch` → `features.flags:
["deep_research"]` plus search on; `-think` → `enable_thinking`), and forwards
with the pool's FE version and region headers.

**The catalog is a list, not an allow-list.** The upstream keeps adding words to
its own model names, so the suffix is stripped from the **right** and whatever
remains is the base: `z.ai/glm-5.3-max-think` forwards `glm-5.3-max` with
thinking on, even though no catalog entry exists for it. Two rules keep that
from meaning "forward anything": the source must be `z.ai` or `cn`, and an
unknown base must start with `glm` (`z.ai/gpt-9` is still a 400). Any other name
is pinned exactly with `GLM_MODEL_EXTRA`, so a base that genuinely ends in
`-think` is never re-split. An id outside the catalog is served and labelled
`x-glm-model-known: false` rather than silently treated as known.

**One conversation, and it resumes.** The hub mints the `chat_id` for every
request and returns it in `x-glm-chat`. Hand that id back in the next request's
`chat_id` and the conversation continues:

```jsonc
// turn 1
{ "model": "z.ai/glm-5.3", "messages": [{ "role": "user", "content": "who wrote Dune?" }] }
// -> x-glm-chat: chat-4c5d...  body: "Frank Herbert."

// turn 2 — one new line is enough, the hub replays the turns it relayed
{ "model": "z.ai/glm-5.3", "chat_id": "chat-4c5d...",
  "messages": [{ "role": "user", "content": "and the sequel?" }] }
```

`/chat.html` does both of these for you: it keeps the id the hub returned and
hands it back with the next turn, so the topic carries over without re-pasting
anything. The transcript itself is the tab's memory, not the hub's — reload and
the text is gone while the conversation is still there.

A client that sends its whole history (what OpenAI clients do) is taken at its
word — the opening message is the test, so nothing is duplicated. **One turn at a
time:** a second request for a conversation that already has one in flight gets
`409` (`chat_busy`), because two would each be built without the other's reply
and then overwrite each other's turns — one conversation, two histories. The hub
keeps at most `GLM_CHAT_KEEP_CHARS` (6000) characters per conversation and drops
the oldest turns first, keeping a leading system message and always the last
exchange; the text stays in this process only, is never written to disk, and
`/status` reports the turn **count**, never the content. A restart loses it all,
so the next continuation answers `404` and the client starts fresh.

The honest ceiling on that memory: the budget is measured in characters, not
enforced as a byte cap — the last exchange always survives, and one request body
is capped at 64 KB (`readBody`), so 200 kept conversations can hold roughly 12 MB
of text at the very worst. Deleting a conversation is not offered; the oldest is
evicted once 200 exist, which also means a caller who starts 200 new chats
evicts everybody else's.

**Only the caller that minted an id can continue it.** The row is bound to the
8-hex HMAC tag of the caller (`person:alice`, or `role:…`, or `ip:…`), and a
request with an id that belongs to somebody else gets exactly the same `404` as
an id that never existed — so the id cannot be used to probe for other people's
conversations. Two callers therefore cannot bleed into each other's chat even
when they share the one upstream credential. Each reply carries `x-glm-chat`
(the id), `x-glm-caller` (the tag), `x-glm-caller-kind` (`person`/`role`/`ip`)
and `x-glm-chat-continued`; the tag, never the name, also rides upstream as
`x-glm-caller`, and `/status.chatLedger.recent` maps the last 20 ids back to the
identity that made them. The honest limit: the tag proves *which hub user* a
chat belongs to — it cannot make one upstream account into many, and anyone who
shares one person's key is that person.

### What it deliberately does not do

- **It does not validate a minted captcha before spending it.** A param is
  recorded and then spent as-is on the next chat call; `/status` says so in
  `pool.note` instead of implying the params are good. Only donations and an
  explicit `POST /captcha/verify` are exchanged with Aliyun.
- **It does not forward chat without a credential it can use.** With `GLM_UPSTREAM` set it
  forwards, signs, and spends a pool entry; the credential is a contributed
  upstream token (the shared pool), then an email+password account — the operator's
  own, then any a visitor contributed — then `GLM_UPSTREAM_KEY`, and the reply says
  which answered (`x-glm-key: pool|pool-unverified|account|env|none`). A refusal on
  an account tries that source's declared refresh (held token, no password) and then
  its declared login inline, once and cooldown-gated, and the same call can answer
  on the fresh token. The login presents the call's own spent pool entry as
  `captcha_verify_param`, so a call never burns two entries. The whole chain is bounded at two
  attempts per call, so a row added to the pool is fallback capacity, not unbounded
  retry depth. A pool token's health is proved two ways: the one 5 s probe at
  contribution time, or a real chat call that answers 2xx through it — that call
  promotes an `unverified` row to `ok` (the reply's `x-glm-key` still names what was
  spent, `pool-unverified`). A 200 carrying the upstream's SSE error envelope
  (`type: "chat:completion"` with `error.detail`/`code`, which is how chat.z.ai
  refuses) answered nothing, so it is counted failed with no turn kept, and
  sent with HTTP 200 by the hub, carries the URL-encoded reason in
  `x-glm-upstream-error`. The hub retries that error frame once on the same
  credential with a fresh single-use pool entry and a new request id, on
  `glm-5.3-flash` unless flash was already asked for; the substitution rides
  `x-glm-model-fallback` (the chat page names it) and two upstream calls stay
  the cap per request. A retry that answers is kept with no error header; a
  second error is what is relayed and counted failed. A caller-supplied
  `captchaParam`, a captcha refusal (`FRONTEND_CAPTCHA_REQUIRED`) and an empty
  pool are never retried (the first body is relayed). A 200 error frame neither promotes a pool
  key nor makes the contribute-time probe `ok` (the row stays `unverified`). Nothing else re-probes a row, so without that promotion
  an honest "never proven" would be permanent. With nothing set the endpoint answers
  501 honestly rather than faking 200s. No credential ships with the repo, so a plain
  checkout refuses until one is contributed.
- **It persists the pool when you ask it to.** With `GLM_STATE_FILE` set, minted
  params survive a restart until they expire (the file is `0600`, filtered to
  entries still inside their TTL, and expired ones are dropped on load), and the
  people directory survives with them. What it deliberately does not keep: bearer
  tokens contributed to the shared upstream pool, and both account kinds' emails,
  passwords and fetched session tokens (an account credential is never
  written down — only a single-use captcha param is), sessions, jobs, the
  donation ledger or the chat ledger. A restart still signs everyone out and
  empties those.
- **It does not have accounts.** Keys are per-person (`GLM_PEOPLE`, or people
  created through `POST /people`), with runtime revocation and rotation, but
  there is no sign-up, no password store and no password reset — the key _is_
  the account.
- **It does not compile the frontend.** No TypeScript, no bundler: the six
  scripts in `public/` are the bytes the browser runs, which is why a browser
  failure can be read straight off the file. All six open with `// @ts-check`
  and carry JSDoc `@typedef`s for the wire shapes they read, so
  `check-types.mjs` checks them with `tsc --strict` whenever a `tsc` is on PATH
  (and says "skipped" when there is none — zero dependencies wins). The
  annotations are comments to the browser: the compiler is a dev tool, never a
  build step. Turning them on cleared 272 diagnostics and found one real defect
  (a duplicate `language` key in the Aliyun options); the rest were absent
  annotations and null checks, so this was a file-at-a-time job, not a switch.
  A new script opts in with the same comment line, and `check-types.mjs` picks
  it up on its own.

---

## Checks

```bash
npm run check        # the chain: html, links, types, the five hub suites, docs, the sidecar and doctor self-tests
node check-html.mjs          # every built page's tags balanced and properly nested, every id a script reads defined
node check-links.mjs         # every local href/src resolves inside dist/
node check-types.mjs         # the scripts that opt in with // @ts-check type-check clean (skips when no tsc is installed)
node check-hub.mjs           # 76 assertions: auth gates (a key names its role), session, socket, /status, /status/self, models (checked against model-id.txt), upstream, donations, the donation cap
node check-hub-multi.mjs     # 9 expectations: 3 partners, even spread, pool stops at target
node check-config.mjs        # 208 assertions: dynamic config, the page gate, the dashboard and its tabs, the pool life cycle, the pump low-water rule, per-tab mint spacing, the sign-in embed scene, the admin refresh-cookie form, the in-hub start-here card, session expiry, the captcha sign-in gate, the captcha source registry, the signed VerifyIntelligentCaptcha exchange (ACS3 vectors, request shape, verdicts, unverified cases)
node check-chat.mjs          # 276 assertions: forwarding (always stream:true like the site client, a non-stream caller's JSON chat.completion folded from the SSE answer, the signed signature_timestamp query and the site's origin/language/agent headers), request signing, pool spend and refund (x-glm-pool spent/refunded/supplied/empty), a caller-supplied chat captcha param (verbatim, pool untouched, 400 on a bad shape, never refunded or leaked), a 200 SSE error envelope counted failed (x-glm-upstream-error) and retried once on glm-5.3-flash with a fresh pool entry (fallback-ok, flaky, a supplied param, a captcha refusal and an empty pool not retried), including partial text before an INTERNAL_ERROR frame and a non-SSE error body, a plain JSON answer counted ok without a done-phase, with the chat page reading the same SSE shapes as the hub, feature defaults, the per-address and per-caller 429, the account kind (refresh, the cookie-only revive path that needs no password, fallback login with the call's captcha entry, cooldown, contributed accounts with a form-solved captcha param, the upstream refusal reason surfaced, an HTML 405 not blamed on the login URL), per-model telemetry with tool-call and zero-token counters, SOCKS5 routing, egress pools, removal on error rate, reinstate
node check-people.mjs        # 78 assertions: create, revoke, rotate, the state file, hashing at rest, the seeded superadmin across a restart, secret hygiene (the refresh cookie included)
node check-docs.mjs          # the hand-off note still matches the code: every setting and path it names exists
node doctor.mjs              # what is still open and the exact command that closes it (add --self-test to prove the report)
node browser-login.mjs --self-test   # the sidecar's cookie picker and the hub route it posts to
node check-serve.mjs <url>   # every page and asset is actually served
node check-html-selftest.mjs # proves the nesting check catches an orphaned block
```

`check-hub.mjs` spawns the real hub on a spare port with pinned keys
(`GLM_KEYS=partner:test-partner-key,admin:test-admin-key`) and exercises the
contract like a client would: refused without a session, refused with a wrong
key, partner socket accepted with its cookie, one real mint round trip, admin
reading `/status`, and the honest 501. `check-hub-multi.mjs` connects three
fake partners with different egress IPs and asserts the spread: 10/10/10 of 30,
no job id sent twice, nothing failed, everyone idle at rest.

`check-config.mjs` is what proves the deployment values are **dynamic, not baked
in**. It starts the hub twice. First with nothing configured, and asserts every
captcha value, the FE version, both upstream origins and the three model bases
come back exactly as the original capture had them — that is the faithful
default. Then with every knob overridden, and asserts each override wins, the
extra model bases appear in `/v1/models`, and the catalog grew by 8 ids per new
base. It also proves the page gate (a stranger is redirected to
`login.html?next=…`, the login page and its assets stay public, a signed-in
session gets the page), that path traversal is refused with 403 rather than
redirected, that the seeded superadmin is above admin and its key is never
echoed, and that `/status` publishes the pool's ttl / expired / consumed /
low-water figures.

---

## Project layout

```
app/
├── public/            the site (this is what build copies)
│   ├── index.html     minter page
│   ├── minter.js/.css minter behaviour + theme
│   ├── glm-client.js  captcha client (GLM.mintCaptchaSerialized, GLM.mintCaptchaIn)
│   ├── login.html     one key field, no role list
│   ├── roles.js       the sign-in exchange and the captcha gate
│   ├── dashboard.html the 8-tab shell every role lands on
│   ├── dashboard.js   the shell: tab switching + the hub probe
│   ├── overview.js    Overview tab
│   ├── accounts.js    Accounts tab: donations, upstream keys, email+password accounts
│   ├── models.js      Models tab: the catalog, one turn at a time
│   ├── stats.js       Stats tab (polls /status/self through user.js)
│   ├── debug.js       Debug tab: the read-only /status mirror
│   ├── prompts.js     Prompts tab
│   ├── retry.js       Retry rules tab
│   ├── settings.js    Settings tab: the operator panel
│   ├── chat.html/.js  the chat page every signed-in role gets
│   ├── user.js        the /status/self poll the Stats tab mounts (stats only)
│   └── role.css
├── server/
│   ├── hub.mjs        the backend (one file, no dependencies)
│   ├── aliyun-sign.mjs ACS3-HMAC-SHA256 request signing for VerifyIntelligentCaptcha
│   ├── ws.mjs         hand-written RFC 6455 WebSocket server
│   └── socks5.mjs     hand-written SOCKS5 client for routed chat calls
├── dist/              build output (static files only — server code never reaches it)
├── build.mjs          copies public/ → dist/, fails if server code would leak into dist/
├── check-*.mjs        the check suites
├── doctor.mjs         what is still open and the command that closes it (live: one real call)
├── browser-login.mjs  optional sidecar: your own Chrome, a human sign-in, the refresh cookie to the hub
├── Dockerfile         one always-on image; .dockerignore keeps .env and dist out
├── START-HERE.md      orientation: the shape, the ideas, what needs a person
├── HANDOFF.md         the evidence ledger: proven, closed, open, traps
└── README.md          this file
```

---

## How the behaviour maps to the original

Everything below was observed in the recording of the original page. The capture
files are no longer shipped in this repository.

1. **Background mode** — a silent oscillator (30 Hz, gain 0.01) starts on the
   first tap/keypress so the tab isn't throttled; a red warning shows until
   then, a green confirmation after.
2. **Hub connection** — WebSocket to `/minter/ws`; on open sends
   `{"type":"hello","ip":"…","proto":2}` (IP from `api.ipify.org`), pings every
   25 s, reconnects with 800 ms × 1.7 backoff capped at 15 s.
3. **Mint jobs** — on `{"type":"job","id":…,"payload":{"mint":true}}` the page
   mints a captcha param and replies `{"type":"captcha",…}` or
   `{"type":"error",…}`. Non-mint payloads are refused client-side.
4. **UI** — three stat tiles (status / mints / in flight), an activity log
   capped at 40 entries (newest first), the visitor's egress IP.

## What is not done yet — and what would finish each one

Honest list, also shown on the Settings tab. Each item has a step-by-step runbook
in [`HANDOFF.md`](../archive/HANDOFF.md#what-is-not-done-yet) — the commands to run, what a
pass looks like, and where to record the result.

Start with `node doctor.mjs`: it reads this list from the note, prints what each
gap needs, says which of those this machine already has, and gives the exact next
command. When `GLM_UPSTREAM` and a key are set, `node doctor.mjs live` makes one
real call and tells you `PROVEN` or the exact code that refused it — no curl, no
cookie jar.

- **Donations are verified on arrival, but nothing consumes them.** The hub
  exchanges a donated captcha param with Aliyun as soon as it arrives and
  records valid / invalid / unverified; a device token that is not a captcha
  param settles as `unverified` rather than being claimed good. What is still
  missing: turning a verified donation into a spendable pool entry.
- **The pool has a life cycle and a consumer, and the live service took it.**
  Entries carry an expiry capped at Aliyun's 90 s window, the sweep moves them to
  `expired`, the hub refills towards `TOKEN_LOWWATER` / `TOKEN_TARGET` (the pump
  timer uses the same low-water rule, so a connected tab stops minting once the
  pool is back at `TOKEN_LOWWATER`; a chat that finds the pool empty waits up to
  `GLM_CAPTCHA_WAIT_MS` for one fresh mint and its waiter count is on
  `/status.pool.waiters`), and the chat path takes the oldest entry, attaches it
  to the upstream call as `captcha_verify_param`, and returns it unspent on a
  401/403/429 (`x-glm-pool: refunded`; `spent` otherwise, `supplied` when a
  caller-solved chat captcha rode the call and the pool was untouched, `empty`
  with none). **Live-confirmed 2027-01-01:** four calls through a real minter tab
  on the hub's own origin answered in full with `x-glm-pool: spent`, and a
  supplied non-widget param in the same minute was refused
  `FRONTEND_CAPTCHA_REQUIRED [verify_failed]` (`F003`) - the live gate was on and
  the minted param passed it (`docs/research/2026-12-22-live-zai-probe-log.md`
  §14). Still unproven: the signed Aliyun verify of a donation (gap 2), and a
  page-solved `captchaParam` on a live call.
- **Egress is a SOCKS5 client, not a volunteer network.** Upstream chat calls and
  the upstream-key probe can be routed through a `GLM_EGRESS_ROUTES` list, and
  every reply says which way it went (`x-glm-egress`); a dead route falls back
  with a label, never silently. What it does **not** do: route a volunteer
  browser's IP (the offer is still recorded, not used), or ship a Tor client —
  point `GLM_EGRESS_ROUTES` at a local Tor SOCKS port and the circuit only
  changes the address.
- **Captcha minting is browser-side.** The hub can check a minted param against
  Aliyun, but the hub itself does not mint — that stays the partner browser's
  job, and no automated proof-of-mint has run against the real widget yet.
  Configured via `GET /config`, the client now loads the real SDK whenever the
  hub is present; where no hub answers it still runs the labelled demo.
- **Suffix features are declared, not exercised.** `-think`, `-search`,
  `-deepresearch` rewrite the model id and set the wire shape chat.z.ai's own
  client sends (`enable_thinking`; `mcp_servers: ["advanced-search"]`;
  `features.flags: ["deep_research"]` with search on). What the upstream does
  with them is gated per account and unproven (the site hides those controls on
  a free plan, so no live call could exercise them).
- **Identity is per-person, revocable, and rotatable.** `GLM_PEOPLE` gives each
  person their own key; a superadmin creates more through `POST /people` and gets
  the key back once. `POST /people/revoke` drops the key, the live sessions and
  the open mint sockets on the next request with no restart, and
  `POST /people/rotate` issues a new key while killing the old one. With
  `GLM_STATE_FILE` set the directory — including revocations and the seeded
  superadmin — survives a restart. A key pinned in the environment cannot be
  revoked from the API, on purpose: the environment wins, or a stale file could
  resurrect it. Keys are stored as `scrypt` hashes with a per-person salt, so the
  file is not a credential dump; a `version: 1` file that still holds plaintext
  keys is hashed and rewritten on load. What is left open: the session cookie
  carries a random id (`glm_sid`), not a key, and there is no TLS here, so a key
  in transit is only as private as the connection you serve it on.
- **Roles keep to their own tabs, but a key is still the only identity.** The
  hub writes a navigation bar into each page listing only that role's links.
  That is a map, not a lock: it stops a wrong click, not a determined reader, and
  every JSON route still checks its own role — so a `user` who opens the
  Settings tab is refused by `/status`, not hidden from it. There are no
  accounts beyond the key — no
  sign-up, no password store.
- **Upstream forwarding is opt-in, and proven only against a stub.** With
  `GLM_UPSTREAM` set, chat forwards there — signing each request, spending a pool
  entry on it, keeping `cn/` and `z.ai/` on their own paths — and without it,
  `/v1/chat/…` answers 501 rather than faking success. `check-chat.mjs` proves the
  whole call against a local stub; no call to the live service has succeeded,
  because no credential was ever supplied.
- **One address holds at most four chat requests.** `GLM_CHAT_CONCURRENCY`
  (default 4) counts requests in flight per address, and a signed-in caller holds
  its own identity on top - a named person, else the role. The next one gets
  **429** with `retry-after` and `{type:"rate_limit_error", limit, retry_after_seconds}`.
  A refusal spends no pool entry, and the caller then waits
  `GLM_CHAT_COOLDOWN_MS` (default 5000) before trying again; a retry inside that
  wait is refused too, so a client that ignores the 429 cannot spin. Slots come
  back on success, on an upstream error and on a timeout. The address bucket is
  what stops a second account being a second budget: two tabs, two people or a
  signed-in and an anonymous caller on one machine share one ceiling, and only
  another address gets another. That is also the limit of it - a caller with a
  second address needs the proxy in front to be the limiter, and two people
  behind one NAT are held to one budget.
- **A flood of donations is capped per caller, and nothing consumes them.** Each
  captcha-shaped donation is one outbound Aliyun exchange, so a partner pasting
  a hundred values would open a hundred calls at once: `GLM_DONATE_CONCURRENCY`
  (default 4) caps them per caller, and the next one gets **429** +
  `retry-after` before it is recorded or sent. A donation that is not
  captcha-shaped never reaches the network at all, so this only bites a caller
  sending something that looks like a real param. Note what it does *not* buy:
  a donation is verified and recorded, never replayed upstream, so a thousand
  chatglm.cn or z.ai sessions add zero chat capacity - only a minted param does.
- **Only the directory is persisted.** The pool, sessions and donations live in
  memory, so a restart empties the pool and invalidates every session. That is
  deliberate: pool entries are captcha params that expire 90 seconds after the
  solve (Aliyun's solve-to-verify window).
  Persisting them would be the same `savePeople()` pattern applied to short-lived
  credentials — a liability rather than a feature.
- **Only one token source is exercised.** `chat.z.ai` and `chatglm.cn` both have
  origins and model ids, but the collector work centres on z.ai. Whether
  chatglm.cn issues usable tokens the same way is untested.
- **Unverified:** long-run background-tab survival (the oscillator technique is
  reproduced, its effect unobserved), and page likeness at 390 px width
  (98–100% layout match at 1440/768 px in the recorded comparison rounds).

What this project adds is the **partner surface**: a page a third person can
open, a hub that spreads the work across everyone connected, and a
consent-honest explanation of what runs in their browser.
