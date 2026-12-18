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
| `tools.js` | Tool-call parsing and reasoning-block stripping |
| `zai.js` | Z.AI session, signature, SSE stream |
| `server.js` | `node:http` OpenAI-compatible endpoint (`/v1/chat/completions`, `/v1/models`, `/status`, `/admin/*`) |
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

## Test it

```sh
node --test
```

64 tests, no network and no credentials: the server suite starts a local SSE
stub, and the captcha suite replays vectors pinned by the Go port
(`../example-captcha/captcha.go`).

Proxy support is opt-in: set `HTTP(S)_PROXY` and install a proxy agent package
yourself, or leave it unset and stay zero-dependency.
