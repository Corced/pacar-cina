/* hub.mjs — the missing backend: one process, no dependencies.
 *
 * It answers exactly the contract the pages already speak, nothing invented:
 *
 *   WS  /minter/ws          the mint socket (see PROTOCOL below)
 *   GET /status             the JSON the admin page polls every 5 s
 *   POST /features          per-model feature toggles
 *   POST /admin/session/clear   drop every partner session
 *   POST /session           issue a session for a role (the login page's need)
 *   GET  /session           what the current session is, if any
 *   POST /v1/chat/completions   OpenAI-shaped stub; refuses honestly
 *   GET  /v1/models             the model list the admin page shows
 *   GET  /                      serve the static site out of public/
 *
 * PROTOCOL (/minter/ws), as the minter page implements it:
 *   client → {type:'hello', ip, proto:2}
 *   server → {type:'ping'}            client answers {type:'pong'}
 *   server → {type:'job', id, payload:{mint:true}}
 *   client → {type:'captcha', id, param}   or   {type:'error', id, kind, detail, code}
 *
 * Honest limits, stated because they matter:
 *   - A minted param is recorded and then *spent*, not validated first: the
 *     chat path puts it on the wire as captcha_verify_param, and only the
 *     upstream can say whether it was good. A 401/403/429 returns it to the
 *     pool, so a bad credential never burns it.
 *   - /v1 chat is forwarded only when GLM_UPSTREAM is set, and the call is
 *     proven against a local stub (check-chat.mjs), not against the live
 *     service: no credential ships with this project. Unset, the endpoint
 *     answers 501 with its reason rather than pretending.
 *   - Sessions are signed cookies plus a key registry, not accounts. Roles that
 *     carry privilege need their key (GLM_KEYS, GLM_PEOPLE), compared in
 *     constant time; `user` is open on purpose. A session lives in a Map and
 *     expires on its `GLM_SESSION_TTL_MS` age, checked server-side because the
 *     cookie's Max-Age is only a hint. Revocation is live (POST /people/revoke),
 *     and a revoked person's sessions and sockets go with the key.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { join, extname, normalize, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { acceptKey, attachSocket, newId } from './ws.mjs';
import { forward } from './socks5.mjs';
import { acs3Headers, rfc3986 } from './aliyun-sign.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, '..', 'public');

const PORT = Number(process.env.PORT || 5082);
/* Loopback in development, so nothing is exposed by accident on a laptop. In
 * production every interface, because a container's router and health check
 * reach the process from outside 127.0.0.1 and would otherwise see nothing
 * listening. HOST always wins when set. */
const HOST = process.env.HOST
  || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const FE_VERSION = process.env.FE_VERSION || 'prod-fe-1.2.126';

/* ── deployment config ─────────────────────────────────────────────────────
 * Everything below is a value that used to be baked into the source. Each one
 * reads an environment variable and falls back to the value the original
 * capture showed, so a plain checkout behaves exactly as before while an
 * operator can point the hub somewhere else without editing code.
 *
 * The defaults are not guesses: they are what the recorded pages and the
 * Aliyun widget actually used, which is why the fallback keeps the faithful
 * behaviour rather than a placeholder. `GET /config` publishes the part the
 * browser needs; the rest stays server-side. */
const CONFIG = {
  captcha: {
    // The public verify endpoint and the scene/appkey the widget is built with.
    // captcha.aliyun.com no longer resolves (NXDOMAIN on multiple networks);
    // captcha.aliyuncs.com is the live Aliyun captcha API host. A real verdict
    // needs an Aliyun-signed request from the operator's own account, so the
    // unsigned exchange here is answered with a refusal, never a verdict.
    verifyUrl: process.env.GLM_CAPTCHA_VERIFY_URL
      || 'https://captcha.aliyuncs.com/captcha/v3/verify',
    scene: process.env.GLM_CAPTCHA_SCENE || 'didk33e0',
    // The sgp key from the SDK's own Mt table (AliyunCaptcha.js). Public by
    // design: every browser that loads the widget receives it. The old
    // FFFF0N… value is Aliyun's demo appkey and belongs to no scene.
    appkey: process.env.GLM_CAPTCHA_APPKEY || '3795d28242a11619bc25f786f84e53d4',
    prefix: process.env.GLM_CAPTCHA_PREFIX || 'no8xfe',
    region: process.env.GLM_CAPTCHA_REGION || 'sgp',
    // RAM user keys for the signed VerifyIntelligentCaptcha exchange (the RAM
    // user needs AliyunYundunAFSFullAccess). Both set → the hub signs the call;
    // either missing → the unsigned redirect below, which Aliyun refuses. Memory
    // and env only: never written to the state file, never logged or echoed.
    accessKeyId: process.env.GLM_CAPTCHA_ACCESS_KEY || '',
    accessKeySecret: process.env.GLM_CAPTCHA_SECRET_KEY || '',
    // Where the signed call goes. Empty = derived from `region` (Aliyun requires
    // the endpoint to match the widget's region); set it only for a local stub.
    verifyHost: process.env.GLM_CAPTCHA_VERIFY_HOST || '',
    lang: process.env.GLM_CAPTCHA_LANG || 'en',
    // Where the browser loads the SDK from. Pinned to the documented CDN, but
    // overridable so an air-gapped deploy can serve its own copy.
    sdkUrl: process.env.GLM_CAPTCHA_SDK_URL
      || 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js',
  },
  upstream: {
    // Header the real client sends; it is also what the upstream gates on.
    feVersion: FE_VERSION,
    region: process.env.GLM_REGION || 'overseas',
    sources: {
      'z.ai': {
        origin: process.env.GLM_ZAI_ORIGIN || 'https://chat.z.ai',
        path: process.env.GLM_ZAI_PATH || '/api/v2/chat/completions',
        region: process.env.GLM_ZAI_REGION || 'overseas',
      },
      cn: {
        origin: process.env.GLM_CN_ORIGIN || 'https://chatglm.cn',
        path: process.env.GLM_CN_PATH || '/api/v1/chat/completions',
        region: process.env.GLM_CN_REGION || 'cn',
      },
    },
  },
  models: {
    // Extra bases an operator adds show up in the catalog; the captured three
    // stay first, taken from the live chat.z.ai /api/models answer (model-id.txt).
    extraBases: String(process.env.GLM_MODEL_EXTRA || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
  },
};

/* ── the captcha source registry (REQ-29…33a) ──────────────────────────────
 * A source is one widget scene: Aliyun issues a scene per widget on the same
 * account, so the verify URL, appkey and prefix are the account's and the
 * scene is the source's own value. The list is declared here rather than
 * discovered, because what an upstream challenges you with is not something
 * this hub can probe without impersonating a consumer.
 *
 * z.ai has no scene by default: the recorded client mints a guest token with no
 * captcha step in its code path, and "not seen in the code" is not proof there
 * is none. So it is registered with an empty scene, which makes it idle under
 * REQ-30 instead of quietly claiming to be usable. An operator who observes a
 * challenge there sets GLM_CAPTCHA_ZAI_SCENE to what the widget reports. */
const CAPTCHA_SOURCES = [
  {
    id: 'aliyun-cn',
    upstream: 'cn',
    label: 'chatglm.cn',
    family: 'Aliyun',
    scene: CONFIG.captcha.scene,
    evidence: 'The recorded minter drives the Aliyun widget for this family; the same '
      + 'vendor and flow appear across the upstream sites.',
  },
  {
    id: 'aliyun-zai',
    upstream: 'z.ai',
    label: 'chat.z.ai',
    family: 'Aliyun (unconfirmed)',
    scene: String(process.env.GLM_CAPTCHA_ZAI_SCENE || '').trim(),
    evidence: 'The recorded client mints a guest token over a signed POST with no captcha '
      + 'step in the code path — but absence in what was read is not proof there is none. '
      + 'Set GLM_CAPTCHA_ZAI_SCENE to the scene id if a challenge appears.',
  },
];

/* The session signing key. Ephemeral unless pinned, so a restart invalidates
 * every session — which is the safe default when there is no key store. */
const SECRET = process.env.SESSION_SECRET
  ? Buffer.from(process.env.SESSION_SECRET, 'utf8')
  : randomBytes(32);

const TARGET = Number(process.env.TOKEN_TARGET || 750);
const LOWWATER = Number(process.env.TOKEN_LOWWATER || 50);
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS || 45000);
/* Minimum gap between two mints asked of the SAME browser tab. Without one the
 * hub fires the next job the moment a tab reports idle, and a single tab can
 * burst hundreds of widget solves from one address until Aliyun's own risk
 * control starts refusing every challenge (seen live at ~80 on one IP, 2026-12).
 * The right gap depends on the network the browser is on - a home IP tolerates
 * more than a datacenter one - so it is a knob, not a constant. 0 disables it. */
const MINT_MIN_INTERVAL_MS = Math.max(0, Number(process.env.GLM_MINT_MIN_INTERVAL_MS || 10000) || 0);

/* A pool entry stops being usable after this long, and a sweep moves it out of
 * `available` into `expired` - never silently dropped. The ceiling is Aliyun
 * V3's documented behaviour-to-business window: a verify sent more than 90 s
 * after the challenge was solved is refused (F019), so a 30-minute entry was
 * dead on arrival for every light-load chat. GLM_TOKEN_TTL_MS can shorten it
 * (tests, a stricter policy) but never lengthen it past the window. */
const ALIYUN_CAPTCHA_WINDOW_MS = 90000;
const TOKEN_TTL_MS = Math.min(
  Number(process.env.GLM_TOKEN_TTL_MS || ALIYUN_CAPTCHA_WINDOW_MS),
  ALIYUN_CAPTCHA_WINDOW_MS);
const SWEEP_MS = Number(process.env.GLM_SWEEP_MS || 15000);
/* How long a chat that finds the pool empty waits for a partner to mint one
 * before it goes out without a param. A chat arriving on an empty pool is the
 * one case where waiting is right: past 90 s the param is dead anyway (F019).
 * 15000 covers one per-tab gap (GLM_MINT_MIN_INTERVAL_MS default 10000) so a
 * single idle tab is still asked in time. 0 disables the wait. */
const CAPTCHA_WAIT_MS = Math.max(0, Number(process.env.GLM_CAPTCHA_WAIT_MS ?? 15000) || 0);
/* How long a signed-in browser stays signed in. 24 hours was a literal; a
 * shared VPS and a laptop want different answers, so it is a setting. */
/* The public-IP lookup the pages use to show a visitor their own egress
 * address. It was a literal in two files; a deployment behind a firewall may
 * have to point it at its own service (or at nothing, and show "unavailable"). */
const IP_LOOKUP_URL = String(process.env.GLM_IP_LOOKUP_URL
  || 'https://api.ipify.org?format=json').trim();

const SESSION_TTL_MS = Number(process.env.GLM_SESSION_TTL_MS || 24 * 60 * 60 * 1000);

/* The superadmin: one account above admin, the only role that may manage the
 * directory. Seeded at startup from GLM_SUPERADMIN=name:key. With nothing set
 * a key is generated and printed once, exactly like the role keys — so the
 * default is unguessable rather than a blank account anyone can claim.
 *
 * Honest limit: there is no database. The seed lives in this process, so a
 * restart re-seeds it (a pinned key survives, a generated one is new). */
const SUPERADMIN_NAME = String(process.env.GLM_SUPERADMIN_NAME || 'root').trim() || 'root';

/* ── deployment identity ───────────────────────────────────────────────────
 * The pages must not guess where they live. On a VPS the hub is reached at a
 * name and a port the developer never saw, so every address a page displays is
 * built from what the hub knows at request time rather than from a literal.
 *
 * GLM_PUBLIC_URL is the escape hatch for when the hub sits behind a reverse
 * proxy or tunnel and cannot know its own outside name: set it once and every
 * page, snippet and /config answer uses it. Left unset, the hub reports the
 * host the request actually arrived on (X-Forwarded-* honoured when
 * GLM_TRUST_PROXY=1, because only then can those headers be believed).
 *
 * GLM_UPSTREAM is separate on purpose: it is the *target* the hub calls out to,
 * not the address this hub is reachable at. */
const PUBLIC_URL_OVERRIDE = String(process.env.GLM_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const TRUST_PROXY = String(process.env.GLM_TRUST_PROXY || '').toLowerCase() === '1'
  || String(process.env.GLM_TRUST_PROXY || '').toLowerCase() === 'true';

/* The scheme the outside world uses. Behind TLS termination the socket is
 * plain http while the browser is on https, and a snippet that says http://
 * would be a lie (and a mixed-content warning). */
function requestScheme(req) {
  if (PUBLIC_URL_OVERRIDE) return '';
  if (TRUST_PROXY) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    if (proto) return proto + '://';
  }
  return (req.socket && req.socket.encrypted ? 'https://' : 'http://');
}

/* Whether the session cookie may carry `Secure`. A cookie marked Secure on a
 * plain-http deployment is never sent back, so this has to follow the scheme the
 * browser sees, not the scheme the socket is: behind TLS termination the socket
 * is http and X-Forwarded-Proto (trusted) says https. */
function cookieSecure(req) {
  if (PUBLIC_URL_OVERRIDE) return /^https:/i.test(PUBLIC_URL_OVERRIDE);
  return requestScheme(req) === 'https://';
}

/* The host the page was reached at: the override if given, otherwise the
 * request's own Host header (which already carries a non-default port). */
function requestHost(req) {
  if (PUBLIC_URL_OVERRIDE) return PUBLIC_URL_OVERRIDE;
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    if (fwd) return requestScheme(req) + fwd;
  }
  const host = String(req.headers.host || '');
  if (host) return requestScheme(req) + host;
  // No Host header (a raw HTTP/1.0 client): fall back to what we bound to, and
  // say so rather than inventing a public name.
  return 'http://' + (HOST === '0.0.0.0' ? '127.0.0.1' : HOST) + ':' + PORT;
}

/* Everything a page or client needs to address this hub. `source` says which
 * rule produced it, so a deployment can tell "I set this" from "we guessed
 * from the Host header" instead of trusting a number silently. */
function deploymentInfo(req) {
  const base = requestHost(req);
  return {
    base,
    apiBase: base + '/v1',
    wsBase: base.replace(/^http/, 'ws'),
    listenHost: HOST,
    listenPort: PORT,
    ipLookup: IP_LOOKUP_URL,
    source: PUBLIC_URL_OVERRIDE ? 'GLM_PUBLIC_URL' : (TRUST_PROXY ? 'request host (proxy headers trusted)' : 'request Host header'),
    note: PUBLIC_URL_OVERRIDE
      ? 'set by GLM_PUBLIC_URL; the hub does not try to guess its outside name'
      : 'derived from the request, so it is correct wherever the hub is deployed; set GLM_PUBLIC_URL if a reverse proxy hides the real name',
  };
}

/* ── upstream (what /v1/chat/completions forwards to) ──────────────────────
 * Deliberately opt-in: with no GLM_UPSTREAM set, the hub keeps refusing with
 * 501 rather than guessing where to send chat traffic. The credential is
 * optional too — some upstreams (a local gateway) accept anonymous calls;
 * the hub only adds the Authorization header when GLM_UPSTREAM_KEY is set.
 * The chat path is fixed by the upstream sites: /api/v2/chat/completions
 * on chat.z.ai, /api/v1/chat/completions on chatglm.cn. */
const UPSTREAM = {
  url: process.env.GLM_UPSTREAM || '',
  key: process.env.GLM_UPSTREAM_KEY || '',
  timeoutMs: Number(process.env.GLM_UPSTREAM_TIMEOUT || 30000),
};

/* ── egress routing ────────────────────────────────────────────────────────
 * GLM_EGRESS_ROUTES=host:port[,host:port…] — SOCKS5 endpoints a chat call may
 * be tunnelled through, tried round-robin. Empty (the default) means no routes
 * and every call goes direct, exactly as before: routing is a thing the
 * operator turns on, not a behaviour that can leak in from a stray variable.
 *
 * GLM_EGRESS_MODE=direct|proxy|tor decides whether routing happens at all and
 * what it is called. `direct` forces it off even when routes are configured;
 * `proxy` and `tor` use the same hand-written client and differ only in the
 * label, because a Tor circuit is a SOCKS5 endpoint like any other — nothing
 * here speaks the Tor control protocol, so claiming more would be a lie.
 *
 * A route whose handshake fails is skipped for GLM_EGRESS_DEAD_MS (60 s), the
 * same dead-proxy bookkeeping a WAF proxy rotation uses, then retried. Set
 * GLM_EGRESS_DEAD_MS=0 to disable the cooldown entirely.
 *
 * Error-rate health on top of the dead window (REQ-35/36): every call through a
 * route is recorded as an outcome — a response came back through the tunnel, or
 * it did not (handshake failed, request timed out, socket died). A route whose
 * recent outcomes fail at least GLM_EGRESS_ERROR_RATE of the last
 * GLM_EGRESS_MIN_SAMPLES is removed from rotation outright, because a route the
 * tunnel opens but that delivers nothing would otherwise sit in rotation
 * forever, merely "reachable". An upstream HTTP status is the upstream's
 * answer, not the route's: switching exits does not fix a 400. Removal is
 * memory-only — POST /egress/routes {action:"reinstate"} brings a route back,
 * and a restart clears every removal.
 */
const EGRESS_DEAD_MS = Math.max(0, Number(process.env.GLM_EGRESS_DEAD_MS || 60000) || 0);
/* Removal thresholds. GLM_EGRESS_ERROR_RATE is the share of recent calls a
 * route must fail (0 or less disables removal); GLM_EGRESS_MIN_SAMPLES is the
 * floor below which no verdict is made, so one unlucky call cannot remove a
 * route. */
const EGRESS_ERROR_RATE = Number(process.env.GLM_EGRESS_ERROR_RATE || 0.5);
const EGRESS_MIN_SAMPLES = Math.max(1, Number(process.env.GLM_EGRESS_MIN_SAMPLES || 8) || 8);
const EGRESS_WINDOW = 20;         // outcomes remembered per route
/* `pool@host:port` groups a route into a named pool; a plain `host:port` is in
 * `default`. Pools are tried in the order they first appear, round-robin inside
 * each — so a `tor@…,tor@…,proxy@…` list drains the Tor pool before the proxy
 * one, and a single unnamed list behaves exactly as it always did. There is no
 * SOCKS5 user/password in this client, so `@` is unambiguous. */
const EGRESS_ROUTES = String(process.env.GLM_EGRESS_ROUTES || '')
  .split(',').map((s) => s.trim()).filter(Boolean)
  .map((entry) => {
    const at = entry.indexOf('@');
    const pool = at > 0 ? entry.slice(0, at).trim() : 'default';
    const target = (at > 0 ? entry.slice(at + 1) : entry).trim();
    const cut = target.lastIndexOf(':');
    const host = cut > 0 ? target.slice(0, cut).replace(/^\[|\]$/g, '').trim() : '';
    const port = Number(cut > 0 ? target.slice(cut + 1) : '');
    return pool && host && Number.isInteger(port) && port > 0 && port < 65536
      ? { pool, host, port, deadUntil: 0, removedAt: null, recent: [] }
      : null;
  })
  .filter(Boolean);
const EGRESS_MODE = (() => {
  const asked = String(process.env.GLM_EGRESS_MODE || '').trim().toLowerCase();
  if (asked === 'direct' || asked === 'proxy' || asked === 'tor') {
    return asked === 'direct' || !EGRESS_ROUTES.length ? 'direct' : asked;
  }
  return EGRESS_ROUTES.length ? 'proxy' : 'direct';
})();

/* The shared pool of upstream bearer tokens. GLM_UPSTREAM_KEY is the operator's
 * credential; a token contributed through POST /upstream/keys is anybody's, and
 * the chat path prefers a live pool token over the env key. Two sources, because
 * a token only works against the upstream it was issued by. */
const UPSTREAM_KEY_SOURCES = ['z.ai', 'cn'];
/* The account pool (DECISION-09, the email+password kind). One account per
 * declared source; the login exchange is the OPERATOR'S declaration — a full
 * URL the hub POSTs {email, password} to and reads {token} back from, plus an
 * optional refresh URL it POSTs {} to with the held token as a bearer. The hub
 * knows no vendor's login contract and must not impersonate the consumer web
 * product (OOS-04): a wrong guess is the operator's to correct, never the
 * hub's to invent. Unset, the account sits `unconfigured` and says so —
 * nothing pretends. */
/* chat.z.ai's client tags an auth call with the session mode it wants: a
 * `session_mode=` query plus `X-WebUI-CSRF: 1` for token_v2/cookie_v2, none
 * for legacy (which optionally carries `X-Device-ID`). The hub sends what the
 * operator declared; `legacy` is the no-extra-headers shape. `z.ai` defaults to
 * `token_v2` because the live bundle's AuthPage chooses it when the site's
 * /api/config lists it (observed 2026-12-23); set `legacy` to turn it off. */
const SESSION_MODES = ['legacy', 'token_v2', 'cookie_v2'];
function declaredSessionMode(raw, fallback) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (SESSION_MODES.includes(s)) return s;
  log('ignoring unknown session mode "' + s + '"; using ' + fallback + ' (one of ' + SESSION_MODES.join(', ') + ')');
  return fallback;
}
/* The refresh cookie chat.z.ai's web session keeps in the browser: HttpOnly,
 * Secure, a 43-char value, about 30 days. With it the hub renews its own bearer
 * at the declared refresh URL with no password and no popup solve — proven
 * live 2026-12-26: content-type, x-webui-csrf, origin and this cookie are the
 * whole request; the bearer is not needed and the cookie is not rotated. Held
 * in memory only, like the password: never in the state file, state doc, /status
 * or a log. */
const REFRESH_COOKIE_NAME = '__Secure-owui_refresh';
function cookieValue(raw) {
  const v = String(raw || '').trim().replace(new RegExp('^' + REFRESH_COOKIE_NAME + '='), '').trim();
  return v.length >= 20 && v.length <= 4096 && !/[\s\x00-\x1f\x7f;]/.test(v) ? v : '';
}

const UPSTREAM_ACCOUNTS = [
  {
    id: 'z.ai',
    email: String(process.env.GLM_ZAI_ACCOUNT_EMAIL || '').trim(),
    password: String(process.env.GLM_ZAI_ACCOUNT_PASSWORD || '').trim(),
    refreshCookie: cookieValue(process.env.GLM_ZAI_REFRESH_COOKIE),
    loginUrl: String(process.env.GLM_ZAI_LOGIN_URL || '').trim(),
    refreshUrl: String(process.env.GLM_ZAI_REFRESH_URL || '').trim(),
    tokenField: String(process.env.GLM_ZAI_TOKEN_FIELD || 'token').trim(),
    sessionMode: declaredSessionMode(process.env.GLM_ZAI_SESSION_MODE, 'token_v2'),
  },
  {
    id: 'cn',
    email: String(process.env.GLM_CN_ACCOUNT_EMAIL || '').trim(),
    password: String(process.env.GLM_CN_ACCOUNT_PASSWORD || '').trim(),
    refreshCookie: cookieValue(process.env.GLM_CN_REFRESH_COOKIE),
    loginUrl: String(process.env.GLM_CN_LOGIN_URL || '').trim(),
    refreshUrl: String(process.env.GLM_CN_REFRESH_URL || '').trim(),
    tokenField: String(process.env.GLM_CN_TOKEN_FIELD || 'token').trim(),
    sessionMode: declaredSessionMode(process.env.GLM_CN_SESSION_MODE, 'legacy'),
  },
];
const ACCOUNT_RELOGIN_COOLDOWN_MS = Math.max(
  1000,
  Number(process.env.GLM_ACCOUNT_RELOGIN_COOLDOWN_MS || 5 * 60 * 1000) || 5 * 60 * 1000
);
/* Why the last login probe failed — module-level because accountRelogin sets
 * it and the contribute route reads it back for the visitor's checks list. */
let probeNote = '';
let probeStatus = 0;
let probeBadUrl = false;   // 404/405 from a JSON/plain answer: the URL is not a login endpoint
/* The upstream's own one-line reason from a login refusal, if it gave one a
 * person can read (`{"detail":"The captcha verification failed."}`). Never the
 * whole body: it can echo request fields, and a WAF page is HTML, not a reason. */
function refusalReason(answer) {
  if (!answer || typeof answer !== 'object') return '';
  const pick = [
    answer.detail,
    answer.message,
    answer.error && answer.error.message,
    answer.error,
  ];
  for (const v of pick) {
    if (typeof v === 'string' && v.trim()) {
      return v.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 140);
    }
  }
  return '';
}
/* How long a token the upstream refused is held before it is tried again: long
 * enough that a refusal is not re-spent on every poll, short enough that a
 * token that was only throttled comes back on its own. */
const UPSTREAM_KEY_DEAD_MS = 10 * 60 * 1000;
/* The gate's one live probe. Bounded so a contributed token cannot hold the
 * contribution open for the whole request timeout. */
const UPSTREAM_KEY_PROBE_MS = 5000;

/* Per-caller limit on chat: at most CHAT_CONCURRENCY requests in flight for one
 * identity, and after a refusal that identity waits CHAT_COOLDOWN_MS before it
 * may try again. One counter per person (or per role, or per IP when nobody is
 * signed in) in memory — the pool entries are the scarce resource, and a caller
 * with four open requests is already holding a quarter of the upstream's
 * attention. A cooldown exists so a client that ignores the 429 cannot simply
 * spin; it does not extend on repeat refusals. */
const CHAT_CONCURRENCY = Math.max(1, Number(process.env.GLM_CHAT_CONCURRENCY || 4) || 4);
const CHAT_COOLDOWN_MS = Math.max(0, Number(process.env.GLM_CHAT_COOLDOWN_MS || 5000) || 0);
// Recent conversations kept for /status: enough to answer "whose chat was
// that", small enough to serialize on every admin poll.
const CHAT_LEDGER = 200;
// Characters of one conversation the hub will replay on a continuation. A
// client that sends only its new turn gets this much of the past prepended;
// past that the oldest turns fall off, exactly as a context window would. The
// ceiling is arithmetic, not hope: 200 chats × this many characters is what the
// process can be made to hold.
const CHAT_KEEP_CHARS = Math.max(0, Number(process.env.GLM_CHAT_KEEP_CHARS || 6000) || 0);
// A chat request body carries the caller's own conversation, the one body that
// is legitimately large: the generic 64 KB cap is ~16k characters, under the
// history the hub itself replays (CHAT_KEEP_CHARS) and far under the 128k
// context. A flat 1 MB ceiling, no knob - one more setting to misconfigure is
// not worth it. Over it, 413, never a truncated body.
const CHAT_BODY_LIMIT = 1024 * 1024;
const HUB_CHAT_ID = /^chat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/* A donation is verified by an outbound call to Aliyun, so a partner pasting a
 * hundred values turns into a hundred exchanges in flight. Cap how many one
 * caller may have verifying at once; the refusal records nothing and spends
 * nothing. Values that are not captcha-shaped never reach the network, so this
 * only ever bites a caller who is sending something that looks like a real
 * param — the exact case worth bounding. */
const DONATE_CONCURRENCY = Math.max(1, Number(process.env.GLM_DONATE_CONCURRENCY || 4) || 4);
const DONATE_RETRY_AFTER_S = 2;
const LOGIN_LIMIT = Math.max(1, Number(process.env.GLM_LOGIN_LIMIT || 15) || 15);
const LOGIN_WINDOW_MS = Math.max(1000, Number(process.env.GLM_LOGIN_WINDOW_MS || 60000) || 60000);

/* ── the human-captcha sign-in gate ────────────────────────────────────────
 * Off by default, because the Aliyun widget needs a real browser on the
 * network (no check suite can solve it, and a deploy that cannot reach Aliyun
 * would lock everyone out). GLM_LOGIN_CAPTCHA=1 turns it on for every role:
 * POST /session then needs a captcha ticket, and a ticket only exists after a
 * param has been exchanged with Aliyun. Off means today's key-only sign-in is
 * byte-for-byte unchanged.
 *
 * Honest ceiling: tickets are proof for this process and nothing more, so a
 * deploy that never reaches Aliyun cannot sign anyone in. That is the trade
 * the operator makes by switching it on, and the hub says so on /config. */
const LOGIN_CAPTCHA = /^(1|true|yes|on)$/i.test(String(process.env.GLM_LOGIN_CAPTCHA || ''));
const CHAT_AUTH = String(process.env.GLM_CHAT_AUTH || 'required').toLowerCase();
const PARTNER_GONE_TTL_MS = Math.max(1000, Number(process.env.GLM_PARTNER_GONE_TTL_MS || 5 * 60 * 1000) || 5 * 60 * 1000);
const SAVE_DEBOUNCE_MS = Math.max(0, Number(process.env.GLM_SAVE_DEBOUNCE_MS || 150) || 0);

/* Request signing for the z.ai wire format, as the site's own client computes
 * it: an HMAC-SHA256 over a sorted
 * `requestId,timestamp,user_id` string plus the base64 prompt, keyed by a
 * time-bucketed key derived from a fixed salt. The salt is the one the site's
 * client ships; it is overridable because a deploy that talks to a different
 * origin will need its own. Until a real credential exists this is the only
 * part of the wire format that can be checked offline. */
const SIGN_SALT = process.env.GLM_SIGN_SALT || 'key-@@@@)))()((9))-xxxx&&&%%%%%';
const SIGN_BUCKET_MS = 300000;

/* The upstream key is a bearer token; the signature needs the account id from
 * inside it. A JWT carries `id` in its payload, a non-JWT yields '' — the
 * site's client behaves the same way when a token won't decode. */
function userIdFromToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload.id === 'string' ? payload.id : '';
  } catch { return ''; }
}

function randomUuid() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-'
    + hex.slice(16, 20) + '-' + hex.slice(20);
}

/* One message's text, whatever shape it arrived in. */
function textOf(m) {
  const c = m && m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
  return '';
}

/* The prompt the signature covers: the upstream flattens the messages, so the
 * signature stays valid whatever the message shape was. */
function promptOf(messages) {
  return (Array.isArray(messages) ? messages : []).map(textOf).filter(Boolean).join('\n\n').trim();
}

/* What the site's own request carries that a bare fetch does not: the page's
 * origin, the language and the browser's agent. Shapes only, the same way
 * FE_VERSION is a shape — never a credential. */
const ZAI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
function browserShapedHeaders(origin) {
  const h = { 'accept-language': 'en-US', accept: '*/*', 'user-agent': ZAI_UA };
  if (origin) h.origin = origin;
  return h;
}

/* The completion body's fixed parts in the site's 1.2.126 v2 shape
 * (ChatPage-Co3EE6gT.js, read 2026-12-30): the params from /api/models (all
 * three catalog bases list the same values), and one random session_id per
 * hub process for the uuid the site keeps in localStorage - an id, not a
 * browser fingerprint. */
