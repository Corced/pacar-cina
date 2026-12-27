# public/

## Responsibility

The whole published site: five HTML pages, fourteen scripts, four stylesheets.
Plain HTML/CSS/JS, no bundler, no imports, no build step beyond a verbatim copy —
`build.mjs` copies this directory to `dist/` and fails if server code leaks in.
Each page is a self-contained document that loads shared scripts with `<script
src>` and calls a namespace it exposes on `window`.

This is the *partner surface* of the project: the minter tab partners keep open,
the chat page every signed-in role uses, the sign-in front door, and the 8-tab
dashboard that is now every role's home. The
three single-purpose role pages (`user.html`, `partner.html`, `admin.html`) are
gone: their content is the Accounts, Stats and Settings tabs.

## Design

**IIFE modules with a global namespace.** Every script is `(function(){…})()`
(strict mode) and exposes at most one global: `window.GLM` with
`mintCaptchaSerialized()`/`mintCaptchaIn(host, sceneOverride?)` from `glm-client.js`,
`window.ROLES` with `{mountLogin}` from `roles.js`, `window.CHAT` (`mount`) from
`chat.js`, `window.USER` (`mount`) from `user.js`, and
`window.registerDashEnter(tabId, fn)` from `dashboard.js`. `minter.js` and the
eight tab scripts are page-scoped and expose nothing. No ES modules, so a page
can be opened as a plain file.

**Dual mode: hub or static, never faked.** Every script probes for a hub and
branches:

- `roles.js hub()` → `GET /session`, content-type must be JSON, cached once.
- `settings.js refresh()` → `GET /status`, the same content-type tell.
- `chat.js loadModels()` → `GET /v1/models`; a non-JSON body switches the model
  picker to a typed id instead of leaving an empty select.
- `user.js poll()` → `GET /status/self`; every figure goes back to a dash and the
  page says why when the hub cannot answer.
- `glm-client.js loadConfig()` → `GET /config`.
- `minter.js` → socket open/refused, then `GET /status/self` to distinguish
  "hub refused you" from "no hub here".

With a hub the real path runs. Without one the page falls into a *labelled*
demo mode — `glm-client.js` simulates a mint cycle, `minter.js` runs a local
demo pool with 20–45 s jittered jobs and keeps retrying the hub every 30 s,
`settings.js` shows `-` placeholders. Nothing claims a mint happened when it did
not; that rule is asserted by the check suites (HANDOFF trap 7).

**Server-injected navigation.** Each page except `login.html` carries a literal
`<!--nav-->` marker where the bar belongs. The marker is an HTML comment, so it
renders as nothing on a static host; `hub.mjs`'s `withNav` replaces it with
role-specific links at serve time. Consequence: the nav is correct in the first
paint and no script can show the wrong menu — and hiding a link is never an
access check.

**Design tokens in one file.** `minter.css` defines the recorded GitHub-dark
palette (`--bg #0d1117`, `--fg #e6edf3`, `--acc #2ea043`), the `.card` /
`.stat` / `.warnbox` / `.dot` primitives and the nav bar. The other three
stylesheets only add per-page layout: `role.css` (login/chat) and
`dashboard.css` (the 8-tab shell: tab bar, panels, tables).

**Background-tab keep-alive.** `minter.js`, `roles.js` and `accounts.js` arm a
silent AudioContext oscillator (30 Hz, gain 0.01) on the first
pointer/touch/key/click gesture. Until it is armed a red box asks for a tap;
after, it turns green. The technique is reproduced from the original page; that
it actually prevents throttling is unverified.

**Single-file mint client.** `glm-client.js` owns the Aliyun widget: config
resolution order `window.GLM_MINT_SCENE` → `GET /config` → nothing (demo);
`loadSdk` injects `AliyunCaptcha.js` once and waits for `window.initAliyunCaptcha`;
`ensureEls` creates off-screen `#glm-captcha-el` and a hidden `#glm-captcha-btn`;
a `MINT_TIMEOUT_MS` (45 s) guard rejects a hung widget.

## Flow

**minter.js** (index.html). Connection is a state machine: `connect()` →
`new WebSocket(hubUrl())` (`GLM_HUB_URL` or `ws(s)://<location.host>/minter/ws`)
→ `onopen`: `{type:'hello', ip, proto:2}` via the ipify lookup, state `LIVE`,
`startPings()` every 25 s → `onmessage`: `job` → `handleJob` → `inflight++`,
`GLM.mintCaptchaSerialized()` → `{type:'captcha', id, param}` or `{type:'error',
id, kind, detail}` with `inflight--` on both → `ping` → send `pong` → `bye` →
close. `onclose` reconnects with `backoff = 800 ms × 1.7`, capped at 15 s; a
`visibilitychange` to visible resets the socket if it is not OPEN. The activity
log is a DOM list capped at 40 nodes, newest first.

