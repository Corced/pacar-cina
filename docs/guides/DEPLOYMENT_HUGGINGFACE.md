# Deploy to Hugging Face Spaces

The hub runs unchanged in a [Hugging Face Docker Space](https://huggingface.co/docs/hub/spaces-sdks-docker):
the repo's `Dockerfile` builds `node:22-alpine` and starts `node server/hub.mjs`.
Nothing in the code is Hugging Face-specific — this page only covers what the
platform adds.

Facts below were checked on 2026-12-22 against
[Spaces Overview](https://huggingface.co/docs/hub/spaces-overview),
[Docker Spaces](https://huggingface.co/docs/hub/spaces-sdks-docker) and
[Disk usage](https://huggingface.co/docs/hub/spaces-storage). Plans and limits
change; the linked docs win.

## Read this first: what it costs

- **Docker Spaces need a paid plan.** Hugging Face's docs: "Static Spaces are
  free for everyone. Gradio and Docker Spaces run on compute and require a paid
  plan to create: PRO for personal accounts, Team or Enterprise for
  organizations." Static Spaces are free but cannot run this hub (no Node
  process, no WebSocket, no `GLM_STATE_FILE`).
- CPU Basic hardware is listed at no hourly cost, but the plan is what gates
  creating the Space at all.
- On free/bash-tier hardware a Space **sleeps after a period of inactivity** and
  stops executing until something wakes it. A sleeping hub drops every minter
  socket, job and chat conversation (those are memory-only).
- The other parts of the stack are unchanged: see the free-vs-paid table in
  [`ENVIRONMENT.md`](../reference/ENVIRONMENT.md#9-free-and-not-free).

If you only want the hub on your own machine and your coding tool on the same
machine, you do **not** need Hugging Face at all — see
[`CONNECT-9ROUTER.md`](CONNECT-9ROUTER.md), or [`DEPLOYMENT.md`](DEPLOYMENT.md)
for a free always-on VM.

## What gets deployed

One hub process serving `public/`, `/minter/ws` and the OpenAI-shaped chat
surface on one port. The process keeps sessions, partner sockets, jobs, chat
conversations and contributed upstream tokens **in memory**. Only the people
directory, the seeded superadmin and unexpired minted captcha params persist,
and only if `GLM_STATE_FILE` (or `GLM_STATE_DB`) is set.

Consequences specific to Spaces:

- **The container filesystem is ephemeral.** It is lost on every restart or
  rebuild. To keep state, attach a [Storage Bucket](https://huggingface.co/docs/hub/storage-buckets)
  as a volume in the Space settings and point `GLM_STATE_FILE` at a path inside
  that mount, e.g. `/data/state.json`. Without a bucket, leave `GLM_STATE_FILE`
  unset: identity regenerates each start and the pool starts empty.
- **Sessions are always memory-only.** Pinning `SESSION_SECRET` keeps the cookie
  signature stable, but session rows live in the process. Every restart, sleep
  or rebuild signs everyone out. That is normal here, not a misconfiguration.
- **Outbound network is limited to ports 80, 443 and 8080** (HTTP/HTTPS). The
  Aliyun verify endpoint (443) and `chat.z.ai` / `chatglm.cn` (443) work. A Tor
  or SSH SOCKS5 route on `127.0.0.1:9050` does not — leave `GLM_EGRESS_ROUTES`
  unset on Spaces.
- **Contributed upstream tokens and accounts are memory-only by design** (the
  hub never writes a credential to disk), so a restart asks contributors again.

## Prerequisites

- A Hugging Face account on a plan that can create a Docker Space (PRO for
  personal accounts; Team/Enterprise for organizations).
- The repository content of `app/` pushed to the Space (see step 2).
- Optional but wanted for real mints: your own Aliyun Captcha 2.0 scene and a
  RAM AccessKey pair — [`DEPLOYMENT_QUICKSTART.md`](DEPLOYMENT_QUICKSTART.md)
  gap 2. Without them the hub still runs; every verification records
  `unverified` and a minted param ends in `captcha mint timeout`.
- Optional for chat: a credential for the origin you point `GLM_UPSTREAM` at - a z.ai developer key (`https://z.ai/manage-apikey/apikey-list`, used with `https://api.z.ai/api/paas/v4` plus `GLM_ZAI_PATH=/chat/completions`, unproven live, where the Flash models are free), a chat.z.ai web session bearer for the default `https://chat.z.ai`, or a bigmodel.cn key (`id.secret`, +86 phone). See `../research/2026-12-22-live-zai-probe-log.md`.

## Try it locally first

From `app/` (no `npm install`, zero runtime dependencies):

```bash
cp .env.example .env
# edit .env: GLM_UPSTREAM, GLM_UPSTREAM_KEY, GLM_KEYS, SESSION_SECRET
npm run hub:env
```

Open `http://127.0.0.1:5082/`, sign in with a key from `GLM_KEYS`, and confirm
`http://127.0.0.1:5082/v1/models` answers. Every variable in `.env.example` is
explained in [`ENVIRONMENT.md`](../reference/ENVIRONMENT.md).

## Deploy the Space

### 1. Create the Space

At <https://huggingface.co/new-space>:

- **Space name**: anything; it becomes part of the URL.
- **SDK**: **Docker**.
- **Visibility**: `public` (source and app open), `protected` (app open via
  `https://<owner>-<space>.hf.space`, source private — a paid-plan feature), or
  `private` (only you and collaborators can reach the app). A hub holding
  `GLM_UPSTREAM_KEY` or Aliyun keys should not be `public` with those values in
  variables — put every credential in **Secrets**, not Variables.
- **Hardware**: CPU Basic is enough (the hub is a small Node process).
- **Storage**: attach a Storage Bucket as a volume if you want `GLM_STATE_FILE`
  to persist. Note the mount path you choose (the repo's `Dockerfile` declares
  `VOLUME /data`, so `/data` is a natural choice, but any path you set works).

### 2. Push `app/` to the Space

A Space is a git repository whose **root** must contain the `Dockerfile`. This
repo's Dockerfile is in `app/`, so the Space repo root is the content of `app/`:

```bash
cd app
git remote add hf https://huggingface.co/spaces/YOUR_USERNAME/YOUR_SPACE_NAME
git push -f hf main
```

Two things the Space needs at its root that the local repo does not carry:

- **The Space README's YAML block.** Creating the Space with SDK *Docker*
  initializes the Space's `README.md` with a YAML header like:

  ```yaml
  ---
  title: glm2api
  emoji: 🤗
  colorFrom: purple
  colorTo: gray
  sdk: docker
  app_port: 7860
  ---
  ```

  Pushing `app/` overwrites that `README.md` with the repo's README (no YAML).
  Keep the YAML block at the top of the **Space's** README (commit it in the
  Space repository or via the web editor). `sdk: docker` is required; `app_port`
  defaults to `7860` and is where the Space router sends traffic. Do not change
  the local repo's `README.md` for this.
- **The listening port.** The Space router expects the app on `app_port`
  (`7860` by default). The hub reads `PORT` — so set `PORT=7860` in the Space
  settings (the Dockerfile's `EXPOSE 5082` is documentation only and does not
  change where the hub listens). If you prefer to keep `PORT=5082`, set
  `app_port: 5082` in the YAML block instead; the two must agree.

A push, or a change to Variables/Secrets, rebuilds and restarts the Space. Watch
the **Build** and **Container** logs.

### 3. Set Secrets and Variables

In the Space **Settings** tab. In Docker Spaces both Variables and Secrets
arrive as environment variables at runtime; Variables are public and copied when
someone duplicates the Space, Secrets are private and are not. Put every
credential in **Secrets**.

| Name | Kind | Value | Why |
|---|---|---|---|
| `PORT` | Variable | `7860` | Must match `app_port` in the README YAML. |
| `HOST` | Variable | `0.0.0.0` | `NODE_ENV=production` picks this too, but be explicit. |
| `NODE_ENV` | Variable | `production` | Binds `0.0.0.0` unless `HOST` says otherwise. |
| `GLM_PUBLIC_URL` | Variable | `https://<owner>-<space>.hf.space` | The Space's real address (lowercased owner and space name, hyphens). **Not** `https://huggingface.co/spaces/...` — that is the Hub page, not the app. Required: the router terminates TLS in front of the hub, and the hub cannot see that name itself unless told. |
| `GLM_TRUST_PROXY` | Variable | `1` | The Space router is a proxy in front of the hub; forwarded headers are how per-caller limits see the visitor's address. |
| `GLM_KEYS` | Secret | `partner:<secret>,admin:<secret>,superadmin:<secret>` | Role keys in `role:secret` form. Without them a fresh key per role is generated and printed once in the Container log, then lost on the next restart. |
| `SESSION_SECRET` | Secret | 64 hex chars | Stable cookie-signing key (`node -p "require('node:crypto').randomBytes(32).toString('hex')"`). Sessions still do not survive a restart. |
| `GLM_STATE_FILE` | Variable | `/data/state.json` (or `<your-volume-mount>/state.json`) | Only if a Storage Bucket is attached. Leave unset without one. |
| `GLM_UPSTREAM` | Variable | `https://chat.z.ai` or `https://chatglm.cn` | Without it `/v1/chat/completions` answers `501` with the reason. |
| `GLM_UPSTREAM_KEY` | Secret | your z.ai or bigmodel.cn key | Bearer sent upstream. Optional if every call uses contributed credentials. |
| `GLM_CAPTCHA_SCENE` | Variable | your scene id | Only if you created an Aliyun Captcha 2.0 scene. The default `didk33e0` is z.ai's own scene and real mints with it end in `captcha mint timeout`. |
| `GLM_CAPTCHA_PREFIX` | Variable | your prefix | Pairs with your scene. |
| `GLM_CAPTCHA_REGION` | Variable | `sgp` or `cn` | Must match the scene's region; also picks the signed verify endpoint. |
| `GLM_CAPTCHA_ACCESS_KEY` | Secret | RAM AccessKey id | The user carries `AliyunYundunAFSFullAccess`. Required for a real `valid`/`invalid` verdict. |
| `GLM_CAPTCHA_SECRET_KEY` | Secret | matching secret | Both or neither: half a pair turns signing off and leaves every source idle. |
| `GLM_CHAT_AUTH` | Variable | `required` (default) | Leave as `required` so `/v1/chat/completions` needs a hub key. `open` makes the Space an open relay — never. |

Do **not** set `GLM_LOGIN_CAPTCHA=1` unless the Aliyun keys above are set and
working: the sign-in gate then needs a real Aliyun verdict, and a deploy without
one locks out every role, including admin. Leave it unset for key-only sign-in.

Every other setting in `.env.example` is optional and has a working default.

### 4. Verify the deployment

- `https://<owner>-<space>.hf.space/v1/models` - open, returns the 24-id catalog.
- `https://<owner>-<space>.hf.space/` — signed out, redirects to `login.html`.
- Sign in with the partner key; the dashboard loads; open the minter; it shows
  LIVE and an egress IP.
- As admin, `/status` shows `deploy.source: GLM_PUBLIC_URL` and the captcha
  `signed: true` once the RAM keys are read. The Container log prints either
  `captcha verify: signed VerifyIntelligentCaptcha …` or a `WARNING`.
- `curl` a chat completion with `Authorization: Bearer <hub key>` and a
  `z.ai/…` model. A `501` means `GLM_UPSTREAM` is unset; a `401` means the key
  passed is not a hub key (or `GLM_CHAT_AUTH` is not what you think).

## Troubleshooting

| Symptom | Meaning |
|---|---|
| Space will not start: YAML / SDK error | The Space `README.md` lost its `sdk: docker` header when `app/` was pushed, or `app_port` and `PORT` disagree. |
| Build fails on `npm` | Nothing to install: the repo has zero runtime dependencies. Check the Dockerfile is `app/Dockerfile` at the Space root, and that the log is not failing on something else (e.g. a secret used at build time — this hub reads secrets only at runtime). |
| Container starts, the URL 404s or times out | The hub is listening on a different port than `app_port`. Set `PORT=7860` (or change `app_port`). `HOST` must be `0.0.0.0`. |
| `/config` reports `http://` or a wrong host, snippets point at the wrong place | `GLM_PUBLIC_URL` is wrong or unset. It must be `https://<owner>-<space>.hf.space` (lowercase), not the `huggingface.co/spaces/...` page. |
| Everyone is signed out after a while | The Space restarted or slept. Sessions are memory-only; this is expected. `GLM_STATE_FILE` on a bucket volume keeps people and the pool, not sessions. |
| People or keys reset after restart | No `GLM_STATE_FILE`, or it is outside the mounted bucket volume, or the volume is not mounted read-write. Role keys from `GLM_KEYS` should still be accepted — if they are not, the Secret is not reaching the container (check its name and that the Space was rebuilt after adding it). |
| Minted params never turn `valid` | No `GLM_CAPTCHA_ACCESS_KEY` / `GLM_CAPTCHA_SECRET_KEY`, or the region does not match the scene. `/status.captcha.signed` tells you which path is live. |
| Locked out of sign-in | `GLM_LOGIN_CAPTCHA=1` without working Aliyun keys. Remove it and restart. |
| Chat works locally, not on the Space | Check `GLM_UPSTREAM` is set, the upstream is reachable on 443 (anything else is blocked outbound), and `x-glm-key` on the reply names the credential that answered. |
| Egress routing does nothing | Expected: only ports 80, 443 and 8080 leave a Space; a SOCKS5 endpoint on 9050 is unreachable. Leave `GLM_EGRESS_ROUTES` unset. |

More on Spaces:
[Docker Spaces](https://huggingface.co/docs/hub/spaces-sdks-docker),
[Spaces Overview](https://huggingface.co/docs/hub/spaces-overview),
[Storage Buckets](https://huggingface.co/docs/hub/storage-buckets).
Every setting: [`ENVIRONMENT.md`](../reference/ENVIRONMENT.md).