const ZAI_CHAT_PARAMS = { max_tokens: 128000, temperature: 1, top_p: 0.95 };
const ZAI_SESSION_ID = randomUuid();

/* The site's own client sends the timestamp it signed in the URL query as
 * `…&signature_timestamp=<js>` (ChatPage-*.js; a browser-captured param
 * replayed from node without the query was refused `verify_failed`,
 * 2026-12-26). So the signature, its timestamp and the query carrying it are
 * built in one place and travel together. The site's other device fields
 * (screen_*, timezone, referrer…) are NOT sent: the hub has no browser to read
 * them from, and inventing them would be a fabricated fingerprint. */
function signZai(prompt, token) {
  const timestamp = String(Date.now());
  const userID = userIdFromToken(token);
  const requestId = randomUuid();
  const bucket = Math.floor(Date.now() / SIGN_BUCKET_MS);
  const wKey = createHmac('sha256', SIGN_SALT).update(String(bucket)).digest('hex');
  const dataToSign = 'requestId,' + requestId + ',timestamp,' + timestamp
    + ',user_id,' + userID
    + '|' + Buffer.from(prompt, 'utf8').toString('base64')
    + '|' + timestamp;
  return {
    signature: createHmac('sha256', wKey).update(dataToSign).digest('hex'),
    timestamp,
    query: 'timestamp=' + timestamp + '&requestId=' + requestId
      + '&user_id=' + encodeURIComponent(userID)
      + '&user_agent=' + encodeURIComponent(ZAI_UA) + '&language=en-US'
      + '&signature_timestamp=' + timestamp,
  };
}

/* The chat URL the site actually calls: the declared path plus the query the
 * signature was computed against. */
function signedPath(path, signed) {
  return path + (path.includes('?') ? '&' : '?') + signed.query;
}


/* ── the model catalog ─────────────────────────────────────────────────────
 * The person asked for model ids that say where they go and what they do:
 *   <source>/<base>[-suffix]   source: z.ai (chat.z.ai, overseas) or
 *                                      cn   (chatglm.cn)
 *                              base: glm-5.3, glm-5.4, glm-5.3-flash (the
 *                              live chat.z.ai /api/models capture, model-id.txt)
 *                              suffix: -think (thinking on), -search (web
 *                              search on), -deepresearch (deep research on)
 * Aliases are additive: a bare base name resolves to its z.ai entry so older
 * clients never break. Suffixes are validated, unknown ones refused.
 * The wire shape each suffix sets is read off chat.z.ai's own client
 * (ChatPage-*.js, 2026-12-20): -search adds "advanced-search" to mcp_servers,
 * -deepresearch sets features.flags ["deep_research"] and turns search on with
 * it. Upstream still gates both per account, so the hub does not promise the
 * effect: /v1/models labels the flags as declared. */
const SUFFIXES = [
  { name: '-think', feature: 'thinking' },
  { name: '-search', feature: 'web_search' },
  { name: '-deepresearch', feature: 'deep_research' },
];
const SOURCES = CONFIG.upstream.sources;
const BASE_MODELS = ['glm-5.3', 'glm-5.4', 'glm-5.3-flash', ...CONFIG.models.extraBases];

function buildCatalog() {
  const out = [];
  for (const base of BASE_MODELS) {
    out.push({ id: 'z.ai/' + base, source: 'z.ai', base, features: [] });
    out.push({ id: 'cn/' + base, source: 'cn', base, features: [] });
    for (const s of SUFFIXES) {
      out.push({ id: 'z.ai/' + base + s.name, source: 'z.ai', base, features: [s.feature] });
      out.push({ id: 'cn/' + base + s.name, source: 'cn', base, features: [s.feature] });
    }
  }
  return out;
}
const CATALOG = buildCatalog();

/* Parse `<source>/<upstream id>[-suffix]` without consulting the catalog.
 *
 * The split is from the RIGHT because the upstream keeps adding words to its
 * own model names (`-max`, `-air`, …). A parser that split from the left, or
 * one that required the base to be in BASE_MODELS, would refuse a model the
 * upstream actually serves — which is the whole bug this replaces. */
function parseModelId(id) {
  const raw = String(id || '').trim();
  if (!raw) return null;
  let source = 'z.ai';
  let rest = raw;
  const slash = raw.indexOf('/');
  if (slash >= 0) {
    source = raw.slice(0, slash);
    rest = raw.slice(slash + 1);
    if (!SOURCES[source]) return null;
  }
  const features = [];
  let base = rest;
  for (;;) {
    const s = SUFFIXES.find((x) => base.endsWith(x.name));
    if (!s) break;
    if (!features.includes(s.feature)) features.push(s.feature);
    base = base.slice(0, -s.name.length);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)) return null;
  return { source, rest, base, features };
}

/* The catalog is the published list, not an allow-list: an id outside it still
 * forwards (labelled `known: false`) instead of being refused, because the
 * upstream is the authority on which models exist. Two guards keep that from
 * becoming "forward anything": the source must be one this hub speaks, and an
 * unknown base must start with `glm` — the family these endpoints serve. A name
 * outside both rules is pinned with GLM_MODEL_EXTRA, which puts it in CATALOG
 * and is matched exactly, so a pinned name is never re-split as base + suffix. */
function resolveModel(rawId) {
  const requested = String(rawId || '').trim();
  if (!requested) return null;

  const exact = CATALOG.find((m) => m.id === requested);
  if (exact) return { entry: exact, declared: exact.features.slice(), known: true };

  // A bare base is an alias for its z.ai entry, as it always was.
  const bare = CATALOG.find((m) => m.base === requested);
  if (bare) return { entry: bare, declared: [], known: true };

  const parsed = parseModelId(requested);
  if (!parsed) return null;

  const hit = CATALOG.find((m) => m.source === parsed.source && m.base === parsed.base
    && m.features.length === parsed.features.length
    && m.features.every((f) => parsed.features.includes(f)));
  if (hit) return { entry: hit, declared: parsed.features.slice(), known: true };

  if (!/^glm/i.test(parsed.base)) return null;
  return {
    entry: {
      id: parsed.source + '/' + parsed.rest,
      source: parsed.source,
      base: parsed.base,
      features: parsed.features,
    },
    declared: parsed.features.slice(),
    known: false,
  };
}


/* ── state ────────────────────────────────────────────────────────────────
 * No database: config is a constant layer and the people directory plus the
 * minted-token pool live in one JSON file when GLM_STATE_FILE is set. Sessions,
 * jobs, chats and in-flight counters stay right here — a restart is meant to
 * drop them, and a file with credentials in it would be worse than one without. */

const state = {
  started: Date.now(),
  partners: new Map(),          // id -> {id, ip, proto, mints, lastSeen, state, socket, since}
  served: 0,
  inflight: 0,
  failed: 0,
  consumed: 0,
  expired: 0,
  tokens: [],                   // pool entries: {id, at, expiresAt, partnerId, size}
  waiters: [],                  // chats waiting on a fresh mint, FIFO: {resolve, done, timer}
  /* Contributed upstream bearer tokens, hash -> {id, source, key, addedBy, at,
   * uses, lastUsed, health, fails, deadUntil, jwt, sub}. Memory only and
   * deliberately never in saveState()/the state file: a single-use captcha param
   * may sit on disk, an account credential may not — a copy of the file would be
   * a set of working accounts. The token is never logged, echoed or returned;
   * every response carries the 8-char id only. */
  upstreamKeys: new Map(),
  /* The email+password accounts (DECISION-09). At startup every declared
   * account sits `unconfigured` (nothing was given) or `unverified` (given but
   * not tried); the first upstream refusal on its kind tries the declared
   * login exchange, and a token the exchange returns is held here after that.
   * Memory is where the run's live token lives; the email and password are
   * env-only and are never written down by the hub. */
  upstreamAccounts: new Map(),
  /* The same kind, contributed by any signed-in visitor (the token pool's
   * open door, for accounts): keyed by a hash of email+password, many per
   * source, memory only — the password exists to be re-logged with and is
   * therefore never serialised, never shown, never logged. The login
   * exchange is still the operator's env declaration per source; a
   * contributor brings credentials, never a contract. */
  contributedAccounts: new Map(),
  donated: [],                  // partner-donated tokens/sessions, with verification status
  donatedSeq: 0,
  donateThrottled: 0,           // donations refused because that caller was already verifying
  verifying: new Map(),         // chatKey -> count of Aliyun exchanges in flight
  chats: new Map(),             // chat_id -> {id, who, tag, model, at, status}: the tracer
  people: new Map(),            // person name -> {name, role, key, at, uses}
  chat: { requests: 0, ok: 0, failed: 0, throttled: 0, poolSpent: 0, lastModel: null, lastStatus: null, lastAt: null, byModel: {}, toolCalls: 0, zeroToken: 0 },
  captchaChecks: [],          // every Aliyun exchange attempted, with its outcome
  /* The registry's operator state: which sources are halted, the order the chain
   * tries them in, and whether the chain is automatic or pinned. Memory-only,
   * like the feature toggles beside it — a restart returns to the declared
   * order and "nothing halted" rather than to a setting nobody can see. */
  captchaRegistry: {
    mode: 'auto',                              // 'auto' | 'manual'
    pin: null,                                 // source id, manual mode only
    order: CAPTCHA_SOURCES.map((s) => s.id),
    halted: new Set(),                         // source ids the operator stopped
    mints: new Map(),                          // source id -> params minted
    checks: new Map(),                         // source id -> {checked, valid, invalid, unverified, lastAt, lastStatus}
  },
  features: {
    // Defaults applied to every chat request; a model suffix can turn one on
    // for a single call. There is deliberately no persist_history here: the
    // upstream client keeps that toggle to gate its own conversation store,
    // and this hub has none, so a switch for it would only ever be decoration.
    web_search: false,
    enable_thinking: true,
    preview_mode: false,
  },
  /* Where outbound chat traffic goes, and the single object /status and the
   * panel read. `mode` is the whole truth: 'direct' means nothing is routed
   * (no routes, or GLM_EGRESS_MODE=direct); 'proxy'/'tor' mean each chat call
   * picks a live route in turn. `routes`/`dead`/`removed` are counts, the
   * candidates detail comes from egressView(), `lastError` is the last routing
   * failure, and `note` says in words what routes and what stays direct. Never
   * claim routing a call did not get: the per-response label is x-glm-egress,
   * not this object. */
  egress: { mode: EGRESS_MODE, routes: EGRESS_ROUTES.length, dead: 0, removed: 0, lastError: null, note: '' },
  sessions: new Map(),          // sid -> {role, created, lastSeen}
  expiredSessions: 0,           // sign-ins that aged out, counted not dropped
  jobs: new Map(),              // jobId -> {id, partnerId, sentAt, timer}
  usage: new Map(),             // chatKey -> {active, until}: the per-caller limit
  loginAttempts: new Map(),     // addr -> {count, resetAt}: failed /session throttle
};

/* ── sessions ────────────────────────────────────────────────────────────── */

const ROLES = new Set(['user', 'partner', 'admin', 'superadmin']);

/* Admin-level privilege: superadmin is admin plus the extras below, so every
 * gate that says "admin" asks this instead of comparing the string. */
const ADMINISH = new Set(['admin', 'superadmin']);
function isAdminish(role) { return ADMINISH.has(role); }

/* ── identity: a key registry ─────────────────────────────────────────────
 * Roles used to be self-declared, so anyone reaching the port could claim
 * admin. Now a role that carries privilege needs its key.
 *
 *   GLM_KEYS=partner:some-secret,admin:another-secret
 *
 * user is deliberately open: lending your own IP is voluntary and grants no
 * access to anyone else's. partner and admin always need a key. If the
 * operator didn't supply one, the hub generates a random key at startup and
 * prints it — so the default is unguessable rather than blank. */
const KEY_ROLES = ['partner', 'admin', 'superadmin'];

/* ── the "database": one JSON document, and it never holds a key ───────────
 * There is no server and no schema here on purpose — the people directory, the
 * seeded superadmin and the minted-token pool live in one file, rewritten on
 * every change. A key is stored as a scrypt hash with a per-person salt, so a
 * leaked copy is a list of names rather than a set of working credentials. (A
 * pool entry's `param` is a single-use Aliyun answer, not a key; it is there
 * because a pool that cannot survive a restart is not much of a pool.) Keys
 * that come from the environment (GLM_KEYS, GLM_PEOPLE, GLM_SUPERADMIN) are the
 * operator's own secret store and are never copied into the file. */
const STATE_FILE = String(process.env.GLM_STATE_FILE || '').trim();
/* An optional second sink for the same document: a SQLite file, so an operator
 * who needs to query the directory can, without the JSON file being parsed by
 * hand. It is not a replacement — GLM_STATE_FILE keeps working as before, and
 * both are written on every save. `node:sqlite` ships with the runtime, so this
 * costs no dependency; the require is deferred and wrapped so an older Node
 * refuses at startup with a reason instead of crashing on an import. */
const STATE_DB = String(process.env.GLM_STATE_DB || '').trim();
let stateDb = null;

/* One read for both sinks. With both set, the newer `savedAt` wins: they are
 * written together on every save, so a disagreement means one write failed, and
 * the newer document is the one that survived. Never merges — a merge would
 * resurrect what the other store deliberately dropped (a revoked person). */
function readStateDoc() {
  let fromFile = null;
  if (STATE_FILE) {
    try { fromFile = JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* absent or not JSON */ }
  }
  let fromDb = null;
  if (stateDb) {
    try {
      const row = stateDb.prepare('SELECT doc FROM state WHERE k = ?').get('main');
      if (row && typeof row.doc === 'string') fromDb = JSON.parse(row.doc);
    } catch (e) {
      log('could not read the state DB (' + (e && e.message) + '); ' + STATE_DB + ' was ignored');
    }
  }
  if (fromFile && fromDb) {
    const t = (d) => Number(d && d.savedAt) || 0;
    if (t(fromDb) > t(fromFile)) {
      log('state DB is newer than ' + STATE_FILE + '; using ' + STATE_DB);
      return fromDb;
    }
    return fromFile;
  }
  return fromFile || fromDb;
}

function openStateDb() {
  if (!STATE_DB) return null;
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
  } catch (e) {
    log('GLM_STATE_DB is set but this Node has no node:sqlite (' + (e && e.message) + '): '
      + 'Node 22.5+ is needed, or unset GLM_STATE_DB to keep GLM_STATE_FILE as the only store');
    process.exit(1);
  }
  try {
    const db = new DatabaseSync(STATE_DB);
    // One row, one document: the doc is already the contract between the hub
    // and the state file, so the table stores it rather than re-modelling it.
    db.exec('CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, doc TEXT NOT NULL, saved_at INTEGER NOT NULL)');
    return db;
  } catch (e) {
    log('GLM_STATE_DB could not be opened (' + (e && e.message) + '): ' + STATE_DB);
    process.exit(1);
  }
}

function hashKey(key, salt) {
  return scryptSync(String(key), Buffer.from(salt, 'hex'), 32).toString('hex');
}

function makeCredential(key) {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: hashKey(key, salt) };
}

/* The file is input: a hand-edited salt would make scrypt throw on every
 * sign-in, so a stored credential is shape-checked before it is ever used. */
function validCred(salt, hash) {
  return typeof salt === 'string' && typeof hash === 'string'
    && /^[0-9a-f]{32}$/.test(salt) && /^[0-9a-f]{64}$/.test(hash);
}

function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/* One person against one presented key. `hash` is the normal case; a plaintext
 * `key` only exists for a person pinned in the environment. */
function credentialMatches(o, key) {
  if (!o || typeof key !== 'string') return false;
  if (o.hash) {
    if (!o.salt) return false;
    const a = Buffer.from(hashKey(key, o.salt), 'hex');
    const b = Buffer.from(o.hash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
  return sameText(o.key, key);
}

/* The seed is read before the role keys are decided: an account already on file
 * means no fresh superadmin key should be generated, or the operator would be
 * handed a second key that duplicates the role and is not the durable one. */
function readSeed() {
  const parsed = readStateDoc();
  const s = parsed && parsed.seed;
  if (s && validCred(s.salt, s.hash)) return s;
  return null;
}

// The DB sink is opened before anything reads state: the seed probe below goes
// through readStateDoc(), which reads from both sinks.
stateDb = openStateDb();
const seedOnFile = readSeed();const SEED_ON_FILE = seedOnFile && String(seedOnFile.name || 'root') === SUPERADMIN_NAME
  ? seedOnFile : null;

const KEYS = new Map();
for (const part of String(process.env.GLM_KEYS || '').split(',')) {
  const t = part.trim();
  if (!t) continue;
  const i = t.indexOf(':');
  if (i < 1) continue;
  const role = t.slice(0, i).trim().toLowerCase();
  const key = t.slice(i + 1).trim();
  if (ROLES.has(role) && key) KEYS.set(role, key);
}

const GENERATED = new Map();
for (const role of KEY_ROLES) {
  if (!KEYS.has(role)) {
    // A superadmin already on file is the account; generating another key here
    // would be a second valid one, printed once and then forgotten.
    if (role === 'superadmin' && !process.env.GLM_SUPERADMIN && SEED_ON_FILE) continue;
    const k = 'glm-' + role + '-' + randomBytes(12).toString('hex');
    KEYS.set(role, k);
    GENERATED.set(role, k);
  }
}

/* Seed the superadmin account. The order is deliberate: GLM_SUPERADMIN wins (a
 * key that survives a restart), then GLM_KEYS, then a generated key, then the
 * account already in the state file. Either way it is a real entry in the people
 * registry, so its name rides on sessions, mint sockets and donations. */
const SUPERADMIN_SEED_KEY = String(process.env.GLM_SUPERADMIN || '').trim();
const SUPERADMIN_KEY = SUPERADMIN_SEED_KEY || KEYS.get('superadmin') || '';
if (SUPERADMIN_SEED_KEY) KEYS.set('superadmin', SUPERADMIN_SEED_KEY);
const SUPERADMIN_SOURCE = SUPERADMIN_SEED_KEY ? 'GLM_SUPERADMIN'
  : GENERATED.has('superadmin') ? 'generated at startup'
  : KEYS.has('superadmin') ? 'GLM_KEYS'
  : 'the state file';

/* A role needs a key if anything could authenticate it: a role key, or a person
 * holding that role (a superadmin restored from the file has no role key). */
function needsKey(role) {
  if (KEYS.has(role)) return true;
  for (const o of state.people.values()) if (o.role === role) return true;
  return false;
}

/* Constant-time, one-way compare, so a wrong key leaks no timing about the right
 * one and the right one is never anywhere in memory as written. */
function checkKey(role, given) {
  // Any credential registered for the role grants it: the role's own GLM_KEYS
  // key, or a person's (hashed, or plaintext when it was pinned in the
  // environment). A role with nothing registered at all (user) stays open.
  // ponytail: one scrypt per person per attempt. Deliberately slow to *verify*,
  // so an unauthenticated caller pays too — this hub has no rate limiter, so put
  // one in the proxy if the directory ever grows past a handful of people.
  let registered = false;
  const roleKey = KEYS.get(role);
  if (roleKey) {
    registered = true;
    if (sameText(roleKey, given)) return true;
  }
  for (const o of state.people.values()) {
    if (o.role !== role) continue;
    registered = true;
    if (credentialMatches(o, given)) return true;
  }
  // The top role is never open by accident: a registry missing its superadmin
  // (a hand-edited file, a seed that failed to load) must lock, not widen.
  if (role === 'superadmin' && !registered) return false;
  return !registered;   // open role: no key exists to check
}

/* Which role a key belongs to, when the caller names none. The sign-in page is
 * one key field and no role list - a page that lists the roles tells every
 * visitor how many there are and what each may do - so the key itself names the
 * role. A person's own key names them; a role key names the role; anything else
 * is nobody, and must not fall through to the open role or every typo would be
 * a valid user session. */
function resolveKey(given) {
  if (typeof given !== 'string' || !given) return null;
  // ponytail: one scrypt per person per attempt, the same cost a role-named
  // sign-in already paid; a directory in the thousands wants a keyed lookup.
  for (const o of state.people.values()) {
    if (credentialMatches(o, given)) return { role: o.role, name: o.name };
  }
  for (const role of KEY_ROLES) {
    const k = KEYS.get(role);
    if (k && sameText(k, given)) {
      return { role, name: role === 'superadmin' ? SUPERADMIN_NAME : null };
    }
  }
  return null;
}

/* ── people: identity per person, not just per role ────────────────────────
 * The role registry says what a key can do; this says who holds it. Names are
 * the person's own word, not proof — the key is the proof. GLM_PEOPLE takes
 * name=role:key triples, comma-separated:
 *
 *   GLM_PEOPLE=alice=partner:s3cret,bob=admin:s3cret2
 *
 * Names join the session cookie, the mint socket and every donation, so the
 * admin panel can show who is behind each row instead of "partner". */
const PEOPLE_RE = /([A-Za-z0-9_.-]+)=(user|partner|admin|superadmin):([^,]+)/g;

/* ── the directory is mutable at runtime, and survives a restart ───────────
 * A revoked person's key stops working on the NEXT request, and their live
 * sessions and sockets are dropped with it — otherwise "revoked" would only
 * mean "until you reload". A key pinned in the environment always wins over
 * the file, so a restart cannot resurrect a revoked key from a stale copy. */

/* A person whose key came from outside the directory is not the file's to keep:
 * GLM_PEOPLE, GLM_SUPERADMIN or a superadmin key from GLM_KEYS. Revoking one
 * here would look like it worked while the key still authenticated. */
function pinnedReason(o) {
  if (o.seeded && o.name === SUPERADMIN_NAME) {
    return SUPERADMIN_SOURCE === 'the state file'
      ? o.name + ' is the seeded superadmin, kept in ' + STATE_FILE + '; it is the account of last resort and cannot be revoked or rotated from the API'
      : o.name + ' is the seeded superadmin (' + SUPERADMIN_SOURCE
        + '); change GLM_SUPERADMIN / GLM_KEYS and restart';
  }
  if (pinnedByEnv(o.name)) {
    return o.name + ' is pinned by GLM_PEOPLE; remove it there and restart';
  }
  return null;
}

function pinnedByEnv(name) {
  const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?:^|,)\\s*' + esc + '=').test(String(process.env.GLM_PEOPLE || ''));
}

/* Where a person's key actually lives, for the panel's Source column. "env"
 * means the key itself is the operator's and is not in the file; "seed" is the
 * superadmin in the state file; "file" and "memory" are the directory. */
/* What the persistence story is, in the words the panels show. */
function stateStoreLabel() {
  if (STATE_FILE && stateDb) return 'file + DB backed (GLM_STATE_FILE, GLM_STATE_DB)';
  if (STATE_FILE) return 'file-backed (GLM_STATE_FILE)';
  if (stateDb) return 'DB-backed (GLM_STATE_DB)';
  return 'memory only (set GLM_STATE_FILE or GLM_STATE_DB to keep it)';
}

function sourceOf(o) {
  if (pinnedByEnv(o.name)) return 'env (GLM_PEOPLE)';
  if (o.seeded && o.name === SUPERADMIN_NAME) {
    if (SUPERADMIN_SOURCE === 'the state file') return 'state file (seed)';
    if (SUPERADMIN_SOURCE === 'generated at startup') return 'generated key (printed once)';
    return 'env (' + SUPERADMIN_SOURCE + ')';
  }
  return STATE_FILE && stateDb ? 'state file / state DB' : STATE_FILE ? 'state file' : stateDb ? 'state DB' : 'memory';
}

function pinnedPerson(o) {
  return pinnedReason(o) !== null;
}

function loadState() {
  const parsed = readStateDoc();
  if (!parsed) return;
  let migrated = 0;
  const list = Array.isArray(parsed && parsed.people) ? parsed.people : [];
  // The file is input, so a salt or hash is checked before it is ever hashed
  // against: a hand-edited one would otherwise throw inside every sign-in.
  for (const o of list) {
    if (!o || !o.name || !ROLES.has(o.role)) continue;
    // v2 stores salt+hash; a v1 file kept the key itself, so hash it on the way
    // in and rewrite the file once. Old files keep working, without the keys.
    let cred = null;
    if (typeof o.hash === 'string' && typeof o.salt === 'string') {
      cred = validCred(o.salt, o.hash) ? { salt: o.salt, hash: o.hash } : null;
      if (!cred) log('ignoring a malformed credential for ' + o.name + ' in ' + STATE_FILE);
    } else if (o.key) { cred = makeCredential(String(o.key)); migrated++; }
    if (!cred) continue;
    state.people.set(o.name, {
      name: o.name, role: o.role, ...cred,
      at: Number(o.at) || Date.now(), uses: Number(o.uses) || 0,
      seeded: Boolean(o.seeded),
    });
  }
  const seed = parsed && parsed.seed;
  if (seed && validCred(String(seed.salt), String(seed.hash))) {
    const nm = String(seed.name || SUPERADMIN_NAME);
    if (!state.people.has(nm)) {
      state.people.set(nm, {
        name: nm, role: 'superadmin',
        salt: String(seed.salt), hash: String(seed.hash),
        at: Number(seed.at) || Date.now(), uses: Number(seed.uses) || 0,
        seeded: true,
      });
    }
  }
  if (list.length || seed) log('people directory loaded from ' + STATE_FILE + ' (' + Math.max(list.length, state.people.size) + ')');

  /* The pool rides in the same document. A file written before the pool was
   * persisted has no `tokens` key at all, which means an empty pool — never an
   * error. An entry whose TTL has passed is dropped rather than resurrected:
   * the param is already dead to Aliyun, and raising it would only be spent as
   * a refusal on the next chat. Counted, so the drop is not silent. Loaded
   * before the migration write below, or that write would save an empty pool
   * over the real one. */
  const now = Date.now();
  const pool = Array.isArray(parsed && parsed.tokens) ? parsed.tokens : [];
  let expiredOnLoad = 0;
  for (const t of pool) {
    if (!t || typeof t.param !== 'string' || !t.param) continue;
    // Age is capped by the current TTL as well as the stored expiresAt: a file
    // written under the old 30-minute TTL must not resurrect an old param.
    const loadedAt = Number(t.at) || now;
    const expiresAt = Math.min(Number(t.expiresAt) || loadedAt + TOKEN_TTL_MS, loadedAt + TOKEN_TTL_MS);
    if (expiresAt <= now) { expiredOnLoad++; continue; }
    state.tokens.push({
      id: typeof t.id === 'string' && t.id ? t.id : 'tok-' + newId(5),
      at: loadedAt,
      expiresAt,
      partnerId: t.partnerId || null,
      person: t.person || null,
      param: t.param,
      size: Number(t.size) || t.param.length,
      source: t.source || 'unknown',
      verified: t.verified === 'valid' || t.verified === 'invalid' ? t.verified : null,
    });
  }
  state.expired += expiredOnLoad;
  if (pool.length) {
    log('pool: ' + state.tokens.length + ' token(s) loaded from ' + STATE_FILE
      + (expiredOnLoad ? ', ' + expiredOnLoad + ' expired on the way' : ''));
  }

  if (migrated) {
    saveState();
    log(migrated + ' key(s) hashed on load; the file no longer holds any of them');
  }
}

/* Written on every mutation, not on every sign-in. One document carries the
 * people directory, the seeded superadmin and the minted-token pool — and
 * nothing else: sessions, jobs and in-flight counters die with the process on
 * purpose. The seeded superadmin gets its own block rather than a row in
 * `people`, because it is not the directory's to drop — and `people` is exactly
 * the set a revoke can delete. A pool entry's `param` is a single-use Aliyun
 * answer, not a key; it is written because a pool that cannot survive a restart
 * is the gap this file exists to close. */
let saveTimer = null;

function saveState() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!STATE_FILE && !stateDb) return;
  const doc = buildStateDoc();
  if (STATE_FILE) {
    const tmp = STATE_FILE + '.tmp';
    try {
      // 0600 anyway: the file is a directory of names, a place to guess at
      // hashes and a set of live captcha answers, and nothing else on the box
      // needs it.
      writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, STATE_FILE);
    } catch (e) {
      log('could not write the state file (' + (e && e.message) + '); the directory and pool are memory-only');
    }
  }
  if (stateDb) {
    /* The DB is the same document, not a second source of truth: one row, one
     * JSON string, replaced on every save. Same failure rule as the file — a
     * store that cannot be written says so and the hub keeps running on memory,
     * because refusing to serve the site over a persistence error is worse than
     * losing the pool. */
    try {
      const at = Number(doc.savedAt) || Date.now();
      stateDb.prepare('INSERT INTO state (k, doc, saved_at) VALUES (?, ?, ?) '
        + 'ON CONFLICT(k) DO UPDATE SET doc = excluded.doc, saved_at = excluded.saved_at')
        .run('main', JSON.stringify(doc), at);
    } catch (e) {
      log('could not write the state DB (' + (e && e.message) + '); ' + STATE_DB + ' is now stale');
    }
  }
}

/* The one document both sinks carry. Extracted so the JSON file and the SQLite
 * row can never disagree about what the state is. */
function buildStateDoc() {
  let seed = null;
  const people = [];
  for (const o of state.people.values()) {
    if (o.seeded && o.name === SUPERADMIN_NAME) {
      if (o.hash && o.salt) seed = { name: o.name, salt: o.salt, hash: o.hash, at: o.at, uses: o.uses };
      continue;
    }
    if (pinnedPerson(o)) continue;          // the environment's to keep, not the file's
    if (!o.hash || !o.salt) continue;       // only hashed credentials are written
    people.push({ name: o.name, role: o.role, salt: o.salt, hash: o.hash, at: o.at, uses: o.uses });
  }
  const doc = { version: 2, savedAt: Date.now(), people };
  if (seed) doc.seed = seed;
  // Only entries still inside their TTL: a dead one would be dropped on the
  // next load anyway, so writing it would only make the file briefly untrue.
  const now = Date.now();
  doc.tokens = state.tokens
    .filter((t) => !t.expiresAt || t.expiresAt > now)
    .map((t) => ({
      id: t.id, at: t.at, expiresAt: t.expiresAt, partnerId: t.partnerId || null,
      person: t.person || null, param: t.param, size: t.size, source: t.source || 'unknown',
      // A proven entry keeps its verdict across a restart; absence (null) is
      // "never exchanged", which is not the same as "unproven but expired".
      verified: t.verified || null,
    }));
  return doc;
}

function scheduleSaveState() {
  if (!STATE_FILE && !stateDb) return;
  if (SAVE_DEBOUNCE_MS === 0) { saveState(); return; }
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveState(); }, SAVE_DEBOUNCE_MS);
  if (saveTimer.unref) saveTimer.unref();
}

function flushState() {
  if (saveTimer) saveState();
}

