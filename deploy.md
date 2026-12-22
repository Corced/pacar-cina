# Deploy — glm2api control plane

Active build target: Node.js at `app/`.
Documented alternative target: Python 3.12 + FastAPI + uvicorn, per the handoff §4.

---

## 1. Environment definitions

### 1.1 Active build

Name: active build
Purpose: the existing Node.js project at `app/`, extended with the handoff module intent.
Access: one always-on process, one replica, one volume when `GLM_STATE_FILE` or `GLM_STATE_DB` is used.
Configuration differences from the Python target: uses `server/hub.mjs`, `public/`, `GLM_STATE_FILE` (or `GLM_STATE_DB`, a local SQLite file) for people and unexpired minted params, and the existing captured defaults. A `DATABASE_URL` server database is not part of this build; the local SQLite sink needs Node 22.5+.

### 1.2 Python target

Name: Python target
Purpose: the documented alternative build from the handoff §4.
Access: one FastAPI process on port 7860, typically in a container.
Configuration differences from the active build: uses Python 3.12 + FastAPI + uvicorn, a Python file tree, and `DATABASE_URL` primary with a `/data` SQLite fallback as specified in the handoff §6. This target is recorded as the documented alternative, not the active build.

---

## 2. Pre-deployment checklist

### 2.1 Active build

1. Read `docs/guides/INSTRUCTION.md`.
2. Read `docs/reference/README_REFERENCE.md` for every route, setting, and model id.
3. Read `docs/guides/DEPLOYMENT.md` for the host-by-host shape.
4. Read `docs/guides/DEPLOYMENT_HUGGINGFACE.md` if deploying to Hugging Face Spaces (a paid plan is needed to create a Docker Space).
5. Read `docs/reference/ENVIRONMENT.md` for every variable's meaning, default and cost.
6. Get a real upstream origin and key for chat if you want chat forwarding to work.
7. Get a real Aliyun scene and prefix (and a RAM AccessKey pair for real verdicts) if you want real mints.
8. Pin `GLM_KEYS`, `SESSION_SECRET`, and `GLM_STATE_FILE` for any deployment that should survive restarts.
9. Put TLS in front if anyone signs in from another machine.
10. Run `npm run check` from the active build.
11. Run `node check-serve.mjs <url>` from a local checkout if the site is live.

### 2.2 Python target

1. Confirm the Python target is the actual build before deploying it.
2. Confirm the Python target against its written tree and persistence story: `design.md` §4.2 names the file tree and states `DATABASE_URL` primary with a `/data` SQLite fallback for that target only.
3. Set `UPSTREAM_BASE_URL` to an authorized endpoint, not the upstream's consumer web product.
4. Set the admin password, session secret, and upstream credential as secrets, not placeholders in the runtime environment.
5. Confirm the Space or host listens on port 7860 and binds `0.0.0.0`.

---

## 3. Deployment steps

### 3.1 Active build — Hugging Face Space

Full walkthrough, troubleshooting and the reasons behind each step:
`docs/guides/DEPLOYMENT_HUGGINGFACE.md`. Short form:

1. Confirm the account can create a **Docker** Space: Hugging Face requires a paid plan (PRO for personal accounts, Team or Enterprise for organizations). Static Spaces are free but cannot run this hub. CPU Basic hardware is enough.
2. Create a Space on Hugging Face with the Docker SDK. Its README keeps a YAML header (`sdk: docker`, `app_port: 7860`, or `app_port: 5082` if you keep that port); pushing `app/` overwrites the README, so restore that header in the Space repository.
3. Set visibility deliberately. Put every credential in **Secrets** (private, not copied on duplication); Variables are public and copied. The app is reachable at `https://<owner>-<space>.hf.space` (lowercase, hyphens) — not the `huggingface.co/spaces/...` page.
4. Optional persistence: attach a **Storage Bucket** as a volume in the Space settings (the container filesystem is ephemeral; the repo `Dockerfile` declares `VOLUME /data`) and point `GLM_STATE_FILE` inside the mount, e.g. `/data/state.json`. Without a bucket leave `GLM_STATE_FILE` unset.
5. Variables: `PORT=7860` (must equal `app_port`), `HOST=0.0.0.0`, `NODE_ENV=production`, `GLM_PUBLIC_URL=https://<owner>-<space>.hf.space`, `GLM_TRUST_PROXY=1` (the Space router is a proxy). Secrets: `GLM_KEYS`, `SESSION_SECRET`. `GLM_CHAT_AUTH` stays `required`.
6. Set `GLM_UPSTREAM` and `GLM_UPSTREAM_KEY` (Secret) only if you have a real upstream credential — without the origin, chat answers `501`. For an email+password account (optional, `DECISION-09`), also set `GLM_ZAI_ACCOUNT_EMAIL`/`_PASSWORD` and declare the exchange: `GLM_ZAI_LOGIN_URL` (the URL the hub POSTs `{email, password}` to) and `GLM_ZAI_TOKEN_FIELD` (the response field). Visitors may contribute accounts of their own through the dashboard; those inherit your declared exchange.
7. Real mints need your own Aliyun Captcha 2.0 scene (`GLM_CAPTCHA_SCENE`, `GLM_CAPTCHA_PREFIX`, `GLM_CAPTCHA_REGION`) and, for `valid`/`invalid` verdicts, a RAM AccessKey pair in Secrets (`GLM_CAPTCHA_ACCESS_KEY`, `GLM_CAPTCHA_SECRET_KEY`). Leave `GLM_LOGIN_CAPTCHA` unset unless that pair works — enabling it without one locks every role out.
8. Push the `app/` content to the Space and watch the Build and Container logs.
9. Open the Space URL and verify `/` redirects to the login page and `/v1/models` answers.
10. Sign in and verify the pages load with a session; as admin, `/status` should show `deploy.source: GLM_PUBLIC_URL` and the captcha `signed` flag the runtime picked.

