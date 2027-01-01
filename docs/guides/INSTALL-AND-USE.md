# Install and use

A single walkthrough for both services in this repo: the **hub**
(`server/hub.mjs`, the dashboard, captcha minter and chat relay) and
**`zai-bridge`** (the standalone OpenAI / Anthropic / Responses bridge in
`zai-bridge/`). They are separate processes; run whichever one you need — or
both, on different ports.

New to the project? [START-HERE.md](../start/START-HERE.md) explains what it is.
This page is only "get it installed and make a call".

---

## 1. What you need

| Thing | Why |
| --- | --- |
| **Node.js 22+** | The checks use built-in `WebSocket`, `fetch` and `node:sqlite`. The hub itself starts on Node 18+, `npm run hub:env` needs 20.6+ for `--env-file`. |
| **A browser** | The hub's captcha minter is a browser tab holding a WebSocket. The bridge's optional token collector also drives a browser. |
| **Nothing to install** | No `npm install`, no runtime dependencies, no bundler. `node_modules/` is not needed; do not add packages. |
| **A `chat.z.ai` account or API key** | Only for a *real* reply. Every local feature runs without one (unconfigured chat answers `501` with the reason). A z.ai developer key is free at <https://z.ai/manage-apikey/apikey-list> (`https://z.ai/manage/apikey` is 404) and talks to `https://api.z.ai/api/paas/v4`, where the Flash models need no card (through this hub that base needs `GLM_ZAI_PATH=/chat/completions` and is unproven live); the default `https://chat.z.ai` origin takes a chat.z.ai web session bearer. |

Get the code and run the checks once to prove the checkout is sound:

```powershell
cd app
npm run check        # 647 behavioural assertions + 151 zai-bridge tests, exit 0
```

That suite starts its own throwaway hubs on ports 5199–5212 and kills them; it
needs no credentials and no network.

---

## 2. Use the hub

### 2.1 Start it

```powershell
npm run hub          # http://127.0.0.1:5082 — .env is ignored
npm run hub:env      # same, reading .env (copy .env.example to .env first)
```

The terminal prints the keys it generated **for this run**. Copy them now; a
restart without `GLM_KEYS` generates new ones:

```
  superadmin key (printed once): glm-superadmin-…
  partner key (generated this run): glm-partner-…
  admin key (generated this run): glm-admin-…
  set GLM_KEYS=partner:<key>,admin:<key> to keep a key across restarts
```

To keep keys and people across restarts, set before starting (see
[.env.example](../../.env.example) for the full list):

```powershell
$env:GLM_KEYS='partner:<secret>,admin:<secret>'
$env:SESSION_SECRET='<random 64 hex chars>'
$env:GLM_STATE_FILE='C:\private\glm-state.json'   # outside the repo
```

`GLM_STATE_FILE` keeps the people directory, the seeded superadmin and the
unexpired captcha pool. Sessions, jobs, donations and chat conversations are
memory-only and never survive a restart. Run **one** hub per state file.

### 2.2 Sign in and find your way around

1. Open <http://127.0.0.1:5082/>. Signed out it redirects to the sign-in page;
   paste a printed key — the key names its own role.
2. You land on `dashboard.html` with 8 tabs: Overview, Accounts, Models, Stats,
   Debug, Prompts, Retry rules, Settings (admin only). The nav bar also has
   **chat** (`chat.html`), **minter** (`index.html`) and **switch role**.
3. `index.html` (minter) connects to `/minter/ws`, shows **LIVE**, and starts
   receiving mint jobs: this is what fills the captcha pool. A static `dist/`
   copy or any page without a hub is a **demo** — never count it as a mint.
4. One cookie holds one role. Use a private window or second profile for admin.

### 2.3 Make a real reply happen

Without an upstream the hub refuses honestly (`501` with the reason). To chat,
give it an upstream origin and at least one credential:

```powershell
$env:GLM_UPSTREAM='https://chat.z.ai'
$env:GLM_UPSTREAM_KEY='<chat.z.ai bearer token>'   # or contribute one in the browser
node server/hub.mjs
```