function revokePerson(name) {
  const person = state.people.get(name);
  if (!person) return { ok: false, reason: 'no person named ' + name };
  if (pinnedPerson(person)) {
    return { ok: false, reason: 'cannot revoke: ' + pinnedReason(person) };
  }
  state.people.delete(name);
  let sessions = 0;
  for (const [sid, s] of state.sessions) {
    if (s.name === name) { state.sessions.delete(sid); sessions++; }
  }
  let sockets = 0;
  for (const p of state.partners.values()) {
    if (p.person === name && p.socket) { p.socket.close(1008, 'access revoked'); sockets++; }
  }
  saveState();
  log('revoked ' + name + ' (' + person.role + '): ' + sessions + ' session(s), ' + sockets + ' socket(s) dropped');
  return { ok: true, name, role: person.role, sessions, sockets };
}

function rotatePerson(name) {
  const person = state.people.get(name);
  if (!person) return { ok: false, reason: 'no person named ' + name };
  if (pinnedPerson(person)) {
    return { ok: false, reason: 'cannot rotate: ' + pinnedReason(person).replace(/; (?:remove it there|change GLM_SUPERADMIN).*$/, '') };
  }
  // The new key exists in this response and nowhere afterwards: what is kept is
  // its hash, so a copy of the directory cannot be replayed as a sign-in.
  const key = 'glm-' + person.role + '-' + randomBytes(12).toString('hex');
  Object.assign(person, makeCredential(key));
  person.at = Date.now();
  // Every session dies with the old key, or a leaked cookie outlives the rotation.
  let sessions = 0;
  for (const [sid, s] of state.sessions) {
    if (s.name === name) { state.sessions.delete(sid); sessions++; }
  }
  saveState();
  log('rotated the key for ' + name + ' (' + person.role + '), ' + sessions + ' session(s) dropped');
  return { ok: true, name, role: person.role, key, sessions };
}

loadState();

/* The account pool needs an upstream to be an account for; declared accounts
 * for an unconfigured upstream are dead weight and are named as such. */
for (const a of UPSTREAM_ACCOUNTS) {
  const configured = Boolean((a.email && a.password) || a.refreshCookie);
  state.upstreamAccounts.set(a.id, {
    source: a.id,
    email: a.email,
    password: a.password,
    refreshCookie: a.refreshCookie,
    loginUrl: a.loginUrl,
    refreshUrl: a.refreshUrl,
    tokenField: a.tokenField || 'token',
    sessionMode: a.sessionMode || 'legacy',
    configured,
    hasRefreshCookie: Boolean(a.refreshCookie),
    token: '',                       // the live session token, held in memory only
    tokenAt: null,
    health: configured ? 'unverified' : 'unconfigured',
    relogins: 0,
    refreshes: 0,
    lastStatus: null,
    reloginUntil: 0,
    note: configured
      ? 'configured; the session token is fetched by the declared login or the refresh cookie on first need'
      : 'no email/password or refresh cookie given (GLM_' + (a.id === 'z.ai' ? 'ZAI' : 'CN')
        + '_ACCOUNT_EMAIL / …_PASSWORD, GLM_…_REFRESH_COOKIE), so this account holds nothing',
  });
}

for (const m of String(process.env.GLM_PEOPLE || '').matchAll(PEOPLE_RE)) {
  const [, name, role, key] = m;
  // The environment wins over the file: a pinned person cannot be shadowed by
  // a key left behind in GLM_STATE_FILE.
  state.people.set(name, { name, role, key, at: Date.now(), uses: 0, pinned: true });
}

/* The seeded superadmin is ready the moment the hub starts. A key pinned with
 * GLM_SUPERADMIN always replaces whatever the file remembered; with nothing set,
 * an account already on file is kept (no new key, nothing printed), and only a
 * first run generates one and writes its hash back. */
const SEED_FROM_ENV = Boolean(SUPERADMIN_SEED_KEY)
  || (KEYS.has('superadmin') && !GENERATED.has('superadmin'));
if (SEED_FROM_ENV || (GENERATED.has('superadmin') && !state.people.has(SUPERADMIN_NAME))) {
  state.people.set(SUPERADMIN_NAME, {
    name: SUPERADMIN_NAME,
    role: 'superadmin',
    ...makeCredential(SUPERADMIN_KEY),
    at: Date.now(),
    uses: 0,
    seeded: true,
  });
}
// A generated seed is worthless after a restart unless its hash is on disk.
if (GENERATED.has('superadmin') && STATE_FILE) saveState();

function sign(sid) {
  return createHmac('sha256', SECRET).update(sid).digest('base64url');
}

function issueSession(role, name) {
  const sid = newId(16);
  state.sessions.set(sid, { role, name: name || null, created: Date.now(), lastSeen: Date.now() });
  return sid + '.' + sign(sid);
}

/* Returns {sid, role} or null. Signature is checked in constant time, and the
 * age is checked here rather than left to the cookie: Max-Age is a client-side
 * hint, so anything replaying a raw cookie header would otherwise keep a
 * session forever. A leaked cookie now dies on schedule whatever the client
 * claims. */
function readSession(cookieHeader) {
  if (!cookieHeader) return null;
  const m = /(?:^|;\s*)glm_sid=([^;]+)/.exec(cookieHeader);
  if (!m) return null;
  const [sid, mac] = decodeURIComponent(m[1]).split('.');
  if (!sid || !mac) return null;
  const want = Buffer.from(sign(sid), 'utf8');
  const got = Buffer.from(mac, 'utf8');
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  const s = state.sessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.created >= SESSION_TTL_MS) {
    state.sessions.delete(sid);
    state.expiredSessions++;
    return null;
  }
  s.lastSeen = Date.now();
  return { sid, role: s.role, name: s.name || null };
}

/* Sessions nobody has used in a whole TTL are gone. Without this the Map grows
 * for the life of the process: every sign-in leaves an entry nothing removes. */
function sweepSessions(now) {
  let moved = 0;
  for (const [sid, s] of state.sessions) {
    if (now - s.created >= SESSION_TTL_MS) { state.sessions.delete(sid); moved++; }
  }
  if (moved) {
    state.expiredSessions += moved;
    log(moved + ' session(s) expired (' + state.expiredSessions + ' total)');
  }
  return moved;
}

function countSessions() {
  return state.sessions.size;
}

/* ── helpers ─────────────────────────────────────────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function json(res, code, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); resolve(null); return; }
      parts.push(c);
    });
    req.on('end', () => {
      if (!parts.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); }
      catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function log(line) {
  const t = new Date().toISOString().slice(11, 19);
  console.log('[' + t + '] ' + line);
}

/* ── the Aliyun captcha check ──────────────────────────────────────────────
 * What the upstream sites do in-process (InitCaptchaV3 → arg → Verify-
 * CaptchaV3) needs their device-data generator. This hub instead runs
 * the real exchange against Aliyun's public API when the person asks for a
 * verification, so "valid" here means Aliyun actually answered. Nothing
 * invents a result: with no network or a wrong scene id, the status is
 * "unverified" with the reason, never a fabricated valid/invalid.
 *
 * Two transports, picked by configuration, never by guesswork:
 *   - signed: GLM_CAPTCHA_ACCESS_KEY + GLM_CAPTCHA_SECRET_KEY set. The hub
 *     calls VerifyIntelligentCaptcha (2023-03-05, ACS3-HMAC-SHA256) on the
 *     endpoint that matches the widget's region — the only path Aliyun
 *     accepts for a real verdict. A pass is VerifyResult === true AND
 *     VerifyCode === 'T001'; T002 (QPS fail-open) and T005 (test mode) are
 *     not passes, and an API-level error or timeout is "unverified", never
 *     valid and never a fake invalid (we do not follow Aliyun's fail-open
 *     advice: a login gate is exactly where failing open is wrong).
 *   - unsigned (no keys / one key): the legacy POST to `verifyUrl`, kept so
 *     a stub or an odd deploy still gets an honest answer. Aliyun refuses
 *     the real host unsigned; that refusal reads "unverified".
 *
 * The captchaVerifyParam the minter page returns is passed through unchanged
 * (as form field `CaptchaVerifyParam` when signed, as `data` when unsigned). */
const CAPTCHA_API_UNSIGNED = CONFIG.captcha.verifyUrl;
const CAPTCHA_SCENE_DEFAULT = CONFIG.captcha.scene;
const CAPTCHA_APPKEY = CONFIG.captcha.appkey;
const CAPTCHA_AK = String(CONFIG.captcha.accessKeyId || '').trim();
const CAPTCHA_SK = String(CONFIG.captcha.accessKeySecret || '').trim();
// The widget's client-side region decides the verify endpoint; Aliyun rejects
// a mismatch. GLM_CAPTCHA_VERIFY_HOST overrides it for a local stub.
const CAPTCHA_REGION_HOSTS = {
  sgp: 'captcha.ap-southeast-1.aliyuncs.com',
  'ap-southeast-1': 'captcha.ap-southeast-1.aliyuncs.com',
  cn: 'captcha.cn-shanghai.aliyuncs.com',
  'cn-shanghai': 'captcha.cn-shanghai.aliyuncs.com',
};
function signedCaptchaUrl() {
  if (!CAPTCHA_AK || !CAPTCHA_SK) return '';
  const raw = String(CONFIG.captcha.verifyHost || '').trim()
    || CAPTCHA_REGION_HOSTS[String(CONFIG.captcha.region || '').toLowerCase()] || '';
  if (!raw) return '';
  return (/^https?:\/\//i.test(raw) ? raw : 'https://' + raw).replace(/\/+$/, '') + '/';
}
const CAPTCHA_SIGNED_URL = signedCaptchaUrl();
const CAPTCHA_SIGNED = Boolean(CAPTCHA_SIGNED_URL);
const CAPTCHA_API = CAPTCHA_SIGNED_URL || CAPTCHA_API_UNSIGNED;

async function verifySignedCaptcha(param, scene, out) {
  const body = 'CaptchaVerifyParam=' + rfc3986(param) + '&SceneId=' + rfc3986(scene);
  const contentType = 'application/x-www-form-urlencoded';
  // x-acs-date must be UTC yyyy-MM-ddTHH:mm:ssZ within 15 min; the nonce must
  // be fresh per request. Content-type is signed too, exactly as the SDK signs
  // it (darabonba-openapi getCanonicalHeaders includes content-type).
  const signed = acs3Headers({
    url: CAPTCHA_SIGNED_URL,
    action: 'VerifyIntelligentCaptcha',
    version: '2023-03-05',
    body,
    contentType,
    accessKeyId: CAPTCHA_AK,
    accessKeySecret: CAPTCHA_SK,
    date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    nonce: randomBytes(16).toString('hex'),
  });
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(CAPTCHA_SIGNED_URL, {
      method: 'POST',
      headers: { ...signed.headers, authorization: signed.authorization },
      body,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await r.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch { /* non-json */ }
    const result = answer && answer.Result && typeof answer.Result === 'object' ? answer.Result : null;
    const code = answer && answer.Code !== undefined ? String(answer.Code) : '';
    const verifyCode = result && result.VerifyCode !== undefined ? String(result.VerifyCode) : '';
    const basis = code ? ' ' + code + (answer && answer.Message ? ' (' + answer.Message + ')' : '') : '';
    if (r.ok && answer && answer.Success === true && result) {
      if (result.VerifyResult === true && verifyCode === 'T001') {
        out.status = 'valid';
        out.detail = 'aliyun VerifyIntelligentCaptcha T001';
      } else if (result.VerifyResult === false) {
        out.status = 'invalid';
        out.detail = 'aliyun VerifyIntelligentCaptcha ' + (verifyCode || 'rejected') + ' (VerifyResult false)';
      } else {
        out.status = 'unverified';
        out.detail = 'aliyun VerifyIntelligentCaptcha ' + (verifyCode || 'no VerifyCode')
          + ': not T001, so not counted as a pass';
      }
    } else {
      // Non-2xx (403 permission, 500 internal), an API-level refusal, or a body
      // without Result: Aliyun never judged the token, so this is "unverified".
      out.status = 'unverified';
      out.detail = 'aliyun answered HTTP ' + r.status + basis;
    }
  } catch (e) {
    out.detail = 'network: ' + (e && e.name === 'AbortError' ? 'timed out after 8s' : 'could not reach ' + CAPTCHA_SIGNED_URL);
  }
  return out;
}

async function verifyCaptchaParam(param, sceneId) {
  const scene = sceneId || CAPTCHA_SCENE_DEFAULT;
  const out = { status: 'unverified', detail: '', checkedAt: Date.now(), scene };
  if (!param || typeof param !== 'string') {
    out.detail = 'no captchaVerifyParam supplied';
    return out;
  }
  if (CAPTCHA_AK && CAPTCHA_SK) {
    if (!CAPTCHA_SIGNED_URL) {
      out.detail = 'signed verify needs a known region (sgp or cn) or GLM_CAPTCHA_VERIFY_HOST';
      return out;
    }
    return verifySignedCaptcha(param, scene, out);
  }
  const body = new URLSearchParams({
    sceneId: scene,
    appkey: CAPTCHA_APPKEY,
    data: param,
  }).toString();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(CAPTCHA_API_UNSIGNED, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await r.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch { /* non-json */ }
    if (r.ok && answer && (answer.code === 100 || answer.code === '100')) {
      out.status = 'valid';
      out.detail = 'aliyun answered code 100';
    } else if (r.ok && answer && answer.code !== undefined) {
      out.status = 'invalid';
      out.detail = 'aliyun answered code ' + answer.code + (answer.msg ? ' (' + answer.msg + ')' : '');
    } else {
      out.detail = 'aliyun answered HTTP ' + r.status;
    }
  } catch (e) {
    out.detail = 'network: ' + (e && e.name === 'AbortError' ? 'timed out after 8s' : 'could not reach ' + CAPTCHA_API_UNSIGNED);
  }
  return out;
}

/* ── the source registry: what "live" means, and which source answers ──────
 * REQ-30 is the rule with teeth: live is NOT "not halted". A source whose scene
 * is empty (or whose account-wide settings are missing) is idle — it can be
 * listed, it just cannot be used, and the hub says so instead of sending a
 * widget that Aliyun would reject. Only a live source enters the chain. */
function captchaSourceById(id) {
  return CAPTCHA_SOURCES.find((s) => s.id === id) || null;
}

function sourceProblem(src) {
  if (!src) return 'no such source';
  // Halt lives in one place — the operator's set — so the declared list cannot
  // drift out of step with what /status reports.
  if (state.captchaRegistry.halted.has(src.id)) return 'halted by the operator';
  if (!src.scene) {
    return 'no scene configured for this source (set GLM_CAPTCHA_ZAI_SCENE or the matching variable)';
  }
  if (!CONFIG.captcha.appkey || !CAPTCHA_API) return 'the Aliyun account settings are incomplete';
  // A half-configured key pair is refused loudly instead of silently falling
  // back to the unsigned call that Aliyun will refuse anyway.
  if (Boolean(CAPTCHA_AK) !== Boolean(CAPTCHA_SK)) {
    return 'only one of GLM_CAPTCHA_ACCESS_KEY / GLM_CAPTCHA_SECRET_KEY is set; set both or neither';
  }
  // Both keys set but the region names no Aliyun endpoint: the signed call
  // cannot be made, and the unsigned URL is no substitute — so the source is
  // idle rather than claiming a live exchange that would answer unverified.
  if (CAPTCHA_AK && CAPTCHA_SK && !CAPTCHA_SIGNED_URL) {
    return 'signed verify needs a known region (sgp or cn) or GLM_CAPTCHA_VERIFY_HOST';
  }
  return '';
}

function sourceLive(src) {
  return sourceProblem(src) === '';
}

/* The chain in priority order, live sources only: the order is the operator's,
 * and the halted or unconfigured ones drop out rather than being skipped late. */
function captchaChain() {
  const reg = state.captchaRegistry;
  const ordered = reg.order
    .map((id) => captchaSourceById(id))
    .filter(Boolean);
  // A source declared after the order was built still belongs in the chain.
  for (const s of CAPTCHA_SOURCES) if (reg.order.indexOf(s.id) < 0) ordered.push(s);
  return ordered.filter(sourceLive);
}

/* Which source answers the next exchange. Manual mode pins one and stays pinned
 * even if the chain has others — an operator debugging a scene needs the answer
 * to come from what they chose. A pin that has since gone idle falls back to
 * the chain, and the fallback is reported, not hidden. */
function activeCaptchaSource() {
  const reg = state.captchaRegistry;
  if (reg.mode === 'manual' && reg.pin) {
    const pinned = captchaSourceById(reg.pin);
    if (sourceLive(pinned)) return { src: pinned, why: 'manual mode: pinned to ' + pinned.id };
    return {
      src: captchaChain()[0] || null,
      why: 'manual mode pinned ' + reg.pin + ' but it is not live (' + sourceProblem(pinned)
        + '), so the chain answered',
    };
  }
  const first = captchaChain()[0] || null;
  return { src: first, why: first ? 'auto mode: first live source is ' + first.id : 'no live source' };
}

/* One exchange, through the chain. Without an explicit scene the chain picks
 * the source; with one, an admin is probing a specific widget and that scene is
 * attributed to whichever source declares it. Whatever Aliyun answers is what
 * is recorded — this function invents nothing. */
async function exchangeCaptcha(param, sceneOverride) {
  const explicit = String(sceneOverride || '').trim();
  const chosen = explicit
    ? (CAPTCHA_SOURCES.find((s) => s.scene === explicit) || null)
    : activeCaptchaSource().src;
  const why = explicit ? 'explicit scene ' + explicit : activeCaptchaSource().why;

  if (!chosen && !explicit) {
    return {
      status: 'unverified',
      detail: 'no live captcha source: ' + why,
      checkedAt: Date.now(),
      scene: CONFIG.captcha.scene,
      source: null,
    };
  }
  const answer = await verifyCaptchaParam(param, explicit || chosen.scene);
  answer.source = chosen ? chosen.id : null;
  if (chosen) {
    const stat = state.captchaRegistry.checks.get(chosen.id)
      || { checked: 0, valid: 0, invalid: 0, unverified: 0 };
    stat.checked++;
    if (answer.status === 'valid') stat.valid++;
    else if (answer.status === 'invalid') stat.invalid++;
    else stat.unverified++;
    stat.lastAt = answer.checkedAt;
    stat.lastStatus = answer.status;
    state.captchaRegistry.checks.set(chosen.id, stat);
  }
  // A pool entry that just earned a verdict says so; "exists" and "proven" stay
  // two different claims (REQ-31).
  markPoolEntryVerified(param, answer.status);
  return answer;
}

/* A pool entry is a param that exists; it is not a param proven good. REQ-31 is
 * that distinction: minting records presence, and only an exchange records
 * validity. The verify route calls this so a proven entry says so, and an entry
 * nobody proved keeps saying "not exchanged". */
function markPoolEntryVerified(param, status) {
  if (!param || (status !== 'valid' && status !== 'invalid')) return 0;
  let marked = 0;
  for (const t of state.tokens) {
    if (t.param === param && t.verified !== status) {
      t.verified = status;
      t.verifiedAt = Date.now();
      marked++;
    }
  }
  if (marked) scheduleSaveState();
  return marked;
}


/* A donated value may be the captchaVerifyParam the minter page returns
 * (wrapped in JSON) or a bare device token. Only the former can be exchanged
 * with Aliyun, so the shape is checked before anything is claimed. */
function captchaParamFrom(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const o = JSON.parse(raw);
      const p = o && (o.captchaVerifyParam || o.param || o.data);
      if (typeof p === 'string' && p.trim()) return p.trim();
      return null;                       // JSON, but not a captcha answer
    } catch { return null; }             // not JSON after all: not captcha-shaped
  }
  // A bare Aliyun param is base64-ish and long; a short opaque token is not one.
  return /^[A-Za-z0-9+/=_.~-]{40,}$/.test(raw) ? raw : null;
}

/* Verify a donation as soon as it arrives, without keeping the value: it is in
 * memory for the length of this call and then dropped. The status it settles to
 * is whatever Aliyun said — valid, invalid, or unverified with the reason. */
async function verifyDonation(donation, value) {
  const param = captchaParamFrom(value);
  if (!param) {
    donation.status = 'unverified';
    donation.detail = 'not a captcha param; an admin exchange (POST /captcha/verify) can still try it';
    donation.checkedAt = Date.now();
    return donation;
  }
  let answer;
  try {
    answer = await exchangeCaptcha(param);
  } catch (e) {
    donation.status = 'unverified';
    donation.detail = 'verify threw: ' + (e && e.message);
    donation.checkedAt = Date.now();
    return donation;
  }
  donation.status = answer.status;
  donation.detail = answer.detail || '';
  donation.checkedAt = answer.checkedAt || Date.now();
  return donation;
}

/* What routes and what does not, in words — read by the panel's egress row so
 * an operator never has to infer it from a label. */
function refreshEgress() {
  const e = state.egress;
  e.dead = egressDeadCount();
  e.removed = egressRemovedCount();
  if (!EGRESS_ROUTES.length) {
    e.note = 'GLM_EGRESS_ROUTES is empty: no egress routes are configured, so every '
      + 'outbound call goes direct';
    return;
  }
  if (e.mode === 'direct') {
    e.note = EGRESS_ROUTES.length + ' SOCKS5 route(s) are configured but GLM_EGRESS_MODE=direct: '
      + 'nothing is routed, every outbound call goes direct';
    return;
  }
  const live = EGRESS_ROUTES.length - e.dead - e.removed;
  const poolCount = new Set(EGRESS_ROUTES.map((r) => r.pool)).size;
  e.note = 'chat forwards and the upstream-key probe go through ' + live + ' of '
    + EGRESS_ROUTES.length + ' ' + (e.mode === 'tor' ? 'Tor' : 'SOCKS5') + ' route(s)'
    + (poolCount > 1 ? ' in ' + poolCount + ' pool(s), pool by pool' : '')
    + ', round-robin; '
    + 'POST /captcha/verify and the donation exchange stay direct because the captcha widget '
    + 'breaks behind a proxy, and /status-style calls never leave this process';
  if (!live) e.note += '; no route is in rotation right now, so calls fall back to direct and say so';
  else if (e.removed) e.note += '; ' + e.removed + ' route(s) removed for error rate';
}

/* The one egress shape (REQ-38): /status and the POST /egress/routes answer
 * both read this, so the dashboard and the admin surface cannot disagree.
 * Per-route health is what the outcomes showed, in words: unproven until
 * GLM_EGRESS_MIN_SAMPLES calls have landed, then ok or failing at the
 * configured rate. */
function egressView() {
  refreshEgress();
  const now = Date.now();
  return {
    mode: state.egress.mode,
    routes: EGRESS_ROUTES.length,
    dead: state.egress.dead,
    removed: state.egress.removed,
    lastError: state.egress.lastError,
    note: state.egress.note,
    candidates: EGRESS_ROUTES.map((r) => {
      const rec = routeRecord(r);
      const health = routeHealth(r);
      return {
        id: r.host + ':' + r.port,
        pool: r.pool,
        state: routeRemoved(r) ? 'removed' : r.deadUntil > now ? 'dead' : 'live',
        health,
        outcomes: rec.length,
        window: EGRESS_WINDOW,
        deadForMs: r.deadUntil > now ? r.deadUntil - now : 0,
        removedAt: r.removedAt || null,
        why: routeRemoved(r)
          ? 'removed: error rate over the last ' + EGRESS_MIN_SAMPLES + ' calls is at or above '
            + EGRESS_ERROR_RATE
          : null,
      };
    }),
  };
}

/* The exact shape the Settings tab reads in fillStatus(). Field names are its. */
function statusPayload(req) {
  const partners = [...state.partners.values()];
  const ips = new Set(partners.map((p) => p.ip).filter(Boolean));
  const now = Date.now();
  refreshEgress();

  return {
    ok: true,
    // Where this hub is reachable, worked out from the request, so the panel
    // shows a real address on a VPS instead of a localhost literal.
    deploy: deploymentInfo(req),
    mode: state.egress.mode,
    port: PORT,
    user: process.env.USER || process.env.USERNAME || 'operator',    userName: process.env.USER || process.env.USERNAME || 'operator',
    feVersion: FE_VERSION,
    tokenCount: state.tokens.length,
    activeSessions: countSessions(),
    sessionTtlMs: SESSION_TTL_MS,
    expiredSessions: state.expiredSessions,
    uptimeSec: Math.floor((now - state.started) / 1000),
    authMode: [...KEYS.keys()].length
      ? 'keyed roles: ' + [...KEYS.keys()].sort().join(', ') + ' need a key; user is open'
      : 'no roles configured',
    wsAuth: String(process.env.GLM_WS_AUTH || 'required').toLowerCase() === 'open'
      ? 'OPEN — anonymous sockets may mint (GLM_WS_AUTH=open)'
      : 'a session is required on /minter/ws',
    people: {
      count: state.people.size,
      names: [...state.people.values()].map((o) => o.name + ' (' + o.role + ')'),
      list: [...state.people.values()].map((o) => ({
        name: o.name,
        role: o.role,
        uses: o.uses,
        pinned: pinnedPerson(o),
        source: sourceOf(o),
        donations: state.donated.filter((d) => d.person === o.name).length,
      })),
      storage: stateStoreLabel(),
      note: 'per-person identity; a person joins their donations, sessions and mint sockets',
    },
    superadmin: {
      name: SUPERADMIN_NAME,
      seeded: true,
      source: SUPERADMIN_SOURCE,
      key: SUPERADMIN_SOURCE === 'the state file'
        ? 'the key printed once when the account was seeded — only its hash is stored'
        : GENERATED.has('superadmin') || SUPERADMIN_SEED_KEY ? 'use the startup line (printed once)' : 'set by GLM_KEYS',
      note: SUPERADMIN_SEED_KEY
        ? 'seeded from GLM_SUPERADMIN; the key survives a restart because it is pinned'
        : SUPERADMIN_SOURCE === 'the state file'
          ? 'seeded from GLM_STATE_FILE: the account outlives a restart without an environment variable'
          : 'seeded at startup with a generated key printed once; setting GLM_STATE_FILE keeps it across restarts',
    },

    upstream: {
      configured: Boolean(UPSTREAM.url),
      url: UPSTREAM.url || null,
      note: UPSTREAM.url
        ? 'chat is forwarded to ' + UPSTREAM.url
        : 'set GLM_UPSTREAM to forward /v1/chat/completions; without it chat answers 501',
    },
    // The shared upstream-key pool: counts, then metadata rows. Never a token.
    upstreamKeys: Object.assign(upstreamKeyStats(), {
      rows: [...state.upstreamKeys.values()].map(upstreamKeyRow),
      envKey: UPSTREAM.key ? 'set (GLM_UPSTREAM_KEY)' : 'not set',
      storage: 'memory only — a contributed account credential is never written to the state file',
      note: 'any signed-in role may contribute a token; the gate probes it once, and a chat call '
        + 'spends a live one in place of GLM_UPSTREAM_KEY',
    }),
    // The email+password accounts (DECISION-09): one row per declared source,
    // metadata and status only. The password and the live token never leave
    // the process.
    upstreamAccounts: {
      rows: [...state.upstreamAccounts.values()].map((a) => ({
        source: a.source,
        configured: a.configured,
        health: a.health,
        hasToken: Boolean(a.token),
        hasRefreshCookie: Boolean(a.refreshCookie),
        tokenAt: a.tokenAt,
        relogins: a.relogins,
        refreshes: a.refreshes || 0,
        lastStatus: a.lastStatus,
        coolingUntil: a.reloginUntil > Date.now() ? a.reloginUntil : null,
        loginUrl: a.loginUrl || null,
        refreshUrl: a.refreshUrl || null,
        note: a.note,
      })),
      note: 'email+password accounts (DECISION-09): the credentials come from the environment '
        + 'and are never written down; the login exchange is the operator-declared URL per source. '
        + 'A chat refusal on the account kind first tries the declared refresh URL with the '
        + 'refresh cookie (__Secure-owui_refresh) when one is held, otherwise the held token as a '
        + 'bearer, then the declared login once (cooldown-gated); until a token is held, calls fall '
        + 'through to the other credential kinds. The refresh cookie is memory only and never listed',
    },
    // Accounts visitors contributed: the same kind, the same metadata-only rule.
    // Only the STATE is here — no email, no password, no token. One row per
    // contributed account, whichever source.
    contributedAccounts: {
      rows: [...state.contributedAccounts.values()].map((a) => ({
        id: a.id,
        source: a.source,
        addedBy: a.addedBy,
        health: a.health,
        hasToken: Boolean(a.token),
        hasRefreshCookie: Boolean(a.refreshCookie),
        relogins: a.relogins,
        refreshes: a.refreshes || 0,
        coolingUntil: a.reloginUntil > Date.now() ? a.reloginUntil : null,
        at: a.at,
      })),
      note: 'accounts any signed-in visitor contributed (the token pool\'s open door, for email+'
        + 'password). Held in memory only, one row per account, many per source; the password is '
        + 'never listed, written, shown or logged. A row exists only because the operator-declared '
        + 'login answered those credentials with a token. Spent after the operator\'s own account '
        + 'and before GLM_UPSTREAM_KEY',
    },
    chat: Object.assign({}, state.chat, {
      byModel: Object.keys(state.chat.byModel).sort().map((id) => {
        const b = state.chat.byModel[id];
        return Object.assign({ id }, b);
      }),
      note: 'byModel buckets one row per model id; their requests/ok/failed/throttled sum to the '
        + 'flat counters (ok + failed = requests, always — a 502 counts as failed too, and a '
        + 'throttled call never becomes a request). toolCalls counts tool calls the upstream '
        + 'ANSWERED with, relayed verbatim — the hub carries them, it does not execute them. '
        + 'zeroToken counts 200 answers whose usage.total_tokens was 0 and that carried no tool '
        + 'call — the shape an upstream emits when a reply was silently dropped; a tool-call turn '
        + 'is work to do, not silence.',
    }),
    chatLimit: {
      concurrency: CHAT_CONCURRENCY,
      cooldownMs: CHAT_COOLDOWN_MS,
      inFlight: chatInFlight(),
      callers: state.usage.size,
      per: 'every call holds its address\'s budget, and a signed-in caller holds its own '
        + '(a person by name, a role by its key) on top - so a second account on one machine '
        + 'does not buy a second limit',
      note: 'a refused caller gets 429 with retry-after, then waits the cooldown before trying again',
    },
    donationLimit: {
      concurrency: DONATE_CONCURRENCY,
      verifying: [...state.verifying.values()].reduce((a, b) => a + b, 0),
      callers: state.verifying.size,
      throttled: state.donateThrottled,
      note: 'each captcha-shaped donation is one outbound Aliyun exchange; a caller past this many gets 429 and records nothing',
    },
    chatLedger: {
      kept: state.chats.size,
      // Counts, never content: /status is polled every 5s by a browser and has
      // no business carrying what anyone asked.
      recent: [...state.chats.values()].slice(-20).reverse().map((c) => ({
        id: c.id, who: c.who, tag: c.tag, model: c.model, at: c.at,
        status: c.status, turns: c.turns.length,
      })),
      note: 'the last 20 conversations this hub sent upstream: chat id, the caller it belongs to, the model, the status and how many turns it kept — the text is never published',
    },
    captcha: {
      api: CAPTCHA_API,
      // Whether the exchange is a signed VerifyIntelligentCaptcha call. Never
      // exposes the key id, the secret or the token — just which path is live.
      signed: CAPTCHA_SIGNED,
      verifyHost: CAPTCHA_SIGNED ? new URL(CAPTCHA_SIGNED_URL).host : new URL(CAPTCHA_API_UNSIGNED).host,
      checked: state.captchaChecks.length,
      valid: state.captchaChecks.filter((c) => c.status === 'valid').length,
      invalid: state.captchaChecks.filter((c) => c.status === 'invalid').length,
      sources: state.captchaRegistry.order
        .map((id) => captchaSourceById(id))
        .filter(Boolean)
        .map((s) => {
          const stat = state.captchaRegistry.checks.get(s.id)
            || { checked: 0, valid: 0, invalid: 0, unverified: 0 };
          return {
            id: s.id,
            label: s.label,
            upstream: s.upstream,
            family: s.family,
            scene: s.scene || null,
            // REQ-30 in one field: 'live' means not halted AND configured. A
            // source with no scene is 'idle', and `why` says which rule bit.
            state: sourceLive(s) ? 'live' : 'idle',
            why: sourceProblem(s) || null,
            mints: state.captchaRegistry.mints.get(s.id) || 0,
            checked: stat.checked,
            valid: stat.valid,
            invalid: stat.invalid,
            unverified: stat.unverified,
            lastStatus: stat.lastStatus || null,
            lastAt: stat.lastAt || null,
            evidence: s.evidence,
          };
        }),
      mode: state.captchaRegistry.mode,
      pin: state.captchaRegistry.pin,
      active: (activeCaptchaSource().src || {}).id || null,
      chain: captchaChain().map((s) => s.id),
      // Presence vs validity (REQ-31): the pool counts both, separately.
      poolUnverified: state.tokens.filter((t) => !t.verified).length,
      poolVerifiedValid: state.tokens.filter((t) => t.verified === 'valid').length,
      poolVerifiedInvalid: state.tokens.filter((t) => t.verified === 'invalid').length,
      noLiveSource: captchaChain().length === 0,
      note: 'a minted param can be exchanged with Aliyun via POST /captcha/verify; nothing is invented. '
        + 'A param in the pool "exists"; only an exchange makes it "valid" — the hub counts those separately.',
    },

    minter: {
      online: partners.filter((p) => p.state !== 'gone').length,
      served: state.served,
      inflight: state.inflight,
      failed: state.failed,
      egressIps: ips.size,
      jobTimeoutMs: JOB_TIMEOUT_MS,
      minIntervalMs: MINT_MIN_INTERVAL_MS,
      spread: state.inflight > 1 ? 'parallel' : 'serial',
    },

    pool: {
      available: state.tokens.length,
      target: TARGET,
      lowwater: LOWWATER,
      low: state.tokens.length < LOWWATER,
      waiters: state.waiters.length,
      waitMs: CAPTCHA_WAIT_MS,
      consumed: state.consumed,
      expired: state.expired,
      ttlMs: TOKEN_TTL_MS,
      donatedTokens: state.donated.filter((d) => d.kind === 'token').length,
      donatedSessions: state.donated.filter((d) => d.kind === 'session').length,
      donatedValid: state.donated.filter((d) => d.status === 'valid').length,
      donatedInvalid: state.donated.filter((d) => d.status === 'invalid').length,
      donatedVerifying: state.donated.filter((d) => d.status === 'verifying').length,
      donatedUnverified: state.donated.filter((d) => d.status === 'unverified').length,
      storage: stateStoreLabel()
        + (STATE_FILE || stateDb ? ' — minted params reload on start, minus those already expired' : ''),
      note: 'below lowwater the hub asks partners for more (pump tick, sweep, after a consume and after a mint); '
        + 'mints stop at target with in-flight jobs counted; each entry expires after ttlMs (capped at Aliyun\'s '
        + '90 s solve-to-verify window) and moves to expired; the chat path spends the oldest entry as '
        + 'captcha_verify_param and returns it on 401/403/429; with an empty pool a chat waits up to waitMs for '
        + 'a fresh mint (0 = never) and waiters are served first come, first served',
    },

    features: state.features,
    egress: egressView(),
    models: CATALOG.map((m) => m.id),

    partners: partners.map((p) => ({
      id: p.id,
      ip: p.ip || '—',
      proto: p.proto,
      role: p.role || 'anonymous',
      person: p.person || null,
      mints: p.mints,
      lastSeen: Math.max(0, Math.round((now - p.lastSeen) / 1000)) + 's ago',
      state: p.state,
    })),
  };
}

