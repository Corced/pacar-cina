// browser-login.mjs — one human sign-in, then the hub's session renews itself.
//
// chat.z.ai's login needs a captcha and its chat param is single-use, so no
// script can sign in for you. What a signed-in browser holds instead is one
// HttpOnly cookie, `__Secure-owui_refresh` (~30 days): with it the hub renews
// its own bearer at /api/v1/auths/refresh with no password and no popup. This
// opens your own Chrome, you sign in by hand, and it hands the hub that cookie.
//
//   node browser-login.mjs --hub http://127.0.0.1:5082 --key <admin key>
//   node browser-login.mjs --print          # print the env line instead
//   node browser-login.mjs --self-test      # assertions only, no browser
//
// Zero dependencies: Chrome's DevTools protocol over the WebSocket Node has
// built in (Node 22+). The cookie value is never printed unless you ask with
// --print, and never written to disk.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const COOKIE = '__Secure-owui_refresh';
const ROUTE = '/upstream/accounts/refresh-cookie';

/* The one cookie that matters, out of everything Chrome holds: z.ai's own
 * refresh cookie, not the same-named cookie on another host and not `token`. */
function pickRefreshCookie(cookies) {
  const hit = (Array.isArray(cookies) ? cookies : [])
    .find((c) => c && c.name === COOKIE
      && ['chat.z.ai', '.chat.z.ai', '.z.ai', 'z.ai'].includes(String(c.domain || '')));
  return hit && typeof hit.value === 'string' ? hit.value : '';
}

const arg = (name, def = '') => {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
};

if (process.argv.includes('--self-test')) {
  // The picker takes only z.ai's refresh cookie, and the route it posts to is
  // one the hub really serves: drift in either would leave the cookie nowhere.
  const hubSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'server', 'hub.mjs'), 'utf8');
  const picked = pickRefreshCookie([
    { name: 'token', domain: 'chat.z.ai', value: 'bearer' },
    { name: COOKIE, domain: 'zcode.z.ai', value: 'wrong-host' },
    { name: COOKIE, domain: 'chat.z.ai', value: 'the-one' },
  ]);
  const checks = [
    [picked === 'the-one', 'the picker takes z.ai\'s own refresh cookie and no other'],
    [pickRefreshCookie([{ name: COOKIE, domain: 'zcode.z.ai', value: 'x' }]) === '', 'a refresh cookie on another host is ignored'],
    [pickRefreshCookie([]) === '' && pickRefreshCookie(undefined) === '', 'nothing held picks nothing'],
    [hubSrc.includes("'" + ROUTE + "'"), 'the hub serves the route this posts the cookie to'],
  ];
  let bad = 0;
  for (const [ok, what] of checks) {
    console.log((ok ? 'ok   ' : 'FAIL ') + what);
    if (!ok) bad++;
  }
  console.log(bad === 0 ? 'browser-login self-test: ' + checks.length + ' assertions passed'
    : 'browser-login self-test: ' + bad + ' failed');
  process.exit(bad === 0 ? 0 : 1);
}

const HUB = arg('hub', 'http://127.0.0.1:5082').replace(/\/+$/, '');
const KEY = arg('key', process.env.GLM_ADMIN_KEY || '');
const SOURCE = arg('source', 'z.ai');
const PRINT = process.argv.includes('--print');
const PROFILE = arg('profile', join(tmpdir(), 'glm-browser-login-profile'));
const SITE = arg('site', 'https://chat.z.ai/auth');
const WAIT_MIN = Number(arg('wait', '10')) || 10;

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = process.platform === 'win32'
    ? [
      join(process.env['PROGRAMFILES'] || '', 'Google/Chrome/Application/chrome.exe'),
      join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
      join(process.env['LOCALAPPDATA'] || '', 'Google/Chrome/Application/chrome.exe'),
      join(process.env['PROGRAMFILES'] || '', 'Microsoft/Edge/Application/msedge.exe'),
    ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => p && existsSync(p)) || '';
}

function fail(msg) {
  console.error('browser-login: ' + msg);
  process.exit(1);
}

const chrome = chromePath();
if (!chrome) fail('no Chrome found — set CHROME_PATH to your browser executable');

mkdirSync(PROFILE, { recursive: true });
// A copied profile can carry a stale port file and stale locks; a fresh launch
// must not be read as "CDP is already listening".
for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
  try { rmSync(join(PROFILE, f), { force: true }); } catch { /* absent */ }
}

const child = spawn(chrome, [
  '--remote-debugging-port=0',
  '--user-data-dir=' + PROFILE,
  '--no-first-run',
  '--no-default-browser-check',
  SITE,
], { stdio: 'ignore' });

const portFile = join(PROFILE, 'DevToolsActivePort');
let port = 0;
let browserPath = '';
for (let i = 0; i < 100 && !port; i++) {
  await sleep(100);
  if (!existsSync(portFile)) continue;
  const [p, path] = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  if (p && path) { port = Number(p); browserPath = path; }
}
if (!port) fail('Chrome never wrote DevToolsActivePort — close every Chrome window and retry');

// ws://localhost (not 127.0.0.1): Chrome rejects the 127.0.0.1 form.
const ws = new WebSocket('ws://localhost:' + port + browserPath);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = () => rej(new Error('could not connect to Chrome DevTools on port ' + port));
  setTimeout(() => rej(new Error('Chrome DevTools never answered')), 10000);
}).catch((e) => fail(e.message));

let nextId = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const send = (method, params) => new Promise((res) => {
  const id = ++nextId;
  pending.set(id, res);
  ws.send(JSON.stringify({ id, method, params: params || {} }));
});

console.log('browser-login: sign in at ' + SITE + ' in the window that opened.');
console.log('browser-login: waiting up to ' + WAIT_MIN + ' min for a ' + COOKIE + ' cookie…');

let value = '';
const until = Date.now() + WAIT_MIN * 60000;
while (Date.now() < until && !value) {
  const ans = await send('Storage.getCookies', {});
  value = pickRefreshCookie(ans && ans.result && ans.result.cookies);
  if (!value) await sleep(2000);
}
try { ws.close(); } catch { /* closing */ }
try { child.kill(); } catch { /* already gone */ }

if (!value) fail('no ' + COOKIE + ' appeared within ' + WAIT_MIN + ' min — sign in fully, then retry');
console.log('browser-login: got the refresh cookie (' + value.length + ' chars).');

if (PRINT || !KEY) {
  console.log('\nGLM_' + (SOURCE === 'z.ai' ? 'ZAI' : 'CN') + '_REFRESH_COOKIE=' + value);
  if (!PRINT) console.log('\n(no --key given, so nothing was sent to a hub; put that line in .env above)');
  process.exit(0);
}

const s = await fetch(HUB + '/session', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ role: 'admin', key: KEY }),
});
if (s.status !== 200) fail('hub refused the admin key: HTTP ' + s.status);
const cookie = (s.headers.get('set-cookie') || '').split(';')[0];
const r = await fetch(HUB + ROUTE, {
  method: 'POST',
  headers: { 'content-type': 'application/json', cookie },
  body: JSON.stringify({ source: SOURCE, cookie: value }),
});
const text = await r.text();
console.log('browser-login: hub answered HTTP ' + r.status + ' ' + text);
console.log('browser-login: the cookie is in the hub\'s memory only — it does not survive a restart, '
  + 'so re-run this (or keep GLM_*_REFRESH_COOKIE in .env) after one.');
process.exit(r.status === 200 ? 0 : 1);
