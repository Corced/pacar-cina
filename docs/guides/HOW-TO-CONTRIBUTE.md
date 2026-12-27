# How to contribute to the hub — every role, every card

This page answers one question: **what can I put into the hub, and how?**
It has two versions of the same walkthrough — a plain-English one first, then a
technical one — and both are split by the role you signed in with.

The short answer: **any signed-in role may lend a bearer token or an
email+password account, a partner or admin may donate captcha values, and only
an admin or superadmin may set the refresh cookie.** The hub refuses the rest at
the route, not just by hiding a button.

Before you start, sign in at `http://127.0.0.1:5082/` (or wherever your hub
lives). Every card here needs a session; an anonymous visit gets **401**.

---

## Part 1 — Plain-English version

### What "contributing" means

The hub needs credentials to talk to chat.z.ai (or chatglm.cn). It can use its
own operator key from the environment, or it can spend one that somebody lent
it. **When you lend a credential, it is shared**: the hub puts it in one pool per
site, and any visitor's chat call — including one made through 9Router — can
spend it. "Lend" is the honest word; it is not a private copy.

Everything you lend lives **in the hub's memory only**. A restart forgets it, so
you may need to lend again after the operator restarts. Nothing you paste is
shown back to you, written to a page log, or written to disk. **Do not paste a
credential you could not afford to lose.**

### What each role may do

| You signed in as | Captcha donation | Lend a bearer token | Lend an email+password account | Set the refresh cookie |
|---|---|---|---|---|
| **user** (no key) | no — **403** | yes | yes | no — **403** |
| **partner** | yes | yes | yes | no — **403** |
| **admin** | yes | yes | yes | yes |
| **superadmin** | yes | yes | yes | yes |

### A. Lend a bearer token (any signed-in role)

Use this when you can copy the token your own browser is using on chat.z.ai.

1. Open <https://chat.z.ai> in a normal tab and sign in by hand.
2. Press **F12** to open the browser's developer tools.
3. In Chrome or Edge go to **Application → Local Storage → `https://chat.z.ai`**
   (in Firefox: **Storage → Local Storage**). Find the entry called `token` and
   copy its value — a long string.
4. Back on the hub, open the **Accounts** tab and find the card **"Lend an
   upstream bearer token"**.
5. Pick the site (`z.ai` or `cn`), paste the value in the box, press
   **Contribute**.
6. Read the reply. "held as … health ok" means the hub tried the token against
   the site and it answered. "refused" means nothing was stored.
7. You can revoke it any time from your own token table on the same tab — the
   hub drops it at once and every chat call stops using it.

### B. Lend an email+password account (any signed-in role)

Use this only with an account you are willing to let the hub hold — a throwaway
address is fine.

1. On the **Accounts** tab, find **"Lend an email+password account"**.
2. Pick the site, type the email, type the password, press **Contribute**.
3. A small captcha appears inside the card. Solve it. (After one try the widget
   is used up; reload the page to contribute another account.)
4. **Be aware, honestly:** chat.z.ai's sign-in carries a captcha that this page
   cannot solve for you. The hub does not fake it. On chat.z.ai a password
   account usually answers **400** and stores nothing — that is a limit of the
   site, not of your email or password. The form still works on a site whose
   declared login does not demand a captcha, and with an operator-declared
   exchange that can pass the challenge.
5. The account's password is kept in memory only. You will never see it again on
   the page, and the row shows only a short id.

### C. Donate a captcha value (partner or admin only)

A captcha donation is **not** a chat credential. It is a solved Aliyun value the
minter produced, recorded and checked against Aliyun — nothing here is spent on
a chat call.