/* ── the per-caller chat limit ───────────────────────────────────────────── */

/* Who the limit applies to. A named person has their own budget; a signed-in
 * role that is not a person shares one; anyone without a session is counted by
 * IP, which is the only identity an anonymous caller has (so two people behind
 * one NAT share a budget — the honest ceiling of IP counting). A forwarded
 * address is believed only when GLM_TRUST_PROXY says a proxy rewrote it. */
/* The caller's address. A forwarded one is believed only when GLM_TRUST_PROXY
 * says a proxy we control rewrote it — otherwise every caller could name their
 * own address. */
function addrOf(req) {
  const fwd = TRUST_PROXY ? (req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return fwd || (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function chatKeyOf(req, session) {
  if (session && session.name) return 'person:' + session.name;
  if (session) return 'role:' + session.role;
  return 'ip:' + addrOf(req);
}

/* ── sign-in captcha tickets ───────────────────────────────────────────────
 * A browser that solved the widget and whose param Aliyun called `valid` gets
 * a single-use ticket from POST /captcha/login/verify. POST /session spends it
 * (captchaTicket in the body), so replaying one is useless. The ticket is bound
 * to the address that earned it, so handing it to a neighbour opens nothing. */
const LOGIN_TICKET_TTL_MS = 3 * 60 * 1000;
const loginTickets = new Map();      // ticket -> { issuedAt, addr }
// One outbound exchange per address at a time: the verify route is public, so a
// script would otherwise spin Aliyun for free. Same reason donations are capped.
const loginVerifying = new Set();

function pruneLoginTickets(now) {
  for (const [id, t] of loginTickets) if (now - t.issuedAt > LOGIN_TICKET_TTL_MS) loginTickets.delete(id);
}

/* Loopback is treated as one address: a browser and the hub on one machine can
 * surface ::1 and 127.0.0.1 for the same tab, and a local deploy must still be
 * able to sign in. Everything else must match exactly. */
function addrMatches(recorded, actual) {
  if (!recorded || !actual) return recorded === actual;
  const loop = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  if (loop(recorded) && loop(actual)) return true;
  return recorded === actual;
}

/* ── the conversation tracer, and multi-turn ─────────────────────────────── */

/* One chat is one conversation. The hub mints the id, hands it back as
 * x-glm-chat, and will continue that conversation when the caller hands it back
 * — but only for the caller it was minted for. So a conversation can be resumed
 * (the model remembers the topic without the client resending it) and cannot be
 * hijacked (an id alone is not enough; the tag must match). The row also keeps
 * the turns the hub relayed, which is what a client sending only its new line
 * gets prepended. Attribution is the same mechanism: an 8-hex HMAC of the caller
 * key, keyed by a per-process secret, so the tag is stable for one identity in
 * one process, cannot be precomputed, and carries no name to chat.z.ai. The name
 * stays here, in a bounded ledger the admin can read; the upstream only ever
 * sees the tag. */
const CALLER_SALT = randomBytes(16);

function callerTag(who) {
  return createHmac('sha256', CALLER_SALT).update(String(who)).digest('hex').slice(0, 8);
}

function noteChat(id, who, tag, model) {
  const row = { id, who, tag, model, at: Date.now(), status: 'pending', turns: [] };
  state.chats.set(id, row);
  // Insertion-ordered, so the oldest is the first key. A ledger that grows for
  // the life of the process is the one thing /status must not get.
  while (state.chats.size > CHAT_LEDGER) state.chats.delete(state.chats.keys().next().value);
  return row;
}

/* Drop the oldest turns until the conversation fits the budget. Two messages
 * always survive, so a continuation is never left with nothing to continue, and
 * a leading system message is never dropped: the persona is what the rest of
 * the conversation is an answer to. */
function trimChat(row) {
  const t = row.turns;
  let size = t.reduce((a, m) => a + textOf(m).length, 0);
  let i = 0;
  while (i < t.length && t[i].role === 'system') i++;
  while (size > CHAT_KEEP_CHARS && t.length - i > 2) {
    size -= textOf(t[i]).length;
    t.splice(i, 1);
  }
}

/* Is this request the whole conversation (a client replaying its own history),
 * or just the next turn? The test is the opening message: a replay starts the
 * same way. Anything else is appended, so one client can send history and
 * another can send only the new line. */
function continuesOwnHistory(stored, incoming) {
  if (!stored.length || incoming.length < 2) return false;
  const a = stored[0];
  const b = incoming[0];
  return Boolean(a && b) && a.role === b.role && textOf(a) === textOf(b);
}


/* One chat call's per-model tally: which model id it rode, and what came of
 * it. The buckets live in state.chat.byModel and the invariant is the sum:
 * every model's ok plus failed equals the calls this hub forwarded, and the
 * buckets' totals equal the flat counters — the check suite asserts that, so
 * a counter that drifts is a failing run, not a plausible panel. */
function modelBucket(id) {
  const key = String(id || 'unknown');
  let b = state.chat.byModel[key];
  if (!b) {
    b = { requests: 0, ok: 0, failed: 0, throttled: 0, toolCalls: 0, zeroToken: 0 };
    state.chat.byModel[key] = b;
  }
  return b;
}

/* What one upstream answer carried, out of either reply shape. The hub already
 * buffers the whole body (it re-sends it verbatim), so the conversation reply
 * and the integrity counters read this one pass: content for the history,
 * tool_calls for the relay counters, usage for the zero-token flag. A body is
 * either one JSON document or a run of SSE frames; chat.z.ai answers
 * text/event-stream even for stream:false, so the shape is read from the body
 * itself rather than from what the caller asked for. */
function replyMeta(text) {
  const out = { content: '', thinking: '', toolCalls: 0, toolCallList: [], zeroToken: false, sawToolCalls: false, sawDone: false, error: '', errorCode: '', usage: null };
  // Frames that carry text are also kept as a compact log, so a streaming
  // caller can be answered with OpenAI chunks (openAIStream below) without
  // re-reading the body: the text seen so far, and in which phase.
  out.deltas = [];
  out.lastDelta = null;          // the last entry, so identical neighbours merge
  // z.ai's SSE error envelope (HTTP 200, even for stream:false):
  // {type:'chat:completion', data:{data:{error:{detail,code},done:true}, error:{...}, done:true}}.
  // The original client throws on it; ignoring it here counted a refusal as ok.
  const readError = (err) => {
    if (!err || typeof err !== 'object' || out.error) return;
    const code = err.code !== undefined ? err.code : err.error_code;
    const detail = typeof err.detail === 'string' ? err.detail
      : typeof err.message === 'string' ? err.message : '';
    out.error = detail || 'upstream error' + (code !== undefined ? ' ' + code : '');
    out.errorCode = code !== undefined ? String(code) : '';
  };
  // z.ai rewrites already-sent text with edit_content, a full replacement
  // starting at edit_index (UTF-16 code units, like the frontend's
  // substring()). Appending instead would store a garbled mix of the
  // pre- and post-edit fragments. An absent edit_index keeps the old
  // append behavior; an index past the end truncates, as substring() does.
  const applyEdit = (text, ec, editIndex) => {
    if (editIndex < 0) return text + ec;
    let units = 0;
    let at = text.length;
    for (let i = 0; i < text.length; i++) {
      if (units >= editIndex) { at = i; break; }
      const cp = text.codePointAt(i);
      units += cp > 0xffff ? 2 : 1;
      if (cp > 0xffff) i++;
    }
    return text.slice(0, at) + ec;
  };
  const noteDelta = (kind, text, edit) => {
    const last = out.lastDelta;
    if (last && last.kind === kind && Boolean(last.edit) === Boolean(edit)) { last.text += text; return; }
    out.lastDelta = { kind, text, edit: Boolean(edit) };
    out.deltas.push(out.lastDelta);
  };
  const readObject = (d) => {
    if (!d || typeof d !== 'object') return;
    if (d.error && typeof d.error === 'object') readError(d.error);
    if (d.data && typeof d.data === 'object' && d.data.error) readError(d.data.error);
    if (d.data && typeof d.data === 'object' && d.data.data && typeof d.data.data === 'object'
        && d.data.data.error) readError(d.data.data.error);
    // Both shapes land here: a whole answer ({choices:[{message}]}), one SSE
    // frame ({choices:[{delta}]}) - descend into choices[0] first.
    const c0 = (Array.isArray(d.choices) && d.choices[0]) || d;
    const msg = c0.message || c0.delta || {};
    const data = d.data && typeof d.data === 'object' ? d.data : d;
    if (data.phase === 'done') out.sawDone = true;
    // z.ai streams its reasoning before its answer and says which is which in
    // `phase`: "thinking" frames are not the reply. Keeping them as content is
    // what handed OpenAI-style callers the model's whole train of thought.
    const kind = data.phase === 'thinking' ? 'thinking' : 'text';
    const ec = data.edit_content;
    if (typeof ec === 'string' && ec) {
      const editIndex = Number.isFinite(Number(data.edit_index)) ? Number(data.edit_index) : -1;
      if (kind === 'thinking') {
        out.thinking = applyEdit(out.thinking, ec, editIndex);
        noteDelta('thinking', ec, editIndex >= 0);
      } else {
        out.content = applyEdit(out.content, ec, editIndex);
        noteDelta('text', ec, editIndex >= 0);
      }
    } else {
      const c = msg.content !== undefined ? msg.content : data.delta_content;
      if (typeof c === 'string') {
        if (kind === 'thinking') out.thinking += c; else out.content += c;
        if (c) noteDelta(kind, c, false);
      } else if (Array.isArray(c)) {
        // OpenAI's own content-part array: the text parts are the text.
        const parts = c.map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : ''))).join('');
        if (parts) { out.content += parts; noteDelta('text', parts, false); }
      }
    }
    const calls = msg.tool_calls;
    if (Array.isArray(calls) && calls.length) {
      // Counted per frame that carries one; the hub relays verbatim and never
      // reassembles upstream-specific fragments. The list is kept so a
      // non-stream caller can be answered with one JSON document.
      out.toolCalls += calls.length;
      out.sawToolCalls = true;
      for (const c of calls) {
        if (!c || typeof c !== 'object') continue;
        const idx = Number.isInteger(c.index) ? c.index : -1;
        const at = idx >= 0 ? out.toolCallList.findIndex((t) => t.index === idx) : -1;
        if (at < 0) {
          out.toolCallList.push(JSON.parse(JSON.stringify(c)));
          continue;
        }
        // An OpenAI stream sends one call across frames: merge by index.
        const prev = out.toolCallList[at];
        if (c.id && !prev.id) prev.id = c.id;
        if (c.type && !prev.type) prev.type = c.type;
        if (c.function) {
          prev.function = prev.function || {};
          if (c.function.name && !prev.function.name) prev.function.name = c.function.name;
          if (typeof c.function.arguments === 'string') {
            prev.function.arguments = (prev.function.arguments || '') + c.function.arguments;
          }
        }
      }
    }
    // z.ai reports usage under data.usage (the upstream client reads it
    // there), not only at the OpenAI-envelope positions.
    const u = d.usage || c0.usage || msg.usage || data.usage;
    if (u && typeof u === 'object' && Number.isFinite(Number(u.total_tokens))) {
      if (Number(u.total_tokens) === 0) out.zeroToken = true;
      // The last usage frame wins: a done-phase frame carries the real totals.
      out.usage = {
        prompt_tokens: Number(u.prompt_tokens) || 0,
        completion_tokens: Number(u.completion_tokens) || 0,
        total_tokens: Number(u.total_tokens) || 0,
      };
    }
  };
  const s = String(text);
  try {
    readObject(JSON.parse(s));
    out.sawDone = true;          // one whole document is a complete answer
    return out;
  } catch { /* not one JSON document: read it as SSE frames */ }
  for (const line of s.split(/\r?\n/)) {
    const m = /^\s*data:\s?(.*)$/.exec(line);
    if (!m) continue;
    const chunk = m[1].trim();
    if (!chunk) continue;
    if (chunk === '[DONE]') { out.sawDone = true; continue; }
    try { readObject(JSON.parse(chunk)); } catch { /* keep reading */ }
  }
  return out;
}

/* A non-stream caller (no `stream: true` in the request) is owed one JSON
 * document: the OpenAI chat.completion shape. The site's 200 is an SSE stream
 * of its own `data.delta_content` frames, which an OpenAI SDK cannot parse
 * (the caller's "status 200 non-JSON body ... expected value at line 1 column
 * 1"). What the stream said is already read by replyMeta(); this only reshapes
 * it, it never invents a field the frames did not carry. A complete answer
 * passes through verbatim (it is already a JSON document, tool_calls and
 * usage included), and only a stream is folded. */
function nonStreamBody(text, meta, model) {
  if (!meta) return text;
  try {
    const whole = JSON.parse(String(text));
    if (whole && typeof whole === 'object') return text;
  } catch { /* SSE frames, or not JSON */ }
  // Nothing readable came out of the frames: relay them as-is rather than
  // hand out an empty assistant message that looks like an answer. Thinking
  // frames alone are not an answer either (`phase` "thinking" is the model
  // reasoning, not its reply).
  if (!meta.content && !meta.toolCallList.length) return text;
  const message = { role: 'assistant', content: meta.content || '' };
  if (meta.toolCallList.length) {
    // `index` is the SSE delta's merge key, not a chat.completion field.
    message.tool_calls = meta.toolCallList.map((c) => {
      const out = Object.assign({}, c);
      delete out.index;
      return out;
    });
  }
  const doc = {
    id: 'chatcmpl-' + randomUuid(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: meta.sawToolCalls ? 'tool_calls' : 'stop',
    }],
  };
  // Usage only when the stream reported a real total: a zero there is the
  // silently-dropped answer, and an estimate would be a number nobody sent.
  if (meta.usage && meta.usage.total_tokens > 0) doc.usage = meta.usage;
  return JSON.stringify(doc);
}

/* A caller that asked for a stream is owed `chat.completion.chunk` frames.
 * chat.z.ai answers its own shape (`data.delta_content`, a `phase` per frame,
 * edit rewrites), which an OpenAI SDK cannot parse - Tavo and the TauriTavern
 * clients read `choices[0].delta` and saw nothing but raw lines. What the
 * stream said is already in meta; this re-encodes it, it never invents text:
 * thinking frames ride `reasoning_content` (reasoning and answer never mix in
 * one field), answer frames ride `content`, tool calls are merged by index,
 * and usage rides a final empty-choices frame when the stream reported it. */
function openAIStream(meta, model) {
  const id = 'chatcmpl-' + randomUuid();
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish, extra) => 'data: ' + JSON.stringify(Object.assign({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish || null }],
  }, extra || {})) + '\n\n';
  let out = chunk({ role: 'assistant', content: '' });
  for (const d of meta.deltas || []) {
    // A rewrite replaces the tail upstream; a stream cannot unsend what it
    // already sent, so the replacement rides on as further text.
    if (d.kind === 'thinking') out += chunk({ reasoning_content: d.text });
    else out += chunk({ content: d.text });
  }
  if (meta.toolCallList.length) {
    out += chunk({
      tool_calls: meta.toolCallList.map((c, i) => {
        const o = Object.assign({}, c);
        if (!Number.isInteger(o.index)) o.index = i;
        return o;
      }),
    });
  }
  out += chunk({}, meta.sawToolCalls ? 'tool_calls' : 'stop');
  if (meta.usage && meta.usage.total_tokens > 0) {
    out += 'data: ' + JSON.stringify({
      id, object: 'chat.completion.chunk', created, model, choices: [], usage: meta.usage,
    }) + '\n\n';
  }
  return out + 'data: [DONE]\n\n';
}

/* Every bucket one chat call must hold. An anonymous caller has nothing but an
 * address, so that is its whole identity. A signed-in caller holds its own
 * bucket (`person:` or `role:`) *and* its address's — so a second sign-in, or a
 * second person, does not buy a second limit on the same machine. Only another
 * address does, and no counter here can see that; that belongs in the proxy. */
function chatSlotKeys(req, session) {
  const addr = 'addr:' + addrOf(req);
  return session ? [chatKeyOf(req, session), addr] : [addr];
}

function takeChatSlot(keys) {
  const now = Date.now();
  const held = [];
  for (const key of keys) {
    let u = state.usage.get(key);
    if (!u) { u = { active: 0, until: 0 }; state.usage.set(key, u); }
    if (u.until > now) {
      releaseChatSlot(held);
      return { ok: false, why: 'cooling', retryAfter: Math.ceil((u.until - now) / 1000) };
    }
    if (u.active >= CHAT_CONCURRENCY) {
      // Start the wait now; a repeat refusal does not extend it, or a client that
      // ignores the 429 could keep itself locked out forever.
      u.until = now + CHAT_COOLDOWN_MS;
      releaseChatSlot(held);
      return { ok: false, why: 'busy', retryAfter: Math.ceil(CHAT_COOLDOWN_MS / 1000) };
    }
    u.active++;
    held.push(key);
  }
  return { ok: true, keys };
}

function releaseChatSlot(keys) {
  for (const key of keys) {
    const u = state.usage.get(key);
    if (!u) continue;
    u.active = Math.max(0, u.active - 1);
    // Idle and past its cooldown: forget it, so the map holds only live callers.
    if (u.active === 0 && u.until <= Date.now()) state.usage.delete(key);
  }
}

/* Exactly one address bucket is taken per call, whatever the identity, so
 * summing those counts calls. Summing every bucket would count a signed-in call
 * twice. */
function chatInFlight() {
  let n = 0;
  for (const [key, u] of state.usage) if (key.startsWith('addr:')) n += u.active;
  return n;
}

/* ── the token pool: consume, expire, refill ─────────────────────────────── */

/* Move entries past their expiry out of `available`. Counted, never dropped
 * silently, so /status shows exactly where they went. */
function sweepPool(now) {
  if (!state.tokens.length) return 0;
  const keep = [];
  let moved = 0;
  for (const t of state.tokens) {
    if (t.expiresAt && t.expiresAt <= now) moved++;
    else keep.push(t);
  }
  if (moved) {
    state.tokens = keep;
    state.expired += moved;
    // Only when something actually left: the sweeper runs on a timer, and a
    // write on every tick would be write amplification for no new state.
    scheduleSaveState();
    log(moved + ' pool entr' + (moved === 1 ? 'y' : 'ies') + ' expired (' + state.expired + ' total)');
  }
  return moved;
}

/* Take one entry for use: oldest first, so the pool drains in the order it
 * filled and stale work can't pile up at the head. Returns the entry or null. */
function consumeToken() {
  sweepPool(Date.now());
  const entry = state.tokens.shift();
  if (!entry) return null;
  state.consumed++;
  scheduleSaveState();    // debounced so rapid chat calls don't block the loop
  return entry;
}

/* Ask connected partners for more work while the pool is under its low-water
 * mark. Called from the sweep and after every consume, so a drain refills
 * itself rather than waiting on the next poll. A waiting chat goes past the
 * low-water mark: the pump alone must not fill to TARGET, but a chat that is
 * actually blocked on a param gets exactly one job per waiter, so demand - not
 * the timer - is what a busy pool answers. */
function refillPool() {
  let asked = 0;
  while (state.tokens.length + state.inflight < TARGET
    && (state.tokens.length < LOWWATER
      || (state.waiters.length > 0 && state.tokens.length + state.inflight < state.waiters.length))
    && dispatchJob()) {
    asked++;
    if (asked > TARGET) break;      // safety: never loop forever
  }
  return asked;
}

/* A chat that finds the pool empty waits here for one fresh mint, FIFO, and
 * only while GLM_CAPTCHA_WAIT_MS > 0 and a tab and a captcha source are there
 * to answer. The entry handed over is fresh by construction (it was just
 * minted), single-use, and counted as consumed like any other spend. */
function claimCaptchaForChat() {
  const direct = consumeToken();
  if (direct) return Promise.resolve(direct);
  if (!(CAPTCHA_WAIT_MS > 0)) return Promise.resolve(null);
  // A tab already busy with a job will answer too (and then be handed the next
  // one), so "someone is there" means a live socket, not an idle one.
  const ready = [...state.partners.values()]
    .some((p) => p.socket && p.state !== 'gone' && !p.socket.closed);
  if (!ready || !captchaChain().length) return Promise.resolve(null);
  return new Promise((resolve) => {
    const waiter = { resolve, done: false, timer: null };
    waiter.timer = setTimeout(() => {
      if (waiter.done) return;
      waiter.done = true;
      const at = state.waiters.indexOf(waiter);
      if (at >= 0) state.waiters.splice(at, 1);
      // A fresh entry may have landed just before this timer fired.
      resolve(consumeToken());
    }, CAPTCHA_WAIT_MS);
    state.waiters.push(waiter);
    refillPool();
    log('chat waits up to ' + CAPTCHA_WAIT_MS + 'ms for a fresh captcha param (pool empty, '
      + state.waiters.length + ' waiting)');
  });
}

/* Give a just-minted entry to the first waiting chat, if any. The waiter's
 * timer is cleared; the entry is spent (consumed++, save) exactly as a
 * consumeToken() would. Returns true when the entry was handed over. */
function handToWaiter(entry) {
  while (state.waiters.length) {
    const w = state.waiters.shift();
    if (w.done) continue;
    w.done = true;
    clearTimeout(w.timer);
    state.consumed++;
    scheduleSaveState();
    w.resolve(entry);
    return true;
  }
  return false;
}

/* The periodic sweep also tops the pool up, so a hub that nobody is poking
 * still keeps itself near target. */
const sweeper = setInterval(() => {
  sweepPool(Date.now());
  sweepSessions(Date.now());
  // Idle callers whose cooldown has passed hold no information: drop them, or
  // the map keeps one row per IP that ever got a 429.
  const now = Date.now();
  for (const [key, u] of state.usage) {
    if (u.active === 0 && u.until <= now) state.usage.delete(key);
  }
  for (const [addr, entry] of state.loginAttempts) {
    if (entry.resetAt <= now) state.loginAttempts.delete(addr);
  }
  for (const [id, p] of state.partners) {
    if (p.state === 'gone' && p.goneAt && (now - p.goneAt) >= PARTNER_GONE_TTL_MS) {
      state.partners.delete(id);
    }
  }
  refillPool();
}, SWEEP_MS);

/* ── mint job dispatch ───────────────────────────────────────────────────── */

function pickPartner() {
  // Least recently asked, so work spreads instead of landing on one browser.
  // A tab that was asked less than MINT_MIN_INTERVAL_MS ago is skipped: it is
  // technically idle but asking again would buy a burst from one address, not
  // a mint. With every tab inside its gap, no partner is picked and the caller
  // returns false - the pump/sweep tries again on the next tick.
  const now = Date.now();
  const live = [...state.partners.values()]
    .filter((p) => p.socket && p.state === 'idle' && !p.socket.closed)
    .filter((p) => now - (p.lastAsked || 0) >= MINT_MIN_INTERVAL_MS);
  if (!live.length) return null;
  live.sort((a, b) => (a.lastAsked || 0) - (b.lastAsked || 0));
  return live[0];
}

function dispatchJob() {
  const p = pickPartner();
  if (!p) return false;
  // A chain with no live source means nothing can be verified, so asking a
  // browser for a widget it cannot legitimately solve would only fill the pool
  // with params that are dead on arrival. Stop asking and let /status say why.
  if (!captchaChain().length) return false;
  // Pool full: stop asking. Count in-flight work too, or the last few jobs
  // all land at once and the pool overshoots its target.
  if (state.tokens.length + state.inflight >= TARGET) return false;

  const id = 'job-' + newId(5);
  p.state = 'busy';
  p.lastAsked = Date.now();
  state.inflight++;
  // The job names the source it was asked for, so the returned param is
  // attributed to the scene that produced it instead of a generic "mint".
  const src = activeCaptchaSource().src;

  const timer = setTimeout(() => {
    state.jobs.delete(id);
    state.inflight = Math.max(0, state.inflight - 1);
    state.failed++;
    p.state = 'idle';
    log('job ' + id + ' timed out on partner ' + p.id);
  }, JOB_TIMEOUT_MS);

  state.jobs.set(id, { id, partnerId: p.id, sentAt: Date.now(), timer, sourceId: src ? src.id : null });
  // The job carries the scene the chain chose, so the page drives exactly the
  // widget the hub will verify against. Without it a page that cached /config
  // before a reorder would keep minting the old scene, and halting a source
  // would not stop mints from it.
  p.socket.sendJson({
    type: 'job',
    id,
    payload: { mint: true, source: src ? src.id : null, scene: src ? src.scene : null },
  });
  return true;
}

function finishJob(id, partner, outcome, detail) {
  const job = state.jobs.get(id);
  if (!job || (partner && job.partnerId !== partner.id)) {
    log('ignored unsolicited job completion ' + String(id || '') + ' from ' + (partner ? partner.id : '?'));
    return;
  }
  clearTimeout(job.timer);
  state.jobs.delete(id);
  state.inflight = Math.max(0, state.inflight - 1);
  if (partner) partner.state = 'idle';

  const param = outcome === 'ok' ? String(detail || '').trim() : '';
  if (outcome === 'ok' && param) {
    state.served++;
    if (partner) partner.mints++;
    // The param itself is kept: the chat path spends it as
    // `captcha_verify_param`, and a pool that cannot be spent is the one gap
    // this project existed to close. In memory only, like everything else.
    const entry = {
      id: 'tok-' + newId(5),
      at: Date.now(),
      expiresAt: Date.now() + TOKEN_TTL_MS,
      partnerId: partner ? partner.id : null,
      person: partner ? partner.person : null,
      param,
      size: param.length,
      // The source is the one the hub asked for, so the pool can say which
      // widget produced an entry. Absent (a hand-written param or an old client
      // that ignored the job field) is recorded as unknown, not guessed.
      source: (job && job.sourceId) || 'unknown',
      // Presence, not validity (REQ-31): nothing has exchanged this param yet.
      verified: null,
    };
    // A chat already waiting on a param takes the fresh entry directly; only
    // an unclaimed mint joins the pool.
    if (!handToWaiter(entry)) state.tokens.push(entry);
    const mintedFor = state.captchaRegistry.mints;
    const key = (job && job.sourceId) || 'unknown';
    mintedFor.set(key, (mintedFor.get(key) || 0) + 1);
    // Debounce pool writes so a burst of mints doesn't rewrite the file on every frame.
    scheduleSaveState();
    // Over-collected entries age out through expiry, not by being dropped here.
    log('mint ok from ' + (partner ? partner.id : '?') + ' (' + state.tokens.length + ' available'
      + (state.waiters.length ? ', ' + state.waiters.length + ' waiting' : '') + ')');
    refillPool();
  } else {
    state.failed++;
    const reason = outcome === 'ok' ? 'empty captcha param' : detail;
    log('mint failed from ' + (partner ? partner.id : '?') + ': ' + reason);
  }
}