A token can instead be contributed at runtime: **Accounts** tab → *Lend an
upstream bearer token* (any signed-in role; the hub probes it once and never
writes it to disk). *Lend an email+password account* needs the operator's
`GLM_ZAI_LOGIN_URL` / `GLM_CN_LOGIN_URL` declared first (and `GLM_ZAI_REFRESH_URL` / `GLM_CN_REFRESH_URL` to renew a held token before a login). The credential order
per call is: contributed pool token → operator account → contributed accounts
→ `GLM_UPSTREAM_KEY`, capped at two attempts. A 200 that carries an upstream error frame is retried once on `glm-5.3-flash` (fresh pool entry, labelled `x-glm-model-fallback`) inside that same two-call cap — unless the pool is empty, the param was caller-supplied, or the error is a captcha refusal (`FRONTEND_CAPTCHA_REQUIRED`).

### 2.4 Call it from a script

```powershell
curl.exe http://127.0.0.1:5082/v1/chat/completions `
  -H "content-type: application/json" `
  -H "authorization: Bearer glm-partner-…your hub key…" `
  -d '{"model":"z.ai/glm-5.3","messages":[{"role":"user","content":"hello"}]}'
```

- `GLM_CHAT_AUTH` defaults to `required`: pass a hub key as a bearer token, or
  reuse a signed-in browser cookie. `GLM_CHAT_AUTH=open` disables that check
  (never on the open internet).
- `GET /v1/models` lists the declared catalog (24 ids, the three bases in
  `model-id.txt`) and needs no auth.
- Reply headers tell you what happened: `x-glm-key` (which credential answered),
  `x-glm-egress` (route), `x-glm-chat` (conversation id), `x-glm-model-known`.
- Continue a conversation: send the previous `x-glm-chat` value back as
  `chat_id`. Only the same caller can continue it (others get `404`).

### 2.5 Check what is proven

```powershell
node doctor.mjs                    # open gaps in HANDOFF.md and what closes each
node doctor.mjs live               # one real call; prints PROVEN or the refusal
node doctor.mjs live cn/glm-5.3   # same against chatglm.cn
```

`live` starts its own throwaway hub with no state file and `GLM_CHAT_AUTH=open`,
so it proves the `GLM_UPSTREAM_KEY` path only — not tokens contributed into
your running hub.

### 2.6 Connect a router (9Router)

To put the hub behind [9Router](https://github.com/decolua/9router) on the same
machine, run the hub pinned (`GLM_KEYS`, `GLM_UPSTREAM`, `GLM_UPSTREAM_KEY`),
then in 9Router's dashboard add an **OpenAI Compatible** provider with Base URL
`http://127.0.0.1:5082/v1`, API Type `Chat Completions`, prefix `glm2api`, and a
connection whose API Key is a **hub key**. Models become
`glm2api/z.ai/glm-5.3`; free Flash ids are added by hand. Step by step, with
the caveats: [CONNECT-9ROUTER.md](CONNECT-9ROUTER.md).

Every variable in `.env.example` (hub and `zai-bridge`) is explained in
[ENVIRONMENT.md](../reference/ENVIRONMENT.md), with a free-vs-paid table at the
end — the short version: the hub and the free z.ai Flash models cost nothing;
Aliyun Captcha 2.0 verdicts and a Hugging Face Docker Space do.

---

## 3. Use zai-bridge

`zai-bridge/` is a standalone zero-dependency Z.AI API bridge. The hub does
**not** load it; it talks to `chat.z.ai` directly with a minted captcha param
and its own device-token pool.

### 3.1 Configure

```powershell
cd zai-bridge
Copy-Item .env.example .env        # then edit .env
```

The two required values are your **own** Aliyun Captcha account (RAM user with
`AliyunYundunAFSFullAccess`; see
[DEPLOYMENT_QUICKSTART.md](DEPLOYMENT_QUICKSTART.md), gap 2):

```ini
CAPTCHA_ACCESS_KEY=…
CAPTCHA_SECRET_KEY=…
```

Everything else has a default: `HOST=0.0.0.0`, `PORT=8080`, `AUTH_TOKEN=zai-local`
(the API key clients send as `Authorization: Bearer zai-local`; set it, or set it to
empty/`none`/`false` or `AUTH_ENABLED=false` to disable auth), `ZAI_TOKEN`
(optional), `DB_PATH=tokens.sqlite` (the device-token pool), `ZAI_BASE_URL`
(upstream origin, default `https://chat.z.ai`).

The bridge mints captcha params from the **device-token pool** in
`tokens.sqlite`. It is not pre-filled; either:

