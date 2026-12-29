# Connect the hub to 9Router

[9Router](https://github.com/decolua/9router) is a local gateway that keeps one
OpenAI-shaped endpoint in front of many providers, with fallbacks and model
prefixes. The hub already speaks that shape, so it can sit behind 9Router as a
custom provider. This page wires the two together on one machine.

Facts about 9Router below were read from its `master` source on 2026-12-22;
the project moves, so its own dashboard and README win if a label differs.

## When you need this

- **You do not need Hugging Face** (and its paid Docker Spaces) if your coding
  tool and the hub run on the same machine.
- **You do not need 9Router** to call the hub: anything that speaks OpenAI chat
  completions can point straight at `http://127.0.0.1:5082/v1`. 9Router is only
  useful when you want the hub next to other providers, combos or prefixes.

Wiring the two changes no billing fact: see
[`ENVIRONMENT.md`](../reference/ENVIRONMENT.md#9-free-and-not-free).

## 1. Start the hub

From `app/` (no `npm install`):

```bash
cp .env.example .env
# edit .env, at least:
#   GLM_KEYS=partner:<secret>,admin:<secret>
#   GLM_UPSTREAM=https://chat.z.ai
#   GLM_UPSTREAM_KEY=<z.ai or bigmodel.cn key>
npm run hub:env
```

- `HOST=127.0.0.1` (default) is right: 9Router calls the hub from the same
  machine. Do not expose the hub to a network without TLS and a reverse proxy.
- `GLM_CHAT_AUTH=required` is the default: `/v1/chat/completions` needs a hub
  key. `GET /v1/models` is open and ignores `Authorization`.
- Pin `GLM_KEYS` (or `GLM_PEOPLE`) — without them the hub prints fresh keys
  every start and the 9Router connection's API Key stops working.
- Without `GLM_UPSTREAM` the hub answers `501` with the reason. That is the
  honest "no upstream configured", not a 9Router problem.

Confirm it answers before involving 9Router:

```bash
curl http://127.0.0.1:5082/v1/models
```

## 2. Install and start 9Router

```bash
npm install -g 9router
9router
```

- Dashboard: <http://localhost:20128/dashboard>
- OpenAI-compatible API: <http://localhost:20128/v1>
- The `9router` launcher binds `0.0.0.0:20128` by default. For local-only use
  `9router --host 127.0.0.1` (also accepts `--port`).
- The first dashboard login password is `INITIAL_PASSWORD`, which defaults to
  `123456` when unset — set a real one before running it.
- Its state (providers, keys, settings) lives in `DATA_DIR`, default
  `~/.9router` (Windows: `%APPDATA%\9router`); SQLite at
  `$DATA_DIR/db/data.sqlite`.

## 3. Add the hub as a provider in 9Router

1. In the dashboard open **Providers**, then **Add OpenAI Compatible**.
2. Fill the dialog:

   | Field | Value |
   |---|---|
   | Name | anything, e.g. `GLM2API` |
   | Prefix | `glm2api` — this becomes the provider prefix on model ids |
   | API Type | **Chat Completions** (`chat`) — the hub has no `/responses` endpoint |
   | Base URL | `http://127.0.0.1:5082/v1` (ending in `/v1`; 9Router appends `/chat/completions` or `/responses`) |
   | API Key (for Check) | optional; only used by the **Check** button, not saved on the node |
   | Model ID (optional) | optional; lets Check fall back to a chat probe if `/models` fails |

3. Click **Create**. The node is saved with its own id
   (`openai-compatible-chat-…`) and `baseUrl`.
4. Open the new node and click **Add API Key** (a *connection*):
   - **Name**: anything.
   - **API Key**: a **hub key** — one from `GLM_KEYS` or `GLM_PEOPLE`, e.g. the
     `partner` key. 9Router sends it as `Authorization: Bearer <that key>`; the
     hub resolves it with the same key registry a browser sign-in uses and
     answers `401` if it is not a valid hub key. This is the hub's key, not
     9Router's own client key.
   - **Default Model**: required by the dialog for compatible nodes. Give the
     model id the hub expects **without** the provider prefix, e.g.
     `z.ai/glm-5.3`.
5. Save. On save, 9Router validates the connection by calling
   `POST /api/providers/validate`, which for a compatible node is a plain
   `GET <baseUrl>/models` with `Authorization: Bearer <key>`. The hub answers
   `200` with the catalog without checking auth, so the connection is saved as
   `active` (and the dialog shows a valid check) even when the API Key is
   wrong. A wrong key only shows up on the first chat call as `401` — which
   9Router may then report as a fallback or "All accounts unavailable" error
   rather than the hub's own body. Check the hub directly to confirm.

## 4. Model ids

9Router reads `GET http://127.0.0.1:5082/v1/models` with the connection's API
Key and wraps each returned id with the node's prefix. The hub returns the
24-id catalog (`z.ai/glm-5.3`, `cn/glm-5.3-think`, …), so the full ids in
9Router look like:

```text
glm2api/z.ai/glm-5.3
glm2api/z.ai/glm-5.3-think
glm2api/cn/glm-5.3-search
```

9Router splits a model id at the **first** `/` into provider prefix and model,
and hands the remainder to the hub untouched — the nested slash is fine.

On the node page, the model list comes from `/models` and there is an **Import
from /models** button, plus a **Model ID** box and an **Add** button for ids the
list does not carry. Use that box for anything outside the 24-id catalog:

- **Free Flash models** are not in the hub catalog:
  `z.ai/glm-4.7-flash`, `z.ai/glm-4.5-flash`, `z.ai/glm-4.6v-flash` (the live
  chat.z.ai catalog lists `glm-5.3-flash` as the guest-tier entry). Add them
  without the `glm2api/` prefix (`z.ai/glm-4.7-flash`); 9Router displays them as
  `glm2api/z.ai/glm-4.7-flash`.
- Any other `glm…` base is forwarded by the hub and labelled
  `x-glm-model-known: false` on the reply. A base that does not start with
  `glm` is refused with `400` unless it is pinned with `GLM_MODEL_EXTRA`.
- `cn/…` ids go to chatglm.cn whatever `GLM_UPSTREAM` says; `z.ai/…` to
  `GLM_UPSTREAM`.

## 5. Use it

Create a 9Router API key in the dashboard (**Endpoint & Key** → API Keys;
`Require API key` is on by default). Clients point at 9Router, never at the
hub, and use that 9Router key:

```bash
curl http://127.0.0.1:20128/v1/chat/completions \
  -H "content-type: application/json" \
  -H "authorization: Bearer <9router client key>" \
  -d '{"model":"glm2api/z.ai/glm-5.3","messages":[{"role":"user","content":"hello"}]}'
```

In a CLI or SDK the same two values are the base URL
`http://127.0.0.1:20128/v1`, the 9Router key, and a model id with the
`glm2api/` prefix.

9Router does **not** forward the hub's own reply headers. `x-glm-key` (which
credential answered: `pool`, `pool-unverified`, `account`, `env`, `none`),
`x-glm-pool` (`spent`, `refunded` when a 401/403/429 returned the entry, `supplied` when a caller-solved chat captcha rode the call and the pool was untouched, or `empty`), `x-glm-upstream-error` (URL-encoded `detail [code]` when a relayed 200 carried an upstream error envelope), `x-glm-model-fallback` (`glm-5.3-flash` when a 200 error frame was retried on flash), `x-glm-egress` (route label), `x-glm-chat`
and `x-glm-model-known` are visible only when calling the hub directly. What
9Router passes back from an upstream is limited to `retry-after`,
`x-should-retry` and `anthropic-ratelimit-*`; the rest are dropped, and
upstream errors are re-shaped by 9Router. To see which hub credential or
egress route answered, hit `http://127.0.0.1:5082/v1/chat/completions` itself.

## Things that surprise people

| Symptom / expectation | What is actually true |
|---|---|
| `401` (or 9Router "All accounts unavailable") on the first chat call | The connection's API Key is not a hub key, or `GLM_KEYS` was not pinned and the hub restarted with new keys. 9Router validates by calling `/models`, which the hub answers without auth, so a green check and an `active` connection do not prove the key; 9Router may also translate the hub's `401` into its own fallback/unavailable error rather than passing the body through. Check the hub directly. |
| `501` on every chat call | `GLM_UPSTREAM` is unset on the hub. |
| Streaming is not incremental | The hub reads the upstream answer to completion and sends it in one piece (`await up.text()` then `res.end`). With `stream: true` the body is still valid SSE for 9Router to parse, but every chunk arrives at once. |
| `429` "too many requests in flight" after parallel calls | The hub's per-caller cap (`GLM_CHAT_CONCURRENCY`, default 4, plus a 5 s cooldown on refusal) keys on the hub identity and the caller address. Every 9Router call arrives with the same connection key and from `127.0.0.1`, so they share one bucket. Raise `GLM_CHAT_CONCURRENCY` if 9Router fans out many parallel or combo calls. Through 9Router the hub's `429` may surface as a retry/fallback or "All accounts unavailable" error rather than the hub's message — 9Router marks the connection unavailable on an error — so check the hub directly to see the real status and `retry-after`. |
| `409 chat_busy` | Only happens when the same hub `chat_id` already has a turn in flight. 9Router does not send `chat_id`, so each 9Router request is a fresh hub conversation and carries its full history itself. |
| 9Router's dashboard shows a dollar cost for these models | 9Router's costs are display-only estimates, not bills. The hub's own costs are the Aliyun verifications and any paid upstream model — see the free-vs-paid table. |
| 9Router's built-in `glm` provider | That one takes a Z.AI API key directly. The hub is a separate path: it can spend the minted captcha pool and contributed credentials in front of the upstream. |
| A model id ending in `(…)` | Avoid trailing parentheses in a model id. 9Router treats a trailing `(level)` suffix on a model as a variant marker and can strip a trailing `(…)` from the forwarded model. Hub ids never end in parentheses. |
| `x-glm-key: none` with an empty pool | Expected unless `GLM_UPSTREAM_KEY` or a contributed credential answered. A pool entry is attached only when one was minted; without one the call goes out with `x-glm-pool: empty`. |
| A `200` whose body is an SSE error frame (`type: "chat:completion"`, `error.detail`, `FRONTEND_CAPTCHA_REQUIRED` or `Model not available for current user level`) | chat.z.ai refuses with HTTP 200 and an error envelope; the hub retries the error frame once on `glm-5.3-flash` (unless flash was asked for) with a fresh pool entry — not on a captcha refusal (`FRONTEND_CAPTCHA_REQUIRED`) or with an empty pool — then relays the last body verbatim and counts the call failed if the retry errors too. Directly you also see `x-glm-upstream-error` with the URL-encoded reason; 9Router drops that header and may present the 200 body as if it were an answer. Check the hub directly and see `docs/research/2026-12-22-live-zai-probe-log.md`. |

## Verify before blaming 9Router

1. `curl http://127.0.0.1:5082/v1/models` - hub is up, catalog lists 24 ids.
2. `curl http://127.0.0.1:5082/v1/chat/completions` with `Authorization: Bearer
   <hub key>` and `"model":"z.ai/glm-5.3"` — the hub answers on its own.
3. `curl http://127.0.0.1:20128/v1/models` with the 9Router key — should list
   `glm2api/z.ai/glm-5.3` among others.
4. `curl http://127.0.0.1:20128/v1/chat/completions` with the 9Router key and
   `"model":"glm2api/z.ai/glm-5.3"` — the full path.

If step 2 works and step 4 fails, the 9Router node or connection is the
problem: check the prefix, the Base URL (`/v1` included) and the saved API Key.

More: [`INSTALL-AND-USE.md`](INSTALL-AND-USE.md) (both services from scratch),
[`ENVIRONMENT.md`](../reference/ENVIRONMENT.md) (every variable),
[`DEPLOYMENT_HUGGINGFACE.md`](DEPLOYMENT_HUGGINGFACE.md) (running the hub on a
Space instead), [`DEPLOYMENT.md`](DEPLOYMENT.md) (free always-on hosts).