/* ── the socket ──────────────────────────────────────────────────────────── */

function onMinterSocket(conn, req, session) {
  // `ip` is what the page claims and what the pool shows; `addr` is what the
  // socket actually arrived from, and the only one used to decide "is this
  // caller's address currently an egress exit".
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  const partner = {
    id: newId(4),
    ip: '',
    addr: addrOf(req),
    proto: 0,
    mints: 0,
    role: session ? session.role : 'anonymous',
    person: session && session.name ? session.name : null,
    lastSeen: Date.now(),
    lastAsked: 0,
    state: 'new',
    socket: conn,
    since: Date.now(),
  };
  state.partners.set(partner.id, partner);
  log('partner ' + partner.id + ' connected as ' + partner.role
    + (partner.person ? ' (' + partner.person + ')' : '')
    + ' from ' + ip
    + ' (' + state.partners.size + ' online)');

  conn.onMessage = (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    partner.lastSeen = Date.now();

    if (msg.type === 'hello') {
      partner.ip = String(msg.ip || ip).slice(0, 64);
      partner.proto = Number(msg.proto) || 0;
      partner.state = 'idle';
      if (partner.proto !== 2) {
        // The page sends proto 2. A mismatch is tolerated but recorded, since
        // a different protocol may mean different message types.
        log('partner ' + partner.id + ' speaks proto ' + partner.proto + ', not 2');
      }
      return;
    }

    if (msg.type === 'ping') { conn.sendJson({ type: 'pong' }); return; }
    if (msg.type === 'pong') { partner.state = 'idle'; return; }

    if (msg.type === 'captcha') {
      finishJob(msg.id, partner, 'ok', msg.param || '');
      // immediately offer the next job only if the pool is still below its
      // low-water mark - the same rule as every other refill path
      setTimeout(refillPool, 50);
      return;
    }

    if (msg.type === 'error') {
      finishJob(msg.id, partner, 'error', msg.detail || ('code ' + msg.code));
      return;
    }
  };

  conn.onClose = () => {
    partner.state = 'gone';
    partner.goneAt = Date.now();
    partner.socket = null;
    // Fail any job that was in that browser's hands, rather than waiting it out.
    for (const [id, job] of state.jobs) {
      if (job.partnerId === partner.id) {
        clearTimeout(job.timer);
        state.jobs.delete(id);
        state.inflight = Math.max(0, state.inflight - 1);
        state.failed++;
      }
    }
    log('partner ' + partner.id + ' disconnected (' + state.partners.size + ' known)');
  };
}

/* Ask a partner for a mint. Called by the sweep, after a consume and after a
 * job finishes. Same rule as refillPool(): only while the pool is under its
 * low-water mark. The pump timer on its own must not fill to TARGET, or a
 * connected tab mints forever while captcha params expire unconsumed. */
setInterval(() => {
  refillPool();
}, Number(process.env.PUMP_MS || 8000)).unref();

/* ── static files ────────────────────────────────────────────────────────── */

/* Login first: a page is served only to a signed-in visitor. The sign-in page
 * and the assets it needs stay public, or nobody could ever get in. This is a
 * page gate only — the JSON routes each check their own role, and a purely
 * static deploy (no hub) has nothing to gate with, which the pages say. */
const PUBLIC_PATHS = new Set([
  '/login.html', '/roles.js', '/role.css', '/minter.css', '/favicon.ico',
]);
const PUBLIC_EXT = new Set(['.css', '.js', '.png', '.svg', '.ico', '.woff2', '.woff', '.map']);
function isGateOpen(rel) {
  if (PUBLIC_PATHS.has(rel)) return true;
  // Shared styling/scripts: a page cannot render or sign in without them.
  return !rel.endsWith('.html') && PUBLIC_EXT.has(extname(rel).toLowerCase());
}

/* ── role navigation ───────────────────────────────────────────────────────
 * Each role gets its own set of links, so an admin reading the operator panel
 * is never one stray click from a partner's donation form, and a partner never
 * sees the operator's numbers. The nav is written into the page by the hub
 * rather than drawn by a script, so it is already correct on the first paint:
 * no flash of the wrong links, and it still works if the page's own JS fails.
 *
 * It is a map for finding your way, not a lock. Every route enforces its own
 * role: hiding a link is convenience, and the checks prove the routes refuse. */
/* Where a role lands after signing in. Every role opens the same 8-tab shell:
 * it is one page with role-gated tabs, and each tab's own route still enforces
 * its role, so a shared front page is convenience, not a grant. */
const ROLE_HOME = {
  user: { href: '/dashboard.html', label: 'dashboard' },
  partner: { href: '/dashboard.html', label: 'dashboard' },
  admin: { href: '/dashboard.html', label: 'dashboard' },
  superadmin: { href: '/dashboard.html', label: 'dashboard' },
};

/* Pages that are nobody's "home" but that some roles may legitimately open. */
const SHARED_LINKS = {
  chat: { href: '/chat.html', label: 'chat' },
  minter: { href: '/index.html', label: 'minter' },
  login: { href: '/login.html', label: 'switch role' },
};

/* What one role may see. */
function navFor(role) {
  const items = [];
  const home = ROLE_HOME[role];
  if (home) items.push(home);
  // Chat is for every signed-in role: it is the one thing the hub exists to
  // serve, and the route behind it is open anyway.
  if (role) items.push(SHARED_LINKS.chat);
  if (role === 'user' || role === 'partner') {
    items.push(SHARED_LINKS.minter);
  }
  if (role === 'admin' || role === 'superadmin') {
    items.push(SHARED_LINKS.minter);
  }
  if (role) items.push(SHARED_LINKS.login);
  return items;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* The bar itself. `role` is null for a visitor with no session. */
function navBar(role, currentPath, name) {
  const items = navFor(role);
  const who = role
    ? esc(role) + (name ? ' · ' + esc(name) : '')
    : 'not signed in';
  const links = items.map((it) => {
    const here = it.href === currentPath ? ' class="navlink here" aria-current="page"' : ' class="navlink"';
    return '<a' + here + ' href="' + it.href + '">' + esc(it.label) + '</a>';
  }).join('');
  return '<div class="nav" data-role="' + esc(role || 'anonymous') + '">'
    + '<span class="navwho"><b>' + who + '</b></span>'
    + (links ? '<span class="navlinks">' + links + '</span>' : '')
    + '</div>';
}

/* Put the bar in place of the marker a page leaves for it. A page without the
 * marker is served untouched, so this can never mangle a file by accident. */
const NAV_MARKER = '<!--nav-->';
function withNav(html, role, currentPath, name) {
  if (html.indexOf(NAV_MARKER) === -1) return html;
  return html.split(NAV_MARKER).join(navBar(role, currentPath, name));
}

/* Where a visitor lands. The first thing anyone sees is the sign-in page: a
 * shared VPS URL should not drop a stranger onto a page whose job is unclear.
 * The original capture's page is still there at /index.html for anyone who
 * signs in, so nothing faithful was thrown away — only the front door moved. */
const LANDING = '/login.html';

/* A signed-in visitor who opens a page that is gone is sent to the dashboard
 * with a note, rather than shown a 404 for a page the nav no longer offers. */
const RETIRED_PAGES = { '/admin.html': 1, '/partner.html': 1, '/user.html': 1 };

async function serveStatic(req, res, pathname, session) {
  let rel = decodeURIComponent(pathname);
  // The front door is the sign-in page. A signed-in visitor is sent straight
  // to their own page, so "/" is never a dead end.
  if (rel === '/' || rel === '') {
    if (session) {
      const home = ROLE_HOME[session.role] || ROLE_HOME.user;
      res.writeHead(302, { location: home.href, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    res.writeHead(302, { location: LANDING, 'cache-control': 'no-store' });
    res.end();
    return;
  }  // No traversal: resolve, then confirm it stays inside PUBLIC. This is checked
  // before the gate, so an escape attempt is refused rather than redirected —
  // a 302 to the login page would read as "log in and it'll work".
  const file = normalize(join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403).end('forbidden'); return; }

  // A page whose content moved into a dashboard tab: send the visitor there
  // rather than a bare 404 for a URL the nav no longer offers. Checked before
  // the gate, so a stale bookmark works signed out too.
  if (RETIRED_PAGES[rel]) {
    res.writeHead(302, { location: ROLE_HOME.user.href, 'cache-control': 'no-store' });
    res.end();
    return;
  }

  if (!session && !isGateOpen(rel)) {
    res.writeHead(302, {
      location: '/login.html?next=' + encodeURIComponent(pathname || '/'),
      'cache-control': 'no-store',
    });
    res.end();
    return;
  }

  try {
    const s = await stat(file);
    if (!s.isFile()) throw new Error('not a file');
    let body = await readFile(file);
    // An HTML page that left a <!--nav--> marker gets the bar for this role,
    // written here so the right links are in the first paint.
    if (extname(file).toLowerCase() === '.html') {
      const text = body.toString('utf8');
      if (text.indexOf(NAV_MARKER) !== -1) {
        body = Buffer.from(withNav(text, session ? session.role : null, rel,
          session ? session.name : null), 'utf8');
      }
    }
    res.writeHead(200, {
      'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found: ' + rel);
  }
}

/* ── the shared upstream-key pool ──────────────────────────────────────────
 * A bearer token for the real upstream, contributed by anyone signed in and
 * spent by anyone's chat call in place of GLM_UPSTREAM_KEY. Everything here is
 * memory-only: see state.upstreamKeys for why the token is never written down.
 * The hash keys the map so the same account cannot land twice, and every
 * function that leaves this section returns the id, never the token. */

function upstreamKeyHash(source, key) {
  return createHash('sha256').update(String(source) + '\0' + String(key), 'utf8').digest('hex');
}

/* Shape, then claims, offline. A three-segment token must decode: an
 * unparseable or expired one is refused with the reason rather than stored as a
 * row nobody can use. A token that is not a JWT is accepted as supplied — a
 * bare token is valid shape and only the upstream can say otherwise. */
function inspectUpstreamKey(key) {
  const parts = String(key).split('.');
  if (parts.length !== 3) return { ok: true, jwt: false, id: '', sub: '', exp: 0 };
  if (!parts.every((s) => /^[A-Za-z0-9_-]+$/.test(s))) {
    return { ok: false, reason: 'JWT segments are not base64url' };
  }
  let payload = null;
  try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); }
  catch { return { ok: false, reason: 'JWT payload does not decode to JSON' }; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'JWT payload is not a JSON object' };
  }
  const exp = payload.exp === undefined ? 0 : Number(payload.exp);
  if (payload.exp !== undefined) {
    if (!Number.isFinite(exp)) return { ok: false, reason: 'JWT exp claim is not a number' };
    if (exp * 1000 <= Date.now()) {
      return { ok: false, reason: 'JWT expired: exp=' + exp + ' is in the past' };
    }
  }
  return {
    ok: true,
    jwt: true,
    id: typeof payload.id === 'string' ? payload.id : '',
    sub: typeof payload.sub === 'string' ? payload.sub : '',
    exp,
  };
}

/* ── the routing decision ────────────────────────────────────────────────
 * One place decides where an outbound call goes, so "is this routed?" has one
 * answer and the response can carry it.
 *
 * What routes: the chat forward and the upstream-key probe — both talk to the
 * same chat origin, and a probe that went a different way would say nothing
 * about the call it is vouching for.
 *
 * What stays direct, on purpose: POST /captcha/verify and the donation
 * exchange (verifyDonation → verifyCaptchaParam). Both are Aliyun captcha
 * traffic, and the captcha widget stays direct because
 * it breaks behind a proxy — an exit whose address the captcha does not
 * recognise is worse than no exit. Every /status-style call is local to this
 * process and never leaves it, so there is nothing to route.
 */
let egressNext = 0;              // round-robin cursor over EGRESS_ROUTES
let egressFallbackLogged = false;

/* The outcome window per route: what this hub observed, not what a route
 * claims. Recent-first; shift when full. */
function routeRecord(route) {
  if (!route.recent) route.recent = [];
  return route.recent;
}

function noteEgressOutcome(route, ok) {
  if (!route) return;
  const rec = routeRecord(route);
  rec.unshift({ ok, at: Date.now() });
  if (rec.length > EGRESS_WINDOW) rec.length = EGRESS_WINDOW;
}

/* Health from the recorded outcomes, never from reachability alone: a route
 * the tunnel opens but that delivers nothing fails here, not just one that
 * refuses the handshake (REQ-35). */
function routeHealth(route) {
  const rec = routeRecord(route);
  const n = Math.min(rec.length, EGRESS_MIN_SAMPLES);
  if (n < EGRESS_MIN_SAMPLES) return 'unproven';
  let fails = 0;
  for (let i = 0; i < n; i++) if (!rec[i].ok) fails++;
  return fails / n >= EGRESS_ERROR_RATE ? 'failing' : 'ok';
}

function routeRemoved(route) {
  return route.removedAt != null;
}

function egressDeadCount() {
  const now = Date.now();
  return EGRESS_ROUTES.filter((r) => r.deadUntil > now).length;
}

function egressRemovedCount() {
  return EGRESS_ROUTES.filter(routeRemoved).length;
}

function pickEgress(exclude) {
  const e = state.egress;
  if (e.mode === 'direct' || !EGRESS_ROUTES.length) return null;
  const now = Date.now();
  // Pools in declared order, round-robin inside each: the first pool with a
  // usable route wins. With one pool this is exactly the old flat rotation.
  const pools = [];
  for (const r of EGRESS_ROUTES) if (pools.indexOf(r.pool) < 0) pools.push(r.pool);
  for (const pool of pools) {
    const inPool = EGRESS_ROUTES.filter((r) => r.pool === pool);
    for (let i = 0; i < inPool.length; i++) {
      const route = inPool[(egressNext + i) % inPool.length];
      if (route === exclude) continue;     // never retry onto the one that just failed
      if (route.deadUntil > now) continue;
      if (routeRemoved(route)) continue;   // removed on error rate, not time
      egressNext = (egressNext + i + 1) % inPool.length;
      return route;
    }
  }
  return null;                    // every route is dead or removed
}

function markEgressDead(route, why) {
  route.deadUntil = Date.now() + EGRESS_DEAD_MS;
  state.egress.lastError = (why && why.message) || String(why || 'handshake failed');
  state.egress.dead = egressDeadCount();
  egressFallbackLogged = false;
  log('egress route ' + route.host + ':' + route.port + ' marked dead for '
    + Math.round(EGRESS_DEAD_MS / 1000) + 's: ' + state.egress.lastError
    + ' (' + state.egress.dead + '/' + EGRESS_ROUTES.length + ' dead)');
}

/* A route whose recent outcomes are mostly failures is taken out of rotation
 * outright. The dead window would bring it back on a timer no matter how it
 * was behaving; removal waits for an operator or a restart. There is no
 * automatic way back — a removed route is never picked again, so it can never
 * earn its own reprieve. */
function recheckEgressRemoval(route) {
  if (EGRESS_ERROR_RATE <= 0) return;
  if (routeHealth(route) !== 'failing' || routeRemoved(route)) return;
  route.removedAt = Date.now();
  state.egress.removed = egressRemovedCount();
  log('egress route ' + route.host + ':' + route.port + ' removed from rotation: '
    + 'error rate over the last ' + EGRESS_MIN_SAMPLES + ' calls is above '
    + EGRESS_ERROR_RATE + ' (POST /egress/routes {action:"reinstate"} to bring it back)');
}

/* One line when a call has to go direct because nothing is alive — never one
 * per request, or a dead circuit list would be a log flood. */
function noteEgressFallback() {
  if (egressFallbackLogged) return;
  egressFallbackLogged = true;
  log('egress: all ' + EGRESS_ROUTES.length + ' route(s) are dead, so this call goes direct'
    + (state.egress.lastError ? ' (' + state.egress.lastError + ')' : ''));
}

/* Route one request and label it in `egress.label`. A handshake failure marks
 * that route dead and retries once on the next live one; with none left the
 * call goes direct and says so. Anything else (an upstream refusing, a reset
 * after the tunnel is up) is the upstream's answer, not the route's fault —
 * but "the route answered" is the route's credit, so the outcome an exit
 * earns is: a response came back through it, or it did not. */
async function egressForward(origin, path, request, egress) {
  const mode = state.egress.mode;
  let route = pickEgress();
  if (route) egress.label = mode;
  else if (mode === 'direct') egress.label = 'direct';
  else {
    egress.label = 'direct-fallback';
    noteEgressFallback();
  }

  let up;
  try {
    up = await forward(origin, path, Object.assign({}, request, { route }));
  } catch (e) {
    if (route) {
      // The route the call rode delivered nothing. Whether the tunnel refused
      // or the request died on the way back, it did not deliver.
      noteEgressOutcome(route, false);
      recheckEgressRemoval(route);
    }
    if (!e || !e.tunnel || !route) throw e;
    markEgressDead(route, e);
    const next = pickEgress(route);
    if (next) {
      egress.label = mode;
      route = next;               // the retry rides this one; credit follows
      try {
        up = await forward(origin, path, Object.assign({}, request, { route: next }));
      } catch (e2) {
        noteEgressOutcome(next, false);
        recheckEgressRemoval(next);
        throw e2;
      }
    } else {
      egress.label = 'direct-fallback';
      noteEgressFallback();
      route = null;               // no route rode this call; nothing to credit
      up = await forward(origin, path, Object.assign({}, request, { route: null }));
    }
  }
  // A response that came back through the route is the route's credit — the
  // HTTP status it carried is the upstream's answer, not the route's health.
  if (route && egress.label !== 'direct-fallback') noteEgressOutcome(route, true);
  if (route && egress.label !== 'direct-fallback' && !egressDeadCount()) {
    // Nothing is dead any more, so the last routing error is history rather
    // than a standing warning.
    state.egress.lastError = null;
    egressFallbackLogged = false;
  }
  return up;
}

/* Register a new conversation the way the site does before its first
 * completion: POST /api/v1/chats/new with the completion's credential and
 * headers, body {chat:{id,title,models}}. The server answers 200 with its own
 * uuid in `id` (and chat.id), replacing the id sent; that uuid is what the
 * completion's chat_id must carry. Direct or through the operator's egress
 * route alike. Any failure answers '' - the caller falls back to the hub's own
 * chat id and the call still goes out. Never logs the bearer. */
async function registerZaiChat(dest, cred, tag, model, localChatId, egress) {
  try {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-fe-version': FE_VERSION,
      'x-region': dest.region,
      'x-glm-caller': tag,
    };
    if (cred.key) h.authorization = 'Bearer ' + cred.key;
    Object.assign(h, browserShapedHeaders(originOf(dest.origin)));
    const r = await egressForward(dest.origin, '/api/v1/chats/new', {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ chat: { id: localChatId, title: 'New Chat', models: [model] } }),
      timeoutMs: UPSTREAM_KEY_PROBE_MS,
    }, egress);
    const answer = await r.text();
    if (!r.ok) {
      log('chat -> ' + model + ' chats/new answered HTTP ' + r.status
        + '; keeping the hub chat id as chat_id');
      return '';
    }
    const j = JSON.parse(answer);
    const id = typeof j.id === 'string' && j.id ? j.id
      : (j.chat && typeof j.chat.id === 'string' && j.chat.id ? j.chat.id : '');
    if (!id) {
      log('chat -> ' + model + ' chats/new answered no id; keeping the hub chat id as chat_id');
      return '';
    }
    return id;
  } catch (e) {
    log('chat -> ' + model + ' chats/new failed (' + (e && e.name === 'AbortError' ? 'timed out' : 'unreachable')
      + '); keeping the hub chat id as chat_id');
    return '';
  }
}

/* One cheap call carrying the token, bounded at 5 s, never more than one. Only
 * when an upstream is configured: without GLM_UPSTREAM there is nowhere to
 * probe, so the answer is 'unverified' — never 'valid'. */
async function probeUpstreamKey(source, key, tag) {
  const egress = { label: 'direct' };
  const answer = await probeWithKey(source, key, tag, egress);
  return Object.assign({}, answer, {
    egress: egress.label,
    note: answer.note + ' (egress: ' + egress.label + ')',
  });
}

async function probeWithKey(source, key, tag, egress) {
  if (!UPSTREAM.url) return { health: 'unverified', status: 0, note: 'no upstream is configured to probe' };
  const via = SOURCES[source];
  /* The probe carries what the real call carries, signature included: an
   * upstream that verifies the signature would otherwise answer 401 to a
   * perfectly good token, and the gate would blame the credential. One prompt,
   * signed with the probed key the same way the forward signs `promptOf`. */
  const prompt = 'ping';
  const signed = signZai(prompt, key);
  try {
    const r = await egressForward(UPSTREAM.url.replace(/\/+$/, ''), signedPath(via.path, signed), {
      method: 'POST',
      headers: Object.assign({
        'content-type': 'application/json',
        authorization: 'Bearer ' + key,
        'x-fe-version': FE_VERSION,
        'x-region': via.region,
        'x-glm-caller': tag,
        'x-signature': signed.signature,
      }, browserShapedHeaders(originOf(UPSTREAM.url))),
      body: JSON.stringify({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: prompt }],
        signature_prompt: prompt,
        stream: false,
      }),
      timeoutMs: UPSTREAM_KEY_PROBE_MS,
    }, egress);
    const body = await r.text().catch(() => '');   // read it, so the socket is not left half-read
    if (r.status === 401 || r.status === 403) {
      return { health: 'refused', status: r.status, note: 'the upstream refused the token (HTTP ' + r.status + ')' };
    }
    if (r.status === 429) {
      return {
        health: 'dead', status: r.status, deadUntil: Date.now() + UPSTREAM_KEY_DEAD_MS,
        note: 'the upstream throttled the token (HTTP 429); held for 10 minutes',
      };
    }
    if (r.ok) {
      // A 200 from chat.z.ai can still carry an SSE error envelope (model not
      // available for this account, captcha required): the token reached the
      // upstream, but the call was refused, so it is not proof of health.
      const meta = replyMeta(body);
      if (meta.error) {
        return {
          health: 'unverified', status: r.status,
          note: 'the probe answered HTTP ' + r.status + ' with an upstream error: ' + meta.error
            + (meta.errorCode ? ' [' + meta.errorCode + ']' : ''),
        };
      }
      return { health: 'ok', status: r.status, note: 'the upstream accepted the token (HTTP ' + r.status + ')' };
    }
    return {
      health: 'unverified', status: r.status,
      note: 'the probe answered HTTP ' + r.status + ', which says nothing about the token',
    };
  } catch (e) {
    return {
      health: 'unverified', status: 0,
      note: 'the probe could not be attempted (' + (e && e.name === 'AbortError' ? 'timed out' : 'unreachable') + ')',
    };
  }
}

/* The credentials to try, in order: a live pool token for this source (proven
 * 'ok' first, then 'unverified'), then GLM_UPSTREAM_KEY, then nothing. A dead
 * token is skipped until its hold expires; after that it is a candidate again,
 * relabelled 'unverified' because nothing re-proved it. */
/* The operator's declared login contract for a source, from the env block
 * above: the URL and the response field. Contributors inherit these — they
 * bring credentials, never a contract. */
function operatorLoginUrl(source) {
  const a = UPSTREAM_ACCOUNTS.find((x) => x.id === source);
  return a ? a.loginUrl : '';
}

function operatorTokenField(source) {
  const a = UPSTREAM_ACCOUNTS.find((x) => x.id === source);
  return (a && a.tokenField) || 'token';
}

function operatorRefreshUrl(source) {
  const a = UPSTREAM_ACCOUNTS.find((x) => x.id === source);
  return a ? a.refreshUrl : '';
}

function operatorSessionMode(source) {
  const a = UPSTREAM_ACCOUNTS.find((x) => x.id === source);
  return (a && a.sessionMode) || 'legacy';
}

/* The Origin a browser sends on the site's own POST: the declared URL's origin,
 * nothing else. A live probe on 2026-12-23 showed chat.z.ai answers 403
 * CSRF_ORIGIN_REJECTED to a CSRF-tagged login or refresh without it, and
 * reaches the captcha check with it. Empty for a non-http(s) URL. */
function originOf(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.origin : '';
  } catch {
    return '';
  }
}

function upstreamCredentials(source) {
  const now = Date.now();
  const pool = [...state.upstreamKeys.values()]
    .filter((k) => k.source === source)
    .filter((k) => {
      if (k.health !== 'dead') return true;
      if (k.deadUntil > now) return false;
      k.health = 'unverified';
      return true;
    });
  pool.sort((a, b) => (a.health === 'ok' ? 0 : 1) - (b.health === 'ok' ? 0 : 1));
  const out = pool.map((k) => ({
    key: k.key,
    kind: k.health === 'ok' ? 'pool' : 'pool-unverified',
    entry: k,
  }));
  // The account pool (DECISION-09): after the contributed tokens, before the
  // env key. Only a source with an account and a declared login exchange
  // enters here — an unconfigured one says so on /status instead of guessing.
  // Held token → use it; none yet → still offered, and the call fetches one
  // on first need (skipped while a failed re-login is cooling down).
  const acct = state.upstreamAccounts.get(source);
  if (acct && acct.configured && (acct.token || !(acct.reloginUntil > now))) {
    out.push({ key: acct.token || '', kind: 'account', entry: null, account: acct });
  }
  // Contributed accounts (the token pool's open door, for the email+password
  // kind): after the operator's own account, before the env key. Same shape,
  // same rules — a healthy token first, a cooled-down login not retried.
  const contrib = [...state.contributedAccounts.values()]
    .filter((a) => a.source === source && (a.token || !(a.reloginUntil > now)));
  contrib.sort((a, b) => (a.health === 'ok' ? 0 : 1) - (b.health === 'ok' ? 0 : 1));
  for (const a of contrib) {
    out.push({ key: a.token || '', kind: 'account', entry: null, account: a });
  }
  if (UPSTREAM.key) out.push({ key: UPSTREAM.key, kind: 'env', entry: null });
  if (!out.length) out.push({ key: '', kind: 'none', entry: null });
  return out;
}

/* A token read out of a declared answer: the named field flat, or the same
 * field inside a `data` wrapper (`{data:{token}}`, which z.ai's token_v2
 * session mode uses). Anything shorter than 20 chars or carrying whitespace or
 * control characters is not a session token. */
function tokenFromAnswer(answer, field) {
  if (!answer || typeof answer !== 'object') return '';
  const flat = answer[field];
  const wrapped = answer.data && typeof answer.data === 'object' ? answer.data[field] : undefined;
  const token = typeof flat === 'string' ? flat : (typeof wrapped === 'string' ? wrapped : '');
  return token.length >= 20 && !/[\s\x00-\x1f\x7f]/.test(token) ? token : '';
}

/* Renew a held session without spending the password again: POST `{}` to the
 * operator-declared refresh URL. chat.z.ai's contract (proven live 2026-12-26):
 * with the `__Secure-owui_refresh` cookie the request is content-type,
 * `X-WebUI-CSRF: 1`, `Origin` and `Cookie` — no bearer needed and the cookie is
 * not rotated; with only a held bearer the bearer rides along too. A 2xx whose
 * body carries the token field flat or under `data` replaces the held token and
 * resets the cooldown. Anything else is a refusal — logged by status only, and
 * the caller falls back to the declared login. Direct, never through egress,
 * for the same reason the login is. */
async function accountRefresh(acct, cause) {
  const src = acct.source;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM.timeoutMs);
    const refreshOrigin = originOf(acct.refreshUrl);
    const headers = Object.assign({
      'content-type': 'application/json',
      'x-webui-csrf': '1',
    }, refreshOrigin ? { origin: refreshOrigin } : {});
    if (acct.refreshCookie) headers.cookie = REFRESH_COOKIE_NAME + '=' + acct.refreshCookie;
    else if (acct.token) headers.authorization = 'Bearer ' + acct.token;
    else {
      clearTimeout(timer);
      return null;
    }
    const r = await fetch(acct.refreshUrl, {
      method: 'POST',
      headers,
      body: '{}',
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await r.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch { /* non-json */ }
    const token = tokenFromAnswer(answer, acct.tokenField);
    if (r.ok && token) {
      acct.token = token;
      acct.tokenAt = Date.now();
      acct.refreshes = (acct.refreshes || 0) + 1;
      acct.health = 'ok';
      acct.lastStatus = r.status;
      acct.reloginUntil = 0;
      acct.note = 'refreshed after ' + cause + ' (' + r.status + '); the password was not re-sent';
      probeNote = ''; probeStatus = r.status; probeBadUrl = false;
      log('account ' + src + ' session refreshed (HTTP ' + r.status + '), the held token was replaced');
      scheduleSaveState();
      return acct;
    }
    log('account ' + src + ' refresh refused: HTTP ' + r.status
      + (r.ok ? ' without a "' + acct.tokenField + '" field' : '') + '; trying the declared login');
    return null;
  } catch (e) {
    log('account ' + src + ' refresh failed: '
      + (e && e.name === 'AbortError' ? 'timed out' : 'could not connect') + '; trying the declared login');
    return null;
  }
}

/* The account's one live exchange: POST the email and password to the
 * operator-declared URL, read the token out of the field they named. No
 * vendor's login contract is known here and none is invented — the operator
 * declares the endpoint and the response field, and whatever the login cannot
 * get stays a logged refusal with the reason, never a guessed credential.
 * A held token plus a declared refresh URL is tried first (accountRefresh):
 * a dead access token is renewed without re-sending the password; when the
 * refresh cannot (absent, refused, unreachable) the declared login runs.
 * Like /captcha/verify and donations, this is a direct call and never rides a
 * SOCKS5 egress route: routing chat traffic is what routes are for, and a
 * login that silently exits through another country is not. */
