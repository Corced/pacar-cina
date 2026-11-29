# Deploy to Hugging Face Spaces

This guide deploys the hub to [Hugging Face Spaces](https://huggingface.co/spaces) with a persistent `state.json` file. Spaces is free, runs Node.js apps, and allows persistent storage via [Space Persistent Storage](https://huggingface.co/docs/hub/spaces-storage).

## What gets deployed

One hub process serving `public/` and `/minter/ws`. The process keeps sessions, partner sockets, jobs and chat history in memory, with optional persistent state via `GLM_STATE_FILE`. Spaces restarts weekly and cleans `/tmp`, so use the persistent storage mount for `state.json`.

## Prerequisites

- Hugging Face account at <https://huggingface.com>.
- Credentials for `GLM_UPSTREAM` (chat.z.ai token) and optional captcha (Aliyun scene and prefix). See [`DEPLOYMENT_QUICKSTART.md`](DEPLOYMENT_QUICKSTART.md) for where to get them.
- Repository fork or mirror on GitHub or GitLab (Spaces pulls from Git).

## Run locally first

Test the full hub on your machine to verify credentials work:

```sh
export PORT=5082
export NODE_ENV=production
export GLM_UPSTREAM=https://chat.z.ai
export GLM_UPSTREAM_KEY=your_key_here
export GLM_KEYS=admin:REPLACE_ADMIN_KEY
export SESSION_SECRET=REPLACE_SESSION_SECRET
npm run start
```

Verify at `http://localhost:5082/v1/models` and `http://localhost:5082/`.

## Deploy to Hugging Face Spaces

### 1. Create a new Space

Go to <https://huggingface.co/new-space>:

- **Space name**: choose your app name.
- **License**: MIT or your preference.
- **Space SDK**: select `Docker`.
- **Private/Public**: choose your visibility (private keeps access tokens in logs hidden from search).
- **Persistent storage**: toggle `Enable persistent storage` and allocate 10 GB (enough for state and logs).

Click **Create Space**.

### 2. Connect your repository

In the Space's **Settings** tab:

- Under **Persistent Storage**, note the mount path: `/data` (Spaces always mounts there).
- Clone or push your repository code to the Space. Spaces pulls from GitHub/GitLab via the **Repo** field, or you can push directly:

```sh
cd app
git remote add hf https://huggingface.co/spaces/YOUR_USERNAME/YOUR_SPACE_NAME
git push -f hf main
```

Replace `YOUR_USERNAME` and `YOUR_SPACE_NAME`.

### 3. Set environment variables

In the Space **Settings** tab, under **Repository secrets**, add each key:

| Variable | Value | Note |
|---|---|---|
| `PORT` | `7860` | Spaces always listens on 7860. |
| `HOST` | `0.0.0.0` | Required. |
| `NODE_ENV` | `production` | Performance. |
| `GLM_UPSTREAM` | `https://chat.z.ai` | Or your upstream. |
| `GLM_UPSTREAM_KEY` | `your_key_here` | Your chat.z.ai token. |
| `GLM_CAPTCHA_SCENE` | `your_scene_id` | From Aliyun (optional). |
| `GLM_CAPTCHA_PREFIX` | `your_prefix` | From Aliyun (optional). |
| `GLM_KEYS` | `admin:REPLACE_ME` | Operator panel password. |
| `SESSION_SECRET` | `REPLACE_ME` | Session cookie key. Generate a strong random string. |
| `GLM_STATE_FILE` | `/data/state.json` | Persists to the mounted storage. |
| `GLM_PUBLIC_URL` | `https://huggingface.co/spaces/YOUR_USERNAME/YOUR_SPACE_NAME` | Full Space URL. |

### 4. Push and deploy

The Dockerfile in the repository root builds and runs the app. When you push or update secrets, Spaces rebuilds automatically. Watch the **Build** tab for progress.

Once the build succeeds, your Space's URL in the browser shows the app live. Session cookies and state persist across restarts (up to once per week when Spaces rotates infrastructure).

## Troubleshooting

- **Build fails**: check the build log for missing environment variables or Dockerfile errors. Ensure `PORT=7860` is set.
- **Session lost on restart**: that's normal—Spaces restarts weekly. Use `GLM_STATE_FILE=/data/state.json` to persist the registry.
- **Credential errors**: verify keys in **Settings → Repository secrets**. Secrets are not visible in logs after set.
- **Storage full**: check `/data` with `du -sh /data` in a terminal. Persistent storage is 10 GB by default; expand in **Settings** if needed.

For more on Spaces, see the [official guide](https://huggingface.co/docs/hub/spaces).