The same hub can be put behind 9Router on your own machine instead — no Space, no paid plan: `docs/guides/CONNECT-9ROUTER.md`.

### 3.2 Active build — generic host

1. Run one process with `HOST=0.0.0.0` when something in front proxies to it.
2. Set `GLM_KEYS` and `SESSION_SECRET` so keys and sessions survive restarts.
3. Set `GLM_STATE_FILE` on a persistent path.
4. Set `GLM_PUBLIC_URL` and `GLM_TRUST_PROXY=1` only behind a proxy you control.
5. Put TLS in front.
6. Set `GLM_UPSTREAM` and `GLM_UPSTREAM_KEY` only when you have a real upstream credential. For an email+password account, set `GLM_<SRC>_ACCOUNT_EMAIL`/`_PASSWORD` and declare `GLM_<SRC>_LOGIN_URL`/`_TOKEN_FIELD`; a source with no declared login URL refuses an account contribution with **501** rather than guessing a vendor path.
7. Verify with `npm run check` and `node check-serve.mjs <url>`.

### 3.3 Python target — when it exists

1. Build the Python image or artifact for the Python target.
2. Set `UPSTREAM_BASE_URL` to an authorized endpoint.
3. Set the admin password, session secret, and upstream credential as secrets.
4. Attach persistent storage if the Python target uses the `DATABASE_URL` or `/data` story specified for it.
5. Deploy to the host and verify the dashboard and `/v1/models` answer.
6. Verify one authenticated chat completion if an upstream credential is configured.

---

## 4. Rollback protocol

### 4.1 Trigger

Any of:
- the deployment fails to start or serve the dashboard
- `/v1/models` does not answer
- sign-in does not work
- the pool or session behavior regresses in a way `npm run check` would have caught locally

### 4.2 Active build rollback

1. Stop the current process or container.
2. Revert to the last known-good commit.
3. Restart with the last known-good environment.
4. Run `npm run check` locally before redeploying.

### 4.3 Python target rollback

1. Stop the Python process or container.
2. Revert to the last known-good Python artifact or image.
3. Restart with the last known-good environment.
4. Confirm the dashboard and `/v1/models` answer before exposing traffic.

---

## 5. Health check

### 5.1 Active build

- `GET /v1/models` must answer with the catalog; this route is open.
- `GET /` must redirect to the login page when signed out.
- A signed-in session must reach `/dashboard.html` — every role's home — and the
  tab scripts must fill their panels without a claim the hub did not make.
- The mint socket must open only with a session unless `GLM_WS_AUTH=open`.
- With an upstream configured, a chat call must forward and spend a pool entry; without one, it must answer 501 honestly.
- The dashboard panels must not claim a mint or a verified upstream answer when none has happened.

### 5.2 Python target

- `/v1/models` must answer with the catalog.
- The dashboard must render the 8-tab structure.
- An authenticated chat call must forward to the configured upstream when one is authorized.
- The upstream boundary must be visible in the deploy and design docs, not implied by a placeholder.

---

## 6. Target confusion rule

Do not mix the two targets in one runbook. The active build uses the existing Node.js shape. The Python target uses the handoff's FastAPI shape. If a step does not say which target it belongs to, it is ambiguous and must be clarified before it is executed.
