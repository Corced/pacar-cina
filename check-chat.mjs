/* check-chat.mjs — the two gaps this project was supposed to close, proven.
 *
 * A local stub stands in for chat.z.ai, so the whole chat path runs for real
 * without a credential or the internet:
 *   - GLM_UPSTREAM actually redirects the destination (before this, it was
 *     only an on/off switch and the captured origin was always used)
 *   - the model id picks the path, so `cn/` still goes to /api/v1
 *   - a minted param leaves the pool and rides the request as captcha_verify_param
 *   - suffix features reach the wire in the shape the upstream client sends
 *   - the x-signature is a real HMAC over the prompt, not a placeholder
 *   - a 401/403/429 returns the entry unspent instead of burning it
 *   - an empty pool still forwards, labelled, rather than refusing
 *   - one address holds four chat requests, the fifth is 429 + retry-after
 *   - the account kind refreshes a dead session in place, falls back to the
 *     declared login with the call's captcha entry, and never burns two entries
 *
 * Starts its own stub + hub on spare ports; nothing outside is touched.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import net from 'node:net';
import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.TEST_PORT || 5203);
const STUB_PORT = PORT + 1;
const BASE = 'http://127.0.0.1:' + PORT;

let failures = 0;
function check(name, ok, extra = '') {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (extra ? '  — ' + extra : ''));
  if (!ok) failures++;
}

/* ── the stub upstream: records what it was sent, answers what it is told ── */
const seen = [];
let stubStatus = 200;
let stubBody = null;          // override the 200 answer's JSON, for telemetry shapes
let stubDelayMs = 0;          // hold responses open, to make requests overlap
let stubStream = false;       // answer as SSE, to exercise the reply reader
let stubStreamMode = 'plain';  // 'plain' | 'edit' | 'cut' | 'usage' | 'zero-usage' | 'error' | 'captcha' | 'partial-error' | 'error-json' | 'html' | 'flaky' | 'fallback-ok' | 'tool' - what the SSE frames carry
let stubErrorHits = 0;         // 'flaky'/'fallback-ok': how many error answers this mode has given so far
let stubTokenGate = null;     // when a Set: only these Bearer tokens are accepted (the account section)
let stubChatsNewStatus = 200; // what POST /api/v1/chats/new answers (0: answer nothing, let the call fail)
let stubChatsNewIds = 0;      // how many chats/new calls this stub answered
const stubChatsNew = [];      // {headers, body} per POST /api/v1/chats/new - the registration, not a completion
const STUB_CHAT_ID = 'a5a5a5a5-0000-4000-8000-000000000001';
const stub = createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d.toString(); });
  req.on('end', async () => {
    let body = null;
    try { body = JSON.parse(raw); } catch { /* keep raw */ }
    if (String(req.url || '').startsWith('/api/v1/chats/new')) {
      // The site registers a conversation before its first completion and the
      // server answers its own uuid. Not pushed into `seen`: a registration is
      // not the completion the `seen.length === 1` assertions count.
      stubChatsNew.push({ path: req.url, headers: req.headers, body });
      stubChatsNewIds++;
      if (stubChatsNewStatus === 0) { req.socket.destroy(); return; }
      res.writeHead(stubChatsNewStatus, { 'content-type': 'application/json' });
      if (stubChatsNewStatus === 200) {
        // One fresh id per registration, so a second call would be visible.
        const id = STUB_CHAT_ID.slice(0, -2) + String(stubChatsNewIds).padStart(2, '0');
        res.end(JSON.stringify({ id, chat: { id } }));
      } else {
        res.end(JSON.stringify({ detail: 'stub: chats/new refused' }));
      }
      return;
    }
    seen.push({ path: req.url, headers: req.headers, body });
    if (stubTokenGate) {
      // The account section models one thing: which token the upstream
      // currently accepts. A Bearer it did not register is a 401 — that is
      // the observable "this session died" event a re-login answers.
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
      if (!stubTokenGate.has(tok)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stub: token not registered' } }));
        return;
      }
    }
    if (stubDelayMs) await sleep(stubDelayMs);
    if (stubStatus === 200) {
      if (stubStream) {
        if (stubStreamMode === 'error-json') {
          // The same error envelope with no `data:` line at all, content-type
          // JSON: the body alone must be enough to see it is an error.
          const err = { detail: 'Oops, something went wrong. Please refresh the page or try again later.', code: 'INTERNAL_ERROR' };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: { content: '', done: true, error: err }, type: 'chat:completion' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (stubStreamMode === 'partial-error') {
          // The wild shape: some text streams, then chat.z.ai's own backend
          // fails with an INTERNAL_ERROR frame and the stream closes "done".
          res.write('data: ' + JSON.stringify({ data: { phase: 'stream', delta_content: 'Partial answer' } }) + '\n\n');
          const err = { code: 'INTERNAL_ERROR', detail: 'Oops, something went wrong. Please refresh the page or try again later.' };
          res.write('data: ' + JSON.stringify({ data: { content: '', done: true, error: err }, type: 'chat:completion' }) + '\n\n');
          res.end('data: [DONE]\n\n');
          return;
        }
        if (stubStreamMode === 'edit') {
          // z.ai's own shape: delta_content first, then a full-tail rewrite
          // via edit_content + edit_index (edit_index counts UTF-16 units).
          res.write('data: ' + JSON.stringify({ data: { phase: 'stream', delta_content: 'Hello wrld' } }) + '\n\n');
          res.write('data: ' + JSON.stringify({ data: { phase: 'stream', edit_content: 'world', edit_index: 6 } }) + '\n\n');
          res.end('data: ' + JSON.stringify({ data: { phase: 'done' } }) + '\n\n');
          return;
        }
        if (stubStreamMode === 'cut') {
          // Half an answer, then the stream closes with no done-phase.
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'half an answer' } }] }) + '\n\n');
          res.end();
          return;
        }
        if (stubStreamMode === 'tool') {
          // An OpenAI streamed tool call: id/name in one frame, arguments split
          // across two, merged by index the way the hub folds it.
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"paris"}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\n');
          res.end('data: [DONE]\n\n');
          return;
        }
        if (stubStreamMode === 'flaky' || stubStreamMode === 'fallback-ok') {
          // The first call in this mode answers with chat.z.ai's INTERNAL_ERROR
          // frame after partial text; the second answers properly — the shape a
          // hub retry is for. 'fallback-ok' only answers properly when the hub
          // switched the model to the flash base.
          const first = stubErrorHits++ === 0;
          if (first || (stubStreamMode === 'fallback-ok' && body && body.model !== 'glm-5.3-flash')) {
            res.write('data: ' + JSON.stringify({ data: { phase: 'stream', delta_content: 'Partial answer' } }) + '\n\n');
            const err = { code: 'INTERNAL_ERROR', detail: 'Oops, something went wrong. Please refresh the page or try again later.' };
            res.write('data: ' + JSON.stringify({ data: { content: '', done: true, error: err }, type: 'chat:completion' }) + '\n\n');
            res.end('data: [DONE]\n\n');
            return;
          }
        }
        if (stubStreamMode === 'error' || stubStreamMode === 'captcha') {
          // The exact envelope chat.z.ai sends on HTTP 200 when it refuses:
          // an SSE body (even for stream:false) with the error in data.data.error.
          // 'captcha' is the live 2026-12-29 FRONTEND_CAPTCHA_REQUIRED refusal.
          const err = stubStreamMode === 'captcha'
            ? { detail: 'Please refresh the page to update the app, then try again.', code: 'FRONTEND_CAPTCHA_REQUIRED' }
            : { detail: 'Model not available for current user level', code: 403 };
          res.write('data: ' + JSON.stringify({ type: 'chat:completion', data: { data: { error: err, done: true }, error: err, done: true } }) + '\n\n');
          res.end('data: [DONE]\n\n');
          return;
        }
        if (stubStreamMode === 'thinking') {
          // chat.z.ai's own shape, as captured live 2027-01-01: reasoning
          // frames carry phase "thinking", the answer comes in phase "answer",
          // then a usage frame and a done-phase.
          res.write('data: ' + JSON.stringify({ type: 'chat:completion', data: { delta_content: 'The user said hi.', phase: 'thinking' } }) + '\n\n');
          res.write('data: ' + JSON.stringify({ type: 'chat:completion', data: { delta_content: 'Hi there!', phase: 'answer' } }) + '\n\n');
          res.write('data: ' + JSON.stringify({ type: 'chat:completion', data: { phase: 'other', usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } } }) + '\n\n');
          res.write('data: ' + JSON.stringify({ type: 'chat:completion', data: { delta_content: ' How can I help?', phase: 'answer' } }) + '\n\n');
          res.end('data: ' + JSON.stringify({ type: 'chat:completion', data: { phase: 'done', done: true } }) + '\n\n');
          return;
        }
        if (stubStreamMode === 'usage' || stubStreamMode === 'zero-usage') {
          // z.ai reports usage under data.usage; total 0 there is the
          // silently-dropped answer, a real total is not.
          const total = stubStreamMode === 'usage' ? 42 : 0;
          res.write('data: ' + JSON.stringify({ data: { phase: 'stream', delta_content: 'hi' } }) + '\n\n');
          res.end('data: ' + JSON.stringify({ data: { phase: 'done', usage: { total_tokens: total } } }) + '\n\n');
          return;
        }
        for (const piece of ['streamed ', 'answer']) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n');
        }
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stubBody || { choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
      return;
    }
    if (stubStreamMode === 'html') {
      // An edge/WAF page, not a JSON error: what a blocked address gets back.
      res.writeHead(403, { 'content-type': 'text/html' });
      res.end('<!DOCTYPE html><html><body>blocked</body></html>');
      return;
    }
    res.writeHead(stubStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'stub said ' + stubStatus } }));
  });
});
await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));

/* ── the SOCKS5 stub, and the dead one ────────────────────────────────────
 * This is the whole egress feature proven without Tor: a real CONNECT
 * handshake (method 0x00 only, ATYP domain and ATYP IPv4), the target
 * recorded, then the tunnel pumped onto the same upstream stub. A route that
 * actually reached the stub is the only evidence that routing happened.
 *
 * The second stub stands in for a closed route port but stays observable: TCP
 * accepts, the SOCKS handshake never happens, the socket dies. That is the
 * same tunnel failure a refused port produces, and it counts the attempts —
 * which is how "the dead route is not dialled twice" becomes assertable at
 * all. */
const SOCKS_PORT = PORT + 3;
const DEAD_PORT = PORT + 6;
const socksConnects = [];       // {target, port} per accepted CONNECT
let socksSockets = 0;           // TCP connections the stub accepted
let deadConnects = 0;           // attempts on the dead route

const socksStub = net.createServer((client) => {
  socksSockets++;
  let buf = Buffer.alloc(0);
  let stage = 'greeting';
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (stage === 'greeting') {
      if (buf.length < 2) return;
      const nmethods = buf[1];
      if (buf.length < 2 + nmethods) return;
      const offered = buf.subarray(2, 2 + nmethods);
      const noAuth = nmethods > 0 && offered.includes(0x00);
      if (!noAuth) {                             // we offer no auth, so we take none
        client.end(Buffer.from([0x05, 0xff]));
        return;
      }
      client.write(Buffer.from([0x05, 0x00]));
      buf = buf.subarray(2 + nmethods);
      stage = 'request';
    }
    if (stage !== 'request') return;
    if (buf.length < 5) return;
    let need;
    let target;
    let portAt;
    if (buf[3] === 0x01) {                      // ATYP IPv4
      need = 4 + 4 + 2;
      if (buf.length < need) return;
      target = [buf[4], buf[5], buf[6], buf[7]].join('.');
      portAt = 8;
    } else if (buf[3] === 0x03) {               // ATYP domain
      const len = buf[4];
      need = 5 + len + 2;
      if (buf.length < need) return;
      target = buf.subarray(5, 5 + len).toString('utf8');
      portAt = 5 + len;
    } else {
      client.destroy();
      return;
    }
    const port = buf.readUInt16BE(portAt);
    socksConnects.push({ target, port });
    const rest = buf.subarray(need);
    buf = Buffer.alloc(0);
    stage = 'tunnel';
    client.removeListener('data', onData);
    // Paused until the upstream side exists: bytes that arrive in between are
    // buffered by the socket instead of being emitted to nobody (which is what
    // happens if a flowing socket loses its last 'data' listener).
    client.pause();
    // BND.ADDR/PORT: ignored by a CONNECT client that only waits for rep 0x00.
    client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
    const up = net.connect({ host: '127.0.0.1', port: STUB_PORT }, () => {
      if (rest.length) up.write(rest);
      client.pipe(up);
      up.pipe(client);
      client.resume();
    });
    up.on('error', () => client.destroy());
    client.on('error', () => up.destroy());
  };
  client.on('data', onData);
  client.on('error', () => {});
});
await new Promise((r) => socksStub.listen(SOCKS_PORT, '127.0.0.1', r));

const deadSocks = net.createServer((socket) => {
  deadConnects++;
  // The peer is mid-greeting when this dies, so a reset is normal, not news.
  socket.on('error', () => {});
  socket.destroy();
});
await new Promise((r) => deadSocks.listen(DEAD_PORT, '127.0.0.1', r));

const hub = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    PUMP_MS: '50',
    TOKEN_TARGET: '4',
    TOKEN_LOWWATER: '4',
    // Stub partner answers at once; per-tab spacing is proven in check-config.
    GLM_MINT_MIN_INTERVAL_MS: '0',
    // Empty-pool calls here expect to go straight out; demand-waiting is
    // proven in check-chat section 10.
    GLM_CAPTCHA_WAIT_MS: '0',
    GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
    GLM_PEOPLE: 'alice=partner:alice-key',
    GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
    GLM_UPSTREAM_KEY: 'test-upstream-key',
    GLM_UPSTREAM_TIMEOUT: '4000',
    GLM_CHAT_COOLDOWN_MS: '1200',     // the default 5s would make this check slow
    GLM_CHAT_AUTH: 'open',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let hubOut = '';
hub.stdout.on('data', (d) => { hubOut += d.toString(); });
hub.stderr.on('data', (d) => { hubOut += d.toString(); });

async function signIn(role, key, name) {
  const payload = { role, key };
  if (name) payload.name = name;
  const r = await fetch(BASE + '/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (r.headers.get('set-cookie') || '').split(';')[0];
}

async function status(cookie) {
  return (await fetch(BASE + '/status', { headers: { cookie } })).json();
}

async function chat(model, cookie, extra) {
  const body = Object.assign(
    { model, messages: [{ role: 'user', content: 'hello there' }] },
    extra || {}
  );
  const r = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, cookie ? { cookie } : {}),
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep text */ }
  return { status: r.status, body: parsed, raw: text, pool: r.headers.get('x-glm-pool'), headers: r.headers };
}

