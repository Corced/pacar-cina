# Step by step — using the hub

A walkthrough from "nothing is running" to "I contributed a credential and made a
chat call". If you are new to the project, read
[START-HERE.md](../start/START-HERE.md) first; this page is the hands-on version.
For the shape of the system and the rules behind it, see
[INSTRUCTION.md](INSTRUCTION.md) and the
[reference manual](../reference/README_REFERENCE.md).

Everything below runs on your own machine; no credentials are needed until you
want a real chat answer.

---

## 0. Start the hub

```powershell
npm run hub          # starts on http://127.0.0.1:5082
```

(`npm run build` only copies `public/` into `dist/` for a static host — pages
there render but their buttons are inert. Always use the hub.)

The terminal prints what it generated for this run:

```
hub listening on http://127.0.0.1:5082/
  superadmin     "root" seeded (generated at startup)
  superadmin key (printed once): glm-superadmin-…
  partner key (generated this run): glm-partner-…
  admin key (generated this run): glm-admin-…
  set GLM_KEYS=partner:<key>,admin:<key> to keep a key across restarts
```

**Copy those keys now.** A restart without `GLM_KEYS` generates new partner and
admin keys; set `GLM_KEYS=partner:<key>,admin:<key>` (and
`GLM_SUPERADMIN=<key>` if you want to pin that too) before `npm run hub` to keep
them. Alternatively set `GLM_STATE_FILE=<path>`: the superadmin **account** then
survives restarts (the file keeps a hash, so still keep the printed key).

---

## 1. Sign in

1. Open <http://127.0.0.1:5082/> — signed out, it redirects to the sign-in page.
2. Paste one of the printed keys (e.g. the **partner** key) into the Key field
   and press Enter. The key names its own role; the hub resolves it and you land
   on the dashboard.

**No key?** The "Continue without one" link gives you the open `user` session —
you can chat and contribute credentials, but you cannot donate captcha values
or see any admin panel.

The session lives in a cookie. To use two roles at once, open a second browser
profile or private window: one cookie, one role.

---

## 2. Find your way around

The dashboard has 8 tabs; the nav bar above them also carries **chat** (the
stand-alone chat page), **minter** (`index.html`, the browser tab that mints
captcha values), and **switch role**. Admins additionally get **reference
repos**.

| Tab | What it is for |
|---|---|
| **Overview** | Start here: a "what to do next" walkthrough for your role, then a map of the tabs |
| **Accounts** | **Contribute credentials** — the tab this guide is mostly about |
| **Models** | Talk to a model through the hub (`/v1/chat/completions`) |
| **Stats** | Your address as the hub sees it; the pool right now |
| **Debug** | Raw numbers: pool, sockets, jobs, egress, upstream |
| **Prompts** | Saved prompt templates |
| **Retry rules** | The rules donations and upstream contributions follow |
| **Settings** | Admin only: the operator panel — status, pool, features, people, everyone's contributed tokens, and the admin refresh-cookie form |

---

## 3. The Accounts tab — three cards, three different things

This is the part that confuses everyone: the word **token** means two unrelated
things on this tab. The tab opens with this table; read it once:

| Card | What it takes | What the hub does with it |
|---|---|---|
| **Donate a captcha value** | A **captcha donation** — the single-use Aliyun answer the minter produces (device-token kind or signed-in-session kind). **Not** a z.ai credential. | Fingerprints it and records it. An admin can verify it against Aliyun. **Never spent on chat.** |
| **Lend an upstream bearer token** | A **chat.z.ai or chatglm.cn bearer token** — the value that goes in an `Authorization: Bearer …` header. | Probes it once against the upstream. If accepted, the hub keeps it in memory and spends it on anyone's chat call. |
| **Lend an email+password account** | The **email and password** of a chat.z.ai or chatglm.cn account — a throwaway address works. | Logs in once through the operator-declared exchange to prove it, then re-logs in by itself when the upstream refuses the session. |

Everyone signed in may use the two **upstream** cards. The captcha donation card
needs a **partner** or admin session. The refresh cookie is set from the
**Settings** tab by an admin or superadmin — see
[HOW-TO-CONTRIBUTE.md](HOW-TO-CONTRIBUTE.md) for the per-role version of this
whole page, in plain English and technically.

---

## 4. How to lend an upstream bearer token

You bring a chat.z.ai (or chatglm.cn) session token obtained **in your own
browser** — the hub never logs in for you on this path.

1. Sign in at <https://chat.z.ai> in a normal tab.
2. Open DevTools → **Application** → **Local Storage** → `https://chat.z.ai`,
   and copy the token value (a long JWT-looking string).