- run the optional browser collector — it needs `playwright-extra` and
  `puppeteer-extra-plugin-stealth` installed in `zai-bridge/` (the only
  dependency, and only for this),
  `node collector.js --count 150`, or
- pre-fill `tokens.sqlite` another way (table `tokens(token TEXT UNIQUE)`).

`ZAI_TOKEN` is a logged-in `chat.z.ai` bearer token. Without it the bridge
opens a **guest** session, and guests only get `glm-5.3-flash` upstream; image
uploads (`/api/v1/files/`) need a logged-in token.

### 3.2 Start it

```powershell
node --env-file=.env server.js        # or: npm start, if you export the vars yourself
```

It listens on `http://0.0.0.0:8080` and prints the endpoints. `GET /` is a
dashboard, `GET /healthz` is `{ ok: true, healthy, tokenCount }`, `GET /status`
shows session state. Auth-gated routes: `/v1/models`, `/v1/chat/completions`,
`/v1/messages`, `/v1/responses`, `/admin/*`, `/stop`.

An empty token pool is refused honestly: a chat call answers
`captcha verification failed - check tokens.sqlite`; no param is faked.

### 3.3 Call it

OpenAI shape:

```powershell
curl.exe http://127.0.0.1:8080/v1/chat/completions `
  -H "content-type: application/json" `
  -H "authorization: Bearer zai-local" `
  -d '{"model":"glm-5.3-flash","messages":[{"role":"user","content":"hello"}]}'
```

Anthropic Messages (Claude Code / Claude Desktop) — point the client at
`http://127.0.0.1:8080/v1/messages` with the same bearer token as the API key.
Set `CLAUDE_DESKTOP=true` to have `/v1/models` announce Anthropic ids
(`claude-opus-4-7` etc.); `CLAUDE_DESKTOP_PREFER_1M=true` appends `[1m]`,
`CLAUDE_DESKTOP_FORCE_GLM` pins one model, `ANTHROPIC_ZAI_MIN_MS` tunes the
inter-call gap (default 1500 ms).

Responses API (Codex CLI) — `POST /v1/responses`, stateless
(`previous_response_id` is refused with 400). Always requires auth.

Sessions: send `x-session-id` to keep separate conversations (default one
called `default`); `x-fresh-session: true` starts a new one. Tool calling works
on `/v1/chat/completions` when you pass `tools` and on `/v1/messages`.

### 3.4 Test it

```powershell
node --test           # 151 tests, no network, no credentials
```

---

## 4. Model ids

### zai-bridge — prefix, stackable feature words, effort words

Grammar: `<base>` with optional `z.ai/` prefix and any number of trailing
words, peeled **from the right** in a loop, in any order:

| Word | Effect on the request to `chat.z.ai` |
| --- | --- |
| `-think` | `features.enable_thinking: true` |
| `-search` | `features.auto_web_search: true` (with `web_search` pinned false), `mcp_servers: ["advanced-search"]` |
| `-deepresearch` | `features.flags: ["deep_research"]`, and turns search on with it |
| `-low` / `-high` / `-max` | `features.reasoning_effort` set to that value and thinking forced on |

Examples: `glm-5.3-flash-think`, `glm-5.3-flash-deepresearch-search-think`,
`z.ai/glm-5.3-think-max`, `glm-5.3-flash-max-search`.

- Base ids and aliases: `glm-5.4`, `glm-5.3`, `glm-5.3-flash`, `glm-5.2`;
  `glm-5.3-flashx` → `glm-5.3-flash`, `glm-4.7` / `glm-5-turbo` / `glm-5v-turbo`
  → `x-preview-l`, `glm-5.1` / `glm-5` → `glm-5.3`. Empty defaults to
  `glm-5.3-flash`.
- Effort words are peeled **only** when what remains is a model the bridge
  knows; `glm-5.3-max-air` and `glm-9-max` stay literal base names.
- `cn/` is not stripped: this bridge only speaks `chat.z.ai`, so a `cn/…` id
  fails upstream instead of silently routing to the wrong site.
- `deepThink: true` in the request body is the same as `-max` effort.
- **Declared, not promised:** the flags above are the shape the site's own
  client sends (read from its bundle on 2026-12-20). Upstream still gates
  search / deep research per account plan; the free tier's
  `/api/config.mcp_servers` lacks `advanced-search`. A `200` means the request
  was accepted, not that the feature visibly fired.