async function accountRelogin(acct, cause, captchaParam) {
  const src = acct.source;
  const now = Date.now();
  probeBadUrl = false;
  if (acct.reloginUntil > now) return false;   // a failed login is not retried yet
  // A refresh cookie alone can mint a bearer: the cookie-only refresh is the
  // whole revive path, so it runs before the password ever does.
  if (acct.refreshUrl && (acct.refreshCookie || acct.token)) {
    const refreshed = await accountRefresh(acct, cause);
    if (refreshed) return refreshed;
  }
  if (!acct.loginUrl || !acct.email || !acct.password) {
    // The env account names the env knob that would fix it; a contributed row
    // already carries the operator's declared URL per source, so it only says
    // no exchange is declared for its source.
    acct.note = !acct.loginUrl
      ? (acct.contributed
        ? 'no login URL is declared for ' + src + ', so a dead session cannot be re-logged'
        : 'no login URL is declared (GLM_' + (src === 'z.ai' ? 'ZAI' : 'CN')
          + '_LOGIN_URL), so a dead session cannot be re-logged')
      : 'no email/password is configured (GLM_' + (src === 'z.ai' ? 'ZAI' : 'CN')
        + '_ACCOUNT_EMAIL / …_PASSWORD), so there is no login to fall back to'
        + (acct.refreshCookie ? ' — the refresh cookie was refused' : '');
    log('account ' + src + ' cannot re-login: ' + acct.note);
    return false;
  }
  // A login that needs a captcha presents one as captcha_verify_param (what
  // chat.z.ai's signin requires). A param supplied by the contribution form is
  // spent as-is and never touches the minted pool; otherwise the caller's
  // already-spent entry is reused when it has one, so a call never burns two
  // entries; otherwise the oldest minted entry is taken. With an empty pool the
  // body is just the credentials and the upstream says no. An entry handed to
  // the login is not refunded on an HTTP answer — the upstream saw it; only a
  // transport failure puts an entry the login itself took back, as on chat. A
  // caller's entry is the caller's to refund.
  const own = !captchaParam;
  const spent = captchaParam ? { param: captchaParam } : consumeToken();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM.timeoutMs);
    const body = { email: acct.email, password: acct.password };
    if (spent && spent.param) body.captcha_verify_param = spent.param;
    // chat.z.ai's client asks for token_v2/cookie_v2 with `session_mode=` on
    // the URL and `X-WebUI-CSRF: 1`; legacy is the bare POST. The URL is the
    // operator's declared one; only the query tag named by their mode is added.
    // Origin is the declared origin (a browser sends it; the site rejects a
    // CSRF-tagged call without it with 403 CSRF_ORIGIN_REJECTED).
    const sessionMode = acct.sessionMode || operatorSessionMode(src);
    const mode = sessionMode && sessionMode !== 'legacy' ? sessionMode : '';
    const loginUrl = mode
      ? acct.loginUrl + (acct.loginUrl.includes('?') ? '&' : '?') + 'session_mode=' + encodeURIComponent(mode)
      : acct.loginUrl;
    // The live sign-in capture (2026-12-26) carries origin, `x-region:
    // overseas`, `x-webui-csrf: 1` and the browser's language/agent; the hub
    // sent only content-type, csrf and origin, which is what the site's own
    // client does not do. A refusal still stays a refusal — this is the wire
    // shape, not a bypass.
    const loginOrigin = originOf(acct.loginUrl);
    const headers = Object.assign({ 'content-type': 'application/json' },
      browserShapedHeaders(loginOrigin),
      { 'x-region': (SOURCES[src] && SOURCES[src].region) || CONFIG.upstream.region });
    if (mode) headers['x-webui-csrf'] = '1';
    const r = await fetch(loginUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await r.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch { /* non-json */ }
    const token = tokenFromAnswer(answer, acct.tokenField);
    if (r.ok && token) {
      acct.token = token;
      acct.tokenAt = Date.now();
      acct.relogins = (acct.relogins || 0) + 1;
      acct.health = 'ok';
      acct.lastStatus = r.status;
      acct.reloginUntil = 0;
      acct.note = 're-logged after ' + cause + ' (' + r.status + ')'
        + (captchaParam && /contribution/.test(cause) ? ' using the supplied captcha param'
          : spent ? ' using a minted captcha param' : ' with no captcha param in the pool');
      probeNote = ''; probeStatus = r.status; probeBadUrl = false;
      log('account ' + src + ' re-logged in (HTTP ' + r.status + '), a fresh session token is held');
      scheduleSaveState();
      return acct;                      // truthy for the callers; token fields for the contribute probe
    }
    acct.health = 'failing';
    acct.lastStatus = r.status;
    acct.reloginUntil = now + ACCOUNT_RELOGIN_COOLDOWN_MS;
    /* A 404 (and a 405) says the declared URL is not a login endpoint at all:
     * the operator's declaration is wrong, not the credentials. Saying "did not
     * answer these credentials with a token" here sends a visitor hunting for a
     * typo in an address that was never the problem. An HTML body is the
     * exception: an edge/WAF page answering 405 says the request was blocked,
     * not that the address is absent (observed live on chat.z.ai, 2026-12-23). */
    const wafPage = /^\s*(<!doctype|<html)/i.test(text);
    const urlWrong = (r.status === 404 || r.status === 405) && !wafPage;
    const why = refusalReason(answer);
    const noField = answer && typeof answer === 'object'
      && !(acct.tokenField in answer)
      && !(answer.data && typeof answer.data === 'object' && acct.tokenField in answer.data);
    acct.note = urlWrong
      ? 'the declared login URL answered HTTP ' + r.status + ' — that address is not a login endpoint'
        + ' (an operator setting: GLM_' + (src === 'z.ai' ? 'ZAI' : 'CN') + '_LOGIN_URL); these credentials'
        + ' were not judged and nothing was stored'
      : 'the declared login answered HTTP ' + r.status
        + (wafPage ? ' with an HTML page (a WAF/edge block, not a login answer)' : '')
        + (why ? ' — upstream said: ' + why : noField ? ' without a "' + acct.tokenField + '" field' : '')
        + (spent ? '' : ' (the pool held no captcha param to send)')
        + (!captchaParam && spent ? ' (captcha: a minted pool entry was sent)' : '')
        + (acct.token ? '; token unchanged' : '; no token was stored');
    probeNote = acct.note; probeStatus = r.status; probeBadUrl = urlWrong;   // surfaced by the contribute probe
    log('account ' + src + ' re-login refused: HTTP ' + r.status + '; keeping the old token');
    return false;
  } catch (e) {
    if (own && spent) {
      state.tokens.unshift(spent);
      state.consumed = Math.max(0, state.consumed - 1);
      scheduleSaveState();
    }
    acct.health = 'failing';
    acct.reloginUntil = now + ACCOUNT_RELOGIN_COOLDOWN_MS;
    acct.note = 'the declared login is unreachable ('
      + (e && e.name === 'AbortError' ? 'timed out' : 'could not connect') + ')';
    probeNote = acct.note; probeStatus = 0; probeBadUrl = false;
    log('account ' + src + ' re-login failed: ' + acct.note);
    return false;
  }
}

/* Called on the upstream refusals that mean the credential died: 401 and 403
 * are auth, 429 is throttling and says nothing about the token. Tries the
 * declared refresh first (held token, no password), then the declared login
 * once — the cooldown only counts from a FAILED login, so an inline re-login
 * right after a first-need fetch is allowed. `captchaParam` is the entry the
 * caller already spent for this request: the login presents it rather than
 * taking a second one from the pool. Returns whether a fresh token is held, so
 * the caller can retry this same call with it. */
async function markAccountRefused(acct, status, captchaParam) {
  acct.health = 'dead';
  acct.lastStatus = status;
  const got = await accountRelogin(acct, 'HTTP ' + status, captchaParam);
  if (!got) {
    log('account ' + acct.source + ' holds no usable token after HTTP ' + status
      + '; calls fall through to the next credential');
  }
  return got;
}

/* A pool token the upstream refused or throttled is held dead, so the next call
 * does not spend a pool entry on it. One line, the id only: a token is never
 * logged. */
function markUpstreamKeyDead(entry, status) {
  entry.fails = (entry.fails || 0) + 1;
  entry.health = 'dead';
  entry.deadUntil = Date.now() + UPSTREAM_KEY_DEAD_MS;
  log('upstream key ' + entry.id + ' (' + entry.source + ') is dead: HTTP ' + status
    + '; held for ' + Math.round(UPSTREAM_KEY_DEAD_MS / 60000) + ' min');
}

/* Metadata only — the token never leaves the store. */
function upstreamKeyRow(k) {
  return {
    id: k.id,
    source: k.source,
    addedBy: k.addedBy,
    at: k.at,
    uses: k.uses,
    lastUsed: k.lastUsed || null,
    health: k.health,
    deadUntil: k.health === 'dead' ? k.deadUntil : null,
    jwt: k.jwt,
  };
}

/* Who contributed: the person's name, or the role when the session is not a
 * person. Never the token, and never anything derived from it. */
function contributorOf(session) {
  return (session && (session.name || session.role)) || '';
}

function upstreamKeyStats() {
  const all = [...state.upstreamKeys.values()];
  const count = (h) => all.filter((k) => k.health === h).length;
  const bySource = {};
  for (const s of UPSTREAM_KEY_SOURCES) bySource[s] = all.filter((k) => k.source === s).length;
  return {
    total: all.length,
    bySource,
    healthy: count('ok'),
    dead: count('dead'),
    unverified: count('unverified'),
    refused: count('refused'),     // never stored: a refusal is a 400, not a row
    uses: all.reduce((a, k) => a + (k.uses || 0), 0),
  };
}