3. On the **Accounts** tab, in **"Lend an upstream bearer token"**:
   pick the source (`z.ai` or `cn`), paste the token, press **Contribute**.
4. Read the reply. A success answers with an `id`, a `health` and a `checks`
   list, e.g. `shape: 312 characters, no whitespace or control characters`,
   `claims: JWT decoded, exp …`, `probe: the upstream accepted the token (HTTP 200)`.
   If the upstream refused the token, the hub answers **400** with the probe
   reason and **stores nothing**.
5. The token appears in your table below with its health:
   - **ok** — the upstream accepted it: the 5-second probe at contribution time
     answered 2xx, **or** a real chat call went through it successfully;
   - **unverified** — not yet proven: the probe got no clear answer (no upstream
     configured on this hub, a timeout, a 5xx). It is *not* a claim that the
     token works, and the pool still spends it as a fallback — so a working
     token becomes **ok** on the first call that answers through it;
   - **dead** — a 10-minute hold after the upstream refused it (401, 403 or 429)
     on a call or probe; the row returns to `unverified` when the hold expires.

The token is held in **memory only** and is never returned to any page.

---

## 5. How to lend an email+password account

Use this when you have an account you are willing to let the hub hold — for
example a throwaway address. It is the only kind the hub can **renew by
itself**.

1. On the **Accounts** tab, in **"Lend an email+password account"**: pick the
   source (`z.ai` or `cn`), type the email, type the password, press
   **Contribute**, then solve the visible captcha widget that appears. The
   credentials are sent only after it verifies, with the solved param attached
   (the login spends that, not a minted pool entry). The widget answers once
   per page load; to contribute another account, reload the page.
2. The hub **really logs in** with those credentials through the login exchange
   the operator declared for that source. Answers:
   - **400** — the declared login answered, but not with a token for these
     credentials; nothing stored. The message carries the upstream's own
     reason when it gave one (chat.z.ai answers `detail: "The captcha
     verification failed."` for an unsolicited captcha). **A non-HTML 404/405
     from that URL is different**: the declared URL is not a login endpoint at
     all (an operator setting, `GLM_*_LOGIN_URL`), the credentials were never
     judged, and nothing was stored. An **HTML** 405 is a WAF/edge block page,
     not a missing endpoint, and is reported as such;
   - **501** — this hub has no login exchange declared for that source
     (`GLM_ZAI_LOGIN_URL` / `GLM_CN_LOGIN_URL` unset). Nothing you typed caused
     it and nothing was stored: the hub guesses no login URL. Only an operator
     can fix it, by setting the variable and restarting;
   - **409** — these exact credentials are already contributed (one row each).
3. A success returns an `id` and `health: ok`. Your table shows the account by
   id — the email is shown nowhere, and the password is held in memory only.
4. When the upstream later refuses the session, the hub renews it through the
declared refresh URL first (**Refreshes** climbs, no password re-sent) and
falls back to a declared login (**Re-logins**) when the refresh refuses. That
is the point of this kind.

What you cannot bring is a login *contract*: the login URL always comes from the
operator's environment, so a URL pasted in the request body is ignored.

---

## 6. How to make a chat call

### From the browser

1. Click **chat** in the nav bar (or use the **Models** tab).
2. Pick a model — e.g. `z.ai/glm-5.3` or `cn/glm-5.3` (suffixes `-think`,
   `-search`, `-deepresearch`).
3. Send a message; the next turn continues the same conversation.

If no upstream is configured (`GLM_UPSTREAM` unset), the page answers **501
with the reason** — by design, not a bug.

### From a script or another app (OpenAI-shaped)

Chat is authenticated by default (`GLM_CHAT_AUTH=required`): pass a hub key as
a bearer token, or reuse a signed-in browser's cookie. With `GLM_CHAT_AUTH=open`
no auth is needed.

```powershell
curl.exe http://127.0.0.1:5082/v1/chat/completions `
  -H "content-type: application/json" `
  -H "authorization: Bearer glm-partner-…your hub key…" `
  -d '{"model":"z.ai/glm-5.3","messages":[{"role":"user","content":"hello"}]}'