**glm-client.js**. `mintCaptchaSerialized()` = `loadConfig()` → if real config:
`runWidget(scene, ensureEls())` (init the widget hidden, click the hidden button,
resolve the serialized param) ; else `demoMint()` resolving after a realistic
delay. `mintCaptchaIn(host, sceneOverride?, modeOverride?)` is the same widget drawn inside `host`
with its own visible button, for a person to solve; `sceneOverride` swaps only the
scene (prefix/region/appkey stay the Aliyun account's) and `modeOverride` picks the
Aliyun layout (`popup` default, or `embed` with no button) so the account form can
show z.ai's sign-in embed scene `36qgs6xb`; it refuses demo mode, because a `sim:`
param would only earn a 422 and pretending otherwise is the fake this project
forbids, and it answers once per document (a second call rejects and asks for a
reload rather than hanging). Errors are `GLMError(message, code)` so `minter.js` can send
`kind:'upstream'` with a code.

**roles.js**. One entrypoint: `mountLogin()`, on `login.html` only. It is one key
field and no role list: `signIn(key)` → `POST /session {key}` (no role - the hub
resolves it from the key), and on 200 it remembers `d.role` in
`localStorage['glm2api.role']` and navigates to `loginNext(HOME[d.role])`. An
empty key is the open `user` session; the "continue without one" link calls the
same path. `check-html.mjs` fails if `login.html` names a role again.

The sign-in captcha gate (off unless `GLM_LOGIN_CAPTCHA=1`) needs no role list
either: when `POST /session` answers **401** `{captcha:"required"}`, `signIn`
calls `solveLoginCaptcha()` — `GLM.mintCaptchaIn(#captchahost)` from
`glm-client.js`,
then `POST /captcha/login/verify` for a ticket — and replays the same body once
with `captchaTicket`. `mountLogin` reads `GET /config` → `captcha.loginRequired`
only to say the gate is on beforehand; the widget opens on the 401, so a visitor
who never signs in never runs it. A re-auth after an interrupted session is the
same POST through the same path.

The donation flow and the per-address upstream keys moved to `accounts.js`;
`roles.js` no longer mounts a page of its own.

**accounts.js** (Accounts tab). The only owner of the three Accounts-tab forms:
the token/session donation (`#addform` → `/tokens`, then polls `/tokens` and
`/tokens?mine=1`), the "lend an upstream bearer token" block (`#uk-form` →
`POST /upstream/keys`, rows from `/status/self.myKeys`; the input is
`type="password"`, cleared on success), and the "lend an email+password account"
block (`#ua-form` → `POST /upstream/accounts`, rows from `GET /upstream/accounts`).
The account form draws `GLM.mintCaptchaIn(#ua-captcha, scene, mode)` (z.ai sign-in
embed scene `36qgs6xb` with `mode 'embed'` for `z.ai`, `GLM_MINT_SCENE` overriding the
scene pin), sends the
solved param as `captchaParam` with the credentials, and a busy flag blocks a
double tap. Nothing about any of them is stored anywhere. `dashboard.js` wires
no form; a duplicate submit listener there used to make every key click POST
twice.

**chat.js**. `mount()` fills the picker from `/v1/models` (grouped by
`meta.source`, features labelled as declared), then each `send()` POSTs the full
displayed history to `/v1/chat/completions` with `chat_id` when the hub has
minted one. One turn at a time: the send button is disabled while a request is in
flight and during a 429 cooldown countdown. `x-glm-chat` is kept across every
refusal except 404, where the id stays on screen and a "start fresh" button
clears it. A turn with no readable assistant reply goes back into the composer —
the hub rolls its own history back the same way, so the two sides stay in step.
The transcript is memory only. A "Solve captcha for the next message" control
(`#cap-solve` / `#cap-host` / `#cap-state`) opens chat.z.ai's chat popup
(`GLM.mintCaptchaIn(host, 'didk33e0', 'popup')`); the solved param is held in a
closure variable only (`captchaParam`), rides the next send as `captchaParam`
(single-use, cleared before the fetch), and is re-held only when the hub refused
before forwarding (401/404/409/429 with no `x-glm-pool`). One solve per page load.

**user.js**. `mount()` polls `GET /status/self` every 5 s and on
`visibilitychange`; renders `you` (address as the hub observed it, whether a
minter socket from it is connected, captchas that address returned) and
`poolNow` (tokens/in-flight/online/minted/failed). A failed poll blanks every
figure rather than leaving the previous one up. The Stats tab mounts it, so the
self-report survives as the Stats engine. It is stats-only: no key form, no
write calls — the upstream-token form lives on the Accounts tab (`accounts.js`).

**All fourteen scripts are JSDoc-typed.** Each opens with `// @ts-check` and a
`@typedef` for the wire shape it reads (`Turn`/`CatalogModel`/`Exchange` in
`chat.js`, `Self`/`LastSeen` in `user.js`, `Status`/`Partner`/`Person`/
`Donation`/`UpKeyStats` in `settings.js`, `Scene`/`AliyunOptions`/`GlmClient` in
`glm-client.js`, `GlmClient`/`MintJob`/`HubMessage` in `minter.js`, `HubProbe`
in `roles.js`), plus `$`/`input()`/`select()`/`button()` accessors so an input is
an `HTMLInputElement`, not a bare `HTMLElement`. Nothing is compiled: the
comments are comments to the browser, and `check-types.mjs` runs `tsc --strict`
over the files that opt in when a `tsc` is on PATH (skipping loudly when not).
Turning them on cleared 272 diagnostics across the six and found one real defect
— a duplicate `language` key in the Aliyun options. A new script joins by adding
the comment and its typedefs; untrusted JSON stays `any`, because the hub's
payloads are the contract, not the types.

**settings.js** (Settings tab: the operator panel). `refresh()` polls `/status`
every 5 s → `fillStatus(d)` writes every panel (including `chat.poolSpent`, the
count of pool entries the chat path has spent); `authState` drives the key box
(`needKey()` on 401/403 → `grabKey()` → `POST /session`, trying `admin` then
`superadmin` because only a superadmin may create people); `fillPeople()` renders
the directory with a Rotate/Revoke button per row, disabled for anyone pinned by
the environment; `createPerson()` and `personAction()` post the mutations and
show a new key exactly once; `applyRoleGates()` disables the create controls for
a plain admin; `refreshDonations()` reads `/tokens?all=1`; toggles
`POST /features`; the clear-sessions button posts `/admin/session/clear`. Two
panels were rewritten when the backend stopped pretending: the **shared upstream
tokens** panel renders `d.upstreamKeys` (counts, then rows with health and a
Revoke button) on its own `up-*` ids — the Accounts form owns `uk-*` — and the
**egress** panel is read-only from `d.egress`: mode, routes, dead, the hub's
`note`, and `lastError` in the warning colour. The four old `[data-egress]`
switches that flipped a label and posted nothing are gone; `direct` renders
neutral on purpose, because it is a state, not a fault. The gap table and the
Roles table that `admin.html` carried were ported here verbatim, server-side
lifecycle line included.

**Pages.** `login.html` is script-mounted (`ROLES.mountLogin()` inline after the
script tag); `chat.html` is `CHAT.mount()`; `dashboard.html` is the 8-tab shell —
one hub-filled nav slot, a tab bar, and 8 `<section class="tab-panel">` blocks,
driven by `dashboard.js` plus one script per tab, each mounting once through
`registerDashEnter`; `index.html` is static markup whose ids (`w-state`,
`w-served`, `w-inflight`, `w-dot`, `w-msg`, `w-ip`, `w-keep`, `wlog`) are the
entire contract with `minter.js`.

**Where a role lands.** `ROLE_HOME` in `server/hub.mjs` points every role at
`/dashboard.html`, and `ROLES.HOME` in `roles.js` matches it, so the front door
and the sign-in redirect agree. A request for one of the three retired pages is a
302 to the dashboard, checked before the session gate so a stale bookmark works
signed out too.

## Integration

| Page | Loads | Hub routes |
|---|---|---|
| `index.html` (minter) | `minter.css`, `minter.js` → needs `glm-client.js` global `GLM` | `WS /minter/ws`, `GET /config` (indirect), `GET /status/self`, ipify |
| `login.html` (front door) | `minter.css`, `role.css`, `glm-client.js`, `roles.js` | `GET /session` (probe), `GET /config`, `POST /session`, `POST /captcha/login/verify` (gated hubs only) |
| `dashboard.html` (every role's home) | `dashboard.css`, `dashboard.js`, `glm-client.js`, then `chat.js`, `user.js` and the 8 tab scripts | `GET /session` (probe + 5 s), `GET /status`, `GET /status/self`, `GET /config`, `POST /session`, `/upstream/keys`, `/upstream/accounts`, `/tokens`, `/features`, `/people`, `/v1/models`, `POST /v1/chat/completions` — per tab, each refused honestly for a role that may not use it |
| `chat.html` | `minter.css`, `role.css`, `glm-client.js`, `chat.js` | `GET /v1/models`, `GET /config` (via `glm-client.js`), `POST /v1/chat/completions` (headers `x-glm-chat`/`-caller`/`-pool`/`-model-known`/`-chat-continued`) |
| Session counters | `/status` `activeSessions`, `expiredSessions`, `sessionTtlMs`; expiry is enforced in `readSession`, not by the cookie |

Every page except `login.html` contains the `<!--nav-->` marker the hub fills.
`glm-client.js` is loaded by the minter flow, `chat.html`, and `dashboard.html`
(the visible login/contribution/chat widgets); a page that calls
`GLM.mintCaptchaSerialized()` without it gets the explicit
`'glm-client.js failed to load'` error rather than silence.

Outward calls made from the browser: the Aliyun SDK URL (`sdkUrl` from
`/config`), and the IP-lookup service (`GLM_IP_LOOKUP_URL` via `/config`,
default `api.ipify.org`). No other third party.