/* ── http ────────────────────────────────────────────────────────────────── */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;
  const session = readSession(req.headers.cookie);

  if (p === '/status') {
    // The operator view is no longer open to the world. Before this, anyone
    // who reached the port saw every number and every partner IP.
    if (!session) {
      return json(res, 401, {
        error: 'a session is required to read the operator panel',
        hint: 'POST /session with {role:"admin", key:"…"}',
      });
    }
    if (!isAdminish(session.role)) {
      return json(res, 403, {
        error: 'this panel is for the admin role; you are ' + session.role,
      });
    }
    flushState();
    return json(res, 200, Object.assign(statusPayload(req), { viewer: session.role }));
  }

  // The public half: what a partner page may know about itself, no operator data.
  if (p === '/status/self') {
    if (!session) return json(res, 401, { error: 'no session' });
    // "Is my address an exit right now" is answerable, so it is answered: a
    // socket counts when it is still open and either belongs to this person or
    // arrived from this address. The claim a page sends in `hello` is display
    // only (`ip`); matching uses `addr`, which this hub observed itself.
    const address = addrOf(req);
    const mine = [...state.partners.values()].filter((q) => q.state !== 'gone'
      && ((session.name && q.person === session.name) || q.addr === address));
    const online = [...state.partners.values()].filter((q) => q.state !== 'gone').length;
    return json(res, 200, {
      ok: true,
      role: session.role,
      port: PORT,
      socket: '/minter/ws',
      pool: { target: TARGET, lowwater: LOWWATER },
      authMode: 'keyed roles: partner, admin and superadmin need a key, user is open',
      you: {
        name: session.name || null,
        address,
        offered: mine.length > 0,
        sockets: mine.length,
        mints: mine.reduce((a, q) => a + (q.mints || 0), 0),
        since: mine.length ? Math.min(...mine.map((q) => q.since)) : null,
      },
      poolNow: {
        tokens: state.tokens.length,
        inflight: state.inflight,
        online,
        minted: [...state.partners.values()].reduce((a, q) => a + (q.mints || 0), 0),
        failed: state.failed,
        target: TARGET,
        lowwater: LOWWATER,
        note: 'live pool state for the page that shows it; the per-caller detail is /status, which is admin only',
      },
      // The upstream keys this person contributed: the same metadata rows, and
      // only their own. Counts, never tokens — not even their own.
      myKeys: [...state.upstreamKeys.values()]
        .filter((k) => k.addedBy === contributorOf(session))
        .map(upstreamKeyRow),
      // The accounts this person contributed: state only, never the email or
      // the password — not even their own.
      myAccounts: [...state.contributedAccounts.values()]
        .filter((a) => a.addedBy === contributorOf(session))
        .map((a) => ({
          id: a.id,
          source: a.source,
          health: a.health,
          hasToken: Boolean(a.token),
          relogins: a.relogins,
          coolingUntil: a.reloginUntil > Date.now() ? a.reloginUntil : null,
          at: a.at,
        })),
    });
  }

  /* ── login captcha: prove a solved widget, hand back a single-use ticket ──
   * Public by necessity — the sign-in page has no session yet. A ticket is only
   * ever minted from an Aliyun `valid`, so "trust me, I solved it" is not a way
   * in: an unreachable or timed-out exchange answers `unverified` and no ticket.
   * The gate only matters when LOGIN_CAPTCHA is set, but this route always
   * answers, so a statically served page can settle the widget early. */
  if (p === '/captcha/login/verify' && req.method === 'POST') {
    const body = await readBody(req);
    const param = captchaParamFrom(body && (body.param || body.captchaVerifyParam));
    if (!param) {
      return json(res, 400, { error: 'send {"param": "<captchaVerifyParam>"} from a solved widget' });
    }
    // Public route, so an address gets one exchange at a time; a second one is
    // told to wait rather than fanned out to Aliyun.
    const who = 'ip:' + addrOf(req);
    if (loginVerifying.has(who)) {
      res.setHeader('retry-after', String(DONATE_RETRY_AFTER_S));
      return json(res, 429, {
        error: 'one captcha is already being checked for this address; try again in '
          + DONATE_RETRY_AFTER_S + 's',
        retry_after_seconds: DONATE_RETRY_AFTER_S,
      });
    }
    loginVerifying.add(who);
    let verdict;
    try {
      verdict = await exchangeCaptcha(param);
    } finally {
      loginVerifying.delete(who);
    }
    if (verdict.status === 'valid') {
      const now = Date.now();
      pruneLoginTickets(now);
      const ticket = randomBytes(18).toString('base64url');
      loginTickets.set(ticket, { issuedAt: now, addr: addrOf(req) });
      log('login captcha solved; ticket issued');
      return json(res, 200, {
        ok: true,
        ticket,
        expires_in_seconds: Math.round(LOGIN_TICKET_TTL_MS / 1000),
      });
    }
    return json(res, verdict.status === 'invalid' ? 422 : 503, {
      ok: false,
      status: verdict.status,
      detail: verdict.detail,
    });
  }

  if (p === '/session' && req.method === 'POST') {
    const clientAddr = addrOf(req);
    const blockedEntry = state.loginAttempts.get(clientAddr);
    if (blockedEntry && blockedEntry.resetAt > Date.now() && blockedEntry.count >= LOGIN_LIMIT) {
      const secs = Math.max(1, Math.ceil((blockedEntry.resetAt - Date.now()) / 1000));
      res.setHeader('retry-after', String(secs));
      return json(res, 429, {
        error: 'too many failed sign-in attempts; try again in ' + secs + 's',
        retry_after_seconds: secs,
      });
    }
    const body = await readBody(req);
    // A body that does not parse is not a keyless sign-in. Refuse it, or a
    // client sending garbage would be handed the open role with a 200.
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });

    // The human-captcha gate: every role, keyed or open, passes through here
    // when it is on. The page posts the ticket from /captcha/login/verify, which
    // is single-use and bound to this address.
    if (LOGIN_CAPTCHA) {
      const ticket = String((body && body.captchaTicket) || '');
      pruneLoginTickets(Date.now());
      const held = ticket ? loginTickets.get(ticket) : null;
      if (!held || !addrMatches(held.addr, clientAddr)) {
        return json(res, 401, {
          error: 'this hub requires a solved captcha to sign in',
          captcha: 'required',
          hint: 'solve the widget, POST the param to /captcha/login/verify, then resend with captchaTicket',
        });
      }
      loginTickets.delete(ticket);
    }

    const asked = String((body && body.role) || '').toLowerCase();
    const key = body && body.key;
    let named = String((body && body.name) || '').trim();

    // The sign-in page sends a key and no role, so the key resolves it here. A
    // request with no key at all is the open role (user); a key that matches
    // nothing is nobody - a typo must not be a user session.
    const found = asked ? null : resolveKey(key);
    if (asked && !ROLES.has(asked)) {
      return json(res, 400, { error: 'role must be user, partner, admin or superadmin' });
    }
    const role = asked || (found ? found.role : key ? '' : 'user');
    if (!role) {
      const prev = state.loginAttempts.get(clientAddr);
      const now = Date.now();
      state.loginAttempts.set(clientAddr, prev && prev.resetAt > now
        ? { count: prev.count + 1, resetAt: prev.resetAt }
        : { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      log('refused session: the key matched no role');
      return json(res, 401, {
        error: 'that key is not one this hub knows, so no role was granted',
        role: null,
      });
    }
    if (found && found.name) {
      // The key already says who the caller is, so a name is only checked, never
      // believed.
      if (named && named !== found.name) {
        return json(res, 400, { error: 'that name does not match the key presented' });
      }
      named = found.name;
    }

    // A privileged role needs its key. This is the fix for "anyone can be
    // admin": the role is no longer whatever the caller types.
    const owner = named && state.people.get(named);
    let identity = null;
    if (owner && owner.role === role && checkKey(role, body && body.key)
      && credentialMatches(owner, body && body.key)) {
      // The person's own key: the session carries their name.
      identity = owner.name;
      owner.uses++;
    } else if (role === 'superadmin' && (!named || named === SUPERADMIN_NAME)
      && checkKey(role, body && body.key)) {
      // The seeded superadmin has a name even when the caller sends none, so
      // its sessions, mint sockets and donations are attributable like a
      // person's rather than being an anonymous admin.
      identity = SUPERADMIN_NAME;
      const seed = state.people.get(SUPERADMIN_NAME);
      if (seed) seed.uses++;
    } else if (!checkKey(role, body && body.key)) {
      const prev = state.loginAttempts.get(clientAddr);
      const now = Date.now();
      state.loginAttempts.set(clientAddr, prev && prev.resetAt > now
        ? { count: prev.count + 1, resetAt: prev.resetAt }
        : { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      log('refused ' + role + ' session: ' + (needsKey(role) ? 'wrong or missing key' : 'not allowed'));
      return json(res, 401, {
        error: needsKey(role)
          ? 'this role needs a key; send {role, key, name?}'
          : 'this role cannot be granted',
        role,
      });
    } else if (named && !owner) {
      return json(res, 400, { error: 'unknown person: ' + named + ' (the hub knows: ' + [...state.people.keys()].join(', ') + ')' });
    } else if (owner && owner.role !== role) {
      return json(res, 400, { error: named + ' holds the ' + owner.role + ' key, not ' + role });
    } else if (named) {
      // A name was offered and the key is valid for the role, but it is not that
      // person's own key. Dropping the name here would sign someone in as a
      // generic role while the page said a name was set - refuse instead.
      return json(res, 400, {
        error: 'that name does not match the key presented: ' + named + ' needs ' + named
          + "'s own key, or send no name and sign in as the role",
      });
    }

    state.loginAttempts.delete(clientAddr);
    const cookie = issueSession(role, identity);
    // httpOnly: the page does not need to read it, and scripts shouldn't.
    // SameSite=Lax: fine for a same-origin socket handshake.
    // Secure only when the browser is on https - see cookieSecure().
    res.setHeader('set-cookie',
      'glm_sid=' + encodeURIComponent(cookie) + '; HttpOnly; SameSite=Lax; Path=/; Max-Age='
        + Math.max(60, Math.floor(SESSION_TTL_MS / 1000))
        + (cookieSecure(req) ? '; Secure' : ''));
    log('session issued for role ' + role
      + (identity ? ' as person ' + identity : '')
      + (needsKey(role) ? ' (key accepted)' : ' (open role)'));
    return json(res, 200, {
      ok: true,
      role,
      name: identity,
      verified: needsKey(role) ? 'key' : 'none',
      note: identity
        ? 'the role was granted to ' + identity + ' by their key in the people registry'
        : needsKey(role)
          ? 'the role was granted by its key; no person claimed it (send name to sign as a person)'
          : 'no key needed for this role: lending an IP grants no access',
    });
  }

  if (p === '/session' && req.method === 'GET') {
    return json(res, 200, session
      ? { ok: true, role: session.role, name: session.name || null }
      : { ok: false, role: null, name: null });
  }

  /* ── deployment config for the browser ────────────────────────────────────
   * The minter page and glm-client.js read this instead of carrying baked-in
   * constants. It is deliberately public: these are the values a browser must
   * know to run the widget at all, and none of them is a secret (the verify
   * exchange itself stays server-side and admin-gated). A deploy that leaves
   * every variable unset answers with the captured original values, so the
   * page behaves exactly as recorded. */
  if (p === '/config' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      captcha: {
        // The scene the chain would use right now. A page that mints without a
        // job (the sign-in widget) drives the live source's widget, not a scene
        // the operator halted or one no source claims.
        scene: (activeCaptchaSource().src || {}).scene || CONFIG.captcha.scene,
        prefix: CONFIG.captcha.prefix,
        region: CONFIG.captcha.region,
        lang: CONFIG.captcha.lang,
        sdkUrl: CONFIG.captcha.sdkUrl,
        // The appkey is public by design (the widget ships it to every browser).
        appkey: CONFIG.captcha.appkey,
        // Whether a sign-in here needs a solved widget. The page reads this and
        // draws (or omits) the login widget; it is not a secret.
        loginRequired: LOGIN_CAPTCHA,
        // Which verify path the hub will take for this widget's tokens: the
        // signed VerifyIntelligentCaptcha call when the RAM keys are set, the
        // unsigned legacy URL otherwise. A flag only, never a key.
        verifySigned: CAPTCHA_SIGNED,
      },
      upstream: {
        feVersion: CONFIG.upstream.feVersion,
        region: CONFIG.upstream.region,
        sources: Object.fromEntries(Object.entries(CONFIG.upstream.sources)
          .map(([k, v]) => [k, { origin: v.origin, path: v.path, region: v.region }])),
      },
      models: { bases: BASE_MODELS },
      // Where this hub is reachable. Derived from the request, so a page or a
      // client can build its own URLs without a hardcoded localhost.
      deploy: deploymentInfo(req),
      source: 'env with captured defaults; unset variables fall back to the original values',
    });
  }

  /* ── partner donations: the endpoint the Accounts tab's form posts to ─────
   * A donation is a device token or a signed-in session pasted by a partner.
   * The hub stores only what it must: the kind, the person who sent it, a
   * SHA-256 fingerprint (so the same value can be recognised and counted
   * without keeping it), when, and a verification status. The value itself is
   * never written, logged or echoed back — the same rule the page promises.
   *
   * Statuses: "unverified" until someone proves it, then "valid"/"invalid"
   * from a real Aliyun exchange (POST /captcha/verify carries the donated
   * value to Aliyun and records what it answered). Nothing invents a result. */
  if (p === '/tokens' && req.method === 'POST') {
    if (!session) {
      return json(res, 401, { error: 'a session is required to donate; sign in first' });
    }
    if (session.role !== 'partner' && !isAdminish(session.role)) {
      return json(res, 403, { error: 'donating is for the partner or admin role; you are ' + session.role });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });
    const kind = String(body.kind || '').toLowerCase();
    const value = String(body.value || '');
    if (kind !== 'token' && kind !== 'session') {
      return json(res, 400, { error: 'kind must be token or session' });
    }
    if (!value.trim()) return json(res, 400, { error: 'value is empty' });
    if (value.length > 8192) return json(res, 413, { error: 'value is too long' });

    const fp = createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
    const existing = state.donated.find((d) => d.fp === fp);
    if (existing) {
      return json(res, 200, { ok: true, duplicate: true, fp, donated: state.donated.length, status: existing.status });
    }

    // Checked after dedupe: a repeat costs a scan and never reaches Aliyun, so
    // it must not be counted against the limit. Everything past this point does
    // cost one outbound exchange.
    const who = chatKeyOf(req, session);
    const verifying = state.verifying.get(who) || 0;
    if (verifying >= DONATE_CONCURRENCY) {
      state.donateThrottled++;
      const secs = String(DONATE_RETRY_AFTER_S);
      res.setHeader('retry-after', secs);
      return json(res, 429, {
        error: {
          message: 'already verifying ' + verifying + ' of this caller\'s donation(s): '
            + DONATE_CONCURRENCY + ' at a time is the limit; try again in ' + secs + 's',
          type: 'rate_limit_error',
          limit: DONATE_CONCURRENCY,
          retry_after_seconds: Number(secs),
        },
      });
    }
    state.verifying.set(who, verifying + 1);

    const donation = {
      kind,
      fp,
      person: session.name || null,
      role: session.role,
      status: 'verifying',
      at: Date.now(),
      checkedAt: null,
      detail: '',
    };
    state.donated.push(donation);
    // Same ceiling as state.captchaChecks: /tokens?all=1 serialises this whole
    // array, so it must not grow for the life of the process.
    if (state.donated.length > 200) state.donated.shift();

    // Verify straight away, off the request path, so a slow Aliyun answer never
    // holds the partner's form open. The value is captured here and dropped the
    // moment the exchange ends — it is never stored on the donation.
    verifyDonation(donation, value).then(() => {
      log('donation ' + kind + ' fp=' + fp + ' -> ' + donation.status
        + (donation.detail ? ' (' + donation.detail + ')' : ''));
    }).catch(() => {
      donation.status = 'unverified';
      donation.detail = 'auto-verification failed unexpectedly';
      donation.checkedAt = Date.now();
    }).finally(() => {
      // The slot is held for the exchange, not for the request: the response
      // went out before this promise settled.
      const left = (state.verifying.get(who) || 1) - 1;
      if (left <= 0) state.verifying.delete(who);
      else state.verifying.set(who, left);
    });

    log('donation recorded: ' + kind + ' fp=' + fp
      + ' from ' + (session.name || session.role)
      + ' status=verifying (' + state.donated.length + ' held)');
    return json(res, 200, {
      ok: true,
      fp,
      donated: state.donated.length,
      status: 'verifying',
      note: 'accepted; verification runs now — GET /tokens?mine=1 shows the settled status',
    });
  }

  // The partner-facing half: counts and kinds only, never the values.
  // A ?mine=1 partner sees their own donations' statuses.
  if (p === '/tokens' && req.method === 'GET') {
    if (!session || (session.role !== 'partner' && !isAdminish(session.role))) {
      return json(res, 401, { error: 'a partner or admin session is required' });
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.searchParams.get('mine') === '1') {
      const mine = state.donated
        .filter((d) => session.name && d.person === session.name)
        .map((d) => ({ kind: d.kind, fp: d.fp, status: d.status, at: d.at, checkedAt: d.checkedAt }));
      return json(res, 200, { ok: true, mine });
    }
    if (url.searchParams.get('all') === '1') {
      // Admin-only listing: fingerprints and statuses, still never the values.
      if (!isAdminish(session.role)) {
        return json(res, 403, { error: 'the full list is admin-only' });
      }
      return json(res, 200, {
        ok: true,
        donations: state.donated.map((d) => ({
          kind: d.kind, fp: d.fp, person: d.person, role: d.role,
          status: d.status, at: d.at, checkedAt: d.checkedAt,
        })),
      });
    }
    return json(res, 200, {
      ok: true,
      held: state.donated.length,
      tokens: state.donated.filter((d) => d.kind === 'token').length,
      sessions: state.donated.filter((d) => d.kind === 'session').length,
      valid: state.donated.filter((d) => d.status === 'valid').length,
      invalid: state.donated.filter((d) => d.status === 'invalid').length,
      verifying: state.donated.filter((d) => d.status === 'verifying').length,
      unverified: state.donated.filter((d) => d.status === 'unverified').length,
      note: 'a donation is verified on arrival; statuses come from real Aliyun exchanges, unverified means not proven',
    });
  }

  /* ── the shared upstream-key pool: contribute, list, revoke ───────────────
   * Any signed-in role may contribute a bearer token for the real upstream;
   * anyone's chat call may then spend a live one in place of GLM_UPSTREAM_KEY.
   * The gate runs in a fixed order — shape, claims, duplicate, one live probe —
   * so a token is never sent anywhere before it is well formed, and an account
   * that is already on file is a 409 rather than a second row. The response
   * carries the id and the health; the token goes back nowhere. */
  if (p === '/upstream/keys' && req.method === 'POST') {
    if (!session) {
      return json(res, 401, { error: 'a session is required to contribute an upstream key; sign in first' });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });

    const source = String(body.source || '');
    if (!UPSTREAM_KEY_SOURCES.includes(source)) {
      return json(res, 400, { error: 'source must be one of: ' + UPSTREAM_KEY_SOURCES.join(', ') });
    }

    const key = typeof body.key === 'string' ? body.key : '';
    const checks = [];
    if (key.length < 20 || key.length > 4096) {
      return json(res, 400, { error: 'key must be a string of 20 to 4096 characters', source, checks });
    }
    if (/[\s\x00-\x1f\x7f]/.test(key)) {
      return json(res, 400, { error: 'key contains whitespace or control characters', source, checks });
    }
    checks.push('shape: ' + key.length + ' characters, no whitespace or control characters');

    const claims = inspectUpstreamKey(key);
    if (!claims.ok) {
      return json(res, 400, { error: 'key refused: ' + claims.reason, source, jwt: true, checks });
    }
    checks.push(claims.jwt
      ? 'claims: JWT decoded, exp ' + (claims.exp ? new Date(claims.exp * 1000).toISOString() : 'not present')
        + (claims.id ? ', id ' + claims.id : '') + (claims.sub ? ', sub ' + claims.sub : '')
      : 'claims: opaque token (no JWT to read), accepted as supplied');

    const hash = upstreamKeyHash(source, key);
    const existing = state.upstreamKeys.get(hash);
    if (existing) {
      return json(res, 409, {
        error: 'this ' + source + ' key is already contributed',
        id: existing.id,
        source,
        health: existing.health,
        note: 'a second visitor does not create a second row for the same account; revoke the existing one first',
      });
    }
    checks.push('duplicate: no row for this token');

    const probe = await probeUpstreamKey(source, key, callerTag(chatKeyOf(req, session)));
    if (probe.health === 'refused') {
      return json(res, 400, {
        error: 'the upstream refused this key (HTTP ' + probe.status + ')',
        source,
        health: probe.health,
        upstream_status: probe.status,
        checks: checks.concat('probe: ' + probe.note),
      });
    }
    checks.push('probe: ' + probe.note);

    // Re-checked after the probe: two contributions of one token can pass the
    // first check while the probe is in flight, and one account is one row.
    const raced = state.upstreamKeys.get(hash);
    if (raced) {
      return json(res, 409, { error: 'this ' + source + ' key is already contributed', id: raced.id, source, health: raced.health });
    }

    const row = {
      id: hash.slice(0, 8),
      source,
      key,                              // memory only, never serialised
      addedBy: contributorOf(session),
      at: Date.now(),
      uses: 0,
      lastUsed: null,
      health: probe.health,
      fails: 0,
      deadUntil: probe.deadUntil || 0,
      jwt: claims.jwt,
      sub: claims.sub || '',
    };
    state.upstreamKeys.set(hash, row);
    log('upstream key ' + row.id + ' contributed by ' + row.addedBy + ' for ' + source
      + ' (' + row.health + ', ' + state.upstreamKeys.size + ' held)');
    return json(res, 200, {
      ok: true,
      id: row.id,
      source,
      jwt: row.jwt,
      health: row.health,
      checks,
      note: 'memory only: the token is never written to the state file, logged or listed',
    });
  }

  // Metadata only. A contributor sees their own rows; an admin sees every row.
  if (p === '/upstream/keys' && req.method === 'GET') {
    if (!session) return json(res, 401, { error: 'a session is required to read contributed keys; sign in first' });
    const rows = [...state.upstreamKeys.values()]
      .filter((k) => isAdminish(session.role) || k.addedBy === contributorOf(session))
      .map(upstreamKeyRow);
    return json(res, 200, {
      ok: true,
      total: rows.length,
      keys: rows,
      scope: isAdminish(session.role) ? 'every contributed key' : 'the keys you contributed',
      note: 'the token itself is never listed here',
    });
  }

  if (p === '/upstream/keys/revoke' && req.method === 'POST') {
    if (!session) return json(res, 401, { error: 'a session is required to revoke a key; sign in first' });
    const body = await readBody(req);
    const id = String((body && body.id) || '').trim();
    if (!id) return json(res, 400, { error: 'send {id} (the id GET /upstream/keys lists)' });
    let hash = null;
    for (const [h, k] of state.upstreamKeys) if (k.id === id) { hash = h; break; }
    if (!hash) return json(res, 404, { error: 'no contributed key with id ' + id });
    const row = state.upstreamKeys.get(hash);
    if (row.addedBy !== contributorOf(session) && !isAdminish(session.role)) {
      return json(res, 403, {
        error: 'only the contributor (' + row.addedBy + ') or an admin may revoke this key',
      });
    }
    state.upstreamKeys.delete(hash);
    log('upstream key ' + id + ' revoked by ' + contributorOf(session)
      + ' (' + state.upstreamKeys.size + ' held)');
    return json(res, 200, { ok: true, id, removed: true });
  }

  /* ── contributed accounts: the token pool's open door, for the email+
   * password kind. Any signed-in role may hand the hub an account the way
   * they may hand it a bearer token — a throwaway address included — because
   * a credential freely given is the pool's whole model (DECISION-09). What a
   * contributor may NOT bring is a login contract: the exchange is the
   * operator's env declaration per source (GLM_<SRC>_LOGIN_URL), and the
   * probe below IS that declared login. A login that answers no usable token
   * is a refused contribution — nothing is stored. The password is kept in
   * memory only, because re-login is the point of the kind; it is never
   * serialised, shown or logged. */
  if (p === '/upstream/accounts' && req.method === 'POST') {
    if (!session) {
      return json(res, 401, { error: 'a session is required to contribute an account; sign in first' });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });

    const source = String(body.source || '');
    if (!UPSTREAM_KEY_SOURCES.includes(source)) {
      return json(res, 400, { error: 'source must be one of: ' + UPSTREAM_KEY_SOURCES.join(', ') });
    }
    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    const checks = [];
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) {
      return json(res, 400, { error: 'send the account email as {source, email, password}', source, checks });
    }
    if (password.length < 6 || password.length > 4096 || /[\x00-\x1f\x7f]/.test(password)) {
      return json(res, 400, {
        error: 'password must be 6 to 4096 characters without control characters',
        source, checks,
      });
    }
    checks.push('shape: an email and a password, no control characters');

    // A login that asks for a captcha presents the param the contributor just
    // solved in the visible widget. It is passed straight to the login and
    // never enters the minted pool; a value that is not captcha-shaped is
    // refused before any upstream call, not passed along to fail there.
    const rawParam = body.captchaParam !== undefined ? body.captchaParam : body.captchaVerifyParam;
    let supplied = null;
    if (rawParam !== undefined && rawParam !== null && String(rawParam).trim() !== '') {
      supplied = captchaParamFrom(rawParam);
      if (!supplied) {
        return json(res, 400, {
          error: 'captchaParam is not a solved-widget value; solve the widget again and resend',
          source, checks,
        });
      }
      checks.push('captcha: the param solved on the contribution form travels with the login');
    } else {
      checks.push('captcha: none supplied; the login takes a minted pool entry if one is held');
    }

    const hash = upstreamKeyHash(source, email + '\0' + password);
    if (state.contributedAccounts.has(hash)) {
      const row = state.contributedAccounts.get(hash);
      return json(res, 409, {
        error: 'this ' + source + ' account is already contributed',
        id: row.id,
        source,
        note: 'one account is one row; revoke it first if it must be replaced',
      });
    }
    checks.push('duplicate: no row for these credentials');

    const loginUrl = operatorLoginUrl(source);
    if (!loginUrl) {
      return json(res, 501, {
        error: 'this hub cannot take an email+password account for ' + source
          + ' yet: no login exchange is declared (the operator sets GLM_'
          + (source === 'z.ai' ? 'ZAI' : 'CN') + '_LOGIN_URL), and the hub invents'
          + ' no exchange of its own. The email and password are not the problem'
          + ' — the format checks passed, the login was never attempted, and'
          + ' nothing was stored.',
        source,
        checks: checks.concat('login: not attempted — no exchange is declared on this hub'),
      });
    }

    // The probe is the declared login, for real: the only proof these
    // credentials can hold a session is the exchange answering one.
    const probe = await accountRelogin({
      source, email, password, loginUrl,
      tokenField: operatorTokenField(source),
      token: '', tokenAt: null, health: 'unverified', relogins: 0,
      lastStatus: null, reloginUntil: 0, note: '',
    }, 'contribution check', supplied || undefined);
    if (!probe) {
      // A 404/405 from a JSON/plain answer is the operator's declaration being
      // wrong, not the caller's credentials: say that in the headline too, so
      // the first line a visitor reads is not "did not answer these credentials".
      // An HTML 405 (a WAF block) is not that, and the sure fact is probeBadUrl.
      const badUrl = probeBadUrl;
      return json(res, 400, {
        error: badUrl
          ? 'this hub\'s declared login URL for ' + source + ' answered HTTP ' + probeStatus
            + ', so it is not a login endpoint — the email and password were not judged and'
            + ' nothing was stored. That URL is GLM_' + (source === 'z.ai' ? 'ZAI' : 'CN')
            + '_LOGIN_URL, an operator setting; only the operator can fix it.'
          : 'the declared login did not answer these credentials with a token',
        source,
        // The caller's input was fine; the operator's declaration needs fixing.
        // A page can drop its passing format checks on this instead of burying
        // the one line that matters under three fragments.
        operatorFix: badUrl,
        checks: checks.concat('login: ' + (probeNote || 'no token came back')),
      });
    }
    checks.push('login: answered HTTP ' + (probeStatus || 200) + ' with a token');

    const row = {
      id: hash.slice(0, 8),
      source,
      email,
      password,                         // memory only, never serialised
      loginUrl,
      refreshUrl: operatorRefreshUrl(source),
      tokenField: operatorTokenField(source),
      contributed: true,
      token: probe.token || '',
      tokenAt: probe.tokenAt || null,
      health: 'ok',
      relogins: probe.relogins || 0,
      lastStatus: probeStatus || 200,
      reloginUntil: 0,
      note: 'contributed by ' + contributorOf(session) + '; the declared login answered it with a token'
        + (supplied ? ' (captcha: solved on the contribution form)' : ''),
      addedBy: contributorOf(session),
      at: Date.now(),
    };
    state.contributedAccounts.set(hash, row);
    log('account ' + row.id + ' (' + source + ') contributed by ' + row.addedBy
      + ' — the declared login answered it; held in memory only');
    return json(res, 200, {
      ok: true,
      id: row.id,
      source,
      health: row.health,
      checks,
      note: 'memory only: the password is never written down, shown or logged; the login exchange stays the operator-declared one',
    });
  }

  // Metadata only — the password and token never leave the store. A
  // contributor sees their own rows; an admin sees every row.
  if (p === '/upstream/accounts' && req.method === 'GET') {
    if (!session) return json(res, 401, { error: 'a session is required to read contributed accounts; sign in first' });
    const rows = [...state.contributedAccounts.values()]
      .filter((a) => isAdminish(session.role) || a.addedBy === contributorOf(session))
      .map((a) => ({
        id: a.id,
        source: a.source,
        addedBy: a.addedBy,
        at: a.at,
        health: a.health,
        hasToken: Boolean(a.token),
        relogins: a.relogins,
        coolingUntil: a.reloginUntil > Date.now() ? a.reloginUntil : null,
      }));
    return json(res, 200, {
      ok: true,
      total: rows.length,
      accounts: rows,
      scope: isAdminish(session.role) ? 'every contributed account' : 'your contributions only',
      note: 'metadata only — the password and the live token are never listed',
    });
  }

  // Operator-only: hand the hub a live `__Secure-owui_refresh` cookie for a
  // declared source. The browser-login sidecar (browser-login.mjs) is the
  // intended caller; the cookie lives in memory only and is never echoed.
  if (p === '/upstream/accounts/refresh-cookie' && req.method === 'POST') {
    if (!session) return json(res, 401, { error: 'a session is required to set a refresh cookie; sign in first' });
    if (!isAdminish(session.role)) return json(res, 403, { error: 'only an admin may set a refresh cookie' });
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });
    const source = String(body.source || 'z.ai');
    const acct = state.upstreamAccounts.get(source);
    if (!acct) return json(res, 404, { error: 'no declared account for ' + source });
    const value = cookieValue(body.cookie);
    if (!value) {
      return json(res, 400, {
        error: 'cookie must be the ' + REFRESH_COOKIE_NAME + ' value (20+ chars, no spaces or ";")',
      });
    }
    acct.refreshCookie = value;
    acct.hasRefreshCookie = true;
    acct.reloginUntil = 0;
    if (!acct.token) acct.health = 'unverified';
    acct.note = 'refresh cookie set by ' + contributorOf(session) + '; in memory only, never echoed or written';
    log('account ' + source + ' refresh cookie set (' + value.length + ' chars, memory only)');
    return json(res, 200, { ok: true, source, hasRefreshCookie: true });
  }

  if (p === '/upstream/accounts/revoke' && req.method === 'POST') {
    if (!session) return json(res, 401, { error: 'a session is required to revoke an account; sign in first' });
    const body = await readBody(req);
    const id = String((body && body.id) || '').trim();
    if (!id) return json(res, 400, { error: 'send {id} (the id GET /upstream/accounts lists)' });
    let hash = null;
    for (const [h, a] of state.contributedAccounts) if (a.id === id) { hash = h; break; }
    if (!hash) return json(res, 404, { error: 'no contributed account with id ' + id });
    const row = state.contributedAccounts.get(hash);
    if (row.addedBy !== contributorOf(session) && !isAdminish(session.role)) {
      return json(res, 403, {
        error: 'only the contributor (' + row.addedBy + ') or an admin may revoke this account',
      });
    }
    state.contributedAccounts.delete(hash);
    log('account ' + id + ' (' + row.source + ') revoked by ' + contributorOf(session)
      + ' (' + state.contributedAccounts.size + ' held)');
    return json(res, 200, { ok: true, id, removed: true });
  }

  /* ── captcha verification: prove a minted param or a donation ────────────
   * Admin-only. `value` is a donated value's fingerprint OR a raw captcha
   * param; `param` sends a raw param straight to Aliyun. The answer is
   * recorded either way — this is the check the hub previously could not do. */
  if (p === '/captcha/verify' && req.method === 'POST') {
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, {
        error: 'captcha verification is admin-only' + (session ? '' : '; sign in first'),
      });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });
    const fp = String(body.fp || '');
    const raw = String(body.param || '');
    const scene = String(body.scene || '') || null;

    let target = null;
    let param = raw;
    if (fp && !raw) {
      target = state.donated.find((d) => d.fp === fp);
      if (!target) return json(res, 404, { error: 'no donation with fingerprint ' + fp });
      param = body.value || null;
      if (param == null) {
        // The donation's raw value was never kept, so a donated value can only
        // be exchanged if the caller re-supplies it alongside the fingerprint.
        return json(res, 400, {
          error: 'the hub keeps only the fingerprint; send {fp, value} (the value again) or {param} (a captcha param)',
        });
      }
    }
    const record = {
      at: Date.now(),
      by: session.name || session.role,
      target: target ? ('donation ' + fp) : 'raw param',
    };
    if (!param) {
      return json(res, 400, { error: 'nothing to verify: send {param} or {fp, value}' });
    }
    const answer = await exchangeCaptcha(param, scene);
    record.status = answer.status;
    record.detail = answer.detail;
    record.scene = answer.scene;
    record.source = answer.source || null;
    if (target) {
      target.status = answer.status === 'unverified' ? 'unverified' : answer.status;
      target.checkedAt = answer.checkedAt;
    }
    state.captchaChecks.push(record);
    if (state.captchaChecks.length > 200) state.captchaChecks.shift();
    log('captcha verify by ' + record.by + ': ' + record.target + ' -> ' + answer.status
      + (answer.detail ? ' (' + answer.detail + ')' : ''));
    return json(res, 200, { ok: true, ...answer, target: record.target });
  }

  /* ── people: the per-person directory ──────────────────────────────────── */
  if (p === '/people' && req.method === 'GET') {
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, { error: 'the people directory is admin-only' });
    }
    return json(res, 200, {
      ok: true,
      people: [...state.people.values()].map((o) => ({
        name: o.name,
        role: o.role,
        at: o.at,
        uses: o.uses,
        donations: state.donated.filter((d) => d.person === o.name).length,
        pinned: pinnedPerson(o),
        source: sourceOf(o),
        note: 'the key itself is never listed here',
      })),
      storage: STATE_FILE || stateDb
        ? {
          file: STATE_FILE || null, db: stateDb ? STATE_DB : null,
          keys: 'hashed (scrypt + per-person salt), never written as supplied',
          note: 'the directory is written on every change and reloaded on start'
            + (STATE_FILE && stateDb ? ' — both stores carry the same document; the newest wins on load' : ''),
        }
        : { file: null, db: null, keys: 'not written at all — no state file is set', note: 'set GLM_STATE_FILE (or GLM_STATE_DB) to keep the directory across restarts' },
    });
  }

  /* ── directory administration: create, revoke, rotate ────────────────────
   * Admin-only, superadmin for creating people (a partner should not be able
   * to mint themselves an admin). Revocation takes effect on the next request
   * and drops the person's live sessions and sockets; rotation returns the new
   * key exactly once, and is never listed afterwards. */
  if (p === '/people' && req.method === 'POST') {
    if (!session || session.role !== 'superadmin') {
      return json(res, session ? 403 : 401, {
        error: 'creating people is superadmin-only; an admin may revoke and rotate',
      });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });
    const name = String(body.name || '').trim();
    const role = String(body.role || '').toLowerCase();
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) {
      return json(res, 400, { error: 'name must be 1-40 characters of letters, digits, dot, dash or underscore' });
    }
    if (!ROLES.has(role)) return json(res, 400, { error: 'role must be user, partner, admin or superadmin' });
    if (state.people.has(name)) return json(res, 409, { error: 'a person named ' + name + ' already exists' });
    const key = String(body.key || '').trim() || ('glm-' + role + '-' + randomBytes(12).toString('hex'));
    if (key.length < 8) return json(res, 400, { error: 'a supplied key must be at least 8 characters' });
    // Only the hash is kept; this response is the one and only sight of the key.
    state.people.set(name, { name, role, ...makeCredential(key), at: Date.now(), uses: 0 });
    saveState();
    log('created person ' + name + ' (' + role + ')');
    return json(res, 201, { ok: true, name, role, key, note: 'this is the only time the key is returned' });
  }

  if (p === '/people/revoke' && req.method === 'POST') {
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, { error: 'revoking a person is admin-only' });
    }
    const body = await readBody(req);
    const name = String((body && body.name) || '').trim();
    if (!name) return json(res, 400, { error: 'send {name}' });
    // An admin may not revoke a superadmin, or the roles would flatten.
    const target = state.people.get(name);
    if (target && target.role === 'superadmin' && session.role !== 'superadmin') {
      return json(res, 403, { error: 'only a superadmin may revoke a superadmin' });
    }
    const out = revokePerson(name);
    return json(res, out.ok ? 200 : 400, out);
  }

  if (p === '/people/rotate' && req.method === 'POST') {
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, { error: 'rotating a key is admin-only' });
    }
    const body = await readBody(req);
    const name = String((body && body.name) || '').trim();
    if (!name) return json(res, 400, { error: 'send {name}' });
    const target = state.people.get(name);
    if (target && target.role === 'superadmin' && session.role !== 'superadmin') {
      return json(res, 403, { error: 'only a superadmin may rotate a superadmin key' });
    }
    const out = rotatePerson(name);
    return json(res, out.ok ? 200 : 400, out);
  }

  if (p === '/features' && req.method === 'POST') {
    // These toggles are defaults applied to every chat request, so they are
    // server-wide state: an anonymous write would let anyone change what every
    // client asks the upstream for. The panel posts here, so admin is enough.
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, {
        error: session
          ? 'changing feature defaults needs an admin session; you are ' + session.role
          : 'changing feature defaults needs an admin session; sign in first',
      });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });
    const applied = {};
    for (const [k, v] of Object.entries(body)) {
      if (k in state.features) { state.features[k] = !!v; applied[k] = !!v; }
    }
    log('features -> ' + JSON.stringify(applied));
    return json(res, 200, { ok: true, features: state.features });
  }

  /* ── the captcha source registry controls ────────────────────────────────
   * Admin-only, like the feature toggles beside it: halting a source or
   * reordering the chain changes what every browser on the hub mints against,
   * so an anonymous write would let anyone point the pool at a widget they
   * chose. Three verbs, one route:
   *   {action:'halt', id, halted}      stop or resume one source
   *   {action:'order', order:[ids]}    the priority chain, first is tried first
   *   {action:'mode', mode, pin}       'auto' (chain) or 'manual' (pinned id)
   * The declared sources cannot be deleted, only halted: a registry an operator
   * can empty is a registry whose chain can silently become "no source". */
  if (p === '/captcha/sources' && req.method === 'POST') {
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, {
        error: session
          ? 'changing captcha sources needs an admin session; you are ' + session.role
          : 'changing captcha sources needs an admin session; sign in first',
      });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });
    const reg = state.captchaRegistry;
    const action = String(body.action || '');

    if (action === 'halt') {
      const src = captchaSourceById(String(body.id || ''));
      if (!src) return json(res, 404, { error: 'no source with that id' });
      const nowHalted = body.halted !== false;
      if (nowHalted) reg.halted.add(src.id); else reg.halted.delete(src.id);
      log('captcha source ' + src.id + (nowHalted ? ' halted' : ' resumed')
        + ' (' + (sourceProblem(src) || 'live') + ')');
    } else if (action === 'order') {
      // Only ids that exist, each once, then anything the caller left out keeps
      // its declared place at the back. A chain is a whole list, not a guess.
      const asked = Array.isArray(body.order) ? body.order.map(String) : [];
      const known = new Set(CAPTCHA_SOURCES.map((s) => s.id));
      const next = [];
      for (const id of asked) if (known.has(id) && next.indexOf(id) < 0) next.push(id);
      for (const s of CAPTCHA_SOURCES) if (next.indexOf(s.id) < 0) next.push(s.id);
      reg.order = next;
      log('captcha chain order -> ' + next.join(' > '));
    } else if (action === 'mode') {
      const mode = String(body.mode || '');
      if (mode !== 'auto' && mode !== 'manual') {
        return json(res, 400, { error: 'mode must be "auto" or "manual"' });
      }
      if (mode === 'manual') {
        const pin = captchaSourceById(String(body.pin || ''));
        if (!pin) return json(res, 400, { error: 'manual mode needs a pin naming a known source' });
        // Pinning an idle source is refused rather than accepted-and-ignored:
        // the answer would come from somewhere else while the panel claimed
        // the pin was in force, which is exactly the kind of lie REQ-30 bans.
        if (!sourceLive(pin)) {
          return json(res, 409, {
            error: 'cannot pin ' + pin.id + ': ' + sourceProblem(pin),
            source: pin.id,
          });
        }
        reg.pin = pin.id;
      } else {
        reg.pin = null;
      }
      reg.mode = mode;
      log('captcha mode -> ' + mode + (reg.pin ? ' (pinned ' + reg.pin + ')' : ''));
    } else {
      return json(res, 400, { error: 'action must be "halt", "order" or "mode"' });
    }

    return json(res, 200, {
      ok: true,
      mode: reg.mode,
      pin: reg.pin,
      order: reg.order,
      chain: captchaChain().map((s) => s.id),
      active: (activeCaptchaSource().src || {}).id || null,
      halted: [...reg.halted],
    });
  }

  /* The egress control (REQ-36/37): a route removed for error rate comes back
   * only on an operator's word or a restart. Reinstate clears the outcome
   * window too, so the route starts unproven rather than being re-judged by
   * the very history that removed it. The declared routes cannot be added or
   * deleted here — GLM_EGRESS_ROUTES is the operator's declaration, and a
   * runtime edit to it would make /status describe a deployment that does not
   * exist. */
  if (p === '/egress/routes' && req.method === 'POST') {
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, {
        error: session
          ? 'changing egress routes needs an admin session; you are ' + session.role
          : 'changing egress routes needs an admin session; sign in first',
      });
    }
    const body = await readBody(req);
    const action = body && String(body.action || '');
    if (action !== 'reinstate') {
      return json(res, 400, { error: 'action must be "reinstate"' });
    }
    const target = EGRESS_ROUTES.find((r) => r.host + ':' + r.port === String(body.id || ''));
    if (!target) {
      return json(res, 404, { error: 'no route with that id' });
    }
    if (!routeRemoved(target)) {
      return json(res, 409, {
        error: target.host + ':' + target.port + ' is not removed; nothing to reinstate',
        id: target.host + ':' + target.port,
      });
    }
    delete target.removedAt;
    target.recent = [];
    state.egress.removed = egressRemovedCount();
    log('egress route ' + target.host + ':' + target.port + ' reinstated by the operator; '
      + 'its outcome window is cleared and it starts unproven');
    return json(res, 200, { ok: true, egress: egressView() });
  }

  if (p === '/admin/session/clear' && req.method === 'POST') {
    // This closes every partner socket, so an unauthenticated caller could
    // disconnect the whole fleet with one request.
    if (!session || !isAdminish(session.role)) {
      return json(res, session ? 403 : 401, {
        error: session
          ? 'dropping partner sessions needs an admin session; you are ' + session.role
          : 'dropping partner sessions needs an admin session; sign in first',
      });
    }
    // Drop partners, not the caller's own role: dropping every session would
    // log the operator out of the page they just clicked.
    let dropped = 0;
    for (const partner of state.partners.values()) {
      if (partner.socket) { partner.socket.close(1001, 'dropped by admin'); dropped++; }
    }
    log('admin dropped ' + dropped + ' partner session(s)');
    return json(res, 200, { ok: true, dropped });
  }

  if (p === '/v1/models' && req.method === 'GET') {
    return json(res, 200, {
      object: 'list',
      data: CATALOG.map((m) => ({
        id: m.id,
        object: 'model',
        owned_by: 'glm2api',
        meta: {
          source: m.source,
          base: m.base,
          features: m.features,
          declared_only: true,
        },
      })),
    });
  }

  if (p === '/v1/chat/completions' && req.method === 'POST') {
    let effectiveSession = session;
    if (!effectiveSession) {
      const auth = String(req.headers.authorization || '');
      if (/^bearer\s+/i.test(auth)) {
        const bearer = auth.replace(/^bearer\s+/i, '').trim();
        const found = resolveKey(bearer);
        if (found) effectiveSession = { role: found.role, name: found.name || null };
      }
    }
    if (CHAT_AUTH !== 'open' && !effectiveSession) {
      return json(res, 401, {
        error: {
          message: 'authentication required: sign in or pass Authorization: Bearer <hub-key> '
            + '(or set GLM_CHAT_AUTH=open)',
          type: 'authentication_error',
        },
      });
    }
    const body = await readBody(req, CHAT_BODY_LIMIT);
    if (!body) return json(res, 400, { error: { message: 'bad json', type: 'invalid_request_error' } });
    const resolved = resolveModel(body.model);
    if (!resolved) {
      return json(res, 400, {
        error: {
          message: 'unknown model. The catalog is <source>/<base>[-suffix] — e.g. z.ai/glm-5.3, '
            + 'cn/glm-5.3-think — with suffixes -think, -search, -deepresearch. A base outside '
            + 'the catalog still forwards if it starts with glm (z.ai/glm-5.3-max-think works); '
            + 'pin any other name with GLM_MODEL_EXTRA. GET /v1/models lists the catalog.',
          type: 'invalid_request_error',
          requested_model: body.model || null,
        },
      });
    }
    const { entry, declared, known } = resolved;

    // A solved chat captcha handed in by the caller. chat.z.ai gates every
    // message with a single-use popup param, so a person can solve it in the
    // page and the hub attaches it verbatim. It never enters the minted pool
    // and is never counted as a spend; a value that is not captcha-shaped is
    // refused before a slot is taken or anything is consumed.
    const rawParam = body.captchaParam !== undefined ? body.captchaParam : body.captchaVerifyParam;
    let suppliedParam = null;
    if (rawParam !== undefined && rawParam !== null && String(rawParam).trim() !== '') {
      suppliedParam = captchaParamFrom(rawParam);
      if (!suppliedParam) {
        return json(res, 400, {
          error: {
            message: 'captchaParam is not a solved-widget value; solve the widget again and resend',
            type: 'invalid_request_error',
            resolved_model: entry.id,
          },
        });
      }
    }

    // No upstream configured: refuse honestly instead of guessing.
    if (!UPSTREAM.url) {
      return json(res, 501, {
        error: {
          message: 'no upstream: set GLM_UPSTREAM (and optionally GLM_UPSTREAM_KEY) to forward chat. '
            + 'The model id was resolved fine — ' + entry.id + ' — there is just nowhere to send it.',
          type: 'not_implemented',
          requested_model: body.model || null,
          resolved_model: entry.id,
          model_known: known,
        },
      });
    }

    // Forward. Suffix features are declared metadata; the hub rewrites the
    // model id to the source's plain base name and lets the flags ride in the
    // body, since what each suffix maps to on the wire is upstream policy.
    const origin = SOURCES[entry.source];
    // GLM_UPSTREAM redirects the destination: a deploy pointing at its own
    // z.ai-compatible gateway, or a test pointing at a local stub. The source
    // in the model id still picks the path, so `cn/` and `z.ai/` keep their
    // own endpoints; with GLM_UPSTREAM unset the captured origins are used.
    const dest = UPSTREAM.url
      ? { origin: UPSTREAM.url.replace(/\/+$/, ''), path: origin.path, region: origin.region }
      : origin;

    // Limit before spending: a refused request must not burn a pool entry, and
    // the slot is taken before the upstream call rather than after it.
    const who = chatKeyOf(req, effectiveSession);
    const slot = takeChatSlot(chatSlotKeys(req, effectiveSession));
    if (!slot.ok) {
      state.chat.throttled++;
      modelBucket(entry.id).throttled++;
      const secs = String(Math.max(1, slot.retryAfter));
      res.setHeader('retry-after', secs);
      return json(res, 429, {
        error: {
          message: (slot.why === 'busy'
            ? 'too many requests in flight: one caller may hold ' + CHAT_CONCURRENCY + ' at once'
            : 'still cooling down after the limit was hit')
            + '; try again in ' + secs + 's',
          type: 'rate_limit_error',
          limit: CHAT_CONCURRENCY,
          retry_after_seconds: Number(secs),
        },
      });
    }

    // Continuation, before anything is spent: a chat_id this hub minted, handed
    // back, continues that conversation — but only for the caller it was minted
    // for. An id that is unknown and an id that belongs to somebody else answer
    // exactly the same 404, so a chat id is not a way to test whose it was.
    // An id of any other shape is a client's own (some tools send one expecting
    // it to be ignored); that keeps being ignored, as it always was.
    const tag = callerTag(who);
    const incoming = Array.isArray(body.messages) ? body.messages : [];
    let chatRow = null;
    let ignoredId = false;
    if (body.chat_id) {
      const asked = String(body.chat_id);
      const prev = state.chats.get(asked);
      if (prev && prev.tag === tag) {
        // Two turns on one conversation at once would interleave into one
        // history: the second would be built without the first's reply, and the
        // two would then overwrite each other's turns. One turn at a time.
        if (prev.busy) {
          releaseChatSlot(slot.keys);
          return json(res, 409, {
            error: {
              message: 'this conversation already has a turn in flight; wait for its answer, then '
                + 'send the next one',
              type: 'chat_busy',
              requested_chat: asked,
            },
          });
        }
        chatRow = prev;
      } else if (prev || HUB_CHAT_ID.test(asked)) {
        // The slot was taken above for a request that is not going anywhere:
        // give it back, or four refusals would cost this caller its whole
        // budget with nothing in flight.
        releaseChatSlot(slot.keys);
        return json(res, 404, {
          error: {
            message: 'no such conversation for this caller. Omit chat_id to start one — the id '
              + 'in x-glm-chat is the one to hand back, and it only continues for the caller it '
              + 'was minted for.',
            type: 'chat_not_found',
            requested_chat: asked,
          },
        });
      } else ignoredId = true;
    }

    // What actually goes upstream. A client that replays its own history is
    // taken at its word; a client that sends only the new turn gets the turns
    // the hub kept. The hub never invents history: it only replays what it
    // already relayed to this conversation.
    const messages = chatRow && chatRow.turns.length
      ? (continuesOwnHistory(chatRow.turns, incoming) ? incoming : chatRow.turns.concat(incoming))
      : incoming;
    const before = chatRow ? chatRow.turns : null;

    // Spend the pool: take the oldest minted param and attach it as the
    // captcha_verify_param the upstream requires. This is the whole reason the
    // minter page exists - a pool nothing spends is a counter, not a resource.
    // A caller-supplied param takes precedence and leaves the pool untouched.
    // An empty pool asks connected tabs to mint on the spot and waits up to
    // GLM_CAPTCHA_WAIT_MS for one (0 = never wait). The slot is held through
    // the wait, so the concurrency cap also bounds how many chats can queue.
    let spent = null;
    if (suppliedParam) spent = { param: suppliedParam, supplied: true };
    else {
      spent = await claimCaptchaForChat();
      // Set after the await, not before: no other branch reads chatRow while
      // this request is waiting, and an unstarted conversation is created below.
      if (chatRow) chatRow.busy = true;
    }
    const prompt = promptOf(messages);

    const chatId = chatRow ? chatRow.id : 'chat-' + randomUuid();
    if (chatRow) chatRow.model = entry.id;
    else chatRow = noteChat(chatId, who, tag, entry.id);
    chatRow.busy = true;
    chatRow.turns = messages.slice();
    const lastTurn = incoming.length ? incoming[incoming.length - 1] : null;
    // The conversation's thread ids in the site's shape (Fs[2], read 2026-12-30):
    // the new user turn's own uuid and the assistant message it hangs off -
    // the previous completed request's id, null on a first turn. The assistant
    // id is only remembered once an answer completes, so a failed turn leaves
    // nothing for the next one to point at.
    const prevParent = chatRow.assistantId || null;
    const userMsgId = /^(user|system|tool)$/.test(String(lastTurn && lastTurn.role)) || !prevParent
      ? randomUuid() : prevParent;
    res.setHeader('x-glm-chat', chatId);
    res.setHeader('x-glm-caller', tag);
    res.setHeader('x-glm-caller-kind', who.slice(0, who.indexOf(':')));
    res.setHeader('x-glm-model-known', known ? 'true' : 'false');
    if (body.chat_id) {
      res.setHeader('x-glm-chat-continued', before ? 'true' : 'false');
      if (ignoredId) res.setHeader('x-glm-chat-supplied', 'ignored');
    }

    const payload = {
      // Per-request id, as the upstream client sends: z.ai keys its answer
      // frames on it, and a missing one is what its MISSING_MESSAGE_ID says.
      id: randomUuid(),
      model: entry.base,
      chat_id: chatRow.upstreamChatId || chatId,
      messages,
      signature_prompt: prompt,
      // The site's client always asks for the stream; chat.z.ai answers SSE
      // even for stream:false, and the non-stream path is what cut live
      // replies with INTERNAL_ERROR after partial text (2026-12-28). The hub
      // reads the whole body before answering either way.
      stream: true,
    };
    if (spent && spent.param) payload.captcha_verify_param = spent.param;
    // Feature flags in the shape the upstream client sends. Two sources, and
    // the order matters: the model suffix says what THIS request wants, the
    // panel's toggles are defaults for every request, and a suffix turns a
    // feature on but never off - the same additive rule the upstream client
    // uses. So `-think` is a way to ask for thinking even when the default is
    // off, which is what makes the suffix worth having.
    // The two names differ on purpose: the suffix calls it `thinking`, the
    // wire and the panel call it `enable_thinking`. Passing both is what stops
    // a default from being looked up under a key that never exists.
    const wants = (feature, key) => declared.includes(feature) || state.features[key] === true;
    // The site's 1.2.126 client (read 2026-12-30) pins features.web_search to
    // false for every model and sends the search intent as auto_web_search;
    // sending web_search true is what its own bug reports blame for search
    // errors. Search itself is still the advanced-search MCP server, and deep
    // research still rides features.flags. vlm_* are false for all three
    // models in /api/models (vlm_website_mode false, so the site's own client
    // sends them false too). Upstream still gates the effect per account.
    const deepResearch = declared.includes('deep_research');
    const thinking = wants('thinking', 'enable_thinking');
    const search = wants('web_search', 'web_search') || deepResearch;
    payload.features = {
      image_generation: false,
      web_search: false,
      preview_mode: state.features.preview_mode === true,
      flags: deepResearch ? ['deep_research'] : [],
      auto_web_search: search,
      vlm_tools_enable: false,
      vlm_web_search_enable: false,
      vlm_website_mode: false,
      enable_thinking: thinking,
    };
    if (search) payload.mcp_servers = ['advanced-search'];
    // Everything else the site's v2 body carries for a plain chat: model
    // params under `params` (the catalog's own defaults, as the site sends
    // them), the thread ids Fs[2] adds, the empty objects its UI state fills,
    // and title/tags generation on a first turn. No stream_options (the
    // models report capabilities.usage false), no model_item (v1 only), no
    // plugin_refs or v5 fields (not a site-mode chat). The catalog defaults
    // are always sent; a caller's sampling values override them in `params`.
    payload.params = Object.assign({}, ZAI_CHAT_PARAMS);
    for (const k of ['temperature', 'top_p', 'max_tokens']) {
      if (body[k] !== undefined) payload.params[k] = body[k];
    }
    // The two OpenAI penalty knobs: sent in `params` where the other sampling
    // values live. chat.z.ai's own client never sends them (its catalog lists
    // only max_tokens/temperature/top_p), so the upstream's answer is the
    // authority on whether they mean anything; a finite number is forwarded as
    // sent and nothing is invented for a missing or non-numeric one.
    for (const k of ['presence_penalty', 'frequency_penalty']) {
      if (typeof body[k] === 'number' && Number.isFinite(body[k])) payload.params[k] = body[k];
    }
    // `stop` rides inside `params` on chat.z.ai, never at the body top level:
    // the site's own client (ChatPage, prod-hk 1.2.118-1.2.131) builds
    // `params: {...params, format, keep_alive, stop: stops.map(decodeURIComponent)}`.
    // A plain OpenAI `stop` string is normalized to the one-element array the
    // site always sends. An empty array is dropped: it means "no stops".
    const stops = typeof body.stop === 'string' ? [body.stop]
      : Array.isArray(body.stop) ? body.stop.filter((s) => typeof s === 'string' && s !== '')
        : null;
    if (stops && stops.length) payload.params.stop = stops;
    // `reasoning_effort` rides under `features` beside enable_thinking - that is
    // where the site's client puts it (`capabilities.reasoning_effort` true for
    // all three models, default `max`). `none`/`minimal` turn thinking off; any
    // other value turns it on. The value itself is passed through as sent, the
    // upstream decides what it knows.
    const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.trim() : '';
    if (effort) payload.features.reasoning_effort = effort;
    if (effort.toLowerCase() === 'none' || effort.toLowerCase() === 'minimal') {
      payload.features.enable_thinking = false;
    } else if (effort) {
      payload.features.enable_thinking = true;
    }
    payload.extra = {};
    payload.variables = {};
    payload.session_id = ZAI_SESSION_ID;
    payload.current_user_message_id = userMsgId;
    payload.current_user_message_parent_id = prevParent;
    if (messages.length === 1 || (messages.length === 2 && messages[0].role === 'system')) {
      payload.background_tasks = { title_generation: true, tags_generation: true };
    }
    /* Which credential goes upstream. A live pool token for this source wins
     * over GLM_UPSTREAM_KEY — a proven 'ok' first, then an 'unverified' one —
     * because the pool is the point of this endpoint: nobody has to bring a key
     * to get chat. A dead token is skipped until its hold expires. The choice
     * rides back on x-glm-key so the caller can see whose credential answered;
     * the token never appears anywhere. */
    const creds = upstreamCredentials(entry.source);
    let cred = creds[0];

    state.chat.requests++;
    modelBucket(entry.id).requests++;
    state.chat.lastModel = entry.id;
    if (spent && !spent.supplied) state.chat.poolSpent++;
    /* Where this call actually went. 'direct' until a route is picked; every
     * chat response carries it as x-glm-egress, so a caller can see whether the
     * exit it asked for was used instead of taking the label on trust. */
    const egress = { label: 'direct' };
    res.setHeader('x-glm-egress', 'direct');
    try {
      let up = null;
      let text = '';
      let meta = null;
      let i = 0;
      let retriedError = false;
      let spentPoolEntry = Boolean(spent) && !spent.supplied;
      let fallbackBase = '';
      let registeredKey = null;
      // Two upstream calls at most. A refused credential (401/403/429) moves
      // to the next credential and gets its own mark (dead, or the account's
      // re-login) first; the captcha entry is refunded once, after the loop,
      // so a credential retry never spends a second entry. A 200 carrying an
      // upstream error frame (INTERNAL_ERROR mid-answer, model refusal) is
      // retried once on the same credential with a fresh single-use pool entry
      // and, unless flash was already asked for, on glm-5.3-flash instead —
      // labelled with x-glm-model-fallback. A caller-supplied captcha param
      // has no fresh twin, an empty pool has nothing to send, and a captcha
      // refusal is not a capacity error, so those paths are never retried.
      for (let attempt = 0; attempt < 2; attempt++) {
        cred = creds[i];
        // First need: an account credential with no token yet fetches one
        // through the declared login before the call is built. A refusal here
        // is the call's refusal — nothing is faked onward.
        if (cred.account && !cred.key) {
          const got = await accountRelogin(cred.account, 'first need', spent && spent.param && !spent.supplied ? spent.param : '');
          if (got) cred = Object.assign({}, cred, { key: cred.account.token });
          else { up = { ok: false, status: 401, headers: new Map([['content-type', 'application/json']]) }; text = JSON.stringify({ error: { message: 'the ' + cred.account.source + ' account could not log in: ' + cred.account.note } }); break; }
        }
        const headers = { 'content-type': 'application/json' };
        if (cred.key) headers.authorization = 'Bearer ' + cred.key;
        headers['x-fe-version'] = FE_VERSION;
        headers['x-region'] = dest.region;
        // The caller tag travels upstream so a conversation is attributable in
        // the upstream's own logs; the name never does. Unknown headers are
        // ignored by an HTTP peer, and the signature does not cover it.
        headers['x-glm-caller'] = tag;
        // What the site's own client sends beside the signature: its origin,
        // language and browser agent. chat.z.ai's own fetch carries all three;
        // a node fetch carries none by default (UA `node`).
        Object.assign(headers, browserShapedHeaders(originOf(dest.origin)));
        // The signature covers the prompt, so it must be computed from the same
        // prompt the body carries — and from the key the request actually
        // carries, since the account id inside it is part of what is signed.
        // Its timestamp rides the URL query as `signature_timestamp`, the way
        // the site's client pairs them: dropping the query made the same param
        // fail with verify_failed on a live replay.
        const signed = signZai(prompt, cred.key);
        headers['x-signature'] = signed.signature;
        // The site registers a new conversation before its first completion
        // (POST /api/v1/chats/new, read in the 1.2.126 client and probed from
        // node on 2026-12-30: a guest bearer and {chat:{id,title,models}} get a
        // 200 carrying the server's own uuid, a wrong shape a 400). The hub
        // sends the server's id as chat_id; an unregistered id keeps working
        // on other z.ai-compatible gateways (the old hub sent it and the site's
        // own bug reports point at unregistered chats), so a failure here
        // falls back to the hub's id and is logged, never fatal.
        if (entry.source === 'z.ai' && /\/v2\//.test(dest.path) && cred.key
            && registeredKey !== cred.key && !chatRow.upstreamChatId) {
          registeredKey = cred.key;
          const reg = await registerZaiChat(dest, cred, tag, payload.model, chatId, egress);
          if (reg) {
            payload.chat_id = reg;
            chatRow.upstreamChatId = reg;
          }
        }
        up = await egressForward(dest.origin, signedPath(dest.path, signed), {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          timeoutMs: UPSTREAM.timeoutMs,
        }, egress);
        text = await up.text();
        // chat.z.ai answers text/event-stream even for stream:false; replyMeta
        // reads the body's own shape, so a 200 SSE body is read as frames
        // whether or not the caller asked to stream.
        if (up.ok) meta = replyMeta(text);
        if (cred.entry) {
          cred.entry.uses = (cred.entry.uses || 0) + 1;
          cred.entry.lastUsed = Date.now();
          // A real completion through the token is stronger proof than the
          // one-shot contribute-time probe: promote an unverified row here, or
          // it would stay unverified forever - nothing else re-probes it. A
          // 200 carrying an SSE error envelope answered nothing, so it is not
          // proof either.
          if (up.ok && meta && !meta.error && cred.entry.health === 'unverified') {
            cred.entry.health = 'ok';
            cred.entry.deadUntil = 0;
          }
        }
        state.chat.lastStatus = up.status;
        state.chat.lastAt = Date.now();
        chatRow.status = up.status;
        // A captcha refusal is not a capacity error: the same call with the
        // same pool would be refused again, and switching model would spend a
        // second entry and set x-glm-model-fallback for nothing (seen live:
        // FRONTEND_CAPTCHA_REQUIRED on an empty pool). An empty pool has nothing
        // fresh to send either, so the retry is skipped and the first body kept.
        const refusedCaptcha = /CAPTCHA/.test(meta && meta.errorCode || '');
        if (up.ok && meta && meta.error && attempt === 0 && !(spent && spent.supplied) && !refusedCaptcha) {
          if (state.tokens.length > 0) {
            // The first pool entry rode a call the upstream answered with an
            // error frame: it was sent, so it stays spent. The retry takes the
            // next minted entry and a fresh request id.
            retriedError = true;
            spent = consumeToken();
            state.chat.poolSpent++;
            spentPoolEntry = true;
            payload.captcha_verify_param = spent.param;
            payload.id = randomUuid();
            if (payload.model !== 'glm-5.3-flash') {
              payload.model = 'glm-5.3-flash';
              fallbackBase = 'glm-5.3-flash';
            }
            log('chat -> ' + entry.id + ' answered 200 with an upstream error'
              + (meta.errorCode ? ' [' + meta.errorCode + ']' : '')
              + '; retrying once on ' + payload.model + ' with a fresh pool entry');
            continue;
          }
          log('chat -> ' + entry.id + ' answered 200 with an upstream error'
            + (meta.errorCode ? ' [' + meta.errorCode + ']' : '')
            + '; not retried: the pool is empty, nothing fresh to send');
        }
        if (up.ok) break;
        // An HTML body is a WAF/edge page, not the model's answer: no credential
        // was judged, so the refusal actions must not blame one. The retry and
        // refund rules below still key on the status alone.
        const wafPage = /^\s*(<!doctype|<html)/i.test(text);
        const refused = up.status === 401 || up.status === 403 || up.status === 429;
        const blamed = refused && !wafPage;
        // A pool token the upstream will not take is held dead, so the next
        // call does not spend an entry on it. One log line, the id only.
        if (blamed && cred.entry) markUpstreamKeyDead(cred.entry, up.status);
        // The account kind has one move the others do not: the declared
        // login exchange, tried inline once (cooldown-gated). A fresh token
        // becomes the next attempt — still bounded by the two-attempt cap.
        if (blamed && cred.account
            && await markAccountRefused(cred.account, up.status, spent && spent.param && !spent.supplied ? spent.param : '')) {
          creds.splice(i + 1, 0, { key: cred.account.token, kind: 'account', entry: null, account: cred.account });
          i++;
          log('chat -> ' + entry.id + ' re-logged the ' + cred.account.source
            + ' account inline; retrying with the fresh token');
          continue;
        }
        if (refused && (cred.entry || cred.account) && i + 1 < creds.length) {
          i++;
          log('chat -> ' + entry.id + ' HTTP ' + up.status
            + ' with ' + (cred.entry ? 'pool key ' + cred.entry.id : 'the ' + cred.account.source + ' account token')
            + '; retrying once with ' + creds[i].kind);
          continue;
        }
        break;
      }
      if (fallbackBase) res.setHeader('x-glm-model-fallback', fallbackBase);
      res.setHeader('x-glm-key', cred.kind);
      // The relayed 200 body may be an SSE error envelope no generic client
      // reads; name it in a header too, URL-encoded so any detail is safe.
      // Set whenever the upstream reported an error, even after some text:
      // a reply the upstream cut with an error is not an answer.
      if (up.ok && meta && meta.error) {
        res.setHeader('x-glm-upstream-error',
          encodeURIComponent(meta.error + (meta.errorCode ? ' [' + meta.errorCode + ']' : '')));
      }
      // Rejected because of the credential or the captcha, not because of the
      // question: put the entry back at the head so it is not silently burned.
      // A caller-supplied param is not a pool entry: there is nothing to
      // return, and it is spent either way (single-use).
      const refunded = Boolean(spent) && !spent.supplied
        && (up.status === 401 || up.status === 403 || up.status === 429);
      let returned = false;
      if (refunded) {
        // Put back only while the entry is still inside its TTL: an upstream
        // exchange can outlast a short TTL, and an expired param is not
        // "unspent" in any useful sense.
        if (!spent.expiresAt || spent.expiresAt > Date.now()) {
          state.tokens.unshift(spent);
          returned = true;
        } else {
          state.expired++;
          log('chat -> pool entry expired during the call; not returned to the pool');
        }
        // An entry already spent by a 200 error-frame retry is not this call's
        // to return: it went upstream as the retry's fresh param.
        if (!retriedError) {
          state.consumed = Math.max(0, state.consumed - 1);
          // The entry did not get spent, so the "spent" counter must not keep
          // it. Without this the panel's number only ever climbs.
          state.chat.poolSpent = Math.max(0, state.chat.poolSpent - 1);
        }
        scheduleSaveState();
        if (returned) log('chat -> ' + entry.id + ' HTTP ' + up.status + '; pool entry returned unspent');
      } else if (spent && spent.supplied) {
        log('chat -> ' + entry.id + ' used a caller-supplied captcha param (pool untouched)');
      } else if (spent) {
        log('chat -> ' + entry.id + ' spent a pool entry (' + state.tokens.length + ' left)');
      } else {
        log('chat -> ' + entry.id + ' with an empty pool (no captcha param attached)');
      }
      // A 200 body that is SSE (the only thing chat.z.ai answers) is answered
      // in OpenAI's shape: one JSON chat.completion for a caller that did not
      // ask to stream, and chat.completion.chunk frames for one that did (the
      // upstream's own delta_content frames are not an OpenAI stream). A body
      // with no readable text, a whole-JSON answer, an error status or a 200
      // error frame is relayed as before.
      const sse = /text\/event-stream/i.test(String(up.headers.get('content-type') || ''));
      let wholeJson = false;
      try {
        const w = JSON.parse(String(text));
        wholeJson = Boolean(w && typeof w === 'object');
      } catch { /* frames */ }
      const reencode = sse && up.ok && Boolean(meta) && !meta.error && !wholeJson
        && Boolean(meta.content || meta.thinking || meta.toolCallList.length);
      const wantsStream = Boolean(body && body.stream === true);
      const fold = reencode && !wantsStream;
      const stream = reencode && wantsStream;
      res.writeHead(up.status, {
        'content-type': fold ? 'application/json'
          : stream ? 'text/event-stream' : (up.headers.get('content-type') || 'application/json'),
        // A refunded entry went back to the pool: calling it "spent" would
        // claim a cost the caller did not pay. A caller-supplied param was
        // never pool property in the first place.
        'x-glm-pool': spent && spent.supplied ? 'supplied' : spentPoolEntry ? (refunded && returned && !retriedError ? 'refunded' : 'spent') : 'empty',
        'x-glm-egress': egress.label,
      });
      res.end(fold ? nonStreamBody(text, meta, entry.id)
        : stream ? openAIStream(meta, entry.id) : text);
      if (!up.ok && /^\s*(<!doctype|<html)/i.test(text)) {
        // Aliyun's WAF answers with an HTML page, not a JSON error. Relaying it
        // as-is would read as "some 4xx/5xx" and blame the credential; the page
        // is what a blocked address looks like, so say so. The upstream's status
        // is kept: this renames the reason, it does not invent a verdict.
        log('chat ' + chatId + ' (' + who + ') -> HTTP ' + up.status
          + ' with an HTML body: blocked by a WAF/edge, not answered by the model');
      }
      if (up.ok && meta && meta.error) {
        // 200 with an SSE error envelope: z.ai answers 200 even when it
        // refused (model not available, captcha missing) or when its own
        // backend failed mid-answer (INTERNAL_ERROR, possibly after some
        // text). Nothing complete was answered, so it is a failure with the
        // upstream's own reason - and the relayed body is left verbatim for
        // the caller to read.
        chatRow.turns = before || [];
        chatRow.status = 'upstream_error';
        state.chat.failed++;
        modelBucket(entry.id).failed++;
        log('chat ' + chatId + ' (' + who + ') -> ' + entry.id
          + ' HTTP ' + up.status + ' with an upstream error: ' + meta.error
          + (meta.errorCode ? ' [' + meta.errorCode + ']' : '')
          + (meta.content ? ' (after partial text; not kept)' : ''));
      } else if (up.ok) {
        // What the answer carried: the reply for the conversation, tool_calls
        // and usage for the integrity counters. The relay is pass-through -
        // the hub never executes a tool - but it counts what it carried, and
        // an answer that called tools is not flagged as a zero-token success:
        // it answered with work to do, which is not silence.
        // z.ai ends every stream with a done-phase ([DONE] or phase "done").
        // Without one the connection dropped mid-answer: the partial text was
        // relayed as it arrived, but it is not a completed reply, so it is
        // counted failed and never remembered as the assistant turn. The body's
        // own shape decides (replyMeta sets sawDone for a whole JSON document
        // too), not the caller's stream flag.
        if (!meta.sawDone) {
          chatRow.turns = before || [];
          state.chat.failed++;
          modelBucket(entry.id).failed++;
          log('chat ' + chatId + ' (' + who + ') -> ' + entry.id
            + ' stream cut before its done-phase; the partial reply is not kept');
        } else {
          const reply = meta.content;
          if (reply) chatRow.turns.push({ role: 'assistant', content: reply });
          chatRow.assistantId = payload.id;
          trimChat(chatRow);
          state.chat.ok++;
          const bucket = modelBucket(entry.id);
          bucket.ok++;
          if (meta.toolCalls) {
            state.chat.toolCalls += meta.toolCalls;
            bucket.toolCalls += meta.toolCalls;
          }
          if (meta.zeroToken && !meta.sawToolCalls) {
            state.chat.zeroToken++;
            bucket.zeroToken++;
          }
          log('chat ' + chatId + (' (' + who + ')') + ' -> ' + entry.id + ' ok, '
            + chatRow.turns.length + ' turn(s) kept'
            + (meta.toolCalls ? ', ' + meta.toolCalls + ' tool call(s) relayed' : '')
            + (meta.zeroToken && !meta.sawToolCalls ? ', ZERO-TOKEN SUCCESS' : ''));
        }
      } else {
        // Nothing was answered, so the unanswered turn must not be remembered:
        // a retry would otherwise see it twice.
        chatRow.turns = before || [];
        state.chat.failed++;
        modelBucket(entry.id).failed++;
        log('chat ' + chatId + ' (' + who + ') -> ' + entry.id + ' HTTP ' + up.status);
      }
      // The response is already sent: returning falls through to the static
      // handler and throws ERR_HTTP_HEADERS_SENT. Every other route returns.
      refillPool();
      return;
    } catch (e) {
      // The entry never reached the upstream, so it is still good - unless its
      // TTL ran out while the call was in flight.
      if (spent && !spent.supplied) {
        if (!spent.expiresAt || spent.expiresAt > Date.now()) {
          state.tokens.unshift(spent);
        } else {
          state.expired++;
        }
        state.consumed = Math.max(0, state.consumed - 1);
        state.chat.poolSpent = Math.max(0, state.chat.poolSpent - 1);
        scheduleSaveState();      // the entry never left; the file must say so too
      } else if (spent && spent.supplied) {
        // The upstream never saw this param, but it is single-use by the
        // site's own rule: the page has to ask for another solve.
        log('chat -> ' + entry.id + ' lost a caller-supplied captcha param on an unreachable upstream (single-use)');
      }
      state.chat.failed++;
      modelBucket(entry.id).failed++;
      state.chat.lastStatus = 'error';
      state.chat.lastAt = Date.now();
      chatRow.status = 'error';
      chatRow.turns = before || [];
      res.setHeader('x-glm-key', cred.kind);
      // The 502 carries the routing label too: "unreachable" and "the route was
      // dead so this went direct and also failed" are different operator facts.
      res.setHeader('x-glm-egress', egress.label);
      return json(res, 502, {
        error: {
          message: 'upstream unreachable: ' + (e && e.name === 'AbortError'
            ? 'timed out after ' + UPSTREAM.timeoutMs + 'ms'
            : 'could not reach ' + dest.origin),
          type: 'bad_gateway',
          resolved_model: entry.id,
        },
      });
    } finally {
      // Every admitted request gives its slot back, on success, on refusal from
      // upstream, and on a throw - otherwise four failures would lock a caller
      // out until the process restarted. The conversation is free again too.
      if (chatRow) chatRow.busy = false;
      releaseChatSlot(slot.keys);
    }
  }

  if (p === '/minter/ws') {
    // Only reachable through the upgrade handler; a plain GET explains itself.
    res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8', upgrade: 'websocket' });
    return res.end('this path speaks WebSocket');
  }

  return serveStatic(req, res, p, session);
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/minter/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  // Who is asking? A same-origin session cookie rides along with the upgrade,
  // so a browser that signed in at login.html is recognised here with no
  // extra handshake. Without one, an anonymous socket must not be handed work.
  const session = readSession(req.headers.cookie);
  const authMode = String(process.env.GLM_WS_AUTH || 'required').toLowerCase();
  if (authMode !== 'open' && !session) {
    log('refused a mint socket: no session (set GLM_WS_AUTH=open to allow anonymous)');
    socket.write(
      'HTTP/1.1 401 Unauthorized\r\n' +
      'content-type: text/plain; charset=utf-8\r\n\r\n' +
      'a session is required to receive mint work: sign in first, or set GLM_WS_AUTH=open\n'
    );
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  onMinterSocket(attachSocket(socket), req, session);
});