const socks = [];
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/status/self'); up = true; break; } catch { await sleep(100); }
  }
  check('hub starts', up);
  if (!up) throw new Error('hub never came up:\n' + hubOut);

  /* ── fill the pool with real mints ── */
  const partnerCookie = await signIn('partner', 'test-partner-key');
  const adminCookie = await signIn('admin', 'test-admin-key');
  const aliceCookie = await signIn('partner', 'alice-key', 'alice');
  const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/minter/ws', { headers: { cookie: partnerCookie } });
  socks.push(ws);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('socket failed'));
    setTimeout(() => rej(new Error('socket never opened')), 5000);
  });
  let minted = 0;
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
    if (m.type === 'job') {
      minted++;
      ws.send(JSON.stringify({ type: 'captcha', id: m.id, param: '{"captchaVerifyParam":"param-' + minted + '"}' }));
    }
  };
  ws.send(JSON.stringify({ type: 'hello', ip: '203.0.113.9', proto: 2 }));
  for (let i = 0; i < 60 && minted === 0; i++) await sleep(100);
  check('a partner mint fills the pool', minted > 0, 'mints=' + minted);

  const before = await status(adminCookie);
  check('the pool holds minted params', before.pool.available > 0, 'available=' + before.pool.available);

  /* ── 1. forwarding actually goes to GLM_UPSTREAM, signed, with a pool entry ── */
  stubStatus = 200;
  seen.length = 0;
  stubChatsNew.length = 0;
  const ok1 = await chat('z.ai/glm-5.3-think');
  check('chat forwards and the stub answers 200', ok1.status === 200, 'HTTP ' + ok1.status);
  check('the destination is GLM_UPSTREAM, not the captured origin',
    seen.length === 1 && String(seen[0].path).startsWith('/api/v2/chat/completions?'),
    JSON.stringify(seen.map((s) => s.path)));
  const reg1 = stubChatsNew[0] || { headers: {}, body: {} };
  const saved = seen[0] || { headers: {}, body: {} };
  check('a new z.ai conversation is registered at /api/v1/chats/new first, with the completion credential and no signature',
    stubChatsNew.length === 1 && reg1.path === '/api/v1/chats/new'
      && reg1.headers.authorization === 'Bearer test-upstream-key'
      && !reg1.headers['x-signature'] && reg1.headers['x-fe-version'] === 'prod-fe-1.2.126',
    JSON.stringify({ n: stubChatsNew.length, path: reg1.path, fe: reg1.headers['x-fe-version'] }));
  check('the registration body is the site shape {chat:{id,title,models}}',
    reg1.body && reg1.body.chat && /^chat-[0-9a-f-]{36}$/.test(String(reg1.body.chat.id))
      && reg1.body.chat.title === 'New Chat' && JSON.stringify(reg1.body.chat.models) === JSON.stringify(['glm-5.3']),
    JSON.stringify(reg1.body));
  const sent = saved;
  check('the completion carries the id the server issued at registration as chat_id, not the hub id',
    sent.body.chat_id === STUB_CHAT_ID.slice(0, -2) + '01'
      && sent.body.chat_id !== (reg1.body && reg1.body.chat && reg1.body.chat.id),
    'chat_id=' + String(sent.body.chat_id));
  {
    // The site's own client pairs the signature with a query carrying the same
    // timestamp (`…&signature_timestamp=<ts>`), and sends origin, language and
    // a browser agent; a node fetch would carry none of it.
    const q = new URLSearchParams(String(sent.path || '').split('?')[1] || '');
    const ts = q.get('signature_timestamp');
    check('the chat URL carries the signed timestamp query the site pairs with x-signature',
      /^\d{13}$/.test(String(ts || '')) && q.get('timestamp') === ts && Boolean(q.get('requestId'))
        && q.get('user_id') !== null,
      'query keys=' + JSON.stringify([...q.keys()]));
    check('the chat call carries origin, accept-language and a browser user-agent, not node',
      sent.headers.origin === 'http://127.0.0.1:' + STUB_PORT
        && sent.headers['accept-language'] === 'en-US'
        && /^Mozilla\/5\.0 .*Chrome\//.test(String(sent.headers['user-agent'] || '')),
      'origin=' + String(sent.headers.origin) + ' lang=' + String(sent.headers['accept-language'])
        + ' ua=' + String(sent.headers['user-agent']).slice(0, 24));
  }
  check('the upstream key is sent as a bearer credential',
    sent.headers.authorization === 'Bearer test-upstream-key', String(sent.headers.authorization));
  check('x-signature is a real HMAC, not a placeholder',
    /^[0-9a-f]{64}$/.test(String(sent.headers['x-signature'] || '')), String(sent.headers['x-signature']).slice(0, 16) + '…');
  check('the pool entry rides the request as captcha_verify_param',
    typeof sent.body.captcha_verify_param === 'string' && sent.body.captcha_verify_param.length > 0,
    String(sent.body.captcha_verify_param));
  check('the model id is rewritten to the plain base', sent.body.model === 'glm-5.3', String(sent.body.model));
  check('the request carries a per-request id, distinct from the chat id',
    typeof sent.body.id === 'string' && /^[0-9a-f-]{36}$/.test(sent.body.id)
      && sent.body.id !== sent.body.chat_id,
    'id=' + String(sent.body.id) + ' chat_id=' + String(sent.body.chat_id));
  check('the thread ids are the site v2 shape: the user turn has its own uuid, parent null on a first turn',
    typeof sent.body.current_user_message_id === 'string'
      && /^[0-9a-f-]{36}$/.test(sent.body.current_user_message_id)
      && sent.body.current_user_message_id !== sent.body.id
      && sent.body.current_user_message_id !== sent.body.chat_id
      && sent.body.current_user_message_parent_id === null,
    'user=' + String(sent.body.current_user_message_id) + ' parent=' + String(sent.body.current_user_message_parent_id));
  check('the signature prompt is the flattened conversation',
    sent.body.signature_prompt === 'hello there', JSON.stringify(sent.body.signature_prompt));
  check('upstream is always asked to stream, like the site client, whatever the caller sent',
    sent.body.stream === true, 'stream=' + String(sent.body.stream));
  check('-think reaches the wire as enable_thinking in the reference shape',
    sent.body.features && sent.body.features.enable_thinking === true,
    JSON.stringify(sent.body.features));
  check('the body carries the site v2 defaults the hub used to omit: params, extra, variables, session_id, background_tasks',
    sent.body.params && sent.body.params.max_tokens === 128000 && sent.body.params.temperature === 1
      && sent.body.params.top_p === 0.95 && !('max_tokens' in sent.body) && !('temperature' in sent.body)
      && sent.body.extra && typeof sent.body.extra === 'object' && !Array.isArray(sent.body.extra)
      && sent.body.variables && typeof sent.body.variables === 'object' && !Array.isArray(sent.body.variables)
      && /^[0-9a-f-]{36}$/.test(String(sent.body.session_id || ''))
      && sent.body.background_tasks && sent.body.background_tasks.title_generation === true
      && sent.body.background_tasks.tags_generation === true,
    JSON.stringify({ params: sent.body.params, tasks: sent.body.background_tasks, keys: Object.keys(sent.body) }));
  check('web_search is pinned false, the search intent rides auto_web_search, the vlm flags are false',
    sent.body.features.web_search === false && sent.body.features.auto_web_search === false
      && sent.body.features.vlm_tools_enable === false && sent.body.features.vlm_web_search_enable === false
      && sent.body.features.vlm_website_mode === false && !('mcp_servers' in sent.body)
      && !('stream_options' in sent.body) && !('model_item' in sent.body),
    JSON.stringify({ f: sent.body.features, m: sent.body.mcp_servers, keys: Object.keys(sent.body) }));
  check('the response is labelled as having spent an entry', ok1.pool === 'spent', String(ok1.pool));
  check('an answered 200 carries no upstream-error header',
    !ok1.headers.get('x-glm-upstream-error'), String(ok1.headers.get('x-glm-upstream-error')));
  // No GLM_EGRESS_ROUTES on this hub: the call must say direct rather than
  // borrow a label it did not earn.
  check('with no routes configured the call is labelled direct',
    ok1.headers.get('x-glm-egress') === 'direct',
    'x-glm-egress=' + String(ok1.headers.get('x-glm-egress')));

  const after1 = await status(adminCookie);
  // `available` is not a durable fact here: a live partner plus PUMP_MS=50
  // refills the pool between the spend and this read. `consumed` is the
  // monotonic count of spends, and it is what the panel and the gap claim rest
  // on, so that is what gets asserted.
  check('the pool entry was consumed',
    after1.pool.consumed === 1,
    'consumed=' + after1.pool.consumed + ' (available ' + before.pool.available
      + ' -> ' + after1.pool.available + ', refills under a live partner)');
  check('chat traffic is counted', after1.chat.requests === 1 && after1.chat.poolSpent === 1,
    JSON.stringify(after1.chat));
  seen.length = 0;
  await chat('z.ai/glm-5.3', null, { temperature: 0.2, max_tokens: 512 });
  {
    const b = (seen[0] && seen[0].body) || {};
    check('caller sampling values ride under params, not at the top level (site shape)',
      Boolean(b.params) && b.params.temperature === 0.2 && b.params.max_tokens === 512
        && b.params.top_p === 0.95 && !('temperature' in b) && !('max_tokens' in b),
      JSON.stringify(b.params));
  }
  // `stop` is a params field on chat.z.ai (ChatPage builds `params.stop`), and
  // a plain OpenAI string is sent as the site's one-element array. An empty
  // array means no stops and must not ride at all.
  seen.length = 0;
  await chat('z.ai/glm-5.3', null, { stop: '</response>' });
  {
    const b = (seen[0] && seen[0].body) || {};
    check('a caller stop string rides under params as the site sends it, not at the top level',
      Boolean(b.params) && Array.isArray(b.params.stop)
        && b.params.stop.length === 1 && b.params.stop[0] === '</response>'
        && !('stop' in b),
      JSON.stringify({ params: b.params, top: Object.keys(b).filter((k) => k === 'stop') }));
  }
  seen.length = 0;
  await chat('z.ai/glm-5.3', null, { stop: [] });
  {
    const b = (seen[0] && seen[0].body) || {};
    check('an empty stop list sends no stop at all',
      Boolean(b.params) && !('stop' in b.params) && !('stop' in b),
      JSON.stringify(b.params && Object.keys(b.params)));
  }
  // The two penalty knobs ride `params` too - the same place temperature
  // lives. A finite number is forwarded as sent; a non-number is not invented.
  seen.length = 0;
  await chat('z.ai/glm-5.3', null, { presence_penalty: 0.3, frequency_penalty: 1.2 });
  {
    const b = (seen[0] && seen[0].body) || {};
    check('penalties ride params as sent, never at the top level',
      Boolean(b.params) && b.params.presence_penalty === 0.3 && b.params.frequency_penalty === 1.2
        && !('presence_penalty' in b) && !('frequency_penalty' in b),
      JSON.stringify(b.params));
  }
  seen.length = 0;
  await chat('z.ai/glm-5.3', null, { presence_penalty: 'lots', frequency_penalty: null });
  {
    const b = (seen[0] && seen[0].body) || {};
    check('a non-numeric penalty is dropped, not forwarded as a string',
      Boolean(b.params) && !('presence_penalty' in b.params) && !('frequency_penalty' in b.params),
      JSON.stringify(b.params));
  }
  // reasoning_effort is a `features` field on chat.z.ai (beside enable_thinking,
  // the site sends it there). The value is passed through, and anything except
  // the two off values turns thinking on for that call.
  seen.length = 0;
  await chat('z.ai/glm-5.3', null, { reasoning_effort: 'high' });
  check('reasoning_effort rides features and forces thinking on',
    seen[0] && seen[0].body.features && seen[0].body.features.reasoning_effort === 'high'
      && seen[0].body.features.enable_thinking === true
      && !('reasoning_effort' in seen[0].body),
    JSON.stringify(seen[0] && seen[0].body.features));
  seen.length = 0;
  await chat('z.ai/glm-5.3', null, { reasoning_effort: 'none' });
  check('reasoning_effort none turns thinking off',
    seen[0] && seen[0].body.features && seen[0].body.features.reasoning_effort === 'none'
      && seen[0].body.features.enable_thinking === false,
    JSON.stringify(seen[0] && seen[0].body.features));
  seen.length = 0;
  await chat('z.ai/glm-5.3');
  check('no reasoning_effort in the request means none sent',
    seen[0] && seen[0].body.features && !('reasoning_effort' in seen[0].body.features),
    JSON.stringify(seen[0] && seen[0].body.features));

  /* ── 2. a rejected credential returns the entry instead of burning it ── */
  const preFail = await status(adminCookie);
  stubStatus = 401;
  const ok2 = await chat('z.ai/glm-5.3');
  check('an upstream 401 is passed through', ok2.status === 401, 'HTTP ' + ok2.status);
  const after2 = await status(adminCookie);
  check('a credential failure does not count as a consumption',
    after2.pool.consumed === preFail.pool.consumed,
    'consumed ' + preFail.pool.consumed + ' -> ' + after2.pool.consumed);
  check('the entry is back in the pool after a 401',
    after2.pool.available >= preFail.pool.available,
    'available ' + preFail.pool.available + ' -> ' + after2.pool.available);
  check('a refunded entry is not counted as spent either',
    after2.chat.poolSpent === preFail.chat.poolSpent,
    'poolSpent ' + preFail.chat.poolSpent + ' -> ' + after2.chat.poolSpent);
  check('a refunded entry is labelled refunded, not spent', ok2.pool === 'refunded', String(ok2.pool));

  /* ── 3. cn/ ids keep their own path through the same redirect ── */
  stubStatus = 200;
  seen.length = 0;
  await chat('cn/glm-5.3-search');
  check('cn/ ids still go to the cn path',
    seen.length === 1 && String(seen[0].path).startsWith('/api/v1/chat/completions?'), JSON.stringify(seen.map((s) => s.path)));
  check('-search reaches the wire as auto_web_search (web_search stays false on the site)',
    seen[0] && seen[0].body.features && seen[0].body.features.web_search === false
      && seen[0].body.features.auto_web_search === true,
    JSON.stringify(seen[0] && seen[0].body.features));

  /* �� 3b. the panel's toggles are defaults, and they reach the wire �� */
  /* Before this, /features wrote state that only /status ever read: flipping a
   * switch returned ok, painted the toggle green, and changed nothing about
   * the next request. An admin default must show up on a plain base id. */
  const setDef = await fetch(BASE + '/features', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({ web_search: true }),
  });
  check('an admin can set a default feature', setDef.status === 200, 'HTTP ' + setDef.status);

  seen.length = 0;
  await chat('z.ai/glm-5.3');            // no suffix: only the default can turn this on
  check('a default toggle reaches the wire on a plain id',
    seen[0] && seen[0].body.features && seen[0].body.features.auto_web_search === true
      && seen[0].body.features.web_search === false,
    JSON.stringify(seen[0] && seen[0].body.features));

  await fetch(BASE + '/features', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({ web_search: false }),
  });
  seen.length = 0;
  await chat('z.ai/glm-5.3');
  check('clearing the default turns it back off',
    seen[0] && seen[0].body.features && seen[0].body.features.auto_web_search === false
      && !('mcp_servers' in seen[0].body),
    JSON.stringify({ f: seen[0] && seen[0].body.features, m: seen[0] && seen[0].body.mcp_servers }));

  seen.length = 0;
  await chat('z.ai/glm-5.3-search');     // the suffix must still work with defaults off
  check('a suffix still turns it on with the default off',
    seen[0] && seen[0].body.features && seen[0].body.features.auto_web_search === true
      && seen[0].body.features.web_search === false,
    JSON.stringify(seen[0] && seen[0].body.features));
  check('-search reaches the wire as mcp_servers advanced-search (the site Search pill)',
    seen[0] && Array.isArray(seen[0].body.mcp_servers) && seen[0].body.mcp_servers.includes('advanced-search'),
    JSON.stringify(seen[0] && seen[0].body.mcp_servers));

  seen.length = 0;
  await chat('z.ai/glm-5.3-deepresearch');
  check('-deepresearch reaches the wire as features.flags deep_research, no top-level key',
    seen[0] && seen[0].body.features && Array.isArray(seen[0].body.features.flags)
      && seen[0].body.features.flags.includes('deep_research') && !('deep_research' in (seen[0].body || {})),
    JSON.stringify(seen[0] && seen[0].body.features));
  check('-deepresearch turns search on with it, as the site mode does',
    seen[0] && seen[0].body.features.auto_web_search === true
      && Array.isArray(seen[0].body.mcp_servers) && seen[0].body.mcp_servers.includes('advanced-search'),
    JSON.stringify({ f: seen[0] && seen[0].body.features, m: seen[0] && seen[0].body.mcp_servers }));

  /* The default and the suffix spell thinking differently - `enable_thinking`
   * on the wire and in the panel, `thinking` in the suffix list - so a default
   * looked up under one name and a suffix checked under the other is exactly
   * how this silently sent false while /status said true. */
  seen.length = 0;
  await chat('z.ai/glm-5.3');
  check('the thinking default is the one the panel shows',
    seen[0] && seen[0].body.features && seen[0].body.features.enable_thinking === true,
    JSON.stringify(seen[0] && seen[0].body.features));

  await fetch(BASE + '/features', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({ enable_thinking: false }),
  });
  seen.length = 0;
  await chat('z.ai/glm-5.3');
  check('turning the thinking default off reaches the wire',
    seen[0] && seen[0].body.features && seen[0].body.features.enable_thinking === false,
    JSON.stringify(seen[0] && seen[0].body.features));

  /* ── 4a. telemetry integrity: per-model buckets, tool-call relay, zero-token ──
   * The counters are only honest if they are per-model and their sums reconcile
   * against the flat totals: a panel that shows 1 call for the model while the
   * total says 5 is a plausible lie. The stub's canned answers are overridden
   * here so the shapes being counted are the ones an upstream really sends. */
  const preTel = await status(adminCookie);
  const telModel = 'cn/glm-5.3';       // a bucket distinct from the z.ai ones above

  // A tool-call answer: counted as relayed, and NOT flagged zero-token even
  // though its usage says 0 — work to do is not silence.
  stubBody = {
    choices: [{
      message: {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"paris"}' } }],
      },
    }],
    usage: { total_tokens: 0 },
  };
  const toolRes = await chat(telModel);
  check('a tool-call answer is forwarded with HTTP 200', toolRes.status === 200, 'HTTP ' + toolRes.status);
  // The relay is verbatim: what the caller gets back is what the stub sent.
  check('the tool_calls block reaches the caller verbatim',
    toolRes.body && toolRes.body.choices && toolRes.body.choices[0].message
      && Array.isArray(toolRes.body.choices[0].message.tool_calls)
      && toolRes.body.choices[0].message.tool_calls[0].function.name === 'get_weather',
    JSON.stringify(toolRes.body));

  // A zero-token answer with no tool call: the silently-dropped shape.
  stubBody = { choices: [{ message: { role: 'assistant', content: '' } }], usage: { total_tokens: 0 } };
  const zeroRes = await chat(telModel);
  check('a zero-token answer is still a 200 for its caller', zeroRes.status === 200, 'HTTP ' + zeroRes.status);

  // A normal answer with a real usage block: neither flag.
  stubBody = { choices: [{ message: { role: 'assistant', content: 'pong' } }], usage: { total_tokens: 42 } };
  const normRes = await chat(telModel);
  check('a normal answer with usage is untouched by the flags', normRes.status === 200, 'HTTP ' + normRes.status);
  stubBody = null;

  const afterTel = await status(adminCookie);
  const telRow = (afterTel.chat.byModel || []).find((b) => b.id === telModel) || {};
  check('the model bucket counts every admitted call for its id',
    telRow.requests === 3 && telRow.ok === 3, JSON.stringify(telRow));
  check('the tool-call counter counts what was relayed, once, for the model',
    telRow.toolCalls === 1 && afterTel.chat.toolCalls - (preTel.chat.toolCalls || 0) === 1,
    'bucket=' + telRow.toolCalls + ' total Δ=' + (afterTel.chat.toolCalls - (preTel.chat.toolCalls || 0)));
  check('a tool-call turn is not flagged zero-token; a bare one is; a token-ful one is not',
    telRow.zeroToken === 1 && afterTel.chat.zeroToken - (preTel.chat.zeroToken || 0) === 1,
    'bucket=' + telRow.zeroToken + ' total Δ=' + (afterTel.chat.zeroToken - (preTel.chat.zeroToken || 0)));

  // The failed call above (§2, HTTP 401 from the stub) landed on the bucket for
  // the model it asked for, not just the flat counter: per-model error
  // attribution, which is the actual handoff complaint.
  const failedRows = (afterTel.chat.byModel || []).filter((b) => b.failed > 0);
  check('per-model error attribution: the 401 went to the bucket of the model that asked',
    failedRows.length === 1 && failedRows[0].id === 'z.ai/glm-5.3' && failedRows[0].failed === 1,
    JSON.stringify(failedRows));

  // The sum rule (criterion 1): the buckets reconcile to the flat counters.
  const sum = (k) => (afterTel.chat.byModel || []).reduce((a, b) => a + (b[k] || 0), 0);
  check('the sum rule: per-model ok + failed sums to the flat total, and requests does too',
    sum('ok') === afterTel.chat.ok && sum('failed') === afterTel.chat.failed
      && sum('requests') === afterTel.chat.requests,
    'ok ' + sum('ok') + '/' + afterTel.chat.ok + ', failed ' + sum('failed') + '/' + afterTel.chat.failed
      + ', requests ' + sum('requests') + '/' + afterTel.chat.requests);

  // z.ai reports usage under data.usage, not at the OpenAI-envelope positions:
  // a zero total there is the silently-dropped answer and must be flagged, a
  // real total must not be.
  const preUsage = await status(adminCookie);
  stubStream = true;
  stubStreamMode = 'zero-usage';
  await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  stubStreamMode = 'usage';
  await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  stubStreamMode = 'plain';
  stubStream = false;
  const afterUsage = await status(adminCookie);
  check('a data.usage zero-token stream frame is flagged zero-token',
    afterUsage.chat.zeroToken - (preUsage.chat.zeroToken || 0) === 1,
    'Δ=' + (afterUsage.chat.zeroToken - (preUsage.chat.zeroToken || 0)));
  check('a data.usage frame with real tokens is not flagged',
    afterUsage.chat.ok - (preUsage.chat.ok || 0) === 2
      && afterUsage.chat.zeroToken - (preUsage.chat.zeroToken || 0) === 1,
    'ok Δ=' + (afterUsage.chat.ok - (preUsage.chat.ok || 0))
      + ' zeroToken Δ=' + (afterUsage.chat.zeroToken - (preUsage.chat.zeroToken || 0)));

  // Criterion 4, teeth: the /status copy must be a single honest source.
  check('/status.chat states what it counts and what it must sum to',
    typeof afterTel.chat.note === 'string' && /byModel/.test(afterTel.chat.note)
      && /tool/i.test(afterTel.chat.note) && /zero/i.test(afterTel.chat.note),
    String(afterTel.chat.note).slice(0, 60) + '…');

  /* ── 4b. one caller holds four requests, then waits ──
   * The pool is the scarce resource: four open requests are a quarter of what
   * this hub will do for one caller. The fifth is refused with a retry-after,
   * and a retry inside that wait is refused too, so a client that ignores the
   * 429 cannot spin. A refused request must not have spent a pool entry. */
  stubDelayMs = 900;
  const preLimit = await status(adminCookie);
  check('the limit is reported, with the default concurrency',
    preLimit.chatLimit && preLimit.chatLimit.concurrency === 4
    && preLimit.chatLimit.cooldownMs === 1200,
    JSON.stringify(preLimit.chatLimit));

  const four = [0, 1, 2, 3].map(() => chat('z.ai/glm-5.3'));
  await sleep(250);                      // all four admitted, none answered yet
  const five = await chat('z.ai/glm-5.3');
  check('a fifth concurrent request is refused with 429', five.status === 429, 'HTTP ' + five.status);
  check('the refusal says what the limit is and how long to wait',
    five.body && five.body.error && five.body.error.type === 'rate_limit_error'
    && five.body.error.limit === 4 && five.body.error.retry_after_seconds >= 1,
    JSON.stringify(five.body));
  const six = await chat('z.ai/glm-5.3');
  check('a retry inside the wait period is refused too', six.status === 429, 'HTTP ' + six.status);

  const answered = await Promise.all(four);
  check('the four admitted requests all get through',
    answered.every((r) => r.status === 200), answered.map((r) => r.status).join(','));

  // Slots are free again, but the wait is not over. This is what proves the
  // retry-after is a real wait and not just "the four slots are full".
  const seven = await chat('z.ai/glm-5.3');
  check('a retry with slots free is still refused while the wait runs',
    seven.status === 429, 'HTTP ' + seven.status);

  const afterLimit = await status(adminCookie);
  check('a refused request spends no pool entry',
    afterLimit.chat.poolSpent - preLimit.chat.poolSpent === 4,
    'poolSpent ' + preLimit.chat.poolSpent + ' -> ' + afterLimit.chat.poolSpent);
  check('refusals are counted separately from failures',
    afterLimit.chat.throttled - preLimit.chat.throttled === 3,
    'throttled ' + preLimit.chat.throttled + ' -> ' + afterLimit.chat.throttled);
  check('the slots are handed back when the requests finish',
    afterLimit.chatLimit.inFlight === 0, 'inFlight=' + afterLimit.chatLimit.inFlight);

  stubDelayMs = 0;
  // The address ceiling: a name does not buy a second budget on the same
  // machine, which is the whole point - a second sign-in is one POST away, so a
  // per-person limit alone would be bypassed in five seconds. The person is
  // refused here because this address is still cooling down, and admitted below
  // once the wait is over.
  const alice = await chat('z.ai/glm-5.3', aliceCookie);
  check('a second identity on the same address is held by the address\'s wait',
    alice.status === 429, 'HTTP ' + alice.status);

  await sleep(700);                      // past the 1200ms cooldown
  const aliceAfter = await chat('z.ai/glm-5.3', aliceCookie);
  check('and admitted with its own budget once the wait is over',
    aliceAfter.status === 200, 'HTTP ' + aliceAfter.status);

  const eight = await chat('z.ai/glm-5.3');
  check('the same caller may try again once the wait is over',
    eight.status === 200, 'HTTP ' + eight.status);

  /* ── 4b. the model rule, and every chat is attributable ──
   * The upstream keeps adding words to its own model names (-max, -air), so a
   * catalog-only parser refuses models that exist. The split runs from the
   * right: the base is what is left once a known suffix comes off. */
  seen.length = 0;
  const maxRes = await chat('z.ai/glm-5.3-max-think', aliceCookie);
  check('a base the catalog has never heard of still forwards',
    maxRes.status === 200 && seen[0] && seen[0].body.model === 'glm-5.3-max',
    'model=' + (seen[0] && seen[0].body.model));
  check('the suffix is split off the right, so -max stays in the base',
    seen[0] && seen[0].body.features && seen[0].body.features.enable_thinking === true,
    JSON.stringify(seen[0] && seen[0].body.features));
  check('an unknown base is labelled unknown rather than quietly accepted',
    maxRes.headers.get('x-glm-model-known') === 'false',
    String(maxRes.headers.get('x-glm-model-known')));

  // Two chats are two conversations: the id is minted per request and never
  // taken from the client, so replaying an id cannot continue another chat.
  const first = await chat('z.ai/glm-5.3', aliceCookie);
  const second = await chat('z.ai/glm-5.3', aliceCookie);
  check('every chat gets its own conversation id',
    /^chat-[0-9a-f-]{36}$/.test(first.headers.get('x-glm-chat') || '')
      && first.headers.get('x-glm-chat') !== second.headers.get('x-glm-chat'),
    first.headers.get('x-glm-chat') + ' vs ' + second.headers.get('x-glm-chat'));
  check('the same identity keeps one caller tag across chats',
    /^[0-9a-f]{8}$/.test(first.headers.get('x-glm-caller') || '')
      && first.headers.get('x-glm-caller') === second.headers.get('x-glm-caller'),
    String(first.headers.get('x-glm-caller')));
  check('a known model is labelled known',
    first.headers.get('x-glm-model-known') === 'true',
    String(first.headers.get('x-glm-model-known')));

  seen.length = 0;
  const supplied = await chat('z.ai/glm-5.3', aliceCookie, { chat_id: 'stolen-chat-id' });
  check('a client-supplied chat_id is ignored, not honoured',
    supplied.headers.get('x-glm-chat-supplied') === 'ignored'
      && seen[0] && seen[0].body.chat_id !== 'stolen-chat-id',
    String(seen[0] && seen[0].body.chat_id));
  check('the tag, never the name, is what goes upstream',
    seen[0] && seen[0].headers['x-glm-caller'] === supplied.headers.get('x-glm-caller'),
    String(seen[0] && seen[0].headers['x-glm-caller']));
  const otherTag = await chat('z.ai/glm-5.3');
  check('another caller gets a different tag',
    otherTag.headers.get('x-glm-caller') !== first.headers.get('x-glm-caller'),
    first.headers.get('x-glm-caller') + ' vs ' + otherTag.headers.get('x-glm-caller'));

  const ledger = await status(adminCookie);
  const row = (ledger.chatLedger.recent || []).find((c) => c.id === supplied.headers.get('x-glm-chat'));
  check('the tracer records whose conversation it was',
    row && row.who === 'person:alice' && row.tag === supplied.headers.get('x-glm-caller')
      && row.status === 200,
    JSON.stringify(row));
  check('the tracer ledger is bounded',
    ledger.chatLedger.kept <= 200, 'kept=' + ledger.chatLedger.kept);

  /* ── 4c. a conversation continues, and only for its own caller ──
   * The id the hub minted is the handle. Hand it back and the hub replays what
   * it relayed, so a client that sends only its new line still has the topic;
   * hand back someone else's and nothing is replayed. */
  seen.length = 0;
  stubChatsNew.length = 0;
  const turn1 = await chat('z.ai/glm-5.3', aliceCookie);
  const conv = turn1.headers.get('x-glm-chat');
  const turn1Sent = (seen[0] && seen[0].body) ? seen[0] : { body: {} };
  const turn1Regs = stubChatsNew.length;
  const turn1Parent = turn1Sent.body.id;
  seen.length = 0;
  stubChatsNew.length = 0;
  const turn2 = await chat('z.ai/glm-5.3', aliceCookie, {
    chat_id: conv,
    messages: [{ role: 'user', content: 'and again' }],
  });
  check('a chat_id handed back continues the same conversation',
    turn2.status === 200 && turn2.headers.get('x-glm-chat') === conv
      && turn2.headers.get('x-glm-chat-continued') === 'true',
    'HTTP ' + turn2.status + ' continued=' + turn2.headers.get('x-glm-chat-continued'));
  const t2b = (seen[0] && seen[0].body) || {};
  check('a continuation reuses the registered upstream chat id and does not register a second chat',
    stubChatsNew.length === 0 && turn1Regs === 1 && /^a5a5a5a5-/.test(String(turn1Sent.body.chat_id))
      && turn1Sent.body.chat_id === t2b.chat_id,
    'chats/new=' + stubChatsNew.length + ' first=' + String(turn1Sent.body.chat_id)
      + ' second=' + String(t2b.chat_id));
  check('a continuation threads the site v2 ids: current_user_message_parent_id is the previous completed answer id',
    t2b.id !== turn1Sent.body.id
      && t2b.current_user_message_id !== t2b.id
      && t2b.current_user_message_id !== turn1Sent.body.current_user_message_id
      && t2b.current_user_message_parent_id === turn1Parent
      && !('background_tasks' in t2b) && 'background_tasks' in turn1Sent.body,
    JSON.stringify({ id: t2b.id, prev: turn1Sent.body.id, parent: t2b.current_user_message_parent_id }));
  check('a one-line turn is sent with the turns the hub already relayed',
    seen[0] && JSON.stringify(seen[0].body.messages.map((m) => m.role))
      === JSON.stringify(['user', 'assistant', 'user']),
    JSON.stringify(seen[0] && seen[0].body.messages));
  check('the remembered assistant turn is the real reply, not a placeholder',
    seen[0] && seen[0].body.messages[1]
      && seen[0].body.messages[1].content === 'pong',
    JSON.stringify(seen[0] && seen[0].body.messages[1]));

  // A client that carries its own history is taken at its word: appending would
  // duplicate every turn it just re-sent.
  seen.length = 0;
  const replay = await chat('z.ai/glm-5.3', aliceCookie, {
    chat_id: conv,
    messages: [
      { role: 'user', content: 'hello there' },
      { role: 'assistant', content: 'pong' },
      { role: 'user', content: 'and again' },
      { role: 'assistant', content: 'pong' },
      { role: 'user', content: 'third' },
    ],
  });
  check('a client replaying its own history is not duplicated by the hub',
    replay.status === 200 && seen[0] && seen[0].body.messages.length === 5,
    'messages=' + (seen[0] && seen[0].body.messages.length));

  // The id is the handle, not the key: possession alone must not open it, and
  // the answer must not tell a stranger whether the id exists.
  const strangerTurn = await chat('z.ai/glm-5.3', null, {
    chat_id: conv,
    messages: [{ role: 'user', content: 'what were we talking about' }],
  });
  const ghostTurn = await chat('z.ai/glm-5.3', null, {
    chat_id: 'chat-00000000-0000-4000-8000-000000000000',
    messages: [{ role: 'user', content: 'what were we talking about' }],
  });
  check('another caller cannot continue a conversation it did not mint',
    strangerTurn.status === 404, 'HTTP ' + strangerTurn.status);
  check('a conversation that is not yours answers exactly like one that is not there',
    strangerTurn.status === ghostTurn.status
      && strangerTurn.body.error.type === ghostTurn.body.error.type
      && strangerTurn.body.error.message === ghostTurn.body.error.message,
    'HTTP ' + strangerTurn.status + ' vs ' + ghostTurn.status);
  check('a refused continuation spends nothing and records nothing',
    (await status(adminCookie)).chatLedger.recent.every((c) => c.id !== 'chat-00000000-0000-4000-8000-000000000000'),
    'ledger has no ghost row');

  // A refusal must hand its slot back. Without that, four 404s cost a caller its
  // entire budget with nothing in flight, and it stays locked out.
  for (let i = 0; i < 4; i++) {
    await chat('z.ai/glm-5.3', null, { chat_id: conv, messages: [{ role: 'user', content: 'x' }] });
  }
  const afterRefusals = await chat('z.ai/glm-5.3');
  check('a refused continuation gives its slot back',
    afterRefusals.status === 200, 'HTTP ' + afterRefusals.status);

  // One turn at a time per conversation. Two at once would each be built
  // without the other's reply, then overwrite each other's turns in the row —
  // one conversation, two interleaved histories. The second is told to wait.
  const busyBase = await chat('z.ai/glm-5.3', aliceCookie);
  const busyId = busyBase.headers.get('x-glm-chat');
  stubDelayMs = 700;
  const pending = chat('z.ai/glm-5.3', aliceCookie, {
    chat_id: busyId, messages: [{ role: 'user', content: 'first' }],
  });
  await sleep(120);
  const racing = await chat('z.ai/glm-5.3', aliceCookie, {
    chat_id: busyId, messages: [{ role: 'user', content: 'second' }],
  });
  const firstDone = await pending;
  stubDelayMs = 0;
  check('a second turn while one is in flight is refused, not interleaved',
    racing.status === 409 && racing.body.error.type === 'chat_busy',
    'HTTP ' + racing.status);
  check('the turn already in flight still completes', firstDone.status === 200,
    'HTTP ' + firstDone.status);
  const afterBusy = await chat('z.ai/glm-5.3', aliceCookie, {
    chat_id: busyId, messages: [{ role: 'user', content: 'third' }],
  });
  check('the conversation is free again once its answer arrives',
    afterBusy.status === 200, 'HTTP ' + afterBusy.status);

  // A client that replays its own history sends the one big body this route
  // must take (Tavo / SillyTavern prepend the whole character card): ~90 KB
  // here, past the generic 64 KB cap. Refusing it with "bad json" was the
  // failure mode; the body is parsed and forwarded instead.
  const bulky = [];
  for (let i = 0; i < 12; i++) {
    bulky.push({ role: 'system', content: 'Character lore block ' + i + ': ' + 'lore '.repeat(1600) });
  }
  bulky.push({ role: 'user', content: 'Hi' });
  stubStream = true;
  stubStreamMode = 'thinking';
  const bulkyRes = await chat('z.ai/glm-5.3-flash', aliceCookie, { messages: bulky, stream: true });
  stubStreamMode = 'plain';
  stubStream = false;
  const bulkyBytes = Buffer.byteLength(JSON.stringify({ model: 'z.ai/glm-5.3-flash', messages: bulky, stream: true }));
  check('a large replayed history (past 64 KB) is parsed and answered, not refused as bad json',
    bulkyBytes > 64 * 1024 && bulkyRes.status === 200
      && bulkyRes.raw.includes('chat.completion.chunk'),
    bulkyBytes + ' bytes, HTTP ' + bulkyRes.status + ' ' + bulkyRes.raw.slice(0, 60));

  // A long conversation is trimmed, not accumulated for the process lifetime.
  const big = 'x'.repeat(4000);
  const big1 = await chat('z.ai/glm-5.3', aliceCookie, { messages: [{ role: 'user', content: big }] });
  const bigId = big1.headers.get('x-glm-chat');
  for (let i = 0; i < 3; i++) {
    await chat('z.ai/glm-5.3', aliceCookie, { chat_id: bigId, messages: [{ role: 'user', content: big }] });
  }
  const bigRow = (await status(adminCookie)).chatLedger.recent.find((c) => c.id === bigId);
  check('a long conversation is trimmed instead of growing without bound',
    bigRow && bigRow.turns <= 4, 'turns=' + (bigRow && bigRow.turns));

  // A streamed answer is remembered from its frames: the reply is what the
  // caller saw, not the envelope it arrived in.
  stubStream = true;
  const streamed = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  stubStream = false;
  seen.length = 0;
  await chat('z.ai/glm-5.3', aliceCookie, {
    chat_id: streamed.headers.get('x-glm-chat'),
    messages: [{ role: 'user', content: 'and then' }],
  });
  check('a streamed reply is remembered from its SSE frames',
    seen[0] && seen[0].body.messages[1]
      && seen[0].body.messages[1].content === 'streamed answer',
    JSON.stringify(seen[0] && seen[0].body.messages[1]));

  // edit_content is a full-tail rewrite, not a delta: appending it would
  // store 'Hello wrldworld' instead of 'Hello world'.
  stubStream = true;
  stubStreamMode = 'edit';
  const edited = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  stubStreamMode = 'plain';
  stubStream = false;
  seen.length = 0;
  await chat('z.ai/glm-5.3', aliceCookie, {
    chat_id: edited.headers.get('x-glm-chat'),
    messages: [{ role: 'user', content: 'continue' }],
  });
  check('an edit_content rewrite replaces the tail instead of appending',
    seen[0] && seen[0].body.messages[1]
      && seen[0].body.messages[1].content === 'Hello world',
    JSON.stringify(seen[0] && seen[0].body.messages[1]));

  // A stream with no done-phase was cut: the caller saw partial text, but the
  // hub must not remember it as the assistant's completed turn.
  stubStream = true;
  stubStreamMode = 'cut';
  const preCut = await status(adminCookie);
  const cut = await chat('z.ai/glm-5.3-streamcut', aliceCookie, { stream: true });  stubStreamMode = 'plain';
  stubStream = false;
  const cutRow = (await status(adminCookie)).chatLedger.recent.find((c) => c.id === cut.headers.get('x-glm-chat'));
  check('a cut stream is counted as failed, not as a finished answer',
    cut.status === 200 && cutRow && cutRow.status === 200 && (cutRow.turns || 0) === 0
      && (await status(adminCookie)).chat.failed > preCut.chat.failed,
    'turns=' + (cutRow && cutRow.turns) + ' status=' + (cutRow && cutRow.status));

  // chat.z.ai answers HTTP 200 with an SSE error envelope when it refuses
  // (model not available, captcha missing) or its backend fails mid-answer.
  // The hub retries one error frame once (REQ-61): on glm-5.3-flash unless
  // flash was asked for, with a fresh pool entry and a new request id. The
  // stub always errors here, so the retry errors too and the last envelope is
  // what is relayed verbatim: failed, no turn kept, reason in a header.
  stubErrorHits = 0;
  stubStream = true;
  stubStreamMode = 'error';
  seen.length = 0;
  const preErr = await status(adminCookie);
  const errCall = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  const errSeen = seen.slice();
  stubStreamMode = 'plain';
  stubStream = false;
  const afterErr = await status(adminCookie);
  const errRow = afterErr.chatLedger.recent.find((c) => c.id === errCall.headers.get('x-glm-chat'));
  check('a 200 with an SSE error envelope is retried once: two upstream calls, flash on the second, fresh pool entry and request id',
    errSeen.length === 2
      && errSeen[0].body.model === 'glm-5.3' && errSeen[1].body.model === 'glm-5.3-flash'
      && errSeen[1].body.id !== errSeen[0].body.id
      && Boolean(errSeen[1].body.captcha_verify_param)
      && errSeen[1].body.captcha_verify_param !== errSeen[0].body.captcha_verify_param,
    JSON.stringify(errSeen.map((s) => ({ model: s.body.model, param: s.body.captcha_verify_param, id: s.body.id }))));
  // The live 2026-12-29 refusal: FRONTEND_CAPTCHA_REQUIRED is a captcha
  // refusal, not a capacity error. Retrying it would spend a second entry and
  // set x-glm-model-fallback for nothing, so the first body is relayed as-is.
  stubErrorHits = 0;
  stubStream = true;
  stubStreamMode = 'captcha';
  seen.length = 0;
  const preCapErr = await status(adminCookie);
  const capErr = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  const capErrSeen = seen.slice();
  stubStreamMode = 'plain';
  stubStream = false;
  const afterCapErr = await status(adminCookie);
  check('a 200 FRONTEND_CAPTCHA_REQUIRED refusal is not retried: one upstream call, no fallback label, no second entry spent',
    capErrSeen.length === 1 && capErr.status === 200
      && !capErr.headers.get('x-glm-model-fallback')
      && capErr.headers.get('x-glm-upstream-error') === encodeURIComponent('Please refresh the page to update the app, then try again. [FRONTEND_CAPTCHA_REQUIRED]')
      && afterCapErr.chat.failed === preCapErr.chat.failed + 1
      && afterCapErr.chat.poolSpent === preCapErr.chat.poolSpent + 1,
    'seen=' + capErrSeen.length + ' fallback=' + String(capErr.headers.get('x-glm-model-fallback'))
      + ' err=' + String(capErr.headers.get('x-glm-upstream-error'))
      + ' poolSpent ' + preCapErr.chat.poolSpent + ' -> ' + afterCapErr.chat.poolSpent);
  check('a retried 200 error envelope that errors again is counted failed, not ok',
    errCall.status === 200 && afterErr.chat.failed - preErr.chat.failed === 1
      && afterErr.chat.ok === preErr.chat.ok,
    'ok ' + preErr.chat.ok + ' -> ' + afterErr.chat.ok + ' failed ' + preErr.chat.failed + ' -> ' + afterErr.chat.failed);
  check('a retried 200 error envelope keeps no assistant turn',
    errRow && errRow.status === 'upstream_error' && (errRow.turns || 0) === 0,
    'status=' + (errRow && errRow.status) + ' turns=' + (errRow && errRow.turns));
  check('the final upstream error reason rides x-glm-upstream-error and names the fallback tried',
    errCall.headers.get('x-glm-upstream-error') === encodeURIComponent('Model not available for current user level [403]')
      && errCall.headers.get('x-glm-model-fallback') === 'glm-5.3-flash',
    String(errCall.headers.get('x-glm-upstream-error')) + ' fallback=' + String(errCall.headers.get('x-glm-model-fallback')));
  check('the error envelope body is relayed verbatim',
    errCall.raw.includes('"type":"chat:completion"') && errCall.raw.includes('Model not available'),
    errCall.raw.slice(0, 80));
  check('two attempts on retried error frames spend two pool entries and refund nothing',
    errCall.pool === 'spent' && afterErr.chat.poolSpent === preErr.chat.poolSpent + 2
      && afterErr.pool.consumed === preErr.pool.consumed + 2,
    'pool=' + String(errCall.pool) + ' poolSpent ' + preErr.chat.poolSpent + ' -> ' + afterErr.chat.poolSpent
      + ' consumed ' + preErr.pool.consumed + ' -> ' + afterErr.pool.consumed);

  // An error frame on the first call, a proper answer on the retry: the reply
  // is kept and counted ok, with no error header, and the flash substitution
  // is declared on x-glm-model-fallback rather than passed off as the request.
  stubErrorHits = 0;
  stubStream = true;
  stubStreamMode = 'fallback-ok';
  seen.length = 0;
  const preFlaky = await status(adminCookie);
  const flaky = await chat('z.ai/glm-5.4', aliceCookie, { stream: true });
  const flakySeen = seen.slice();
  stubStreamMode = 'plain';
  stubStream = false;
  const afterFlaky = await status(adminCookie);
  const flakyRow = afterFlaky.chatLedger.recent.find((c) => c.id === flaky.headers.get('x-glm-chat'));
  check('an error frame after partial text is retried once on glm-5.3-flash and the retry answer is kept',
    flaky.status === 200 && flakySeen.length === 2 && flakySeen[1].body.model === 'glm-5.3-flash'
      && afterFlaky.chat.ok - preFlaky.chat.ok === 1 && afterFlaky.chat.failed === preFlaky.chat.failed
      && flakyRow && (flakyRow.turns || 0) === 2,
    'ok ' + preFlaky.chat.ok + ' -> ' + afterFlaky.chat.ok + ' turns=' + (flakyRow && flakyRow.turns));
  check('a successful retry clears x-glm-upstream-error and labels x-glm-model-fallback',
    !flaky.headers.get('x-glm-upstream-error')
      && flaky.headers.get('x-glm-model-fallback') === 'glm-5.3-flash'
      && /streamed /.test(flaky.raw) && /answer/.test(flaky.raw),
    'err=' + String(flaky.headers.get('x-glm-upstream-error')) + ' fallback=' + String(flaky.headers.get('x-glm-model-fallback')));
  check('the retry answer rides the credential label and spends the second pool entry',
    flaky.headers.get('x-glm-key') === 'env' && flaky.pool === 'spent'
      && afterFlaky.chat.poolSpent === preFlaky.chat.poolSpent + 2
      && afterFlaky.pool.consumed === preFlaky.pool.consumed + 2,
    'key=' + String(flaky.headers.get('x-glm-key')) + ' pool=' + String(flaky.pool)
      + ' consumed ' + preFlaky.pool.consumed + ' -> ' + afterFlaky.pool.consumed);

  // Asking for flash already: the retry keeps the model and says no fallback.
  stubErrorHits = 0;
  stubStream = true;
  stubStreamMode = 'flaky';
  seen.length = 0;
  const preFlash = await status(adminCookie);
  const flashRetry = await chat('z.ai/glm-5.3-flash', aliceCookie, { stream: true });
  const flashSeen = seen.slice();
  stubStreamMode = 'plain';
  stubStream = false;
  const afterFlash = await status(adminCookie);
  check('a requested glm-5.3-flash retries on the same base and carries no fallback label',
    flashRetry.status === 200 && flashSeen.length === 2
      && flashSeen.every((s) => s.body.model === 'glm-5.3-flash')
      && !flashRetry.headers.get('x-glm-model-fallback')
      && afterFlash.chat.ok - preFlash.chat.ok === 1,
    JSON.stringify(flashSeen.map((s) => s.body.model)) + ' fallback=' + String(flashRetry.headers.get('x-glm-model-fallback')));


  // The live 2026-12-27 report: partial text streamed, then chat.z.ai's own
  // backend answered its INTERNAL_ERROR frame ("Oops, something went wrong").
  // The hub used to keep the partial turn and log "ok, N turn(s) kept" while
  // the page showed nothing was answered. Any upstream error frame is a
  // failure, text before it or not, and the reason rides the header either way.
  stubStream = true;
  stubStreamMode = 'partial-error';
  const prePartial = await status(adminCookie);
  const partial = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  stubStreamMode = 'plain';
  stubStream = false;
  const afterPartial = await status(adminCookie);
  const partialRow = afterPartial.chatLedger.recent.find((c) => c.id === partial.headers.get('x-glm-chat'));
  check('partial text then an INTERNAL_ERROR frame is counted failed, not ok',
    partial.status === 200 && afterPartial.chat.failed - prePartial.chat.failed === 1
      && afterPartial.chat.ok === prePartial.chat.ok,
    'ok ' + prePartial.chat.ok + ' -> ' + afterPartial.chat.ok + ' failed ' + prePartial.chat.failed + ' -> ' + afterPartial.chat.failed);
  check('partial text then an INTERNAL_ERROR frame keeps no assistant turn',
    partialRow && partialRow.status === 'upstream_error' && (partialRow.turns || 0) === 0,
    'status=' + (partialRow && partialRow.status) + ' turns=' + (partialRow && partialRow.turns));
  check('the INTERNAL_ERROR reason rides x-glm-upstream-error even after partial text',
    partial.headers.get('x-glm-upstream-error')
      === encodeURIComponent('Oops, something went wrong. Please refresh the page or try again later. [INTERNAL_ERROR]'),
    String(partial.headers.get('x-glm-upstream-error')));
  check('the partial-text error body is relayed verbatim',
    partial.raw.includes('Partial answer') && partial.raw.includes('INTERNAL_ERROR'),
    partial.raw.slice(0, 80));

  // A 200 whose error envelope is plain JSON (no `data:` line): the body's own
  // shape decides how it is read, not the caller's stream flag or a prefix.
  stubStream = true;
  stubStreamMode = 'error-json';
  const preJsonErr = await status(adminCookie);
  const jsonErr = await chat('z.ai/glm-5.3', aliceCookie, {});
  stubStreamMode = 'plain';
  stubStream = false;
  const afterJsonErr = await status(adminCookie);
  check('a non-SSE 200 error envelope is counted failed, not ok',
    jsonErr.status === 200 && afterJsonErr.chat.failed - preJsonErr.chat.failed === 1
      && afterJsonErr.chat.ok === preJsonErr.chat.ok,
    'ok ' + preJsonErr.chat.ok + ' -> ' + afterJsonErr.chat.ok + ' failed ' + preJsonErr.chat.failed + ' -> ' + afterJsonErr.chat.failed);
  check('a non-SSE 200 error envelope names its reason in x-glm-upstream-error',
    jsonErr.headers.get('x-glm-upstream-error')
      === encodeURIComponent('Oops, something went wrong. Please refresh the page or try again later. [INTERNAL_ERROR]'),
    String(jsonErr.headers.get('x-glm-upstream-error')));

  // A plain JSON answer (no done-phase, no data: lines) is complete on its
  // own: the done-phase gate reads the body, not the caller's stream flag.
  stubBody = { choices: [{ message: { role: 'assistant', content: 'pong' } }] };
  const preJsonOk = await status(adminCookie);
  const jsonOk = await chat('z.ai/glm-5.3', aliceCookie, {});
  stubBody = null;
  const afterJsonOk = await status(adminCookie);
  check('a non-SSE JSON answer with no done-phase is still counted ok',
    jsonOk.status === 200 && afterJsonOk.chat.ok - preJsonOk.chat.ok === 1
      && !jsonOk.headers.get('x-glm-upstream-error'),
    'ok ' + preJsonOk.chat.ok + ' -> ' + afterJsonOk.chat.ok);

  // A caller that did not ask to stream is owed one JSON chat.completion, even
  // though chat.z.ai answers only SSE. SillyTavern-style clients (TauriTavern)
  // read the 200 body with JSON.parse and report "status 200 non-JSON body ...
  // expected value at line 1 column 1" when handed text/event-stream frames.
  stubStream = true;
  stubStreamMode = 'plain';
  seen.length = 0;
  const folded = await chat('z.ai/glm-5.3', aliceCookie, {});
  const foldedSent = seen.slice();
  stubStream = false;
  check('a non-stream caller gets a JSON chat.completion folded from the SSE answer',
    folded.status === 200
      && /application\/json/.test(String(folded.headers.get('content-type') || ''))
      && folded.body && folded.body.object === 'chat.completion'
      && folded.body.choices && folded.body.choices[0].message.role === 'assistant'
      && folded.body.choices[0].message.content === 'streamed answer'
      && folded.body.choices[0].finish_reason === 'stop'
      && typeof folded.body.id === 'string' && folded.body.id.startsWith('chatcmpl-')
      && typeof folded.body.created === 'number',
    'HTTP ' + folded.status + ' ct=' + String(folded.headers.get('content-type'))
      + ' body=' + String(folded.raw).slice(0, 160));
  check('upstream is still asked to stream for a non-stream caller', 
    foldedSent[0] && foldedSent[0].body.stream === true,
    'stream=' + String(foldedSent[0] && foldedSent[0].body.stream));
  stubStream = true;
  const streamKept = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  stubStream = false;
  const keptChunks = streamKept.raw.split('\n\n')
    .map((l) => l.replace(/^data: /, '').trim())
    .filter((l) => l && l !== '[DONE]')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
  check('a caller that asked for stream:true gets an OpenAI chunk stream, not the upstream frames',
    streamKept.status === 200
      && /text\/event-stream/.test(String(streamKept.headers.get('content-type') || ''))
      && keptChunks.length > 0
      && keptChunks.every((c) => c.object === 'chat.completion.chunk')
      && keptChunks.map((c) => (c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '').join('') === 'streamed answer'
      && keptChunks.some((c) => c.choices[0] && c.choices[0].finish_reason === 'stop')
      && streamKept.raw.trim().endsWith('data: [DONE]')
      && !streamKept.raw.includes('"choices":[{"delta":{"content":"streamed "}}]')
      && streamKept.body === null,
    'ct=' + String(streamKept.headers.get('content-type')) + ' raw=' + streamKept.raw.slice(0, 60));

  // The live 2027-01-01 report (Tavo): z.ai streams its reasoning in
  // `phase: "thinking"` frames, then the answer in `phase: "answer"`. The hub
  // used to append both to one text, so an OpenAI client was handed the
  // model's train of thought as the reply. Thinking rides reasoning_content;
  // the answer alone is content; a streamed usage frame reaches the stream.
  stubStream = true;
  stubStreamMode = 'thinking';
  const thinkStream = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  const thinkFolded = await chat('z.ai/glm-5.3', aliceCookie, {});
  stubStreamMode = 'plain';
  stubStream = false;
  const thinkChunks = thinkStream.raw.split('\n\n')
    .map((l) => l.replace(/^data: /, '').trim())
    .filter((l) => l && l !== '[DONE]')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
  const joinDelta = (key) => thinkChunks
    .map((c) => (c.choices[0] && c.choices[0].delta && c.choices[0].delta[key]) || '').join('');
  const usageChunk = thinkChunks.find((c) => c.usage);
  check('thinking frames ride reasoning_content, never the answer content',
    joinDelta('content') === 'Hi there! How can I help?'
      && joinDelta('reasoning_content') === 'The user said hi.'
      && !joinDelta('content').includes('The user said')
      && thinkChunks.every((c) => c.object === 'chat.completion.chunk' && String(c.id).startsWith('chatcmpl-'))
      && thinkChunks.filter((c) => c.choices.length).pop()
      && thinkChunks.filter((c) => c.choices.length).pop().choices[0].finish_reason === 'stop',
    'content=' + JSON.stringify(joinDelta('content')) + ' reasoning=' + JSON.stringify(joinDelta('reasoning_content')));
  check('a streamed usage frame reaches the stream as one final empty-choices chunk',
    usageChunk && usageChunk.choices.length === 0 && usageChunk.usage.total_tokens === 16,
    JSON.stringify(usageChunk));
  check('a non-stream caller gets the answer without the reasoning, and the real usage',
    thinkFolded.body && thinkFolded.body.choices[0].message.content === 'Hi there! How can I help?'
      && !('reasoning_content' in thinkFolded.body.choices[0].message)
      && thinkFolded.body.usage && thinkFolded.body.usage.total_tokens === 16,
    thinkFolded.raw.slice(0, 200));
  stubBody = {
    choices: [{
      message: {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"paris"}' } }],
      },
    }],
  };
  const wholeKept = await chat('z.ai/glm-5.3', aliceCookie, {});
  stubBody = null;
  check('a whole JSON answer (tool_calls included) reaches a non-stream caller untouched',
    wholeKept.status === 200 && wholeKept.body && wholeKept.body.choices
      && wholeKept.body.choices[0].message.tool_calls
      && wholeKept.body.choices[0].message.tool_calls[0].function.name === 'get_weather'
      && !('object' in wholeKept.body),
    String(wholeKept.raw).slice(0, 160));
  // A streamed tool call (OpenAI delta frames) is folded and merged by index,
  // not dropped: the caller gets one chat.completion with the reassembled call.
  stubStream = true;
  stubStreamMode = 'tool';
  const toolStream = await chat('z.ai/glm-5.3', aliceCookie, {});
  stubStream = false;
  stubStreamMode = 'plain';
  check('a streamed tool call is folded into one chat.completion with finish_reason tool_calls',
    toolStream.status === 200 && toolStream.body && toolStream.body.choices
      && toolStream.body.choices[0].finish_reason === 'tool_calls'
      && Array.isArray(toolStream.body.choices[0].message.tool_calls)
      && toolStream.body.choices[0].message.tool_calls.length === 1
      && toolStream.body.choices[0].message.tool_calls[0].index === undefined
      && toolStream.body.choices[0].message.tool_calls[0].function.name === 'get_weather'
      && toolStream.body.choices[0].message.tool_calls[0].function.arguments === '{"city":"paris"}',
    String(toolStream.raw).slice(0, 220));

  // The page must read the same body the hub reads. chat.js is plain ES5 in an
  // IIFE; load it with a bare window and call the readers it exports.
  const pageWin = { GLM_HUB_URL: '' };
  vm.runInNewContext(readFileSync(join(ROOT, 'public', 'chat.js'), 'utf8'),
    { window: pageWin, document: { getElementById: () => null } });
  const page = pageWin.CHAT;
  check('the chat page reads an edit_content SSE reply the way the hub does',
    page.replyFrom('data: {"data":{"phase":"stream","delta_content":"Hello wrld"}}\n\n'
      + 'data: {"data":{"phase":"stream","edit_content":"world","edit_index":6}}\n\n'
      + 'data: {"data":{"phase":"done"}}\n\n') === 'Hello world');
  check('the chat page reads streamed OpenAI frames and a plain JSON choices body',
    page.replyFrom('data: {"choices":[{"delta":{"content":"streamed "}}]}\n\n'
      + 'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n'
      + 'data: [DONE]\n\n') === 'streamed answer'
      && page.replyFrom('{"choices":[{"message":{"role":"assistant","content":"pong"}}]}') === 'pong');
  check('the chat page shows the partial text and names the INTERNAL_ERROR frame from the same body',
    page.replyFrom(partial.raw) === 'Partial answer'
      && /Oops, something went wrong/.test(page.upstreamError(partial.raw))
      && /INTERNAL_ERROR/.test(page.upstreamError(partial.raw)),
    page.upstreamError(partial.raw));

  /* ── 5. an empty pool still forwards, and says so ── */
  /* The registration is a courtesy the site itself depends on, not a gate:
   * when /api/v1/chats/new refuses (non-200) or never answers, the completion
   * still goes out with the hub's own chat id, exactly as before. */
  const BASE8 = 'http://127.0.0.1:' + (PORT + 11);
  const hub8 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: {
      ...process.env,
      PORT: String(PORT + 11),
      HOST: '127.0.0.1',
      PUMP_MS: '50',
      TOKEN_TARGET: '4',
      TOKEN_LOWWATER: '4',
      GLM_MINT_MIN_INTERVAL_MS: '0',
      GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
      GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
      GLM_UPSTREAM_KEY: 'test-upstream-key',
      GLM_UPSTREAM_TIMEOUT: '4000',
      GLM_CHAT_COOLDOWN_MS: '0',
      GLM_CHAT_AUTH: 'open',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let hub8Out = '';
  hub8.stdout.on('data', (d) => { hub8Out += d.toString(); });
  hub8.stderr.on('data', (d) => { hub8Out += d.toString(); });
  try {
    let up8 = false;
    for (let i = 0; i < 50; i++) {
      try { await fetch(BASE8 + '/status/self'); up8 = true; break; } catch { await sleep(100); }
    }
    check('a hub for the chats/new fallback starts', up8, hub8Out.trim().split('\n').join(' | '));
    if (!up8) throw new Error('fallback hub never came up:\n' + hub8Out);
    for (const [label, status] of [
      ['a refused registration (HTTP 400)', 400],
      ['an unreachable registration (no answer)', 0],
    ]) {
      stubChatsNewStatus = status;
      stubChatsNewIds = 0;
      stubChatsNew.length = 0;
      seen.length = 0;
      const r = await fetch(BASE8 + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'hello there' }] }),
      });
      await r.text();
      const hdrChat = r.headers.get('x-glm-chat');
      const sentB = (seen[0] && seen[0].body) || {};
      check('the completion still goes out with the hub chat id after ' + label,
        r.status === 200 && stubChatsNew.length === 1 && seen.length === 1
          && /^chat-[0-9a-f-]{36}$/.test(String(hdrChat))
          && sentB.chat_id === hdrChat,
        'HTTP ' + r.status + ' regs=' + stubChatsNew.length + ' chat_id='
          + String(sentB.chat_id) + ' x-glm-chat=' + String(hdrChat));
    }
  } finally {
    stubChatsNewStatus = 200;
    hub8.kill('SIGTERM');
    await sleep(200);
    if (!hub8.killed) hub8.kill('SIGKILL');
  }

  // Take the partner offline first, or the refill loop refills faster than the
  // pool can be drained and "empty" is never reached.
  ws.close();
  for (const w of socks) w.close();
  let drainPool = 'spent';
  for (let i = 0; i < 20 && drainPool !== 'empty'; i++) {
    const r = await chat('z.ai/glm-5.3');
    drainPool = r.pool;
    if (drainPool === 'empty') break;
    await sleep(60);
  }
  check('an empty pool forwards rather than refusing, labelled',
    drainPool === 'empty', 'final pool label=' + drainPool);

  // An empty pool has nothing fresh to send: the retry is skipped, no
  // x-glm-model-fallback is claimed and the first error body is relayed.
  stubErrorHits = 0;
  stubStream = true;
  stubStreamMode = 'flaky';
  seen.length = 0;
  const preNoRetry = await status(adminCookie);
  const noRetry = await chat('z.ai/glm-5.3', aliceCookie, { stream: true });
  const noRetrySeen = seen.slice();
  stubStreamMode = 'plain';
  stubStream = false;
  const afterNoRetry = await status(adminCookie);
  check('an error frame on an empty pool is not retried: one upstream call, no fallback label, no pool label spent',
    noRetry.status === 200 && noRetrySeen.length === 1
      && !noRetry.headers.get('x-glm-model-fallback')
      && noRetry.pool === 'empty'
      && Boolean(noRetry.headers.get('x-glm-upstream-error'))
      && afterNoRetry.chat.failed === preNoRetry.chat.failed + 1
      && afterNoRetry.chat.poolSpent === preNoRetry.chat.poolSpent,
    'seen=' + noRetrySeen.length + ' pool=' + String(noRetry.pool)
      + ' fallback=' + String(noRetry.headers.get('x-glm-model-fallback'))
      + ' err=' + String(noRetry.headers.get('x-glm-upstream-error')));

  /* ── 6. the shared upstream-key pool ──────────────────────────────────────
   * A second hub with no GLM_UPSTREAM_KEY: with the env credential set it would
   * win every call and the pool would never be spent. Same stub, same ports
   * discipline. The token is synthetic — a real JWT shape with an id and a
   * future exp — so the gate's offline claim checks run for real. */
  const PORT2 = PORT + 2;
  const BASE2 = 'http://127.0.0.1:' + PORT2;
  let hub2Out = '';
  const hub2 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: {
      ...process.env,
      PORT: String(PORT2),
      HOST: '127.0.0.1',
      GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
      GLM_PEOPLE: 'alice=partner:alice-key',
      GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
      GLM_UPSTREAM_KEY: '',            // the pool is the only credential here
      GLM_UPSTREAM_TIMEOUT: '4000',
      GLM_CHAT_COOLDOWN_MS: '0',
      GLM_CHAT_AUTH: 'open',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub2.stdout.on('data', (d) => { hub2Out += d.toString(); });
  hub2.stderr.on('data', (d) => { hub2Out += d.toString(); });

  const signIn2 = async (role, key, name) => {
    const payload = { role, key };
    if (name) payload.name = name;
    const r = await fetch(BASE2 + '/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return (r.headers.get('set-cookie') || '').split(';')[0];
  };
  const chat2 = async (model, cookie) => {
    const r = await fetch(BASE2 + '/v1/chat/completions', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, cookie ? { cookie } : {}),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello there' }] }),
    });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: r.status, body: parsed, headers: r.headers };
  };
  const listKeys2 = async (cookie) => (await fetch(BASE2 + '/upstream/keys', { headers: { cookie } })).json();
  const self2 = async (cookie) => (await fetch(BASE2 + '/status/self', { headers: { cookie } })).json();
  const revoke2 = async (cookie, id) => {
    const r = await fetch(BASE2 + '/upstream/keys/revoke', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, cookie ? { cookie } : {}),
      body: JSON.stringify({ id }),
    });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: r.status, body: parsed };
  };

  try {
    let up2 = false;
    for (let i = 0; i < 50; i++) {
      try { await fetch(BASE2 + '/status/self'); up2 = true; break; } catch { await sleep(100); }
    }
    check('a second hub starts with no env upstream key', up2);
    if (!up2) throw new Error('hub2 never came up:\n' + hub2Out);

    const partner2 = await signIn2('partner', 'test-partner-key');
    const admin2 = await signIn2('admin', 'test-admin-key');
    const alice2 = await signIn2('partner', 'alice-key', 'alice');

    const b64url = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
    const jwtFor = (claims) => b64url({ alg: 'HS256', typ: 'JWT' }) + '.' + b64url(claims) + '.c2lnbmF0dXJl';
    const token = jwtFor({ id: 'acct-7f3a', sub: 'visitor-2', exp: Math.floor(Date.now() / 1000) + 3600 });

    const contribute = async (cookie, source, key) => {
      const r = await fetch(BASE2 + '/upstream/keys', {
        method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json' }, cookie ? { cookie } : {}),
        body: JSON.stringify({ source, key }),
      });
      const text = await r.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
      return { status: r.status, body: parsed, text };
    };

    const anonAdd = await contribute(null, 'z.ai', token);
    check('contributing an upstream key needs a session (401 without one)',
      anonAdd.status === 401, 'HTTP ' + anonAdd.status);

    const expiredToken = jwtFor({ id: 'acct-old', exp: Math.floor(Date.now() / 1000) - 60 });
    const expiredRes = await contribute(partner2, 'z.ai', expiredToken);
    check('an expired JWT is refused 400 and the reason says expired',
      expiredRes.status === 400 && /expired/.test(String(expiredRes.body && expiredRes.body.error)),
      'HTTP ' + expiredRes.status + ' ' + String(expiredRes.body && expiredRes.body.error));

    const malformed = await contribute(partner2, 'z.ai', 'eyJhbGciOiJIUzI1NiJ9.bm90LWpzb24.c2ln');
    check('a three-segment token whose payload is not JSON is refused 400',
      malformed.status === 400, 'HTTP ' + malformed.status + ' ' + String(malformed.body && malformed.body.error));

    const spaced = await contribute(partner2, 'z.ai', 'glm-' + 'a'.repeat(10) + ' ' + 'b'.repeat(10));
    check('a token containing whitespace is refused 400',
      spaced.status === 400, 'HTTP ' + spaced.status + ' ' + String(spaced.body && spaced.body.error));

    stubStatus = 200; seen.length = 0;
    const added = await contribute(partner2, 'z.ai', token);
    const keyId = String((added.body && added.body.id) || '');
    check('a valid JWT is accepted and given an 8-char id',
      added.status === 200 && added.body.ok === true && /^[0-9a-f]{8}$/.test(keyId)
        && added.body.jwt === true && added.body.source === 'z.ai',
      'HTTP ' + added.status + ' id=' + keyId + ' health=' + (added.body && added.body.health));
    check('the gate probed the configured upstream once and recorded it as ok',
      added.body && added.body.health === 'ok'
        && (added.body.checks || []).some((c) => c.startsWith('probe:')),
      'health=' + (added.body && added.body.health) + ' checks=' + JSON.stringify(added.body && added.body.checks));

    // The probe is the one stub request that contribution made. It has to carry
    // what the real call carries: an upstream that verifies the signature would
    // otherwise refuse a good token and the gate would blame the credential.
    // (The HMAC itself cannot be recomputed here: signZai mixes in a random
    // requestId, so the check is the shape, the key it was made with, the
    // exact prompt it covers and the timestamp query that pairs with it.)
    const probeReq = seen[0] || { headers: {}, body: {} };
    check('the gate probe carries a real x-signature like the forward does',
      seen.length === 1 && /^[0-9a-f]{64}$/.test(String(probeReq.headers['x-signature'] || '')),
      'attempts=' + seen.length + ' x-signature=' + String(probeReq.headers['x-signature']).slice(0, 16) + '…');
    check('the gate probe pairs its signature with the signature_timestamp query, like the forward',
      /^\/api\/v2\/chat\/completions\?/.test(String(probeReq.path || ''))
        && /[?&]signature_timestamp=\d{13}(&|$)/.test(String(probeReq.path || '')),
      String(probeReq.path).slice(0, 80));
    check('the probe signs its own prompt with the probed key, tagged like the forward',
      probeReq.headers.authorization === 'Bearer ' + token
        && probeReq.body.signature_prompt === 'ping'
        && (probeReq.body.messages || []).map((m) => m.content).join('') === 'ping'
        && /^[0-9a-f]{8}$/.test(String(probeReq.headers['x-glm-caller'] || '')),
      'prompt=' + JSON.stringify(probeReq.body.signature_prompt)
        + ' caller=' + String(probeReq.headers['x-glm-caller']));

    const listedRes = await fetch(BASE2 + '/upstream/keys', { headers: { cookie: partner2 } });
    const listedText = await listedRes.text();
    let listedBody = null; try { listedBody = JSON.parse(listedText); } catch { /* keep text */ }
    check('GET /upstream/keys lists the 8-char id',
      listedRes.status === 200 && ((listedBody && listedBody.keys) || []).some((k) => k.id === keyId),
      'HTTP ' + listedRes.status + ' ids=' + JSON.stringify(((listedBody && listedBody.keys) || []).map((k) => k.id)));
    check('the listing never contains the token',
      !listedText.includes(token), 'body length=' + listedText.length);

    const dupe = await contribute(alice2, 'z.ai', token);
    check('a duplicate contribution is 409 with the same id',
      dupe.status === 409 && dupe.body && dupe.body.id === keyId,
      'HTTP ' + dupe.status + ' id=' + String(dupe.body && dupe.body.id));

    const aliceList = await listKeys2(alice2);
    const adminList = await listKeys2(admin2);
    check('a contributor sees only their own rows; an admin sees every row',
      aliceList.keys.length === 0 && adminList.keys.length === 1,
      'alice=' + aliceList.keys.length + ' admin=' + adminList.keys.length);

    stubStatus = 200; stubDelayMs = 0; seen.length = 0;
    const pooled = await chat2('z.ai/glm-5.3');
    check('with no env key the contributed token reaches the stub',
      seen.length === 1 && seen[0].headers.authorization === 'Bearer ' + token,
      'attempts=' + seen.length + ' auth=' + String(seen[0] && seen[0].headers.authorization).slice(0, 16) + '…');
    check('the response says the pool credential answered',
      pooled.status === 200 && pooled.headers.get('x-glm-key') === 'pool',
      'HTTP ' + pooled.status + ' x-glm-key=' + String(pooled.headers.get('x-glm-key')));

    // A WAF page (HTML, status 403) is not the model refusing the key: the key
    // must stay healthy, or a blocked address would burn every good token.
    stubStatus = 403; stubStreamMode = 'html';
    const wafCall = await chat2('z.ai/glm-5.3');
    stubStreamMode = 'plain'; stubStatus = 200;
    const wafRow = (await listKeys2(admin2)).keys.find((k) => k.id === keyId);
    check('an HTML WAF page is passed through without marking the pool key dead',
      wafCall.status === 403 && wafRow && wafRow.health === 'ok',
      'HTTP ' + wafCall.status + ' health=' + (wafRow && wafRow.health));

    stubStatus = 401; seen.length = 0;
    const deadCall = await chat2('z.ai/glm-5.3');
    const deadRow = (await listKeys2(admin2)).keys.find((k) => k.id === keyId);
    check('an upstream 401 on the pool key is passed through, and the key is marked dead',
      deadCall.status === 401 && deadRow && deadRow.health === 'dead',
      'HTTP ' + deadCall.status + ' health=' + (deadRow && deadRow.health));

    stubStatus = 200; seen.length = 0;
    const afterDead = await chat2('z.ai/glm-5.3');
    check('the next call does not send a dead pool key to the upstream',
      seen.length === 1 && !seen[0].headers.authorization && afterDead.headers.get('x-glm-key') === 'none',
      'attempts=' + seen.length + ' auth=' + String(seen[0] && seen[0].headers.authorization)
        + ' x-glm-key=' + String(afterDead.headers.get('x-glm-key')));

    const selfBefore = await self2(partner2);
    const aliceSelf = await self2(alice2);
    check("another person's /status/self.myKeys is empty while the contributor's holds the row",
      selfBefore.myKeys.some((k) => k.id === keyId) && aliceSelf.myKeys.length === 0,
      'mine=' + selfBefore.myKeys.length + ' alice=' + aliceSelf.myKeys.length);

    // The operator view: counts that match the rows it lists, rows that carry
    // metadata and never the token. The key is dead by now, so the counts have
    // to say so instead of claiming a healthy pool.
    const statsRes = await fetch(BASE2 + '/status', { headers: { cookie: admin2 } });
    const statsText = await statsRes.text();
    let statsBody = null; try { statsBody = JSON.parse(statsText); } catch { /* keep text */ }
    const us = (statsBody && statsBody.upstreamKeys) || {};
    const usRows = us.rows || [];
    check('/status.upstreamKeys counts match the rows it lists',
      statsRes.status === 200 && us.total === 1
        && us.bySource && us.bySource['z.ai'] === 1 && us.bySource.cn === 0
        && us.healthy === 0 && us.dead === 1 && us.unverified === 0
        && us.healthy + us.dead + us.unverified + us.refused === usRows.length
        && usRows.length === 1 && usRows[0].id === keyId && usRows[0].source === 'z.ai'
        && usRows[0].health === 'dead',
      JSON.stringify({
        total: us.total, bySource: us.bySource, healthy: us.healthy, dead: us.dead,
        unverified: us.unverified, refused: us.refused, rows: usRows.length,
      }));
    check('/status never carries the contributed token',
      !statsText.includes(token), 'body length=' + statsText.length);

    const ghostRevoke = await revoke2(partner2, 'deadbeef');
    check('revoking an unknown id is 404',
      ghostRevoke.status === 404, 'HTTP ' + ghostRevoke.status);

    const user2 = await signIn2('user');
    const strangerRevoke = await revoke2(user2, keyId);
    check("revoking somebody else's key from a non-admin session is 403",
      strangerRevoke.status === 403,
      'HTTP ' + strangerRevoke.status + ' ' + String(strangerRevoke.body && strangerRevoke.body.error));

    const revoked = await revoke2(partner2, keyId);
    const afterRevoke = await listKeys2(partner2);
    const selfAfter = await self2(partner2);
    check('revoking removes the key from GET /upstream/keys',
      revoked.status === 200 && afterRevoke.keys.every((k) => k.id !== keyId),
      'HTTP ' + revoked.status + ' left=' + afterRevoke.keys.length);
    check('revoking removes the key from /status/self.myKeys',
      selfBefore.myKeys.some((k) => k.id === keyId) && selfAfter.myKeys.length === 0,
      'before=' + selfBefore.myKeys.length + ' after=' + selfAfter.myKeys.length);

    // The contribute-time probe answers a 5xx — "says nothing about the token"
    // — so the row must land `unverified`, never implied good. The pool still
    // spends it (unverified is the fallback, not a refusal).
    stubStatus = 500;
    const shaky = await contribute(partner2, 'z.ai', token + 'b');
    const shakyId = String((shaky.body && shaky.body.id) || '');
    check('a probe that answers 5xx stores the token as unverified, not ok',
      shaky.status === 200 && shaky.body && shaky.body.health === 'unverified',
      'HTTP ' + shaky.status + ' health=' + String(shaky.body && shaky.body.health)
        + ' checks=' + JSON.stringify((shaky.body && shaky.body.checks) || []).slice(0, 160));

    // Nothing re-probes the row later, so the one real path to `ok` is a chat
    // call answering 2xx through it. This is the promotion, pinned here. The
    // header still reads pool-unverified: that is the label of what was spent.
    stubStatus = 200; seen.length = 0;
    const healed = await chat2('z.ai/glm-5.3');
    const healedRow = (await listKeys2(admin2)).keys.find((k) => k.id === shakyId);
    check('a real call through an unverified token promotes it to ok',
      healed.status === 200 && healed.headers.get('x-glm-key') === 'pool-unverified'
        && healedRow && healedRow.health === 'ok',
      'HTTP ' + healed.status + ' x-glm-key=' + String(healed.headers.get('x-glm-key'))
        + ' health=' + (healedRow && healedRow.health));

    // A 200 carrying the SSE error envelope answered nothing: it is neither a
    // healthy probe nor proof that an unverified token works.
    stubStatus = 500;
    const envProbe = await contribute(partner2, 'z.ai', token + 'c');
    const envProbeId = String((envProbe.body && envProbe.body.id) || '');
    // Drop the healthy row first, or it answers the call instead of the
    // unverified one this step is about.
    await revoke2(partner2, shakyId);
    stubStatus = 200; stubStream = true; stubStreamMode = 'error';
    const envCall = await chat2('z.ai/glm-5.3');
    stubStreamMode = 'plain'; stubStream = false;
    const envRow = (await listKeys2(admin2)).keys.find((k) => k.id === envProbeId);
    check('a 200 error envelope on a pool key does not promote it to ok',
      envCall.status === 200 && envCall.headers.get('x-glm-key') === 'pool-unverified'
        && envRow && envRow.health === 'unverified',
      'x-glm-key=' + String(envCall.headers.get('x-glm-key')) + ' health=' + (envRow && envRow.health));
    check('a 200 error envelope on the contributed key names the reason',
      envCall.headers.get('x-glm-upstream-error')
        === encodeURIComponent('Model not available for current user level [403]'),
      String(envCall.headers.get('x-glm-upstream-error')));
    stubStatus = 200; stubStream = true; stubStreamMode = 'error';
    const envAdded = await contribute(alice2, 'z.ai', token + 'd');
    stubStreamMode = 'plain'; stubStream = false;
    check('the contribute-time probe calls a 200 error envelope unverified, not ok',
      envAdded.status === 200 && envAdded.body && envAdded.body.health === 'unverified'
        && (envAdded.body.checks || []).some((c) => /HTTP 200 with an upstream error/.test(c)
          && c.includes('Model not available for current user level [403]')),
      'HTTP ' + envAdded.status + ' health=' + String(envAdded.body && envAdded.body.health)
        + ' checks=' + JSON.stringify((envAdded.body && envAdded.body.checks) || []).slice(0, 200));
  } finally {
    hub2.kill('SIGTERM');
    await sleep(150);
  }

  /* ── 6b. the account pool: email+password, re-login on refusal ────────────
   * DECISION-09's account kind. A third hub whose z.ai account is declared with
   * email+password and a login URL pointed at a login stub. Both stubs model
   * the one thing that matters: which token the upstream currently accepts.
   * The login stub hands out a token and registers it as valid; the upstream
   * stub accepts only registered tokens. That makes "the session died" an
   * observable event (forget the registered token) instead of a global 401
   * that no retry could ever pass. What must hold: nothing logs in at startup,
   * the first call fetches a token on first need, a refusal on the account kind
   * re-logs in inline and the SAME call succeeds with the fresh token, a
   * refused re-login cools down instead of hammering, the account heals after
   * the cooldown, and no status view ever carries the password or a token. */
  const LOGIN_PORT = PORT + 9;
  const PORT7 = PORT + 10;
  const BASE7 = 'http://127.0.0.1:' + PORT7;
  let loginStatus = 200;
  let loginReply = null;            // a custom refusal body { status, type, text } for the login stub
  let refreshStatus = 200;
  let refreshValid = true;          // false: the refresh endpoint refuses even a token it issued
  let refreshCookieOk = '';         // the __Secure-owui_refresh value the refresh stub accepts
  let loginCounter = 0;
  let refreshCounter = 0;
  const accountTokens = new Set();
  const logins = [];
  const refreshes = [];
  const loginStub = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d.toString(); });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* keep raw */ }
      if (req.url === '/auth/refresh') {
        // The declared refresh exchange: POST {} with the held token as a
        // bearer and X-WebUI-CSRF: 1, or with the __Secure-owui_refresh cookie
        // alone (what chat.z.ai's live refresh takes, proven 2026-12-26); a
        // 2xx answers the NEW token under data.
        const entry = { url: req.url, headers: req.headers, body, status: 0, tok: null };
        refreshes.push(entry);
        const held = String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
        const cookieHdr = String(req.headers.cookie || '');
        const cookieHit = refreshCookieOk && cookieHdr.includes('__Secure-owui_refresh=' + refreshCookieOk);
        const csrfOk = req.headers['x-webui-csrf'] === '1' && Boolean(req.headers.origin);
        entry.status = refreshStatus;
        if (refreshStatus === 200 && refreshValid && csrfOk && (accountTokens.has(held) || cookieHit)) {
          refreshCounter++;
          const tok = 'acct-refresh-' + refreshCounter + '-' + '0'.repeat(20);
          entry.tok = tok;
          accountTokens.add(tok);
          stubTokenGate.add(tok);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, data: { token: tok } }));
        } else {
          res.writeHead(refreshStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: { code: 'SESSION_MISSING', retryable: false } }));
        }
        return;
      }
      logins.push({ url: req.url, headers: req.headers, body, tok: null });
      if (loginStatus === 200) {
        loginCounter++;
        const tok = 'acct-token-' + loginCounter + '-' + '0'.repeat(20);
        logins[logins.length - 1].tok = tok;
        accountTokens.add(tok);
        stubTokenGate.add(tok);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: tok }));
      } else if (loginReply) {
        res.writeHead(loginReply.status, { 'content-type': loginReply.type });
        res.end(loginReply.text);
      } else {
        res.writeHead(loginStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad credentials' }));
      }
    });
  });
  await new Promise((r) => loginStub.listen(LOGIN_PORT, '127.0.0.1', r));

  let hub7Out = '';
  const hub7 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: {
      ...process.env,
      PORT: String(PORT7),
      HOST: '127.0.0.1',
      GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
      GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
      GLM_UPSTREAM_KEY: '',            // the account is the only credential here
      GLM_ZAI_ACCOUNT_EMAIL: 'acct@example.com',
      GLM_ZAI_ACCOUNT_PASSWORD: 'pw-never-listed',
      GLM_ZAI_LOGIN_URL: 'http://127.0.0.1:' + LOGIN_PORT + '/auth/login',
      GLM_ZAI_REFRESH_URL: 'http://127.0.0.1:' + LOGIN_PORT + '/auth/refresh',
      GLM_ZAI_TOKEN_FIELD: 'token',
      GLM_ACCOUNT_RELOGIN_COOLDOWN_MS: '2000',
      GLM_UPSTREAM_TIMEOUT: '4000',
      GLM_CHAT_COOLDOWN_MS: '0',
      GLM_CHAT_AUTH: 'open',
      // A small, fast-refilling captcha pool on this hub: the declared login
      // takes its captcha_verify_param from it, so the pool has to hold entries.
      PUMP_MS: '50',
      TOKEN_TARGET: '4',
      TOKEN_LOWWATER: '4',
      GLM_MINT_MIN_INTERVAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub7.stdout.on('data', (d) => { hub7Out += d.toString(); });
  hub7.stderr.on('data', (d) => { hub7Out += d.toString(); });

  const chat7 = async () => {
    const r = await fetch(BASE7 + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'hello there' }] }),
    });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: r.status, body: parsed, headers: r.headers };
  };
  const status7 = async (cookie) => {
    const r = await fetch(BASE7 + '/status', { headers: { cookie } });
    const text = await r.text();
    let body = null; try { body = JSON.parse(text); } catch { /* keep text */ }
    return { status: r.status, body, text };
  };
  // Sessions are signed with a per-process ephemeral key, so a cookie from
  // another hub is worthless here: this hub needs its own sign-in.
  const signIn7 = async (role, key) => {
    const r = await fetch(BASE7 + '/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role, key }),
    });
    return (r.headers.get('set-cookie') || '').split(';')[0];
  };
  const accountRow = (body) => (((body || {}).upstreamAccounts || {}).rows || [])
    .find((a) => a.source === 'z.ai');

  try {
    let up7 = false;
    for (let i = 0; i < 50; i++) {
      try { await fetch(BASE7 + '/status/self'); up7 = true; break; } catch { await sleep(100); }
    }
    check('the account-pool hub starts', up7, hub7Out.slice(-400));
    if (!up7) throw new Error('hub7 never came up');

    stubTokenGate = new Set();
    const admin7 = await signIn7('admin', 'test-admin-key');
    const minter7Cookie = await signIn7('partner', 'test-partner-key');
    const ws7 = new WebSocket('ws://127.0.0.1:' + PORT7 + '/minter/ws', { headers: { cookie: minter7Cookie } });
    socks.push(ws7);
    await new Promise((res, rej) => {
      ws7.onopen = res;
      ws7.onerror = () => rej(new Error('hub7 minter socket failed'));
      setTimeout(() => rej(new Error('hub7 minter socket never opened')), 5000);
    });
    let minted7 = 0;
    ws7.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'ping') { ws7.send(JSON.stringify({ type: 'pong' })); return; }
      if (m.type === 'job') {
        minted7++;
        ws7.send(JSON.stringify({ type: 'captcha', id: m.id, param: 'acct-param-' + minted7 + '-' + 'p'.repeat(40) }));
      }
    };
    ws7.send(JSON.stringify({ type: 'hello', ip: '203.0.113.10', proto: 2 }));
    const waitPool7 = async (min, ms) => {
      const until = Date.now() + (ms || 3000);
      while (Date.now() < until) {
        const s = await status7(admin7);
        if (s.body && s.body.pool && s.body.pool.available >= min) return s.body.pool.available;
        await sleep(50);
      }
      const s = await status7(admin7);
      return s.body && s.body.pool ? s.body.pool.available : -1;
    };
    check('hub7 holds minted captcha entries for its declared login to spend',
      (await waitPool7(3, 5000)) >= 3, 'available=' + (await waitPool7(0, 1)) + ' minted=' + minted7);

    // Nothing has refused anything yet, so no login may have been attempted:
    // a login at startup sends credentials somewhere the operator did not asks
    // traffic to go yet.
    await sleep(300);
    check('no login is attempted at startup — a token is fetched on first need',
      logins.length === 0, 'logins=' + logins.length);

    const listed = await status7(admin7);
    const row7 = accountRow(listed.body);
    check('/status.upstreamAccounts lists the declared account and its state',
      listed.status === 200 && Boolean(row7) && row7.configured === true && row7.hasToken === false
        && row7.health === 'unverified' && String(row7.loginUrl).endsWith('/auth/login'),
      'HTTP ' + listed.status + ' row=' + JSON.stringify(row7) + ' keys='
        + JSON.stringify(Object.keys(listed.body || {}).filter((k) => /upstream/i.test(k))));
    check('the account listing never carries the password or a token',
      !listed.text.includes('pw-never-listed') && !listed.text.includes('acct-token'),
      'checked the full /status body');

    // First need: no token held, so the call logs in, then forwards.
    seen.length = 0;
    const first = await chat7();
    check('the first call fetches a token through the declared login and forwards',
      first.status === 200 && logins.length === 1 && refreshes.length === 0
        && logins[0].url === '/auth/login?session_mode=token_v2'
        && logins[0].headers['x-webui-csrf'] === '1'
        && logins[0].headers.origin === 'http://127.0.0.1:' + LOGIN_PORT
        && logins[0].headers['x-region'] === 'overseas'
        && logins[0].headers['accept-language'] === 'en-US'
        && /^Mozilla\/5\.0 /.test(String(logins[0].headers['user-agent'] || ''))
        && logins[0].body.email === 'acct@example.com'
        && logins[0].body.password === 'pw-never-listed'
        && seen.length === 1 && seen[0].headers.authorization === 'Bearer acct-token-1-' + '0'.repeat(20),
      'HTTP ' + first.status + ' logins=' + logins.length
        + ' auth=' + String(seen[0] && seen[0].headers.authorization).slice(0, 24) + '…');
    check('the response names the account credential as the one that answered',
      first.headers.get('x-glm-key') === 'account',
      'x-glm-key=' + String(first.headers.get('x-glm-key')));

    // The session dies upstream. The next call is refused on the account kind;
    // the held token goes to the declared refresh URL first (no password
    // re-sent), the refresh answers a fresh token, and the retry succeeds —
    // one request, zero logins, one refresh, a real answer at the end.
    stubTokenGate.clear();
    seen.length = 0;
    const relogged = await chat7();
    check('a refusal on the account kind refreshes the held token inline and the same call succeeds',
      relogged.status === 200 && refreshes.length === 1 && logins.length === 1 && seen.length === 2,
      'HTTP ' + relogged.status + ' refreshes=' + refreshes.length + ' logins=' + logins.length
        + ' attempts=' + seen.length);
    const refHit = refreshes[0] || { headers: {}, body: null };
    check('the refresh sent the refused token as a bearer, the csrf header and an empty object body',
      refHit.headers.authorization === 'Bearer acct-token-1-' + '0'.repeat(20)
        && refHit.headers['x-webui-csrf'] === '1'
        && refHit.headers.origin === 'http://127.0.0.1:' + LOGIN_PORT
        && refHit.body && Object.keys(refHit.body).length === 0,
      'auth=' + String(refHit.headers.authorization).slice(0, 24) + '… csrf='
        + refHit.headers['x-webui-csrf'] + ' body=' + JSON.stringify(refHit.body));
    check('the retry carried the refreshed token, not the refused one',
      seen[0].headers.authorization === 'Bearer acct-token-1-' + '0'.repeat(20)
        && seen[1].headers.authorization === 'Bearer acct-refresh-1-' + '0'.repeat(20),
      'auths=' + JSON.stringify(seen.map((s) => String(s.headers.authorization).slice(0, 24))));
    check('the re-login happened inline, not as a second call by the caller',
      relogged.status === 200 && relogged.headers.get('x-glm-key') === 'account',
      'x-glm-key=' + String(relogged.headers.get('x-glm-key')));

    const afterRow = accountRow((await status7(admin7)).body);
    check('the account row counts the relogin and the refresh and says what the relogin followed',
      afterRow && afterRow.relogins === 1 && afterRow.refreshes === 1
        && afterRow.hasToken === true && afterRow.health === 'ok'
        && /HTTP 401/.test(String(afterRow.note)),
      JSON.stringify(afterRow));

    // A dead token whose refresh is refused: the hub falls back to the
    // declared login in the same call, which carries a captcha_verify_param
    // taken from the minted pool — what chat.z.ai's signin requires. One call:
    // refresh (fail), login (new token), retry (200).
    stubTokenGate.clear();
    refreshValid = false;
    seen.length = 0;
    const consumedBeforeFallback = ((await status7(admin7)).body.pool || {}).consumed;
    const fellBack = await chat7();
    const consumedAfterFallback = ((await status7(admin7)).body.pool || {}).consumed;
    const backLogin = logins[logins.length - 1] || { body: {} };
    check('a refused refresh falls back to the declared login in the same call',
      fellBack.status === 200 && refreshes.length === 2 && logins.length === 2 && seen.length === 2,
      'HTTP ' + fellBack.status + ' refreshes=' + refreshes.length + ' logins=' + logins.length
        + ' attempts=' + seen.length);
    check('the login reused the call\'s own captcha entry instead of burning a second one',
      typeof backLogin.body.captcha_verify_param === 'string'
        && backLogin.body.captcha_verify_param.length > 0
        && consumedAfterFallback - consumedBeforeFallback === 1,
      'param=' + String(backLogin.body.captcha_verify_param).slice(0, 60)
        + ' consumed ' + consumedBeforeFallback + ' -> ' + consumedAfterFallback);
    check('the login carried the credentials next to the captcha param',
      backLogin.body.email === 'acct@example.com'
        && backLogin.body.password === 'pw-never-listed',
      'email=' + backLogin.body.email);
    check('the retry after the fallback login carried the fresh login token',
      seen[1] && seen[1].headers.authorization === 'Bearer acct-token-2-' + '0'.repeat(20),
      'auth=' + String(seen[1] && seen[1].headers.authorization).slice(0, 24));
    const backRow = accountRow((await status7(admin7)).body);
    check('the fallback login is counted and says it used a captcha param',
      backRow && backRow.relogins === 2 && backRow.refreshes === 1
        && /minted captcha param/.test(String(backRow.note)),
      JSON.stringify(backRow));
    refreshValid = true;
    refreshStatus = 200;

    // A login that also fails: the call answers the upstream status honestly,
    // and the cooldown stops the next call from hammering the login endpoint.
    // The refresh endpoint refuses too from here on: a session the upstream
    // killed is not one the refresh endpoint revives.
    stubTokenGate.clear();
    loginStatus = 401;
    refreshStatus = 401;
    refreshValid = false;
    seen.length = 0;
    const failed = await chat7();
    check('a refusal whose re-login also fails answers the upstream status, not a fake',
      failed.status === 401, 'HTTP ' + failed.status + ' body=' + JSON.stringify(failed.body));
    check('that failed login is counted once', logins.length === 3, 'logins=' + logins.length);
    const failed2 = await chat7();
    check('a second call inside the cooldown does not re-attempt the login',
      failed2.status === 401 && logins.length === 3,
      'logins=' + logins.length + ' HTTP ' + failed2.status);
    const coolRow = accountRow((await status7(admin7)).body);
    check('the cooldown is visible on the account row instead of silence',
      coolRow && coolRow.coolingUntil > Date.now() && coolRow.health !== 'ok',
      JSON.stringify(coolRow));
    const afterFailText = (await status7(admin7)).text;
    check('no status view carries the password after any of it',
      !afterFailText.includes('pw-never-listed') && !afterFailText.includes('acct-token')
        && !afterFailText.includes('acct-refresh'),
      'checked the full /status body');

    // Cooldown lifts and the login works again: the account heals by itself.
    loginStatus = 200;
    refreshStatus = 200;
    await sleep(2100);
    seen.length = 0;
    const healed = await chat7();
    check('after the cooldown the login is retried and the account heals',
      healed.status === 200 && logins.length === 4
        && seen.some((s) => String(s.headers.authorization) === 'Bearer acct-token-3-' + '0'.repeat(20)),
      'HTTP ' + healed.status + ' logins=' + logins.length
        + ' auths=' + JSON.stringify(seen.map((s) => String(s.headers.authorization).slice(0, 22))));

    /* ── 6b-ii. the refresh cookie: revive with no password and no captcha ──
     * chat.z.ai's web session keeps a 43-char `__Secure-owui_refresh` cookie
     * (HttpOnly, ~30 days); a live probe on 2026-12-26 showed `POST {}` to the
     * declared refresh URL with it — content-type, X-WebUI-CSRF, Origin and the
     * cookie — answers a fresh bearer, needs no bearer of its own, and does not
     * rotate the cookie. So a hub configured with the cookie but no password
     * still revives: the refresh runs on first need and on refusal, and the
     * password login is never attempted (it would need a popup solve per
     * message). What must hold: the cookie rides on the refresh, nothing needs
     * a login, `/status` says a cookie is held without echoing it, and the
     * cookie never reaches a chat call's headers. */
    refreshCookieOk = 'refresh-cookie-' + 'c'.repeat(29);
    refreshValid = true;
    refreshStatus = 200;
    refreshCounter = 0;
    const refreshesBeforeCookie = refreshes.length;
    const loginsBeforeCookie = logins.length;
    const seenCookie = [];
    const PORT8 = PORT7 + 2;
    const hub8 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
      env: {
        ...process.env,
        PORT: String(PORT8),
        HOST: '127.0.0.1',
        GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
        GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
        GLM_UPSTREAM_KEY: '',
        GLM_ZAI_ACCOUNT_EMAIL: '',
        GLM_ZAI_ACCOUNT_PASSWORD: '',
        GLM_ZAI_REFRESH_COOKIE: refreshCookieOk,
        GLM_ZAI_LOGIN_URL: 'http://127.0.0.1:' + LOGIN_PORT + '/auth/login',
        GLM_ZAI_REFRESH_URL: 'http://127.0.0.1:' + LOGIN_PORT + '/auth/refresh',
        GLM_ZAI_TOKEN_FIELD: 'token',
        GLM_ACCOUNT_RELOGIN_COOLDOWN_MS: '2000',
        GLM_UPSTREAM_TIMEOUT: '4000',
        GLM_CHAT_COOLDOWN_MS: '0',
        GLM_CHAT_AUTH: 'open',
        PUMP_MS: '50',
        TOKEN_TARGET: '2',
        TOKEN_LOWWATER: '2',
        GLM_MINT_MIN_INTERVAL_MS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let hub8Out = '';
    hub8.stdout.on('data', (d) => { hub8Out += d.toString(); });
    hub8.stderr.on('data', (d) => { hub8Out += d.toString(); });
    try {
      let up8 = false;
      for (let i = 0; i < 50; i++) {
        try { await fetch('http://127.0.0.1:' + PORT8 + '/status/self'); up8 = true; break; } catch { await sleep(100); }
      }
      check('a hub given only a refresh cookie starts', up8, hub8Out.slice(-300));
      if (up8) {
        stubTokenGate = new Set();
        const s8 = await fetch('http://127.0.0.1:' + PORT8 + '/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'admin', key: 'test-admin-key' }),
        });
        const admin8 = (s8.headers.get('set-cookie') || '').split(';')[0];
        const r8 = await fetch('http://127.0.0.1:' + PORT8 + '/status', { headers: { cookie: admin8 } });
        const text8 = await r8.text();
        const body8 = JSON.parse(text8);
        const row8 = (body8.upstreamAccounts.rows || []).find((a) => a.source === 'z.ai') || {};
        check('a refresh-cookie account is configured, says a cookie is held, and lists no secret',
          row8.configured === true && row8.hasRefreshCookie === true && row8.hasToken === false
            && !text8.includes(refreshCookieOk),
          JSON.stringify(row8));
        const call8 = await fetch('http://127.0.0.1:' + PORT8 + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'hello cookie' }] }),
        });
        await call8.text();
        const cookieRefresh = refreshes[refreshesBeforeCookie] || { headers: {}, body: null };
        check('first need with only a cookie calls the declared refresh, not the login',
          call8.status === 200 && refreshes.length === refreshesBeforeCookie + 1
            && logins.length === loginsBeforeCookie
            && cookieRefresh.headers.cookie === '__Secure-owui_refresh=' + refreshCookieOk
            && cookieRefresh.headers['x-webui-csrf'] === '1'
            && cookieRefresh.headers.origin === 'http://127.0.0.1:' + LOGIN_PORT,
          'HTTP ' + call8.status + ' refreshes=' + (refreshes.length - refreshesBeforeCookie)
            + ' logins=' + (logins.length - loginsBeforeCookie)
            + ' cookie=' + String(cookieRefresh.headers.cookie).slice(0, 24));
        // The cookie went to the refresh endpoint only. Where a chat call went
        // is observable on the main stub as `seen`, so the value of the cookie
        // must not appear there, on /status, or in the hub's own log.
        const st8 = await (await fetch('http://127.0.0.1:' + PORT8 + '/status', { headers: { cookie: admin8 } })).text();
        const leaked = st8.includes(refreshCookieOk) || hub8Out.includes(refreshCookieOk)
          || seen.some((x) => JSON.stringify(x.headers || {}).includes(refreshCookieOk));
        check('the refresh cookie never rides a chat call upstream nor appears in status or logs',
          !leaked, 'leaked=' + Boolean(leaked));
        // A refusal revives the same way: cookie refresh inline, no login, the
        // call succeeds with the new bearer.
        stubTokenGate.clear();
        const again8 = await fetch('http://127.0.0.1:' + PORT8 + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'hello again' }] }),
        });
        await again8.text();
        check('a refusal on a cookie-only account revives through the cookie refresh and the call succeeds',
          again8.status === 200 && refreshes.length === refreshesBeforeCookie + 2
            && logins.length === loginsBeforeCookie
            && (refreshes[refreshesBeforeCookie + 1] || { headers: {} }).headers.cookie
              === '__Secure-owui_refresh=' + refreshCookieOk,
          'HTTP ' + again8.status + ' refreshes=' + (refreshes.length - refreshesBeforeCookie)
            + ' logins=' + (logins.length - loginsBeforeCookie));
        // The operator route that accepts a cookie: admin only, shape-checked,
        // and the value is never echoed back.
        const part8 = await fetch('http://127.0.0.1:' + PORT8 + '/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'partner', key: 'test-partner-key' }),
        }).then((r) => (r.headers.get('set-cookie') || '').split(';')[0]).catch(() => '');
        const postCookie = (cookie, value) => fetch('http://127.0.0.1:' + PORT8 + '/upstream/accounts/refresh-cookie', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ source: 'z.ai', cookie: value }),
        }).then(async (r) => ({ status: r.status, text: await r.text() }));
        const fresh8 = 'fresh-cookie-' + 'f'.repeat(31);
        const anonPost = await postCookie('', fresh8);
        const partPost = part8 ? await postCookie(part8, fresh8) : { status: 0 };
        const badPost = await postCookie(admin8, 'short');
        const goodPost = await postCookie(admin8, fresh8);
        check('only an admin may set a refresh cookie, a malformed value is refused, and the value is never echoed',
          anonPost.status === 401 && partPost.status === 403 && badPost.status === 400
            && goodPost.status === 200 && !goodPost.text.includes(fresh8),
          'anon=' + anonPost.status + ' partner=' + partPost.status + ' bad=' + badPost.status
            + ' good=' + goodPost.status);
      }
    } finally {
      hub8.kill('SIGTERM');
      await sleep(150);
    }
    refreshCookieOk = '';

    // An account with no declared login URL never invents one.
    const plain = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
      env: {
        ...process.env,
        PORT: String(PORT7 + 1),
        HOST: '127.0.0.1',
        GLM_KEYS: 'admin:test-admin-key',
        GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
        GLM_UPSTREAM_KEY: '',
        GLM_ZAI_ACCOUNT_EMAIL: 'acct@example.com',
        GLM_ZAI_ACCOUNT_PASSWORD: 'pw-never-listed',
        GLM_CHAT_COOLDOWN_MS: '0',
        GLM_CHAT_AUTH: 'open',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let plainOut = '';
    plain.stdout.on('data', (d) => { plainOut += d.toString(); });
    plain.stderr.on('data', (d) => { plainOut += d.toString(); });
    try {
      let upPlain = false;
      for (let i = 0; i < 50; i++) {
        try { await fetch('http://127.0.0.1:' + (PORT7 + 1) + '/status/self'); upPlain = true; break; } catch { await sleep(100); }
      }
      const r = await fetch('http://127.0.0.1:' + (PORT7 + 1) + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'hi' }] }),
      });
      check('an account with no declared login URL holds no token and does not invent one',
        upPlain && logins.length === 4 && r.status === 401,
        'HTTP ' + r.status + ' logins=' + logins.length + ' tail=' + plainOut.slice(-200));
    } finally {
      plain.kill('SIGTERM');
      await sleep(150);
    }

    /* ── 6c. contributed accounts: the token pool's open door, for the
     * email+password kind ──────────────────────────────────────────────────
     * Every signed-in role may hand the hub an account the way they may hand
     * it a bearer token — a throwaway address included. What a visitor may NOT
     * bring is a login CONTRACT: the exchange stays the operator's env
     * declaration, and the probe is that declared login, for real. A login
     * that answers no token stores nothing; a source with no declared exchange
     * is refused, not guessed at. And a refusal on the operator's own account
     * falls through to a contributed one — that is the capacity they add. */
    const user7 = await signIn7('', '');
    const partner7 = await signIn7('partner', 'test-partner-key');
    const contrib = async (cookie, body) => {
      const r = await fetch(BASE7 + '/upstream/accounts', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
      return { status: r.status, body: parsed, text };
    };
    const listContrib = async (cookie) => {
      const r = await fetch(BASE7 + '/upstream/accounts', { headers: { cookie } });
      const text = await r.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
      return { status: r.status, body: parsed, text };
    };
    const revokeContrib = async (cookie, id) => {
      const r = await fetch(BASE7 + '/upstream/accounts/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ id }),
      });
      const text = await r.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
      return { status: r.status, body: parsed, text };
    };

    const loginsBefore = logins.length;
    seen.length = 0;
    // The body carries a loginUrl on purpose: it must be ignored. If the hub
    // honoured a contributor's URL it would be a credential relay, not a pool.
    const gaveA = await contrib(user7, {
      source: 'z.ai',
      email: 'throwaway-a@example.com',
      password: 'pw-contrib-a',
      loginUrl: 'http://127.0.0.1:' + LOGIN_PORT + '/attacker/login',
    });
    const tokenA = logins[logins.length - 1].tok;
    check('any signed-in role may contribute an account, and the probe is a real login',
      gaveA.status === 200 && gaveA.body && gaveA.body.ok === true
        && typeof gaveA.body.id === 'string' && /^[0-9a-f]{8}$/.test(gaveA.body.id)
        && logins.length === loginsBefore + 1,
      'HTTP ' + gaveA.status + ' body=' + JSON.stringify(gaveA.body).slice(0, 300)
        + ' logins=' + logins.length);

    const probeHit = logins[logins.length - 1] || {};
    check("a contributor cannot bring a login contract — the operator's declared URL is what was called",
      probeHit.url === '/auth/login?session_mode=token_v2'
        && probeHit.headers['x-webui-csrf'] === '1'
        && (probeHit.body || {}).email === 'throwaway-a@example.com'
        && (probeHit.body || {}).password === 'pw-contrib-a'
        && probeHit.body.loginUrl === undefined,
      'the login stub saw ' + probeHit.url + ' csrf=' + probeHit.headers['x-webui-csrf'] + ' for '
        + JSON.stringify((probeHit.body || {}).email));

    // The form's solved widget travels with the contribution: the login spends
    // that param and not a minted pool entry, and a value that is not
    // captcha-shaped is refused before any upstream call.
    const poolBeforeSupply = ((await status7(admin7)).body.pool || {}).consumed || 0;
    const formParam = 'FORM' + 'c'.repeat(44);
    const withParam = await contrib(user7, {
      source: 'z.ai',
      email: 'throwaway-f@example.com',
      password: 'pw-contrib-f',
      captchaParam: JSON.stringify({ captchaVerifyParam: formParam }),
    });
    const formLogin = logins[logins.length - 1] || { body: {} };
    const poolAfterSupply = ((await status7(admin7)).body.pool || {}).consumed || 0;
    check('a captcha param solved on the contribution form travels to the declared login',
      withParam.status === 200 && withParam.body && withParam.body.ok === true
        && (formLogin.body || {}).captcha_verify_param === formParam,
      'HTTP ' + withParam.status + ' param='
        + String((formLogin.body || {}).captcha_verify_param).slice(0, 24));
    check('the supplied param is spent instead of a minted pool entry',
      poolAfterSupply === poolBeforeSupply,
      'consumed ' + poolBeforeSupply + ' -> ' + poolAfterSupply);
    check('the hub says the supplied param travelled with the login, and no status view echoes it',
      Array.isArray(withParam.body && withParam.body.checks)
        && withParam.body.checks.some((c) => /captcha: the param solved on the contribution form/.test(c))
        && !(await status7(admin7)).text.includes(formParam)
        && !(await listContrib(admin7)).text.includes(formParam),
      'checks=' + JSON.stringify((withParam.body && withParam.body.checks) || []));
    const malformed = await contrib(partner7, {
      source: 'z.ai',
      email: 'throwaway-g@example.com',
      password: 'pw-contrib-g',
      captchaParam: 'not a captcha param',
    });
    const loginsAfterMalformed = logins.length;
    check('a captcha param that is not captcha-shaped is refused before any login is attempted',
      malformed.status === 400 && /captchaParam/.test(malformed.text)
        && loginsAfterMalformed === loginsBefore + 2,
      'HTTP ' + malformed.status + ' logins=' + loginsAfterMalformed);

    const dupA = await contrib(partner7, {
      source: 'z.ai', email: 'throwaway-a@example.com', password: 'pw-contrib-a',
    });
    check('the same credentials are one row, not two',
      dupA.status === 409 && dupA.body && dupA.body.id === gaveA.body.id,
      'HTTP ' + dupA.status + ' body=' + JSON.stringify(dupA.body).slice(0, 200));

    const listedAfter = await status7(admin7);
    const selfListed = await fetch(BASE7 + '/status/self', { headers: { cookie: admin7 } })
      .then((r) => r.text());
    const contributedRows = (((listedAfter.body || {}).contributedAccounts || {}).rows) || [];
    check('the contributed account is listed as state only — no password, no token',
      contributedRows.length === 2
        && contributedRows.every((row) => row.email === undefined && row.password === undefined)
        && !listedAfter.text.includes('pw-contrib-a')
        && !listedAfter.text.includes('throwaway-a@example.com')
        && !selfListed.includes('pw-contrib-a')
        && !selfListed.includes('acct-token'),
      'rows=' + JSON.stringify(contributedRows).slice(0, 300));

    const dropF = await revokeContrib(user7, withParam.body.id);
    check('the form-contributed row revokes like any other', dropF.status === 200, 'HTTP ' + dropF.status);

    const asUser = await listContrib(user7);
    const asAdmin = await listContrib(admin7);
    check('a contributor sees their own row, an admin sees every row',
      asUser.status === 200 && asUser.body.accounts.length === 1
        && asAdmin.status === 200 && asAdmin.body.accounts.length === 1
        && asUser.body.scope !== asAdmin.body.scope
        && !asUser.text.includes('pw-contrib-a'),
      'user=' + asUser.body.accounts.length + ' scope=' + asUser.body.scope
        + ' | admin=' + asAdmin.body.accounts.length + ' scope=' + asAdmin.body.scope);

    // The declared login refuses these credentials: no token, no row.
    loginStatus = 401;
    refreshValid = false;
    const loginsBeforeBad = logins.length;
    const denied = await contrib(user7, {
      source: 'z.ai', email: 'throwaway-b@example.com', password: 'pw-contrib-b',
    });
    const afterDenied = await listContrib(admin7);
    check('a login that answers no token refuses the contribution and stores nothing',
      denied.status === 400 && logins.length === loginsBeforeBad + 1
        && afterDenied.body.accounts.length === 1,
      'HTTP ' + denied.status + ' body=' + JSON.stringify(denied.body).slice(0, 260)
        + ' rows=' + afterDenied.body.accounts.length);
    loginStatus = 200;

    // A source with no declared exchange: refused with the reason, never a guess.
    const noExchange = await contrib(user7, {
      source: 'cn', email: 'throwaway-c@example.com', password: 'pw-contrib-c',
    });
    check('a source with no declared login exchange is refused instead of invented',
      noExchange.status === 501 && /GLM_CN_LOGIN_URL/.test(noExchange.text)
        && /not the problem/.test(noExchange.text) && /nothing was stored/.test(noExchange.text),
      'HTTP ' + noExchange.status + ' body=' + JSON.stringify(noExchange.body).slice(0, 260));

    // A declared URL that answers 404 is not a login endpoint: the operator's
    // declaration is wrong, the credentials were never judged. The headline
    // must say so — "did not answer these credentials" would send the visitor
    // hunting for a typo in the one thing that was fine.
    loginStatus = 404;
    const rowsBefore404 = (await listContrib(admin7)).body.accounts.length;
    const notAnEndpoint = await contrib(user7, {
      source: 'z.ai', email: 'throwaway-e@example.com', password: 'pw-contrib-e',
    });
    const after404 = (await listContrib(admin7)).body.accounts.length;
    check('a declared login URL that answers 404 blames the operator setting, not the credentials',
      notAnEndpoint.status === 400
        && /not a login endpoint/.test(notAnEndpoint.text)
        && /GLM_ZAI_LOGIN_URL/.test(notAnEndpoint.text)
        && /were not judged/.test(notAnEndpoint.text)
        && /nothing was stored/.test(notAnEndpoint.text)
        && after404 === rowsBefore404,
      'HTTP ' + notAnEndpoint.status + ' body=' + JSON.stringify(notAnEndpoint.body).slice(0, 300)
        + ' rows=' + rowsBefore404 + '->' + after404);
    loginStatus = 200;

    // The upstream's own refusal reason (chat.z.ai answers 400 with
    // {"detail":"The captcha verification failed."}) is surfaced instead of
    // being hidden behind the generic "without a token field" sentence.
    loginStatus = 429;
    loginReply = {
      status: 400, type: 'application/json',
      text: JSON.stringify({ detail: 'The captcha verification failed.' }),
    };
    const refusedWhy = await contrib(user7, {
      source: 'z.ai', email: 'throwaway-h@example.com', password: 'pw-contrib-h',
    });
    loginReply = null;
    loginStatus = 200;
    check('a login refusal carries the upstream reason and is not blamed on the URL',
      refusedWhy.status === 400 && !refusedWhy.body.operatorFix
        && /did not answer these credentials with a token/.test(refusedWhy.text)
        && /upstream said: The captcha verification failed\./.test(refusedWhy.text)
        && !/not a login endpoint/.test(refusedWhy.text),
      'HTTP ' + refusedWhy.status + ' body=' + JSON.stringify(refusedWhy.body).slice(0, 320));

    // An HTML 405 is an edge/WAF block, not an absent endpoint: the operator's
    // URL must not be blamed, and the note says what actually answered.
    loginStatus = 429;
    loginReply = {
      status: 405, type: 'text/html',
      text: '<!doctype html><html lang="zh-cn"><head><title>405</title></head><body>blocked</body></html>',
    };
    const wafWrong = await contrib(user7, {
      source: 'z.ai', email: 'throwaway-w@example.com', password: 'pw-contrib-w',
    });
    loginReply = null;
    loginStatus = 200;
    check('an HTML 405 from the login URL is reported as a WAF block, not a wrong URL',
      wafWrong.status === 400 && !wafWrong.body.operatorFix
        && /did not answer these credentials with a token/.test(wafWrong.text)
        && /HTML page \(a WAF\/edge block/.test(wafWrong.text)
        && !/not a login endpoint/.test(wafWrong.text),
      'HTTP ' + wafWrong.status + ' body=' + JSON.stringify(wafWrong.body).slice(0, 320));

    // A second contributor, so ownership is real and not a formality.
    const gaveB = await contrib(partner7, {
      source: 'z.ai', email: 'throwaway-d@example.com', password: 'pw-contrib-d',
    });
    const stealB = await revokeContrib(user7, gaveB.body && gaveB.body.id);
    check("another visitor cannot revoke somebody else's contributed account",
      gaveB.status === 200 && stealB.status === 403,
      'contribute HTTP ' + gaveB.status + ' revoke HTTP ' + stealB.status);

    // The capacity contributed accounts add: with the operator's login dead, a
    // refused operator token falls through to a contributed account and the
    // call still answers. The two-attempt cap still holds — one fall-through
    // per call, so the first contributed row is what the retry reaches.
    loginStatus = 401;
    refreshValid = false;
    stubTokenGate.clear();
    stubTokenGate.add(tokenA);
    seen.length = 0;
    const viaContrib = await chat7();
    check('a contributed account covers the operator login being dead — the call still answers',
      viaContrib.status === 200 && viaContrib.headers.get('x-glm-key') === 'account'
        && seen.some((s) => String(s.headers.authorization) === 'Bearer ' + tokenA),
      'HTTP ' + viaContrib.status + ' key=' + viaContrib.headers.get('x-glm-key')
        + ' auths=' + JSON.stringify(seen.map((s) => String(s.headers.authorization).slice(0, 22))));
    loginStatus = 200;

    // Revoke: the owner drops their own, an admin drops anyone's.
    const dropA = await revokeContrib(user7, gaveA.body.id);
    const dropB = await revokeContrib(admin7, gaveB.body.id);
    const afterDrop = await listContrib(admin7);
    check('a revoked account leaves the pool, and the owner may revoke their own',
      dropA.status === 200 && dropB.status === 200 && afterDrop.body.accounts.length === 0,
      'dropA=' + dropA.status + ' dropB=' + dropB.status
        + ' left=' + afterDrop.body.accounts.length);

    const gone = await revokeContrib(admin7, gaveA.body.id);
    check('a revoked account is gone for good, not merely hidden',
      gone.status === 404, 'HTTP ' + gone.status);

    // A visitor with no session is refused on every account route — the tab
    // never gets to send credentials anonymously.
    const anonPost = await fetch(BASE7 + '/upstream/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'z.ai', email: 'x@example.com', password: 'pw-anon-1' }),
    });
    const anonGet = await fetch(BASE7 + '/upstream/accounts');
    check('the account routes need a session, like the token pool they mirror',
      anonPost.status === 401 && anonGet.status === 401,
      'POST ' + anonPost.status + ' GET ' + anonGet.status);
  } finally {
    hub7.kill('SIGTERM');
    await sleep(150);
    loginStub.close();
    stubTokenGate = null;
  }

  for (const w of socks) w.close();

  /* ── 7. egress: a chat call really goes through a SOCKS5 route ────────────
   * Two hubs, because the two halves need different routes: one pointed at the
   * live SOCKS5 stub, one at a route that can never complete a handshake. Same
   * stub upstream, so "the chat still answers" and "it went through the tunnel"
   * are separate facts. Ports +4/+5 stay clear of the phases above. */
  const PORT3 = PORT + 4;
  const PORT4 = PORT + 5;
  const BASE3 = 'http://127.0.0.1:' + PORT3;
  const BASE4 = 'http://127.0.0.1:' + PORT4;
  let hub3Out = '';
  let hub4Out = '';
  const hubEnv = (port, routes) => ({
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
    GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
    GLM_UPSTREAM_KEY: 'test-upstream-key',
    GLM_UPSTREAM_TIMEOUT: '4000',
    GLM_CHAT_COOLDOWN_MS: '0',
    GLM_CHAT_AUTH: 'open',
    GLM_EGRESS_ROUTES: routes,
    GLM_EGRESS_DEAD_MS: '60000',
  });
  const hub3 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: hubEnv(PORT3, '127.0.0.1:' + SOCKS_PORT), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hub4 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: hubEnv(PORT4, '127.0.0.1:' + DEAD_PORT), stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub3.stdout.on('data', (d) => { hub3Out += d.toString(); });
  hub3.stderr.on('data', (d) => { hub3Out += d.toString(); });
  hub4.stdout.on('data', (d) => { hub4Out += d.toString(); });
  hub4.stderr.on('data', (d) => { hub4Out += d.toString(); });

  const waitFor = async (base) => {
    for (let i = 0; i < 50; i++) {
      try { await fetch(base + '/status/self'); return true; } catch { await sleep(100); }
    }
    return false;
  };
  const chatAt = async (base, model, cookie) => {
    const r = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, cookie ? { cookie } : {}),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello there' }] }),
    });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: r.status, body: parsed, headers: r.headers };
  };
  const signInAt = async (base, role, key) => {
    const r = await fetch(base + '/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role, key }),
    });
    return (r.headers.get('set-cookie') || '').split(';')[0];
  };

  try {
    const up3 = await waitFor(BASE3);
    const up4 = await waitFor(BASE4);
    check('a third hub starts with a SOCKS5 route configured', up3, hub3Out.trim().split('\n').join(' | '));
    check('a fourth hub starts with a route that cannot handshake', up4);
    if (!up3 || !up4) throw new Error('egress hubs never came up:\n' + hub3Out + '\n' + hub4Out);

    stubStatus = 200; stubDelayMs = 0;
    seen.length = 0;
    socksConnects.length = 0;
    const viaRoute = await chatAt(BASE3, 'z.ai/glm-5.3');
    check('a chat call reaches the upstream stub through the SOCKS5 stub',
      viaRoute.status === 200 && seen.length === 1
        && viaRoute.body && viaRoute.body.choices
        && viaRoute.body.choices[0].message.content === 'pong',
      'HTTP ' + viaRoute.status + ' attempts=' + seen.length);
    check('the tunnel CONNECT named the upstream stub host:port',
      socksConnects.length === 2 && socksConnects[0].target === '127.0.0.1'
        && socksConnects[0].port === STUB_PORT && socksConnects[1].target === '127.0.0.1'
        && socksConnects[1].port === STUB_PORT,
      JSON.stringify(socksConnects));
    check('a routed chat response says x-glm-egress: proxy',
      viaRoute.headers.get('x-glm-egress') === 'proxy',
      'x-glm-egress=' + String(viaRoute.headers.get('x-glm-egress')));

    const admin3 = await signInAt(BASE3, 'admin', 'test-admin-key');
    const st3 = await (await fetch(BASE3 + '/status', { headers: { cookie: admin3 } })).json();
    check('/status.egress reports one live route in proxy mode',
      st3.egress && st3.egress.routes === 1 && st3.egress.dead === 0
        && st3.egress.mode === 'proxy' && typeof st3.egress.note === 'string'
        && /SOCKS5|route/.test(st3.egress.note)
        && st3.mode === 'proxy',
      JSON.stringify(st3.egress));

    // The dead-route half: the first call must mark the route dead and come
    // back direct, labelled; the second must not dial it again.
    seen.length = 0;
    deadConnects = 0;
    const fellBack = await chatAt(BASE4, 'z.ai/glm-5.3');
    check('a route that cannot handshake still lets the call succeed, direct',
      fellBack.status === 200 && seen.length === 1
        && fellBack.body && fellBack.body.choices
        && fellBack.body.choices[0].message.content === 'pong',
      'HTTP ' + fellBack.status + ' attempts=' + seen.length);
    check('the fallback is labelled x-glm-egress: direct-fallback',
      fellBack.headers.get('x-glm-egress') === 'direct-fallback',
      'x-glm-egress=' + String(fellBack.headers.get('x-glm-egress')));

    const second = await chatAt(BASE4, 'z.ai/glm-5.3');
    check('a route marked dead is not dialled again on the next call',
      deadConnects === 1 && second.status === 200
        && second.headers.get('x-glm-egress') === 'direct-fallback',
      'dead-route connections=' + deadConnects + ' x-glm-egress='
        + String(second.headers.get('x-glm-egress')));

    const admin4 = await signInAt(BASE4, 'admin', 'test-admin-key');
    const st4 = await (await fetch(BASE4 + '/status', { headers: { cookie: admin4 } })).json();
    check('/status.egress says the route is dead and still labelled proxy',
      st4.egress && st4.egress.routes === 1 && st4.egress.dead === 1
        && st4.egress.mode === 'proxy' && /dead|fall/i.test(st4.egress.note),
      JSON.stringify(st4.egress));
  } finally {
    hub3.kill('SIGTERM');
    hub4.kill('SIGTERM');
    await sleep(200);
    if (!hub3.killed) hub3.kill('SIGKILL');
    if (!hub4.killed) hub4.kill('SIGKILL');
  }
  /* ── 8. egress health: removed on error rate, pools tried in order ────────
   * REQ-34…REQ-38 with teeth. The cooldown is disabled on the first hub
   * (GLM_EGRESS_DEAD_MS=0) precisely so the dead-window timers cannot produce
   * the effect being claimed: without removal, a route that fails every call
   * would be retried on every call. The second hub has two named pools, so the
   * pool order is observable rather than implied. Ports +7/+8. */
  const PORT5 = PORT + 7;
  const PORT6 = PORT + 8;
  const BASE5 = 'http://127.0.0.1:' + PORT5;
  const BASE6 = 'http://127.0.0.1:' + PORT6;
  const healthEnv = (port, routes, extra) => ({
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
    GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
    GLM_UPSTREAM_KEY: 'test-upstream-key',
    GLM_UPSTREAM_TIMEOUT: '4000',
    GLM_CHAT_COOLDOWN_MS: '0',
    GLM_CHAT_AUTH: 'open',
    GLM_EGRESS_ROUTES: routes,
    ...extra,
  });
  let hub5Out = '';
  let hub6Out = '';
  const hub5 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: healthEnv(PORT5, '127.0.0.1:' + DEAD_PORT, {
      GLM_EGRESS_DEAD_MS: '0',
      GLM_EGRESS_MIN_SAMPLES: '3',
      GLM_EGRESS_ERROR_RATE: '0.5',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hub6 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: healthEnv(PORT6, 'tor@127.0.0.1:' + SOCKS_PORT + ',proxy@127.0.0.1:' + DEAD_PORT, {
      GLM_EGRESS_MODE: 'tor',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub5.stdout.on('data', (d) => { hub5Out += d.toString(); });
  hub5.stderr.on('data', (d) => { hub5Out += d.toString(); });
  hub6.stdout.on('data', (d) => { hub6Out += d.toString(); });
  hub6.stderr.on('data', (d) => { hub6Out += d.toString(); });

  const chatAt6 = async (base, model) => {
    const r = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello there' }] }),
    });
    await r.text();
    return { status: r.status, headers: r.headers };
  };
  const statusAt = async (base, cookie) =>
    (await fetch(base + '/status', { headers: { cookie } })).json();

  try {
    const up5 = await waitFor(BASE5);
    const up6 = await waitFor(BASE6);
    check('a fifth hub starts with the cooldown disabled', up5, hub5Out.trim().split('\n').join(' | '));
    check('a sixth hub starts with two named pools', up6, hub6Out.trim().split('\n').join(' | '));
    if (!up5 || !up6) throw new Error('health hubs never came up:\n' + hub5Out + '\n' + hub6Out);

    const admin5 = await signInAt(BASE5, 'admin', 'test-admin-key');
    const waitForHealth = async () => {
      const st = await statusAt(BASE5, admin5);
      return st;
    };

    // One failing call is not a verdict: with three samples required the route
    // must still be live, so one unlucky call cannot remove an exit. A capture
    // call rides the route twice (chats/new registration, then completion).
    const before = deadConnects;
    const first = await chatAt6(BASE5, 'z.ai/glm-5.3');
    const afterOne = await waitForHealth();
    const c1 = (afterOne.egress.candidates || [])[0] || {};
    check('one failed call is unproven, not a removal',
      first.status === 200 && afterOne.egress.removed === 0 && c1.health === 'unproven'
        && c1.state === 'live' && c1.outcomes === 2,
      'HTTP ' + first.status + ' ' + JSON.stringify(c1));

    // With the cooldown disabled the route is dialled again on the next call —
    // which is the whole point of proving removal separately from the timer.
    await chatAt6(BASE5, 'z.ai/glm-5.3');
    const second = await chatAt6(BASE5, 'z.ai/glm-5.3');
    const afterThree = await waitForHealth();
    const c3 = (afterThree.egress.candidates || [])[0] || {};
    check('a cooldown of 0 really does re-dial the failing route',
      deadConnects - before >= 3 && second.status === 200,
      'dead-route dials=' + (deadConnects - before));
    check('the third failing call removes the route from rotation',
      afterThree.egress.removed === 1 && c3.state === 'removed' && c3.health === 'failing'
        && /removed/i.test(String(c3.why || '')),
      JSON.stringify(c3));

    // Removed means not dialled: the next call must not touch it, and must
    // still answer by falling back direct rather than failing.
    const beforeRemoved = deadConnects;
    const afterRemoval = await chatAt6(BASE5, 'z.ai/glm-5.3');
    check('a removed route is not dialled again and the call still goes direct',
      deadConnects === beforeRemoved && afterRemoval.status === 200
        && afterRemoval.headers.get('x-glm-egress') === 'direct-fallback',
      'dials=' + (deadConnects - beforeRemoved)
        + ' x-glm-egress=' + String(afterRemoval.headers.get('x-glm-egress')));

    /** @param {any} body @param {string} [cookie] */
    const postEgress = async (base, body, cookie) => {
      const r = await fetch(base + '/egress/routes', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };

    const routeId = '127.0.0.1:' + DEAD_PORT;
    check('reinstate needs a session (401)',
      (await postEgress(BASE5, { action: 'reinstate', id: routeId })).status === 401);
    const partner5 = await signInAt(BASE5, 'partner', 'test-partner-key');
    check('and an admin role, not merely any session (403)',
      (await postEgress(BASE5, { action: 'reinstate', id: routeId }, partner5)).status === 403);
    check('an unknown route id is a 404',
      (await postEgress(BASE5, { action: 'reinstate', id: '10.9.9.9:1' }, admin5)).status === 404);
    check('an unknown action is a 400',
      (await postEgress(BASE5, { action: 'explode' }, admin5)).status === 400);

    const back = await postEgress(BASE5, { action: 'reinstate', id: routeId }, admin5);
    const cBack = back.body && back.body.egress && (back.body.egress.candidates || [])[0] || {};
    check('an operator reinstate puts the route back and clears its history',
      back.status === 200 && back.body.egress.removed === 0
        && cBack.state === 'live' && cBack.health === 'unproven' && cBack.outcomes === 0,
      'HTTP ' + back.status + ' ' + JSON.stringify(cBack));
    check('reinstate on a route that is not removed is a 409',
      (await postEgress(BASE5, { action: 'reinstate', id: routeId }, admin5)).status === 409);

    // The reinstated route is dialled again, so the reprieve is real rather
    // than a status field that changed while rotation stayed put.
    const beforeBack = deadConnects;
    await chatAt6(BASE5, 'z.ai/glm-5.3');
    check('a reinstated route is back in rotation',
      deadConnects > beforeBack, 'dials=' + (deadConnects - beforeBack));

    // The single published shape (REQ-38): the POST answer and /status agree,
    // because both come from egressView().
    const st5 = await statusAt(BASE5, admin5);
    check('/status.egress and the admin answer are the same shape',
      st5.egress && typeof st5.egress.removed === 'number'
        && Array.isArray(st5.egress.candidates)
        && st5.egress.candidates[0].id === routeId
        && typeof st5.egress.note === 'string' && /route\(s\)/.test(st5.egress.note),
      JSON.stringify(st5.egress));

    // Pools: the Tor pool is tried before the proxy pool, so a route in the
    // second pool is never dialled while the first has a live route.
    socksConnects.length = 0;
    const beforePool = deadConnects;
    const pooled = await chatAt6(BASE6, 'z.ai/glm-5.3');
    const st6 = await statusAt(BASE6, (await signInAt(BASE6, 'admin', 'test-admin-key')));
    const cands = st6.egress.candidates || [];
    check('a pooled route really goes through its pool\'s route',
      pooled.status === 200 && socksConnects.length === 2
        && pooled.headers.get('x-glm-egress') === 'tor',
      'HTTP ' + pooled.status + ' connects=' + socksConnects.length
        + ' x-glm-egress=' + String(pooled.headers.get('x-glm-egress')));
    check('the later pool is not dialled while the first has a live route',
      deadConnects === beforePool, 'second-pool dials=' + (deadConnects - beforePool));
    check('every candidate names its pool',
      cands.length === 2 && cands[0].pool === 'tor' && cands[1].pool === 'proxy'
        && cands[0].state === 'live',
      JSON.stringify(cands.map((c) => ({ pool: c.pool, state: c.state }))));
    check('the note counts the pools it is spreading across',
      /2 pool\(s\)/.test(String(st6.egress.note)), st6.egress.note);
  } finally {
    hub5.kill('SIGTERM');
    hub6.kill('SIGTERM');
    await sleep(200);
    if (!hub5.killed) hub5.kill('SIGKILL');
    if (!hub6.killed) hub6.kill('SIGKILL');
  }

  /* ── 9. human-in-the-loop: a caller-supplied chat captcha param ────────────
   * chat.z.ai gates every chat message with a single-use popup param. A person
   * solves it on the page; the hub accepts it as captchaParam (or the
   * captchaVerifyParam alias), attaches it verbatim as captcha_verify_param,
   * and leaves the minted pool untouched. A value that is not captcha-shaped
   * is a 400 before a slot is taken or anything is consumed. On this hub the
   * pool is empty (the partner was closed in §5) and GLM_UPSTREAM_KEY is set,
   * so a supplied-param call needs no pool entry to go out. */
  stubStatus = 200;
  stubStream = false;
  stubDelayMs = 0;
  const before9 = await status(adminCookie);
  const suppliedInner = 'S'.repeat(40) + 'x';
  seen.length = 0;
  const cap1 = await chat('z.ai/glm-5.3', adminCookie, { captchaParam: JSON.stringify({ captchaVerifyParam: suppliedInner }) });
  const cap1Sent = seen[0] || { headers: {}, body: {} };
  check('a wrapped captchaParam rides as captcha_verify_param verbatim',
    cap1.status === 200 && cap1Sent.body && cap1Sent.body.captcha_verify_param === suppliedInner,
    'HTTP ' + cap1.status + ' sent=' + typeof (cap1Sent.body && cap1Sent.body.captcha_verify_param));
  check('a caller-supplied param is labelled supplied, never spent', cap1.pool === 'supplied', String(cap1.pool));
  const afterCap1 = await status(adminCookie);
  check('a caller-supplied param leaves the pool and poolSpent untouched',
    afterCap1.pool.consumed === before9.pool.consumed
      && afterCap1.chat.poolSpent === before9.chat.poolSpent
      && afterCap1.chat.requests === before9.chat.requests + 1,
    'consumed ' + before9.pool.consumed + ' -> ' + afterCap1.pool.consumed
      + ', poolSpent ' + before9.chat.poolSpent + ' -> ' + afterCap1.chat.poolSpent
      + ', requests ' + before9.chat.requests + ' -> ' + afterCap1.chat.requests);
  check('a supplied param on an answered 200 carries no upstream-error header',
    !cap1.headers.get('x-glm-upstream-error'), String(cap1.headers.get('x-glm-upstream-error')));

  const bareParam = 'A'.repeat(48);
  seen.length = 0;
  const cap2 = await chat('z.ai/glm-5.3', aliceCookie, { captchaParam: bareParam });
  check('a bare base64-ish param is accepted verbatim',
    cap2.status === 200 && seen[0] && seen[0].body && seen[0].body.captcha_verify_param === bareParam
      && cap2.pool === 'supplied',
    'HTTP ' + cap2.status + ' pool=' + String(cap2.pool));

  seen.length = 0;
  const cap3 = await chat('z.ai/glm-5.3', adminCookie, { captchaVerifyParam: bareParam });
  check('the captchaVerifyParam alias is accepted',
    cap3.status === 200 && seen[0] && seen[0].body && seen[0].body.captcha_verify_param === bareParam,
    'HTTP ' + cap3.status);

  seen.length = 0;
  const beforeCap4 = await status(adminCookie);
  const cap4 = await chat('z.ai/glm-5.3', adminCookie, { captchaParam: 'not a captcha param' });
  const afterCap4 = await status(adminCookie);
  check('a non-captcha-shaped captchaParam is a 400 naming captchaParam, nothing sent upstream',
    cap4.status === 400 && cap4.body && cap4.body.error && /captchaParam/.test(String(cap4.body.error.message))
      && seen.length === 0,
    'HTTP ' + cap4.status + ' seen=' + seen.length);
  check('a refused captchaParam consumes nothing and takes no slot',
    afterCap4.pool.consumed === beforeCap4.pool.consumed
      && afterCap4.chat.poolSpent === beforeCap4.chat.poolSpent
      && afterCap4.chat.requests === beforeCap4.chat.requests
      && afterCap4.chat.throttled === beforeCap4.chat.throttled
      && afterCap4.chatLimit.inFlight === 0,
    JSON.stringify({ requests: afterCap4.chat.requests, throttled: afterCap4.chat.throttled, inflight: afterCap4.chatLimit.inFlight }));
  const cap4b = await chat('z.ai/glm-5.3', adminCookie, { captchaParam: bareParam });
  check('the slot taken for a refused captchaParam is released', cap4b.status === 200, 'HTTP ' + cap4b.status);

  stubStatus = 401;
  seen.length = 0;
  const beforeCap5 = await status(adminCookie);
  const cap5 = await chat('z.ai/glm-5.3', adminCookie, { captchaParam: bareParam });
  stubStatus = 200;
  const afterCap5 = await status(adminCookie);
  check('a supplied param on a 401 is labelled supplied, never refunded',
    cap5.status === 401 && cap5.pool === 'supplied', 'HTTP ' + cap5.status + ' pool=' + String(cap5.pool));
  check('a supplied param on a 401 leaves pool, consumed and poolSpent unchanged',
    afterCap5.pool.consumed === beforeCap5.pool.consumed
      && afterCap5.chat.poolSpent === beforeCap5.chat.poolSpent
      && afterCap5.pool.available === beforeCap5.pool.available,
    'consumed ' + beforeCap5.pool.consumed + ' -> ' + afterCap5.pool.consumed
      + ', poolSpent ' + beforeCap5.chat.poolSpent + ' -> ' + afterCap5.chat.poolSpent);

  stubStream = true;
  stubStreamMode = 'error';
  const beforeCap6 = await status(adminCookie);
  seen.length = 0;
  const cap6 = await chat('z.ai/glm-5.3', adminCookie, { captchaParam: bareParam });
  const cap6Seen = seen.length;
  const afterCap6 = await status(adminCookie);
  stubStream = false;
  stubStreamMode = 'plain';
  check('a supplied param on a 200 error frame is not retried: nothing fresh to spend',
    cap6Seen === 1, 'seen=' + cap6Seen);
  check('a supplied param on a 200 SSE error is labelled supplied and carries x-glm-upstream-error',
    cap6.status === 200 && cap6.pool === 'supplied' && Boolean(cap6.headers.get('x-glm-upstream-error')),
    'HTTP ' + cap6.status + ' pool=' + String(cap6.pool) + ' err=' + String(cap6.headers.get('x-glm-upstream-error')));
  check('a supplied param on a 200 SSE error counts failed, not ok, and spends no pool entry',
    afterCap6.chat.failed === beforeCap6.chat.failed + 1
      && afterCap6.chat.ok === beforeCap6.chat.ok
      && afterCap6.chat.poolSpent === beforeCap6.chat.poolSpent,
    'failed ' + beforeCap6.chat.failed + ' -> ' + afterCap6.chat.failed
      + ', ok ' + beforeCap6.chat.ok + ' -> ' + afterCap6.chat.ok
      + ', poolSpent ' + beforeCap6.chat.poolSpent + ' -> ' + afterCap6.chat.poolSpent);

  await sleep(80);                      // let the hub's log lines flush
  const statusText9 = JSON.stringify(await status(adminCookie));
  check('the supplied param never appears in /status or the hub log',
    !statusText9.includes(suppliedInner) && !statusText9.includes(bareParam)
      && !hubOut.includes(suppliedInner) && !hubOut.includes(bareParam));
  check('the hub log says the caller-supplied param left the pool untouched',
    /used a caller-supplied captcha param \(pool untouched\)/.test(hubOut));

  /* �� 10. demand-driven minting: a chat that finds the pool empty waits for a
   * fresh solve instead of going out without one ��
   * Aliyun V3 refuses a verify sent more than 90 s after the challenge was
   * solved (F019), so a drained pool must not be refilled by the slow pump
   * alone while a chat sits unanswered. With GLM_CAPTCHA_WAIT_MS set, a chat
   * on an empty pool takes its place in a FIFO queue; the hub asks the tab for
   * a mint at once (past the low-water rule), hands the fresh entry to the
   * first waiter, and only goes out without a param when the wait runs out.
   * The main hub's partner was closed in 5, so this hub has its own. */
  const PORT9 = PORT + 13;
  const BASE9 = 'http://127.0.0.1:' + PORT9;
  const heldJobAnswers = [];       // each stub job waits here until the check releases it
  const hub9 = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: {
      ...process.env,
      PORT: String(PORT9),
      HOST: '127.0.0.1',
      PUMP_MS: '60000',                  // the timer must not refill behind the assertions
      GLM_SWEEP_MS: '60000',
      // The low-water mark is off for this hub: only a waiting chat makes it
      // ask for a mint, so the assertions can count jobs exactly.
      TOKEN_TARGET: '4',
      TOKEN_LOWWATER: '0',
      GLM_MINT_MIN_INTERVAL_MS: '0',
      GLM_CAPTCHA_WAIT_MS: '3000',
      GLM_KEYS: 'partner:test-partner-key,admin:test-admin-key',
      GLM_UPSTREAM: 'http://127.0.0.1:' + STUB_PORT,
      GLM_UPSTREAM_KEY: 'test-upstream-key',
      GLM_UPSTREAM_TIMEOUT: '4000',
      GLM_CHAT_CONCURRENCY: '8',
      GLM_CHAT_COOLDOWN_MS: '0',
      GLM_CHAT_AUTH: 'open',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let hub9Out = '';
  hub9.stdout.on('data', (d) => { hub9Out += d.toString(); });
  hub9.stderr.on('data', (d) => { hub9Out += d.toString(); });
  const chatAt9 = async (base, body) => {
    const r = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: r.status, body: parsed, raw: text, pool: r.headers.get('x-glm-pool'), headers: r.headers };
  };
  const statusAt9 = async (base, cookie) => {
    const r = await fetch(base + '/status', { headers: { cookie } });
    return r.json();
  };
  try {
    let up9 = false;
    for (let i = 0; i < 50; i++) {
      try { await fetch(BASE9 + '/status/self'); up9 = true; break; } catch { await sleep(100); }
    }
    check('the demand-driven hub starts', up9, hub9Out.slice(-400));
    if (!up9) throw new Error('hub9 never came up:\n' + hub9Out);
    const signIn9 = async (role, key) => {
      const r = await fetch(BASE9 + '/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role, key }),
      });
      return (r.headers.get('set-cookie') || '').split(';')[0];
    };
    const admin9 = await signIn9('admin', 'test-admin-key');
    const partner9 = await signIn9('partner', 'test-partner-key');
    const ws9 = new WebSocket('ws://127.0.0.1:' + PORT9 + '/minter/ws', { headers: { cookie: partner9 } });
    const jobs9 = [];
    let minted9 = 0;
    let answerJobs9 = true;
    ws9.onmessage = (ev) => {
      let m = null;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'ping') { ws9.send(JSON.stringify({ type: 'pong' })); return; }
      if (m.type === 'job') {
        jobs9.push(m.id);
        if (!answerJobs9) return;    // a tab that is there but never answers
        heldJobAnswers.push(() => {
          if (ws9.readyState !== 1) return;
          minted9++;
          ws9.send(JSON.stringify({ type: 'captcha', id: m.id, param: '{"captchaVerifyParam":"dm-' + minted9 + '"}' }));
        });
      }
    };
    await new Promise((res, rej) => {
      ws9.onopen = () => res();
      ws9.onerror = () => rej(new Error('hub9 mint socket failed'));
      setTimeout(() => rej(new Error('hub9 mint socket never opened')), 5000);
    });
    ws9.send(JSON.stringify({ type: 'hello', ip: '203.0.113.30', proto: 2 }));
    await sleep(150);
    const st9a = await statusAt9(BASE9, admin9);
    check('/status publishes the wait window and the waiter count',
      st9a.pool.waitMs === 3000 && st9a.pool.waiters === 0 && st9a.pool.available === 0,
      'waitMs=' + st9a.pool.waitMs + ' waiters=' + st9a.pool.waiters + ' available=' + st9a.pool.available);

    // Two chats on an empty pool arrive together: both wait, one mint is asked
    // (the tab is busy with it), and the first waiter gets the fresh param
    // while the second keeps waiting for its own mint.
    stubStatus = 200; stubStream = false; stubDelayMs = 0;
    seen.length = 0;
    const p1 = chatAt9(BASE9, { model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'first waiter' }] });
    for (let i = 0; i < 40 && heldJobAnswers.length < 1; i++) await sleep(25);
    const p2 = chatAt9(BASE9, { model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'second waiter' }] });
    let waited = false;
    for (let i = 0; i < 40; i++) {
      const s = await statusAt9(BASE9, admin9);
      if (s.pool.waiters === 2) { waited = true; break; }
      await sleep(30);
    }
    check('two chats on an empty pool both wait for a mint', waited,
      'waiters=' + (await statusAt9(BASE9, admin9)).pool.waiters);
    check('the hub asks the idle tab at once, not on the next pump tick', jobs9.length === 1,
      'jobs=' + jobs9.length);
    heldJobAnswers.shift()();
    const r1 = await p1;
    const s1 = seen.slice();
    check('the first waiter gets the fresh param and is labelled spent',
      r1.status === 200 && r1.pool === 'spent' && s1.length === 1
        && s1[0].body.captcha_verify_param === '{"captchaVerifyParam":"dm-1"}',
      'HTTP ' + r1.status + ' pool=' + String(r1.pool) + ' sent=' + s1.length
        + ' param=' + String(s1[0] && s1[0].body.captcha_verify_param));
    let askedAgain = false;
    for (let i = 0; i < 40; i++) {
      const s = await statusAt9(BASE9, admin9);
      if (s.pool.waiters === 1 && jobs9.length === 2) { askedAgain = true; break; }
      await sleep(25);
    }
    check('the second waiter is still waiting and the hub asks for its own mint after the first is handed over',
      askedAgain, 'waiters=' + (await statusAt9(BASE9, admin9)).pool.waiters + ' jobs=' + jobs9.length);
    if (heldJobAnswers.length) heldJobAnswers.shift()();
    const r2 = await p2;
    const st9b = await statusAt9(BASE9, admin9);
    check('the second waiter gets its own mint, not the same param twice',
      r2.status === 200 && r2.pool === 'spent' && seen.length === 2
        && seen[1].body.captcha_verify_param === '{"captchaVerifyParam":"dm-2"}',
      'HTTP ' + r2.status + ' pool=' + String(r2.pool) + ' sent=' + seen.length
        + ' param=' + String(seen[1] && seen[1].body.captcha_verify_param));
    check('both waited entries are counted consumed and none was left in the pool',
      st9b.pool.consumed === 2 && st9b.pool.available === 0 && st9b.pool.waiters === 0,
      'consumed=' + st9b.pool.consumed + ' available=' + st9b.pool.available);

    // A chat with a tab that never answers waits the window and then goes out
    // without a param, labelled empty - it does not hang.
    answerJobs9 = false;
    seen.length = 0;
    const t0 = Date.now();
    const r3 = await chatAt9(BASE9, { model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'nobody home' }] });
    const waitedMs = Date.now() - t0;
    const st9c = await statusAt9(BASE9, admin9);
    check('a chat waits at most GLM_CAPTCHA_WAIT_MS for an unanswered job and then forwards with an empty pool',
      r3.status === 200 && r3.pool === 'empty' && !seen[0].body.captcha_verify_param
        && waitedMs >= 2800 && waitedMs < 6000,
      'HTTP ' + r3.status + ' pool=' + String(r3.pool) + ' waited=' + waitedMs + 'ms');
    check('the timed-out waiter is gone from the status count',
      st9c.pool.waiters === 0, 'waiters=' + st9c.pool.waiters);

    // With no connected tab at all, a chat does not sit out the window: it
    // forwards at once, labelled empty.
    ws9.close();
    for (let i = 0; i < 40; i++) {
      const s = await statusAt9(BASE9, admin9);
      if (s.minter.online === 0) break;
      await sleep(25);
    }
    seen.length = 0;
    const t1 = Date.now();
    const r3b = await chatAt9(BASE9, { model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'no tab at all' }] });
    check('with no connected tab a chat does not wait out the window, it forwards at once with an empty pool',
      r3b.status === 200 && r3b.pool === 'empty' && (Date.now() - t1) < 1000,
      'pool=' + String(r3b.pool) + ' waited=' + (Date.now() - t1) + 'ms');

    // A 200 carrying FRONTEND_CAPTCHA_REQUIRED is a dead param: nothing is
    // returned to the pool for the next caller to trip over. A second partner
    // answers this round's jobs at once.
    const ws9b = new WebSocket('ws://127.0.0.1:' + PORT9 + '/minter/ws', { headers: { cookie: partner9 } });
    let minted9b = 0;
    ws9b.onmessage = (ev) => {
      let m = null;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'job') {
        minted9b++;
        ws9b.send(JSON.stringify({ type: 'captcha', id: m.id, param: '{"captchaVerifyParam":"cap-' + minted9b + '"}' }));
      }
    };
    await new Promise((res, rej) => {
      ws9b.onopen = () => res();
      ws9b.onerror = () => rej(new Error('hub9 second mint socket failed'));
      setTimeout(() => rej(new Error('hub9 second mint socket never opened')), 5000);
    });
    ws9b.send(JSON.stringify({ type: 'hello', ip: '203.0.113.31', proto: 2 }));
    await sleep(100);
    stubStatus = 200;
    stubStream = true;
    stubStreamMode = 'captcha';
    seen.length = 0;
    const rRefused = await chatAt9(BASE9, { model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'refused param' }] });
    check('a fresh param the upstream refuses with FRONTEND_CAPTCHA_REQUIRED is labelled spent, not refunded',
      rRefused.status === 200 && rRefused.pool === 'spent'
        && Boolean(rRefused.headers.get('x-glm-upstream-error'))
        && seen.length === 1 && seen[0].body.captcha_verify_param === '{"captchaVerifyParam":"cap-1"}',
      'HTTP ' + rRefused.status + ' pool=' + String(rRefused.pool) + ' err='
        + String(rRefused.headers.get('x-glm-upstream-error')));
    const stRef = await statusAt9(BASE9, admin9);
    check('a FRONTEND_CAPTCHA_REQUIRED refusal leaves nothing in the pool for the next caller',
      stRef.pool.available === 0, 'available=' + stRef.pool.available);
    stubStreamMode = 'plain';
    stubStream = false;
    seen.length = 0;
    const rNext = await chatAt9(BASE9, { model: 'z.ai/glm-5.3', messages: [{ role: 'user', content: 'next caller' }] });
    check('the next caller on the drained pool waits for a new mint, not the refused one',
      rNext.status === 200 && rNext.pool === 'spent' && seen.length === 1
        && seen[0].body.captcha_verify_param === '{"captchaVerifyParam":"cap-2"}',
      'pool=' + String(rNext.pool) + ' param=' + String(seen[0] && seen[0].body.captcha_verify_param));
    ws9b.close();
  } finally {
    stubStream = false;
    stubStreamMode = 'plain';
    hub9.kill('SIGTERM');
    await sleep(200);
    if (!hub9.killed) hub9.kill('SIGKILL');
  }
} catch (e) {
  console.log('FAIL (exception) ' + (e && e.message));
  console.log(hubOut);
  failures++;
} finally {
  hub.kill('SIGTERM');
  await sleep(250);
  if (!hub.killed) hub.kill('SIGKILL');
  stub.close();
  socksStub.close();
  deadSocks.close();
}

console.log(failures === 0 ? '\nchat check: the pool is spent, signed, refunded on refusal, limited per address '
  + 'and per caller, and a routed call is labelled and falls back when its route is dead'
  : '\nchat check: ' + failures + ' problem(s)');
process.exit(failures === 0 ? 0 : 1);