```

The reply headers say whose credential answered — `x-glm-key: pool |
pool-unverified | account | env | none` — and whether a SOCKS5 route carried it
(`x-glm-egress`). The hub's credential order is: **contributed pool tokens →
the operator's own account → contributed accounts → `GLM_UPSTREAM_KEY`**,
capped at **two attempts per call** (a 200 carrying an upstream error frame is retried once on `glm-5.3-flash` with a fresh pool entry, inside the same cap, and labelled `x-glm-model-fallback`; not when the pool is empty, the param was caller-supplied, or the error code names a captcha refusal). A refusal on an account kind tries that
source's declared refresh first (when a token is held, no password re-sent) and then its declared login inline, then retries with the fresh token. The login presents the call's own spent pool entry as `captcha_verify_param`.

---

## 7. How to check your contribution

- On the **Accounts** tab, your token table and account table show **health**,
  **uses** (or **re-logins**) and a **Revoke** button per row.
- `GET /status/self` (as your signed-in self) lists `myKeys` and `myAccounts`.
- Admins see everyone's contributed **tokens** in the **Settings** tab ("Shared
  upstream bearer tokens"); contributed **accounts** have no card — their
  metadata rows are in the raw `GET /status` JSON under `contributedAccounts`.

Revoking a row drops it from the hub's memory at once. A restart clears every
contributed credential — they are memory-only by design.

---

## 8. How to prove a credential end to end (operator)

1. Sign in as **admin** and open **Settings**. It reads `GET /status`:
   - `upstreamKeys` — every contributed token: `health`, `uses`, `lastUsed`;
   - `upstreamAccounts` — the operator's own account per source: `configured`,
     `hasToken`, `relogins`, `refreshes`, `coolingUntil`;
   - `contributedAccounts` (raw JSON, no card) — the visitor-contributed
     accounts: `id`, `source`, `addedBy`, `health`, `hasToken`, `relogins`, `refreshes`.
2. One real call, end to end:

   ```powershell
   $env:GLM_UPSTREAM='https://chat.z.ai'
   $env:GLM_UPSTREAM_KEY='<the bearer value>'
   node doctor.mjs live
   ```

   `PROVEN: a real completion came back` means the upstream answered; anything
   else prints the exact refusal. Note that `live` starts its own throwaway hub
   with no state file and `GLM_CHAT_AUTH=open`, so it proves the **`GLM_UPSTREAM_KEY`
   path only** — an in-memory contributed token is not in that hub. To prove a
   contributed token, send a real call to your running hub and read
   `x-glm-key: pool` on the reply.

---

## 9. If something looks wrong

| Symptom | What it means |
|---|---|
| `501` with a reason on a chat call | No upstream configured (`GLM_UPSTREAM` unset). Design, not a bug. |
| `401` on a script call | Chat auth is on: pass `Authorization: Bearer <hub key>` or sign in. |
| A contributed token goes `dead` | The upstream refused it (401, 403 or 429); held 10 minutes, then it reads `unverified` and is spent again. |
| A token sits at `unverified` | The contribute-time probe got no clear answer (no upstream on this hub, a timeout, a 5xx). Send one chat call — when the upstream answers 2xx through it, the row becomes `ok`. |
| `403` on the donation card | Donating captcha values is for the partner or admin role. |
| `401` on a contribute form | No session — sign in first; every role may contribute upstream credentials. |
| `501` on account contribute | No login exchange declared for that source (`GLM_*_LOGIN_URL`). |
| `400` on account contribute, mentioning a non-HTML `404`/`405` | The declared login URL is not a login endpoint — the operator's `GLM_*_LOGIN_URL`, not your credentials. Nothing was stored. |
| `400` on account contribute, saying "HTML page (a WAF/edge block" | The upstream edge refused the login request with an HTML block page; the login URL was not blamed and nothing was stored. |
| `400` on account contribute | The declared login did not answer those credentials with a token — the message quotes the upstream's own reason; nothing was stored. |
| `409` on contribute | The same credential is already contributed; revoke the row first to replace it. |
| `403` on the refresh-cookie form | Only an admin or superadmin may set the refresh cookie; every other role gets the form disabled and the route answers 403. |
| `EADDRINUSE` when starting | Another hub is on the port. Stop it first. |

Run the whole suite to be sure nothing is broken:

```powershell
npm run check
```

---

## Where to go next

| You want | Read |
|---|---|
| Every route, setting and model id | [README_REFERENCE.md](../reference/README_REFERENCE.md) |
| What is proven and how to close each gap | [HANDOFF.md](../archive/HANDOFF.md) |
| Newcomer orientation | [START-HERE.md](../start/START-HERE.md) |
| Prove a fresh hub-minted captcha param on a live hub | [PROVE-FRESH-CAPTCHA.md](PROVE-FRESH-CAPTCHA.md) |
| Running it for real, what to watch for | [INSTRUCTION.md](INSTRUCTION.md) |
| Hosting frontend and backend | [DEPLOYMENT.md](DEPLOYMENT.md) |
| Credentials and free tiers | [DEPLOYMENT_QUICKSTART.md](DEPLOYMENT_QUICKSTART.md) |