server.listen(PORT, HOST, () => {
  log('hub listening on http://' + HOST + ':' + PORT + '/');
  log('  minter socket  ws://' + HOST + ':' + PORT + '/minter/ws');
  log('  admin status   http://' + HOST + ':' + PORT + '/status');
  log('  token target   ' + TARGET + ' (low water ' + LOWWATER + ', ttl '
    + Math.round(TOKEN_TTL_MS / 1000) + 's, sweep every ' + Math.round(SWEEP_MS / 1000) + 's)');
  log('sessions: roles need their key (partner, admin, superadmin), signed with an '
    + (process.env.SESSION_SECRET ? 'operator-supplied' : 'ephemeral') + ' key');

  // The seeded superadmin: one account above admin, ready at startup.
  log('  superadmin     "' + SUPERADMIN_NAME + '" seeded (' + SUPERADMIN_SOURCE + ')');
  if (SUPERADMIN_SEED_KEY || GENERATED.has('superadmin')) {
    log('  superadmin key (printed once): ' + SUPERADMIN_KEY);
    log(STATE_FILE
      ? '  keep it: only its hash is stored in ' + STATE_FILE + ', which carries the account across restarts'
      : '  keep it: set GLM_STATE_FILE=<path> to keep the account across restarts, or GLM_SUPERADMIN=<key> to pin it');
  } else if (SUPERADMIN_SOURCE === 'the state file') {
    log('  superadmin key: not shown again — its hash is in ' + STATE_FILE
      + '; use the key printed when the account was seeded');
  }

  // Roles that carry privilege need a key. If none was supplied, one was
  // generated - print it once, loudly, or the operator is locked out. The
  // superadmin's own key is printed above with its source, so it is skipped
  // here; printing it twice used to show two different keys for one account.
  for (const role of KEY_ROLES) {
    if (role === 'superadmin') continue;
    if (GENERATED.has(role)) {
      log('  ' + role + ' key (generated this run): ' + GENERATED.get(role));
    } else {
      log('  ' + role + ' key: from GLM_KEYS');
    }
  }
  // Only the roles printed above count: a generated superadmin key that was
  // overridden by GLM_SUPERADMIN is not a key anyone still needs to keep.
  if (KEY_ROLES.some((r) => r !== 'superadmin' && GENERATED.has(r))) {
    log('  set GLM_KEYS=partner:<key>,admin:<key> to keep a key across restarts');
  }
  for (const o of state.people.values()) {
    if (o.name === SUPERADMIN_NAME) continue;   // reported above with its source
    log('  person ' + o.name + ' holds the ' + o.role + ' key ('
      + (pinnedPerson(o) ? 'GLM_PEOPLE' : 'the directory') + ')');
  }
  if (state.people.size <= 1) {
    log('  no people registry: set GLM_PEOPLE=alice=partner:<key>,bob=admin:<key> for per-person identity, '
      + 'or create them from the admin panel as a superadmin');
  }
  if (STATE_FILE || stateDb) {
    const sink = [STATE_FILE, stateDb ? STATE_DB + ' (DB)' : null].filter(Boolean).join(' + ');
    log('  people directory: ' + sink + ' (written on change; a revocation survives a restart)');
    log('  token pool:      ' + sink
      + ' (minted params survive a restart until they expire; sessions and jobs do not)');
  } else {
    log('  people directory: memory only — set GLM_STATE_FILE=<path> (or GLM_STATE_DB=<file.db>) to keep it across restarts');
    log('  token pool:       memory only — set GLM_STATE_FILE=<path> (or GLM_STATE_DB=<file.db>) to keep minted params across restarts');
  }
  if (UPSTREAM.url) {
    log('  upstream: ' + UPSTREAM.url + (UPSTREAM.key ? ' (with a key)' : ' (no key)'));
  } else {
    log('  no upstream: /v1/chat/completions answers 501 (set GLM_UPSTREAM to forward)');
  }
  log('  chat limit: ' + CHAT_CONCURRENCY + ' in flight per address and per caller, then a '
    + Math.round(CHAT_COOLDOWN_MS / 1000) + 's wait (429 + retry-after)');
  log('  donation limit: ' + DONATE_CONCURRENCY + ' Aliyun exchange(s) in flight per caller');
  if (CAPTCHA_SIGNED) {
    log('  captcha verify: signed VerifyIntelligentCaptcha (ACS3-HMAC-SHA256) at '
      + new URL(CAPTCHA_SIGNED_URL).host + ' — region ' + CONFIG.captcha.region);
  } else if (Boolean(CAPTCHA_AK) !== Boolean(CAPTCHA_SK)) {
    log('  captcha verify: WARNING only one of GLM_CAPTCHA_ACCESS_KEY / GLM_CAPTCHA_SECRET_KEY is set — '
      + 'signing is off and no source is live');
  } else if (CAPTCHA_AK) {
    log('  captcha verify: WARNING RAM keys are set but region "' + CONFIG.captcha.region
      + '" has no known verify endpoint — set GLM_CAPTCHA_REGION to sgp or cn (or GLM_CAPTCHA_VERIFY_HOST)');
  } else {
    log('  captcha verify: unsigned fallback at ' + CAPTCHA_API_UNSIGNED
      + ' — set GLM_CAPTCHA_ACCESS_KEY and GLM_CAPTCHA_SECRET_KEY for real verdicts');
  }
  if (String(process.env.GLM_WS_AUTH || 'required').toLowerCase() === 'open') {
    log('  WARNING: GLM_WS_AUTH=open — anonymous sockets may receive mint work');
  }
  if (CHAT_AUTH === 'open') {
    log('  WARNING: GLM_CHAT_AUTH=open — anonymous callers may call /v1/chat/completions');
  }
});

/* A clean exit matters because the sockets are long-lived. */
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('shutting down (' + state.partners.size + ' partner(s) connected)');
    flushState();
    for (const p of state.partners.values()) if (p.socket) p.socket.close(1001, 'server stopping');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