### hub — catalog, declared-only flags

`<source>/<base>[-suffix]`, e.g. `z.ai/glm-5.3`, `cn/glm-5.3-think`.

- Sources: `z.ai/` → `chat.z.ai`, `cn/` → `chatglm.cn`.
- Catalog suffixes: `-think`, `-search`, `-deepresearch`. `GET /v1/models`
  lists 24 ids (bases `glm-5.4`, `glm-5.3-flash`, `glm-5.3` from the live
  `model-id.txt` capture), each labelled `declared_only: true` (same caveat as
  above).
  The hub sends the same shapes: `-search` → `mcp_servers: ["advanced-search"]`,
  `-deepresearch` → `features.flags: ["deep_research"]` plus search,
  `-think` → `enable_thinking`.
- The catalog is a list, not an allow-list: the hub also peels stacked feature
  words from the right and forwards any remaining base that starts with `glm`
  (e.g. `z.ai/glm-5.3-max-think` → base `glm-5.3-max`, thinking on), labelled
  `x-glm-model-known: false`. Pin other names with `GLM_MODEL_EXTRA`.
- Effort words (`-low`, `-high`, `-max`) are **zai-bridge only** on the hub: a
  hub id like `z.ai/glm-5.3-think-max` does not set reasoning effort; `-max`
  stays part of the base name. The per-request `reasoning_effort` field does
  reach `features.reasoning_effort` (with `none`/`minimal` turning thinking
  off).
- Forwarded request fields: `temperature`, `top_p`, `max_tokens`,
  `presence_penalty`, `frequency_penalty` and `stop` ride `params` (a `stop`
  string is sent as a one-element array, the shape chat.z.ai's client builds);
  `reasoning_effort` rides `features`. Live 2027-01-01: chat.z.ai accepts
  `params.stop` and still returns the full answer - a stop is forwarded, never
  re-applied by the hub. `top_k`, `seed`, `logit_bias`, `n`, `logprobs` and
  `response_format` are not part of the site's body and are not forwarded.

---

## 5. If something looks wrong

| Symptom | What it means |
| --- | --- |
| `501` with a reason on a hub chat call | `GLM_UPSTREAM` is unset. Design, not a bug. |
| `401` on a hub script call | `GLM_CHAT_AUTH=required`: pass `Authorization: Bearer <hub key>` or sign in. |
| `401` on a bridge call | Set the client's API key to `AUTH_TOKEN` (default `zai-local`). |
| `EADDRINUSE` | Another process is on the port (5082 hub / 8080 bridge). Stop it. |
| Hub restarted, keys stopped working | No `GLM_KEYS`: new keys are generated each start. |
| Hub restarted, everyone signed out | No `SESSION_SECRET`: a new cookie key is made each start. |
| Bridge says `captcha verification failed - check tokens.sqlite` | Device-token pool empty, or `CAPTCHA_ACCESS_KEY`/`CAPTCHA_SECRET_KEY` unset. |
| Bridge logs that the token collector needs browser packages | Install `playwright-extra` + `puppeteer-extra-plugin-stealth` in `zai-bridge/` or pre-fill `tokens.sqlite`. |
| `-search` / `-deepresearch` returned 200 but nothing visibly changed | Account plan gate upstream — see "Declared, not promised" above. |
| `cn/…` id on the bridge fails | Expected: the bridge only speaks `chat.z.ai`. Use the hub for `cn/`. |

More: [STEP-BY-STEP.md](STEP-BY-STEP.md) (hub walkthrough),
[INSTRUCTION.md](INSTRUCTION.md) (operator notes),
[CONNECT-9ROUTER.md](CONNECT-9ROUTER.md) (hub behind 9Router),
[DEPLOYMENT.md](DEPLOYMENT.md) (hosting), [DEPLOYMENT_HUGGINGFACE.md](DEPLOYMENT_HUGGINGFACE.md)
(Hugging Face Spaces), [DEPLOYMENT_QUICKSTART.md](DEPLOYMENT_QUICKSTART.md)
(credentials and free tiers), [ENVIRONMENT.md](../reference/ENVIRONMENT.md)
(every variable, and what is free), [README_REFERENCE.md](../reference/README_REFERENCE.md)
(every route and setting), [zai-bridge/README.md](../../zai-bridge/README.md).