1. Open the **minter** tab (or the **Accounts** tab, card "Donate a captcha
   value").
2. Choose which kind you are adding (device token or signed-in session), paste
   the value, press **Add to pool**.
3. The hub fingerprints it (a short hash, never the value), checks it against
   Aliyun straight away, and shows **valid**, **invalid** or **unverified**.
4. As a **user** without a partner or admin session, this card answers **403** —
   that is deliberate.

### D. Set the refresh cookie (admin or superadmin only)

The `__Secure-owui_refresh` cookie is what a signed-in browser holds after you
sign in to chat.z.ai. With it the hub renews its own session without a password
and without a captcha.

1. Sign in to the hub **as admin or superadmin**.
2. Open the **Settings** tab and scroll to the **"Email+password accounts"**
   card. One click opens <https://chat.z.ai/auth> in a new tab.
3. Sign in there by hand.
4. In that tab press **F12 → Application → Cookies → `https://chat.z.ai`**.
   Find `__Secure-owui_refresh` and copy its **Value**.
5. Back on the Settings card, pick the site, paste the value, press **Set
   cookie**.
6. The **Cookie held** column flips to **yes**. The value is never shown again.
7. The form only touches the hub's **operator-declared account** for that site
   (`GLM_ZAI_REFRESH_COOKIE` / `GLM_CN_REFRESH_COOKIE`). It does **not** renew
   accounts that visitors lent through the account card — those still renew only
   through the declared login.

**One-click alternative (same thing, no copying):**

```
node browser-login.mjs --hub http://127.0.0.1:5082 --key <admin key> --source z.ai
```

It opens your own Chrome, waits while you sign in, reads the cookie, and posts
it to the same admin route. Add `--print` to get the `.env` line instead.

### After you contribute

- The credential is in a **shared pool per site**; other people's chat calls
  (and 9Router's) can spend it.
- It is **memory only** and **gone on restart**.
- You can revoke your own token or account from your Accounts tab.
- An admin sees every contributed token and account from the **Settings** tab.

---

## Part 2 — Technical version

All routes are same-origin JSON on the hub. The session is an HMAC-signed
cookie set by `POST /session`; every route below enforces its own role.

### Routes and gates

| Route | Gate | Body | What happens |
|---|---|---|---|
| `POST /tokens` | **partner** or adminish (`isAdminish`) | `{kind: "token"\|"session", value}` | Fingerprint recorded; checked against Aliyun; **never spent on chat** |
| `POST /upstream/keys` | any session | `{source, key}` | Shape → JWT claims offline → one 5 s signed probe; stored only if not refused |
| `GET /upstream/keys` | any session | — | Metadata rows; your own, or every row as admin |
| `POST /upstream/keys/revoke` | contributor or admin | `{id}` | Drops the token from memory; **404** unknown, **403** someone else's |
| `POST /upstream/accounts` | any session | `{source, email, password, captchaParam?}` | Declared login proves it; refused answers store nothing |
| `GET /upstream/accounts` | any session | — | Metadata rows; your own, or all as admin |
| `POST /upstream/accounts/revoke` | contributor or admin | `{id}` | Drops the account and its live session |
| `POST /upstream/accounts/refresh-cookie` | **admin** or superadmin | `{source, cookie}` | Stores `__Secure-owui_refresh` for the **declared** account; **401** anon, **403** non-admin, **400** malformed |

A shared rule: **the server enforces the role**. Hiding a button is convenience,
not a gate. `POST /tokens` and `POST /upstream/accounts/refresh-cookie` answer
**403** for a `user` or `partner` session even if a script posts directly.

### 1. Bearer token (`POST /upstream/keys`)

```powershell
# after signing in: the session cookie is sent by the browser or your HTTP client
$body = @{ source = 'z.ai'; key = '<the token value>' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:5082/upstream/keys `
  -ContentType 'application/json' -Body $body -WebSession $s
```

The reply carries `id`, `source`, `health` (`ok` / `unverified`) and a `checks`
list (`shape`, `claims`, `duplicate`, `probe`). A token the upstream refuses is
never stored. The token is kept in memory; `/status/self.myKeys` lists metadata
only.

### 2. Email+password account (`POST /upstream/accounts`)

The account is proved by calling the operator's declared login URL
(`GLM_ZAI_LOGIN_URL` / `GLM_CN_LOGIN_URL`) with the credentials and, when a
captcha param is available, `captcha_verify_param` (a param solved in the
browser is sent as-is). A **501** means no login URL is declared; **400** means
the login refused; **404/405** or an HTML 405 means the declared URL is not a
login endpoint (operator setting, not your credentials); **409** means that
credential is already contributed.

**Honest limit on chat.z.ai:** the sign-in form's captcha (embed scene
`36qgs6xb`) is solved by a person, and its per-message chat param (`didk33e0`)
is single-use. A hub form cannot honestly run that login; the refresh cookie
(below) is the durable path. For chat itself, the chat page and the dashboard's
Models tab offer **"Solve captcha for the next message"**: a person solves the
site's own popup, the solved value rides that one message as `captchaParam`
(`x-glm-pool: supplied`, pool untouched; memory only, one solve per page load),
and a fresh solve is needed for the next message. Do not add a node-side solver.

### 3. Captcha donation (`POST /tokens`)

Partner or admin session only. The hub stores a SHA-256 fingerprint, not the
value, and verifies through `POST /captcha/verify` against Aliyun. Rate-limited:
four checks in flight at once, a fifth gets **429** with `retry_after_seconds`.

### 4. Refresh cookie (`POST /upstream/accounts/refresh-cookie`)

```
POST /upstream/accounts/refresh-cookie
Content-Type: application/json

{ "source": "z.ai", "cookie": "__Secure-owui_refresh=<43 chars>" }
```

- 200 → `{ ok: true, source, hasRefreshCookie: true }`. The value is never
  echoed, never logged (only its length and the contributor's name are), never
  written to disk. `/status.upstreamAccounts.rows[].hasRefreshCookie` turns
  `true`.
- 400 → malformed (`cookieValue()` accepts 20–4096 chars, no whitespace or `;`,
  and strips a leading `__Secure-owui_refresh=`).
- 401 → no session. 403 → session is not admin/superadmin.

It sets `refreshCookie` on `state.upstreamAccounts.get(source)` only — the
env-declared account. Contributed accounts live in a different map and are not
touched. On a refusal the hub POSTs `{}` to the declared refresh URL with
`content-type: application/json`, `x-webui-csrf: 1`, `origin`, and
`cookie: __Secure-owui_refresh=…`; a 200 yields a fresh bearer and the cookie is
not rotated.

**Equivalent CLI** (Chrome DevTools protocol, zero dependencies, Node 22+):

```
node browser-login.mjs --hub http://127.0.0.1:5082 --key <admin key> --source z.ai
node browser-login.mjs --print              # print GLM_ZAI_REFRESH_COOKIE=... for .env
node browser-login.mjs --self-test          # offline assertions
```

### Where it lands, and what happens next

- Tokens → `state.upstreamKeys` (shared per source), spent before the operator
  account on any caller's chat call.
- Accounts → `state.contributedAccounts`, tried after the operator account and
  before `GLM_UPSTREAM_KEY`.
- Refresh cookie → `state.upstreamAccounts`, the env-declared account only.
- All three are in memory only. `GET /status` (admin only) shows metadata;
  `GET /status/self` (any session) shows your own rows.

### Common answers

| Answer | Meaning |
|---|---|
| `401` on any card | No session — sign in at `/login.html` |
| `403` on the donation card | Captcha donations need partner/admin |
| `403` on the refresh-cookie form | Only admin/superadmin may set it |
| `501` on account contribute | Operator has not declared `GLM_*_LOGIN_URL` |
| `400` on account contribute | Declared login refused, or the URL is not a login endpoint |
| `409` | Same credential already contributed; revoke the old row first |
| `429` on a donation | Four checks in flight already; wait `retry_after_seconds` |

---

## Where this is implemented

| Piece | File |
|---|---|
| `POST /tokens` (donation) | `server/hub.mjs` (route, partner/admin gate) |
| `POST /upstream/keys` | `server/hub.mjs` (probe + JWT claims) |
| `POST /upstream/accounts` | `server/hub.mjs` (declared login exchange) |
| `POST /upstream/accounts/refresh-cookie` | `server/hub.mjs` (admin route) |
| Refresh-cookie form (Settings tab) | `public/dashboard.html`, `public/settings.js` |
| Token / account / donation cards (Accounts tab) | `public/dashboard.html`, `public/accounts.js` |
| One-click login sidecar | `browser-login.mjs` |

Related: [STEP-BY-STEP.md](STEP-BY-STEP.md),
[ENVIRONMENT.md](../reference/ENVIRONMENT.md),
[README_REFERENCE.md](../reference/README_REFERENCE.md).
