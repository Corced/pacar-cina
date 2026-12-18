# example-js-captcha

A dependency-free port of the `GLM-ZAI-2API` Node reference (`src/index.js` and
friends), kept beside `example-captcha/` as the JavaScript twin: Aliyun Captcha
V3 param minting, a device-token pool, an OpenAI-compatible HTTP endpoint, and
the tool-calling adapter.

It is a standalone example. `npm run hub` does **not** load it — the hub has its
own bridge — so this folder can be read, run and tested on its own.

## What is here

| File | What it does |
| --- | --- |
| `captcha.js` | Captcha V3 signing, AES device data, `computeCaptchaParam` (credentials from env) |
| `db.js` | Token store on the built-in `node:sqlite` |
| `collector.js` | Optional: collects device tokens with a real browser (needs `playwright-extra` + stealth plugin) |
| `worker.js` | Background replenishment supervisor over the token store |
| `config.js` | Env-only configuration (no `dotenv`) |
| `model.js` | Model aliases, catalog, and the Z.AI request body |
| `models.js` | Live model catalog from Z.AI `/api/models` (5-min cache, WAF-aware backoff, static fallback) and the `/admin/models` view |
| `anthropic.js` | Anthropic Messages API translation: Claude↔GLM model names, block→OpenAI messages, tool framing |
| `tools.js` | Tool-call parsing, agent tool-call stream interceptor, and reasoning-block stripping |
| `vision.js` | Image upload to Z.AI `/api/v1/files/` and message rewriting for chat, Anthropic and Responses requests |
| `responses.js` | OpenAI Responses API (`POST /v1/responses`) translation and SSE event writer |
| `zai.js` | Z.AI session, signature, SSE stream |
| `server.js` | `node:http` OpenAI-compatible endpoint (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1/models`, `/status`, `/admin/*`) |
| `dashboard.js` | The HTML dashboard served at `/` |

## Run it

```sh
cp .env.example .env          # fill CAPTCHA_ACCESS_KEY / CAPTCHA_SECRET_KEY
node --env-file=.env server.js
```

Without a browser collector, pre-fill the token pool yourself — the endpoint
refuses to mint when the pool is empty, and `captcha.js` refuses when the key
pair is missing. Both refusals are honest: no captcha param is faked.

`ZAI_BASE_URL` points the bridge at another origin; the tests use it to stand a
stub on loopback instead of chat.z.ai.

Claude Desktop / Claude Code point at `POST /v1/messages` instead of
`/v1/chat/completions`. Set `CLAUDE_DESKTOP=true` to have `/v1/models` announce
the catalog under Anthropic ids (`claude-opus-4-7` etc.); `CLAUDE_DESKTOP_PREFER_1M`
appends `[1m]`, `CLAUDE_DESKTOP_FORCE_GLM` pins one GLM model, and
`ANTHROPIC_ZAI_MIN_MS` tunes the inter-call gap (default 1500 ms).

`GET /admin/models` reports the live catalog with per-capability counts. The live
fetch is WAF-gated for non-browser clients, so a refused fetch serves the static
fallback list and backs off for a minute instead of hammering upstream.

Codex CLI talks to `POST /v1/responses` (stateless, `previous_response_id` is
refused with a 400). Image inputs on all three endpoints are uploaded to Z.AI
first and replaced with the returned file ids; the upload endpoint only accepts
a logged-in `ZAI_TOKEN`, so guest sessions fail with an honest 401 error.

## Test it

```sh
node --test
```

145 tests, no network and no credentials: the server suite starts a local SSE +
catalog stub, and the captcha suite replays vectors pinned by the Go port
(`../example-captcha/captcha.go`).

Proxy support is opt-in: set `HTTP(S)_PROXY` and install a proxy agent package
yourself, or leave it unset and stay zero-dependency.
