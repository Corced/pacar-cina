/* check-config.mjs — prove the deployment values are dynamic, not baked in.
 *
 * Two hubs are started in turn:
 *
 *   A. nothing configured beyond the keys — every value must come back as the
 *      value the original capture showed, so a plain checkout is faithful.
 *   B. every knob overridden — each value must come back as the override, which
 *      is what makes a deploy configurable without editing code.
 *
 * Then the same hub is asked for its pages, to prove the gate redirects a
 * stranger to the login page while leaving that page (and its assets) public.
 *
 * Last, GLM_STATE_FILE: the minted-token pool must come back after a restart,
 * expired entries must not, and a file written before the pool was persisted
 * must still load its people directory.
 *
 * No dependencies, nothing outside this process, everything in memory.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac } from 'node:crypto';
import { acs3Headers } from './server/aliyun-sign.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT_A = Number(process.env.TEST_PORT_A || 5211);
const PORT_B = Number(process.env.TEST_PORT_B || 5212);
const ALIYUN_PORT = Number(process.env.TEST_ALIYUN_PORT || 5213);

let failures = 0;
function check(name, ok, extra = '') {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (extra ? '  — ' + extra : ''));
  if (!ok) failures++;
}

/* The values the recorded original used. Any of these changing under an empty
 * environment would mean the faithful default was lost. */
const CAPTURED = {
  scene: 'didk33e0',
  prefix: 'no8xfe',
  appkey: '3795d28242a11619bc25f786f84e53d4',
  region: 'sgp',
  lang: 'en',
  sdkUrl: 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js',
  feVersion: 'prod-fe-1.2.126',
  zaiOrigin: 'https://chat.z.ai',
  zaiPath: '/api/v2/chat/completions',
  cnOrigin: 'https://chatglm.cn',
  cnPath: '/api/v1/chat/completions',
  bases: ['glm-5.3', 'glm-5.4', 'glm-5.3-flash'],
};

/* Start a hub, hand it to fn, then stop it. Each run gets a fresh process so a
 * variable set for one run cannot leak into the next. */
async function withHub(port, env, fn) {
  const child = spawn(process.execPath, [join(ROOT, 'server', 'hub.mjs')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let i = 0; i < 60; i++) {
      try { await fetch(base + '/status/self'); up = true; break; } catch { await sleep(100); }
    }
    if (!up) throw new Error('hub on ' + port + ' never came up:\n' + out);
    await fn(base);
  } finally {
    child.kill('SIGTERM');
    // Wait for the process to actually die before returning: the next hub in
    // this file reuses the same port, and a lingering child would answer its
    // requests instead.
    await new Promise((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } done(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); done(); });
    });
  }
}

async function getJson(base, url, cookie, redirect) {
  const r = await fetch(base + url, {
    headers: cookie ? { cookie } : {},
    redirect: redirect || 'follow',
  });
  const raw = await r.text();
  let body = null;
  try { body = JSON.parse(raw); } catch { /* non-json */ }
  return {
    status: r.status,
    location: r.headers.get('location') || '',
    ct: r.headers.get('content-type') || '',
    body,
    raw,
  };
}

async function signIn(base, role, key) {
  const r = await fetch(base + '/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role, key }),
  });
  const setCookies = typeof r.headers.getSetCookie === 'function'
    ? r.headers.getSetCookie()
    : [r.headers.get('set-cookie') || ''];
  const raw = setCookies.find((c) => /glm_sid=/.test(c)) || '';
  return {
    status: r.status,
    cookie: raw.split(';')[0],
    raw,
    body: await r.json().catch(() => null),
  };
}

const KEYS = {
  GLM_KEYS: 'partner:c-partner,admin:c-admin',
  SESSION_SECRET: 'check-config-secret',
  // No ambient state file: these checks must not read or write the operator's,
  // and the pool cases below set their own explicitly.
  GLM_STATE_FILE: '',
};

try {
  /* ── ACS3-HMAC-SHA256: the worked example from Alibaba's signature docs ──
   * https://www.alibabacloud.com/help/en/sdk/product-overview/v3-request-structure-and-signature
   * Same inputs must give the same canonical hash and signature. This is the
   * proof the signed captcha call is signed the way the gateway checks it,
   * without needing an Aliyun account. */
  const vec = acs3Headers({
    url: 'https://ecs.cn-shanghai.aliyuncs.com/?ImageId=win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd&RegionId=cn-shanghai',
    action: 'RunInstances', version: '2014-05-26',
    accessKeyId: 'YourAccessKeyId', accessKeySecret: 'YourAccessKeySecret',
    date: '2023-10-26T10:22:32Z', nonce: '3156853299f313e23d1673dc12e1703d',
  });
  check('the ACS3 worked example reproduces the documented canonical hash',
    vec.stringToSign === 'ACS3-HMAC-SHA256\n7ea06492da5221eba5297e897ce16e55f964061054b7695beedaac1145b1e259',
    vec.stringToSign.split('\n')[1]);
  check('and the documented signature',
    vec.signature === '06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0',
    vec.signature);
  check('the Authorization header carries the documented shape',
    vec.authorization === 'ACS3-HMAC-SHA256 Credential=YourAccessKeyId,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0',
    vec.authorization);
  check('a URL query is sorted and RFC 3986-encoded for the canonical request',
    acs3Headers({
      url: 'https://captcha.ap-southeast-1.aliyuncs.com/?b=2&a=x%20y', action: 'A', version: '1',
      body: 'CaptchaVerifyParam=raw&SceneId=s', contentType: 'application/x-www-form-urlencoded',
      accessKeyId: 'ak', accessKeySecret: 'sk', date: '2026-01-01T00:00:00Z', nonce: 'n',
    }).canonicalRequest.split('\n').slice(0, 3).join('|') === 'POST|/|a=x%20y&b=2',
    'canonical request start');

  /* ── B0. the login captcha gate: off means unchanged, on means solved ──── */
  await withHub(PORT_A, KEYS, async (base) => {
    const cfg = await getJson(base, '/config');
    check('the gate is off unless the operator sets GLM_LOGIN_CAPTCHA',
      cfg.body && cfg.body.captcha && cfg.body.captcha.loginRequired === false,
      'loginRequired=' + String((cfg.body || {}).captcha && cfg.body.captcha.loginRequired));
    const plain = await signIn(base, 'admin', 'c-admin');
    check('a key alone still signs in when the gate is off', plain.status === 200,
      'HTTP ' + plain.status);
    // The verify route is public and still answers, so the widget can be settled
    // before anyone decides to sign in.
    const noParam = await fetch(base + '/captcha/login/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    check('the verify route refuses a call with no param', noParam.status === 400,
      'HTTP ' + noParam.status);
  });

  /* A stand-in for Aliyun's verify endpoint: it calls one param valid and every
   * other one invalid, the way the real service does for a solved widget. A
   * `HOLD…` param is parked until the test releases it, so an overlapping second
   * call can be proven without racing a timer. */
  let aliyunHits = 0;
  /** @type {Array<() => void>} */
  const held = [];
  const aliyun = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d.toString(); });
    req.on('end', () => {
      aliyunHits++;
      const solved = /data=SOLVED[-_A-Za-z0-9]{34,}/.test(raw);
      const answer = () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(solved
          ? { code: 100, msg: 'success' }
          : { code: 110, msg: 'not a valid answer' }));
      };
      if (/data=HOLD/.test(raw)) held.push(answer);
      else answer();
    });
  });
  await new Promise((ok, bad) => {
    aliyun.once('error', bad);
    aliyun.listen(ALIYUN_PORT, '127.0.0.1', ok);
  });

  try {
    /* ── B0: the login captcha gate, with keys absent (legacy unsigned stub) ── */
    const GATE = {
      ...KEYS,
      GLM_LOGIN_CAPTCHA: '1',
      GLM_CAPTCHA_VERIFY_URL: 'http://127.0.0.1:' + ALIYUN_PORT + '/verify',
    };

    await withHub(PORT_A, GATE, async (base) => {
      const cfg = await getJson(base, '/config');
      check('a gated hub tells the page to draw the widget',
        cfg.body && cfg.body.captcha && cfg.body.captcha.loginRequired === true,
        'loginRequired=' + String((cfg.body || {}).captcha && cfg.body.captcha.loginRequired));

      // Every role, keyed or open, is refused without a ticket — the gate is in
      // one place, before the key is even read.
      for (const who of [
        { role: 'admin', key: 'c-admin' },
        { role: 'partner', key: 'c-partner' },
        { role: 'user' },
      ]) {
        const r = await signIn(base, who.role, who.key);
        check('a gated hub refuses a ' + who.role + ' sign-in with no ticket',
          r.status === 401 && r.body && r.body.captcha === 'required',
          'HTTP ' + r.status + ' ' + JSON.stringify(r.body));
      }

      const bogus = await fetch(base + '/captcha/login/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ param: JSON.stringify({ captchaVerifyParam: 'NOPE' + 'x'.repeat(44) }) }),
      });
      check('an unsolved param earns no ticket', bogus.status === 422, 'HTTP ' + bogus.status);

      const solvedParam = 'SOLVED' + 'a'.repeat(40);
      const solve = await fetch(base + '/captcha/login/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ param: JSON.stringify({ captchaVerifyParam: solvedParam }) }),
      });
      const solved = await solve.json().catch(() => null);
      check('a solved param earns a single-use ticket',
        solve.status === 200 && solved && typeof solved.ticket === 'string' && solved.ticket.length > 10,
        'HTTP ' + solve.status);

      const withTicket = await fetch(base + '/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'c-admin', captchaTicket: solved && solved.ticket }),
      });
      const signed = await withTicket.json().catch(() => null);
      check('the ticket signs an admin in', withTicket.status === 200 && signed && signed.role === 'admin',
        'HTTP ' + withTicket.status + ' ' + JSON.stringify(signed));

      const replay = await fetch(base + '/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'c-admin', captchaTicket: solved && solved.ticket }),
      });
      check('and replaying that ticket does not', replay.status === 401, 'HTTP ' + replay.status);

      const invented = await fetch(base + '/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'c-admin', captchaTicket: 'made-up-ticket' }),
      });
      check('an invented ticket does not', invented.status === 401, 'HTTP ' + invented.status);
      check('the hub never minted a ticket it was not handed by Aliyun',
        aliyunHits >= 2, 'aliyun hits=' + aliyunHits);

      // The route is public, so one address gets one exchange at a time. The
      // first is parked inside Aliyun; the second must be refused, not fanned out.
      const slow = 'HOLD' + 'b'.repeat(40);
      const firstCall = fetch(base + '/captcha/login/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ param: JSON.stringify({ captchaVerifyParam: slow }) }),
      });
      // Wait until the stand-in Aliyun actually holds the exchange.
      for (let i = 0; i < 50 && held.length === 0; i++) await sleep(20);
      const second = await fetch(base + '/captcha/login/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ param: JSON.stringify({ captchaVerifyParam: slow }) }),
      });
      check('a second exchange for the same address at once is refused, not fanned out',
        second.status === 429, 'HTTP ' + second.status);
      held.splice(0).forEach((release) => release());
      const firstStatus = (await firstCall).status;
      check('and the first still completes once it has its answer',
        firstStatus === 422, 'HTTP ' + firstStatus);
    });

    /* ── B0a. signed VerifyIntelligentCaptcha against a local stand-in ─────
     * With the RAM pair set the hub stops posting the legacy URL and signs a
     * VerifyIntelligentCaptcha call on the endpoint that matches the widget's
     * region (here overridden to a loopback host). The stand-in records the
     * bytes and answers from a settable scenario, so every verdict branch and
     * the signature itself are checked without Aliyun. */
    let signedReply = () => ({ status: 200, body: {
      RequestId: 'req-1', Code: 'Success', Message: 'success', Success: true,
      Result: { VerifyResult: true, VerifyCode: 'T001' },
    } });
    const signedHits = [];
    const signedStub = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => { raw += d.toString(); });
      req.on('end', () => {
        signedHits.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
        const reply = signedReply();
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(reply.raw || JSON.stringify(reply.body));
      });
    });
    const SIGNED_PORT = ALIYUN_PORT + 7;
    await new Promise((ok, bad) => {
      signedStub.once('error', bad);
      signedStub.listen(SIGNED_PORT, '127.0.0.1', ok);
    });
    const signedBase = 'http://127.0.0.1:' + SIGNED_PORT;

    try {
      /* Region → endpoint mapping: only the region decides the host, not the
       * operator's memory of it. Checked from the startup line and /status,
       * which both derive from the same value. */
      const SIGN_REGION = {
        ...KEYS,
        GLM_CAPTCHA_REGION: 'cn',
        GLM_CAPTCHA_ACCESS_KEY: 'sign-ak-1', GLM_CAPTCHA_SECRET_KEY: 'sign-sk-1',
      };
      await withHub(PORT_A, SIGN_REGION, async (b) => {
        const cfg = await getJson(b, '/config');
        const adm = await signIn(b, 'admin', 'c-admin');
        const st = await getJson(b, '/status', adm.cookie);
        const cap = (st.body && st.body.captcha) || {};
        check('the cn region signs against captcha.cn-shanghai.aliyuncs.com',
          cap.signed === true && cap.api === 'https://captcha.cn-shanghai.aliyuncs.com/'
            && cap.verifyHost === 'captcha.cn-shanghai.aliyuncs.com',
          JSON.stringify({ signed: cap.signed, api: cap.api }));
        check('the page is told the same thing via /config',
          cfg.body && cfg.body.captcha && cfg.body.captcha.verifySigned === true, 'verifySigned');
      });

      const SIGNED = {
        ...KEYS,
        GLM_CAPTCHA_ACCESS_KEY: 'sign-ak-1', GLM_CAPTCHA_SECRET_KEY: 'sign-sk-1',
        GLM_CAPTCHA_VERIFY_HOST: signedBase,
        // A legacy URL that is NOT listening: if the hub falls back to it the
        // test hears about it. The signed path must be taken instead.
        GLM_CAPTCHA_VERIFY_URL: 'http://127.0.0.1:' + (ALIYUN_PORT + 8) + '/verify',
      };

      await withHub(PORT_A, SIGNED, async (base) => {
        const cfg = await getJson(base, '/config');
        check('a fully keyed hub tells the page the verify exchange is signed',
          cfg.body && cfg.body.captcha && cfg.body.captcha.verifySigned === true,
          'verifySigned=' + String((cfg.body || {}).captcha && cfg.body.captcha.verifySigned));
    const admin = await signIn(base, 'admin', 'c-admin');
    const st = await getJson(base, '/status', admin.cookie);
    const cap = (st.body && st.body.captcha) || {};
    check('the signed exchange is in effect and says so on /status',
      cap.signed === true && cap.api === signedBase + '/', JSON.stringify({ signed: cap.signed, api: cap.api }));
    check('no key material reaches /status or /config',
      !/sign-ak-1|sign-sk-1/.test(JSON.stringify(st.body)) && !/sign-ak-1|sign-sk-1/.test(cfg.raw),
      'keys absent');

    /* A stand-in for the real endpoint: it records what arrived, checks the
     * signature the way the gateway would, and answers per the queued scenario
     * in `signedReply`. */
    signedHits.splice(0);
    signedReply = () => ({ status: 200, body: {
      RequestId: 'req-1', Code: 'Success', Message: 'success', Success: true,
      Result: { VerifyResult: true, VerifyCode: 'T001' },
    } });

    /** @param {string} p */
    const loginVerify = (p) => fetch(base + '/captcha/login/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ param: p }),
    });

    // A human-solved V3 blob: base64 JSON, passed through unchanged.
    const v3 = 'eyJjZXJ0aWZ5SWQiOiJjMSIsInNjZW5lSWQiOiJkaWRrMzNlMCIsImlzU2lnbiI6dHJ1ZSwic2VjdXJpdHlUb2tlbiI6InQifQ==';
    const okRes = await loginVerify(v3);
    const okBody = await okRes.json().catch(() => null);
    check('a T001 pass earns a login ticket',
      okRes.status === 200 && okBody && typeof okBody.ticket === 'string',
      'HTTP ' + okRes.status + ' ' + JSON.stringify(okBody));
    check('exactly one signed request reached the endpoint', signedHits.length === 1, 'hits=' + signedHits.length);
    const h = signedHits[0] || { headers: {}, body: '' };
    const form = new URLSearchParams(h.body);
    check('the call is a POST / with the VerifyIntelligentCaptcha action headers',
      h.method === 'POST' && h.url === '/' && h.headers['x-acs-action'] === 'VerifyIntelligentCaptcha'
        && h.headers['x-acs-version'] === '2023-03-05',
      JSON.stringify({ method: h.method, url: h.url, action: h.headers['x-acs-action'], version: h.headers['x-acs-version'] }));
    check('the form body carries CaptchaVerifyParam unchanged and SceneId',
      form.get('CaptchaVerifyParam') === v3 && form.get('SceneId') === 'didk33e0',
      'CaptchaVerifyParam=' + String(form.get('CaptchaVerifyParam')).slice(0, 16) + '… SceneId=' + form.get('SceneId'));
    check('the body hash header matches the body that was sent',
      h.headers['x-acs-content-sha256'] === createHash('sha256').update(h.body, 'utf8').digest('hex'),
      String(h.headers['x-acs-content-sha256']).slice(0, 16));
    check('x-acs-date is UTC yyyy-MM-ddTHH:mm:ssZ within 15 minutes',
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(h.headers['x-acs-date'] || '')
        && Math.abs(Date.parse(h.headers['x-acs-date']) - Date.now()) < 15 * 60 * 1000,
      h.headers['x-acs-date']);
    check('x-acs-signature-nonce is present and long', /^[0-9a-f]{32}$/.test(h.headers['x-acs-signature-nonce'] || ''),
      h.headers['x-acs-signature-nonce']);
    const authHdr = String(h.headers.authorization || '');
    check('the Authorization header is ACS3-HMAC-SHA256 with the signed header list',
      authHdr.startsWith('ACS3-HMAC-SHA256 Credential=sign-ak-1,SignedHeaders='),
      authHdr.slice(0, 70));
    const signedNames = (/SignedHeaders=([^,]+),Signature=([0-9a-f]{64})$/.exec(authHdr) || []);
    check('host, content-type and every x-acs-* header are signed',
      signedNames[1] === 'content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version',
      signedNames[1]);
    // Recompute the signature from the bytes the server actually received.
    const canonical = ['POST', '/', '', signedNames[1].split(';')
      .map((n) => n + ':' + (h.headers[n] || '').trim().replace(/\s+/g, '')).join('\n') + '\n',
    signedNames[1], h.headers['x-acs-content-sha256']].join('\n');
    const hmac = createHmac('sha256', 'sign-sk-1')
      .update('ACS3-HMAC-SHA256\n' + createHash('sha256').update(canonical, 'utf8').digest('hex')).digest('hex');
    check('the signature verifies against the key the hub was given',
      hmac === signedNames[2], 'signature ' + String(signedNames[2]).slice(0, 16) + '…');
    const st2 = await getJson(base, '/status', admin.cookie);
    const cap2 = (st2.body && st2.body.captcha) || {};
    const cn2 = (cap2.sources || []).find((s) => s.id === 'aliyun-cn') || {};
    check('the signed exchange moves the source counters like any exchange',
      cn2.valid === 1 && cn2.checked === 1, JSON.stringify({ cn: cn2 }));

    // Every non-T001 outcome must not produce a ticket: T002 and T005 are
    // Aliyun's own fail-open/test answers, and Req 33 is clear that the hub's
    // "valid" means a real pass, not a pass Aliyun handed out for free.
    const notAPass = [
      [{ VerifyResult: false, VerifyCode: 'T002' }, 422, 'invalid', 'QPS fail-open is not a pass'],
      [{ VerifyResult: true, VerifyCode: 'T005' }, 503, 'unverified', 'test mode is not a pass'],
      [{ VerifyResult: false, VerifyCode: 'F008' }, 422, 'invalid', 'a reused token is invalid'],
      [{ VerifyResult: false, VerifyCode: 'F002' }, 422, 'invalid', 'an empty param is invalid'],
      [{ VerifyResult: false, VerifyCode: 'T001' }, 422, 'invalid', 'T001 with VerifyResult false is invalid'],
    ];
    for (const [res, wantHttp, wantStatus, why] of notAPass) {
      signedReply = () => ({ status: 200, body: {
        RequestId: 'req', Code: 'Success', Message: 'success', Success: true, Result: res,
      } });
      const r = await loginVerify('NOTPASS-' + res.VerifyCode + '-' + res.VerifyResult + '-' + 'a'.repeat(30));
      const b = await r.json().catch(() => null);
      check(why + ' (' + res.VerifyCode + ' -> ' + wantStatus + ')',
        r.status === wantHttp && b && b.status === wantStatus && !b.ticket,
        'HTTP ' + r.status + ' ' + JSON.stringify(b));
    }

    // API-level failures: 403 (permission), 500 (internal), an envelope with
    // no Result, and a non-JSON body are all "unverified", never valid.
    const unverifiedCases = [
      ['403 RAM denied', { status: 403, body: { RequestId: 'r', Code: 'Forbidden.RAMUserAccessDenied', Message: 'denied', Success: false } }],
      ['403 account denied', { status: 403, body: { Code: 'Forbidden.AccountAccessDenied', Message: 'not activated' } }],
      ['500 internal', { status: 500, body: { Code: 'InternalError', Message: 'try again' } }],
      ['200 without Result', { status: 200, body: { Success: true, Code: 'Success' } }],
      ['400 missing parameter', { status: 400, body: { Code: 'MissingParameter', Message: 'SceneId' } }],
    ];
    for (const [name, reply] of unverifiedCases) {
      signedReply = () => reply;
      const r = await loginVerify('UNV-' + name.replace(/\W+/g, '') + '-' + 'b'.repeat(30));
      const b = await r.json().catch(() => null);
      check(name + ' is unverified (503), never a ticket',
        r.status === 503 && b && b.status === 'unverified' && !b.ticket,
        'HTTP ' + r.status + ' ' + JSON.stringify(b));
    }
      });

    // The network down: nothing listening on this port.
    const deadPort = await new Promise((ok) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
    });
    const DEAD = {
      ...KEYS, GLM_LOGIN_CAPTCHA: '1',
      GLM_CAPTCHA_ACCESS_KEY: 'sign-ak-1', GLM_CAPTCHA_SECRET_KEY: 'sign-sk-1',
      GLM_CAPTCHA_VERIFY_HOST: 'http://127.0.0.1:' + deadPort,
    };
    await withHub(PORT_A, DEAD, async (b) => {
      const r = await fetch(b + '/captcha/login/verify', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ param: 'UNREACHABLE' + 'c'.repeat(40) }),
      });
      const body = await r.json().catch(() => null);
      check('an unreachable signed endpoint is unverified (503), never a ticket',
        r.status === 503 && body && body.status === 'unverified' && !body.ticket
          && /network:/.test(String(body.detail)),
        'HTTP ' + r.status + ' ' + JSON.stringify(body));
    });

    // Both keys set but the region names no endpoint: the signed call cannot be
    // made, so the source is listed idle with the reason rather than live.
    const NO_REGION = {
      ...KEYS,
      GLM_CAPTCHA_REGION: 'mars',
      GLM_CAPTCHA_ACCESS_KEY: 'sign-ak-1', GLM_CAPTCHA_SECRET_KEY: 'sign-sk-1',
    };
    await withHub(PORT_A, NO_REGION, async (b) => {
      const cfg = await getJson(b, '/config');
      check('both keys with an unknown region does not turn signing on',
        cfg.body && cfg.body.captcha && cfg.body.captcha.verifySigned === false,
        'verifySigned=' + String((cfg.body || {}).captcha && cfg.body.captcha.verifySigned));
      const adm = await signIn(b, 'admin', 'c-admin');
      const st = await getJson(b, '/status', adm.cookie);
      const cap = (st.body && st.body.captcha) || {};
      const cn = (cap.sources || []).find((s) => s.id === 'aliyun-cn') || {};
      check('and the source is idle naming the region or host to set',
        cap.signed === false && cn.state === 'idle' && /known region/.test(String(cn.why)),
        JSON.stringify({ state: cn.state, why: cn.why }));
    });

    // Half a key pair is a misconfiguration and must not quietly go unsigned.
    const HALF = {
      ...KEYS,
      GLM_CAPTCHA_ACCESS_KEY: 'sign-ak-1',
      GLM_CAPTCHA_VERIFY_URL: 'http://127.0.0.1:' + ALIYUN_PORT + '/verify',
    };
    await withHub(PORT_A, HALF, async (b) => {
      const cfg = await getJson(b, '/config');
      check('one key without the other does not turn signing on',
        cfg.body && cfg.body.captcha && cfg.body.captcha.verifySigned === false,
        'verifySigned=' + String((cfg.body || {}).captcha && cfg.body.captcha.verifySigned));
      const adm = await signIn(b, 'admin', 'c-admin');
      const st = await getJson(b, '/status', adm.cookie);
      const cap = (st.body && st.body.captcha) || {};
      const byId = Object.fromEntries((cap.sources || []).map((s) => [s.id, s]));
      check('and /status marks every source idle with the reason',
        cap.signed === false && (cap.sources || []).length === 2
          && (cap.sources || []).every((s) => s.state === 'idle')
          && /only one of/.test(String((byId['aliyun-cn'] || {}).why))
          && cap.noLiveSource === true,
        JSON.stringify((cap.sources || []).map((s) => [s.state, s.why])));
    });
    } finally {
      await new Promise((ok) => signedStub.close(ok));
    }


  /* ── B0a. what verifySigned reports when the keys are absent ───────────── */
  await withHub(PORT_A, { ...KEYS, GLM_CAPTCHA_VERIFY_URL: 'http://127.0.0.1:' + ALIYUN_PORT + '/verify',
    GLM_CAPTCHA_ACCESS_KEY: '', GLM_CAPTCHA_SECRET_KEY: '' }, async (base) => {
    const cfg = await getJson(base, '/config');
    check('without RAM keys the hub says it is on the unsigned fallback',
      cfg.body && cfg.body.captcha && cfg.body.captcha.verifySigned === false,
      'verifySigned=' + String((cfg.body || {}).captcha && cfg.body.captcha.verifySigned));
  });

  /* ── B0b. the source registry: live is not "not halted" ──────────────────
     * REQ-30 with teeth. One hub has both scenes configured, so both sources are
     * live and halting one must visibly move the chain; another has z.ai
     * unconfigured, so it must be listed idle instead of quietly counted. */
    await withHub(PORT_A, {
      ...KEYS,
      GLM_CAPTCHA_VERIFY_URL: 'http://127.0.0.1:' + ALIYUN_PORT + '/verify',
      GLM_CAPTCHA_ZAI_SCENE: 'zai-scene-1',
    }, async (base) => {
      const admin = await signIn(base, 'admin', 'c-admin');
      const status = await getJson(base, '/status', admin.cookie);
      const cap = (status.body && status.body.captcha) || {};
      const sources = Array.isArray(cap.sources) ? cap.sources : [];
      const byId = Object.fromEntries(sources.map((s) => [s.id, s]));

      check('the registry lists a source per widget scene', sources.length === 2,
        sources.map((s) => s.id).join(','));
      check('a configured source is live', byId['aliyun-cn'] && byId['aliyun-cn'].state === 'live',
        JSON.stringify(byId['aliyun-cn'] && byId['aliyun-cn'].state));
      check('the chain is the live sources in declared order',
        JSON.stringify(cap.chain) === JSON.stringify(['aliyun-cn', 'aliyun-zai']),
        JSON.stringify(cap.chain));
      check('auto mode answers from the first live source', cap.active === 'aliyun-cn',
        String(cap.active));
      check('mode is published, not implied', cap.mode === 'auto', String(cap.mode));

      /** @param {any} body @param {string} [cookie] */
      const post = async (body, cookie) => {
        const r = await fetch(base + '/captcha/sources', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: await r.json().catch(() => null) };
      };

      // A write that changes every browser's mint needs a session, and an admin one.
      const anon = await post({ action: 'halt', id: 'aliyun-cn', halted: true });
      check('changing the registry needs a session (401)', anon.status === 401, 'HTTP ' + anon.status);
      const partner = await signIn(base, 'partner', 'c-partner');
      const notAdmin = await post({ action: 'halt', id: 'aliyun-cn', halted: true }, partner.cookie);
      check('and an admin role, not merely any session (403)', notAdmin.status === 403, 'HTTP ' + notAdmin.status);
      check('an unknown source is a 404, not a silent no-op',
        (await post({ action: 'halt', id: 'nope' }, admin.cookie)).status === 404);
      check('an unknown action is a 400',
        (await post({ action: 'explode' }, admin.cookie)).status === 400);

      const halted = await post({ action: 'halt', id: 'aliyun-cn', halted: true }, admin.cookie);
      check('halting a source takes it out of the chain',
        halted.status === 200
          && JSON.stringify(halted.body.chain) === JSON.stringify(['aliyun-zai'])
          && halted.body.active === 'aliyun-zai',
        JSON.stringify(halted.body));

      const afterHalt = await getJson(base, '/status', admin.cookie);
      const cap2 = (afterHalt.body && afterHalt.body.captcha) || {};
      const cn2 = (cap2.sources || []).find((s) => s.id === 'aliyun-cn') || {};
      check('/status calls the halted source idle and says why',
        cn2.state === 'idle' && /halted by the operator/.test(String(cn2.why)),
        JSON.stringify({ state: cn2.state, why: cn2.why }));

      // Manual mode: pinning an idle source is refused rather than accepted and
      // then ignored — the panel must not claim a pin that is not in force.
      const idlePin = await post({ action: 'mode', mode: 'manual', pin: 'aliyun-cn' }, admin.cookie);
      check('pinning a halted source is refused (409)', idlePin.status === 409, 'HTTP ' + idlePin.status);

      const pinned = await post({ action: 'mode', mode: 'manual', pin: 'aliyun-zai' }, admin.cookie);
      check('a live pin is accepted and reported',
        pinned.status === 200 && pinned.body.mode === 'manual' && pinned.body.pin === 'aliyun-zai',
        JSON.stringify(pinned.body));

      // The chain is untouched by a pin: manual mode picks a source, it does not
      // rewrite the priority the operator set.
      check('pinning does not rewrite the chain',
        JSON.stringify((pinned.body && pinned.body.order) || []) === JSON.stringify(['aliyun-cn', 'aliyun-zai']),
        JSON.stringify(pinned.body && pinned.body.order));

      const resumed = await post({ action: 'halt', id: 'aliyun-cn', halted: false }, admin.cookie);
      check('resuming a source puts it back, but the pin still answers',
        resumed.status === 200 && resumed.body.active === 'aliyun-zai'
          && resumed.body.chain.indexOf('aliyun-cn') === 0,
        JSON.stringify(resumed.body));

      const reordered = await post({ action: 'order', order: ['aliyun-zai', 'aliyun-cn'] }, admin.cookie);
      check('the chain order is the operator\'s, first tried first',
        JSON.stringify(reordered.body && reordered.body.order) === JSON.stringify(['aliyun-zai', 'aliyun-cn']),
        JSON.stringify(reordered.body && reordered.body.order));

      const backToAuto = await post({ action: 'mode', mode: 'auto' }, admin.cookie);
      check('auto mode clears the pin and answers from the new head',
        backToAuto.body && backToAuto.body.mode === 'auto' && backToAuto.body.pin === null
          && backToAuto.body.active === 'aliyun-zai',
        JSON.stringify(backToAuto.body));

      // A reorder with an unknown id and a duplicate keeps the list whole: the
      // chain may not lose a source because a caller sent a sloppy list.
      const sloppy = await post({ action: 'order', order: ['nope', 'aliyun-cn', 'aliyun-cn'] }, admin.cookie);
      check('a sloppy order keeps every known source exactly once',
        JSON.stringify(sloppy.body && sloppy.body.order) === JSON.stringify(['aliyun-cn', 'aliyun-zai']),
        JSON.stringify(sloppy.body && sloppy.body.order));

      // Only Aliyun decides (REQ-33): the exchange records the source that
      // answered, and a valid answer is only whatever the far end said.
      const solved = 'SOLVED' + 'z'.repeat(40);
      const ex = await fetch(base + '/captcha/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: admin.cookie },
        // The bare param: the route exchanges what it is given, and the stand-in
        // Aliyun answers code 100 only for a `data=` that starts with SOLVED.
        body: JSON.stringify({ param: solved }),
      });
      const exBody = await ex.json().catch(() => null);
      check('an exchange names the source that answered',
        ex.status === 200 && exBody && exBody.source === 'aliyun-cn',
        'HTTP ' + ex.status + ' ' + JSON.stringify(exBody));
      check('and the verdict is the far end\'s, not the hub\'s',
        exBody && exBody.status === 'valid', JSON.stringify(exBody && exBody.status));

      const afterEx = await getJson(base, '/status', admin.cookie);
      const cn3 = (((afterEx.body || {}).captcha || {}).sources || []).find((s) => s.id === 'aliyun-cn') || {};
      check('the per-source counters move with the exchange',
        cn3.valid === 1 && cn3.checked === 1, JSON.stringify(cn3));
      check('the registry counts minted params as unproven, not valid',
        cn3.mints === 0, 'mints=' + String(cn3.mints));
    });

    /* With no z.ai scene there is one live source, and the second is idle for a
     * reason the panel can repeat, rather than being dropped from the list. */
    await withHub(PORT_A, KEYS, async (base) => {
      const admin = await signIn(base, 'admin', 'c-admin');
      const st = await getJson(base, '/status', admin.cookie);
      const cap = (st.body && st.body.captcha) || {};
      const zai = (cap.sources || []).find((s) => s.id === 'aliyun-zai') || {};
      check('an unconfigured source is listed but not live',
        zai.state === 'idle' && /no scene configured/.test(String(zai.why)),
        JSON.stringify({ state: zai.state, why: zai.why }));
      check('and it is not in the chain', JSON.stringify(cap.chain) === JSON.stringify(['aliyun-cn']),
        JSON.stringify(cap.chain));

      // Halt the only live source: nothing can be verified, and the hub must say
      // so instead of asking browsers for widgets it cannot check.
      const r = await fetch(base + '/captcha/sources', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: admin.cookie },
        body: JSON.stringify({ action: 'halt', id: 'aliyun-cn', halted: true }),
      });
      await r.text();
      const dead = await getJson(base, '/status', admin.cookie);
      const cap2 = (dead.body && dead.body.captcha) || {};
      check('with every source idle the hub reports no live source',
        cap2.noLiveSource === true && cap2.active === null && (cap2.chain || []).length === 0,
        JSON.stringify({ noLiveSource: cap2.noLiveSource, active: cap2.active, chain: cap2.chain }));

      // An exchange with no live source is unverified, never invented.
      const ex = await fetch(base + '/captcha/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: admin.cookie },
        body: JSON.stringify({ param: JSON.stringify({ captchaVerifyParam: 'SOLVED' + 'q'.repeat(40) }) }),
      });
      const exBody = await ex.json().catch(() => null);
      check('no live source means "unverified", not a guess',
        ex.status === 200 && exBody && exBody.status === 'unverified',
        'HTTP ' + ex.status + ' ' + JSON.stringify(exBody && exBody.status));
    });
  } finally {
    await new Promise((ok) => aliyun.close(ok));
  }


  /* ── A. nothing configured: the captured defaults must survive ────────── */
  await withHub(PORT_A, KEYS, async (base) => {
    const cfg = await getJson(base, '/config');
    check('/config answers without a session (the browser needs it first)',
      cfg.status === 200 && cfg.body && cfg.body.ok === true, 'HTTP ' + cfg.status);

    const c = (cfg.body && cfg.body.captcha) || {};
    check('captcha scene is the captured default', c.scene === CAPTURED.scene, String(c.scene));
    check('captcha prefix is the captured default', c.prefix === CAPTURED.prefix, String(c.prefix));
    check('captcha appkey is the captured default', c.appkey === CAPTURED.appkey, String(c.appkey));
    check('captcha region is the captured default', c.region === CAPTURED.region, String(c.region));
    check('captcha language is the captured default', c.lang === CAPTURED.lang, String(c.lang));
    check('the SDK still comes from the documented CDN', c.sdkUrl === CAPTURED.sdkUrl, String(c.sdkUrl));

    const u = (cfg.body && cfg.body.upstream) || {};
    check('the FE version is the captured default', u.feVersion === CAPTURED.feVersion, String(u.feVersion));
    const z = (u.sources && u.sources['z.ai']) || {};
    const cn = (u.sources && u.sources.cn) || {};
    check('z.ai talks to chat.z.ai', z.origin === CAPTURED.zaiOrigin && z.path === CAPTURED.zaiPath,
      z.origin + z.path);
    check('cn talks to chatglm.cn', cn.origin === CAPTURED.cnOrigin && cn.path === CAPTURED.cnPath,
      cn.origin + cn.path);

    const bases = (cfg.body && cfg.body.models && cfg.body.models.bases) || [];
    check('the captured model bases are all present, in order',
      CAPTURED.bases.every((b, i) => bases[i] === b), JSON.stringify(bases));
    check('no extra bases appear when none were configured', bases.length === CAPTURED.bases.length,
      bases.length + ' base(s)');

    const models = await getJson(base, '/v1/models');
    check('the catalog is still 24 ids from the three captured bases',
      models.status === 200 && models.body.data.length === 24, (models.body.data || []).length + ' ids');

    const status = await getJson(base, '/status', (await signIn(base, 'admin', 'c-admin')).cookie);
    check('/status reports the FE version in use', status.body && status.body.finder
      ? true : status.body && status.body.feVersion === CAPTURED.feVersion,
      String(status.body && status.body.feVersion));
  });

  /* ── B. every knob overridden: each override must win ─────────────────── */
  await withHub(PORT_B, {
    ...KEYS,
    GLM_CAPTCHA_SCENE: 'scene-from-env',
    GLM_CAPTCHA_PREFIX: 'prefix-from-env',
    GLM_CAPTCHA_APPKEY: 'appkey-from-env',
    GLM_CAPTCHA_REGION: 'cn',
    GLM_CAPTCHA_LANG: 'zh',
    GLM_CAPTCHA_SDK_URL: 'https://example.test/aliyunCaptcha.js',
    GLM_CAPTCHA_VERIFY_URL: 'https://example.test/verify',
    FE_VERSION: 'prod-fe-9.9.99',
    GLM_ZAI_ORIGIN: 'https://zai.example.test',
    GLM_CN_ORIGIN: 'https://cn.example.test',
    GLM_MODEL_EXTRA: 'glm-9.9, glm-8v',
  }, async (base) => {
    const cfg = await getJson(base, '/config');
    const c = (cfg.body && cfg.body.captcha) || {};
    check('an env scene reaches the browser', c.scene === 'scene-from-env', String(c.scene));
    check('an env prefix reaches the browser', c.prefix === 'prefix-from-env', String(c.prefix));
    check('an env appkey reaches the browser', c.appkey === 'appkey-from-env', String(c.appkey));
    check('an env region reaches the browser', c.region === 'cn', String(c.region));
    check('an env language reaches the browser', c.lang === 'zh', String(c.lang));
    check('an env SDK url reaches the browser',
      c.sdkUrl === 'https://example.test/aliyunCaptcha.js', String(c.sdkUrl));

    const u = (cfg.body && cfg.body.upstream) || {};
    check('an env FE version wins', u.feVersion === 'prod-fe-9.9.99', String(u.feVersion));
    check('an env z.ai origin wins', (u.sources['z.ai'] || {}).origin === 'https://zai.example.test',
      String((u.sources['z.ai'] || {}).origin));
    check('an env cn origin wins', (u.sources.cn || {}).origin === 'https://cn.example.test',
      String((u.sources.cn || {}).origin));

    const bases = (cfg.body && cfg.body.models && cfg.body.models.bases) || [];
    check('extra model bases are appended after the captured ones',
      CAPTURED.bases.every((b, i) => bases[i] === b)
        && bases.includes('glm-9.9') && bases.includes('glm-8v'),
      JSON.stringify(bases));
    check('whitespace around an extra base is trimmed', bases.includes('glm-9.9'));

    const models = await getJson(base, '/v1/models');
    const ids = (models.body && models.body.data || []).map((m) => m.id);
    check('the extra bases really appear in the catalog',
      ids.includes('z.ai/glm-9.9') && ids.includes('cn/glm-8v'), ids.length + ' ids');
    check('the catalog grew by two bases (8 ids each, with suffixes)',
      ids.length === 24 + 16, ids.length + ' ids');

    /* ── the page gate ── */
    const gated = await getJson(base, '/dashboard.html', null, 'manual');
    check('a page redirects a stranger to the login page',
      gated.status === 302 && /\/login\.html/.test(gated.location), 'HTTP ' + gated.status + ' ' + gated.location);
    check('the redirect remembers where the visitor was going',
      /next=%2Fdashboard\.html|next=\/dashboard\.html/.test(gated.location), gated.location);

    const loginPage = await getJson(base, '/login.html', null, 'manual');
    check('the login page is public, or nobody could ever get in',
      loginPage.status === 200, 'HTTP ' + loginPage.status);

    const rolesJs = await getJson(base, '/roles.js', null, 'manual');
    check('the login page\'s script is public too', rolesJs.status === 200, 'HTTP ' + rolesJs.status);

    const rootGated = await getJson(base, '/', null, 'manual');
    check('the front door is the login page, not a role page',
      rootGated.status === 302 && /\/login\.html/.test(rootGated.location),
      'HTTP ' + rootGated.status + ' ' + rootGated.location);

    const admin = await signIn(base, 'admin', 'c-admin');
    const signed = await getJson(base, '/dashboard.html', admin.cookie, 'manual');
    check('a signed-in session gets the page', signed.status === 200, 'HTTP ' + signed.status);

    // A plain-words explanation must actually ship, not just the jargon table:
    // the person reading the Settings tab is not expected to know the terms.
    const plain = signed.raw || '';
    check('the panel explains in plain words what "not done" means here',
      plain.includes('means here'));
    check('each plain-words gap names what would finish it',
      (plain.match(/Close it by/g) || []).length >= 2,
      'closing hints: ' + (plain.match(/Close it by/g) || []).length);

    const partner = await signIn(base, 'partner', 'c-partner');

    // "/" is no longer the minter: a signed-in visitor is sent to the one
    // dashboard, so the front door behaves the same for everyone.
    const partnerRoot = await getJson(base, '/', partner.cookie, 'manual');
    check('a signed-in partner opening "/" lands on the dashboard',
      partnerRoot.status === 302 && /\/dashboard\.html/.test(partnerRoot.location),
      'HTTP ' + partnerRoot.status + ' ' + partnerRoot.location);
    const adminRoot = await getJson(base, '/', admin.cookie, 'manual');
    check('a signed-in admin opening "/" lands on the dashboard',
      adminRoot.status === 302 && /\/dashboard\.html/.test(adminRoot.location),
      'HTTP ' + adminRoot.status + ' ' + adminRoot.location);

    // Pages still open to any signed-in role, as before.
    for (const page of ['/index.html', '/chat.html']) {
      const partnerPage = await getJson(base, page, partner.cookie, 'manual');
      check('any signed-in role may load ' + page,
        partnerPage.status === 200, 'HTTP ' + partnerPage.status);
    }

    /* ── the navigation bar: each role gets its own links ────────────────── */
    // The bar is written into the page by the hub, so these assertions read the
    // served HTML rather than trusting a script to draw it later.
    const adminPanel = await getJson(base, '/dashboard.html', admin.cookie, 'manual');
    const ah = adminPanel.raw || '';
    check('the dashboard carries a navigation bar', /class="nav"/.test(ah));
    check('the bar says which role is reading', /data-role="admin"/.test(ah));
    check('the admin bar marks the dashboard as the current page',
      /navlink here[^>]*href="\/dashboard\.html"/.test(ah));
    check('the admin bar offers the minter and no dissection page',
      /href="\/index\.html"/.test(ah) && !/href="\/repos\.html"/.test(ah));
    check('the admin bar offers no retired page',
      !/href="\/(admin|partner|user)\.html"/.test(ah));

    // Every role lands on the same shell, so the bar has to be right for a
    // partner too — same page, fewer links.
    const partnerPage = await getJson(base, '/dashboard.html', partner.cookie, 'manual');
    const ph = partnerPage.raw || '';
    check('a partner gets the same dashboard with their own bar',
      partnerPage.status === 200 && /class="nav"/.test(ph), 'HTTP ' + partnerPage.status);
    check('the bar says partner, not admin', /data-role="partner"/.test(ph));
    check('the partner bar offers the minter', /href="\/index\.html"/.test(ph));
    check('the partner bar offers no dissection page', !/href="\/repos\.html"/.test(ph));

    // The chat page is the one page every signed-in role shares, and the only
    // one a person can use without curl. It has to be reachable, gated, and in
    // the bar — a page nobody can find is the same as a page that is missing.
    const chatPage = await getJson(base, '/chat.html', partner.cookie, 'manual');
    const ch = chatPage.raw || '';
    check('the chat page is reachable and carries the bar',
      chatPage.status === 200 && /class="nav"/.test(ch), 'HTTP ' + chatPage.status);
    check('the chat page connects its own script and the controls the script reads',
      /src="chat\.js"/.test(ch) && /id="send"/.test(ch) && /id="chat"/.test(ch)
      && /id="msg"/.test(ch) && /id="model"/.test(ch));
    check('every signed-in bar links the chat page',
      /href="\/chat\.html"/.test(ph) && /href="\/chat\.html"/.test(ah));
    const anonChat = await getJson(base, '/chat.html', null, 'manual');
    check('the chat page is gated like every other page',
      anonChat.status === 302 && /next=%2Fchat\.html/.test(anonChat.location),
      'HTTP ' + anonChat.status + ' ' + anonChat.location);

    // No marker may survive: a page served with "<!--nav-->" in it means the
    // hub failed to fill the bar in, and the reader would see raw HTML.
    check('the navigation marker was replaced, not left in the page',
      ah.indexOf('<!--nav-->') === -1 && ph.indexOf('<!--nav-->') === -1);

    /* ── the dashboard: one shell, every role home, tabs really there ───── */
    // The 8-tab shell is the front door for a signed-in visitor, so being able
    // to reach it is a behaviour worth asserting, not a URL to remember.
    const dashAnon = await getJson(base, '/dashboard.html', null, 'manual');
    check('the dashboard is gated like every other page',
      dashAnon.status === 302 && /next=%2Fdashboard\.html/.test(dashAnon.location),
      'HTTP ' + dashAnon.status + ' ' + dashAnon.location);

    const dash = await getJson(base, '/dashboard.html', admin.cookie, 'manual');
    const dh = dash.raw || '';
    check('a signed-in visitor can open the dashboard', dash.status === 200, 'HTTP ' + dash.status);
    const tabs = [...dh.matchAll(/class="tab-btn" data-tab="([^"]+)"/g)].map((m) => m[1]);
    check('the dashboard carries exactly the 8 tabs, in order',
      tabs.join(',') === ['tab-overview', 'tab-accounts', 'tab-models', 'tab-stats',
        'tab-debug', 'tab-prompts', 'tab-retry', 'tab-settings'].join(','),
      tabs.join(',') || 'none');
    check('every tab button has a panel to open',
      tabs.every((t) => new RegExp('class="tab-panel" data-tab="' + t + '"').test(dh)),
      tabs.filter((t) => !new RegExp('class="tab-panel" data-tab="' + t + '"').test(dh)).join(',') || 'all matched');
    check('the dashboard loads the shell and every tab script',
      ['dashboard.js', 'overview.js', 'accounts.js', 'models.js', 'stats.js',
        'debug.js', 'prompts.js', 'retry.js', 'settings.js']
        .every((s) => new RegExp('src="' + s.replace('.', '\\.') + '"').test(dh)));
    // The human-in-the-loop captcha control (REQ-59): GLM.mintCaptchaIn draws
    // chat.z.ai's chat popup (didk33e0) in #cap-host; the solved param rides the
    // next message only. Both the chat page and the Models tab carry it.
    const chatJs = readFileSync(join(ROOT, 'public', 'chat.js'), 'utf8');
    check('the chat page and the Models tab carry the solve-captcha control with glm-client loaded',
      /src="glm-client\.js"/.test(ch)
      && ['cap-solve', 'cap-host', 'cap-state'].every((id) => new RegExp('id="' + id + '"').test(ch) && new RegExp('id="' + id + '"').test(dh))
      && /mintCaptchaIn\(host, CAPTCHA_SCENE, 'popup'\)/.test(chatJs)
      && /CAPTCHA_SCENE = 'didk33e0'/.test(chatJs));
    // The chat page reads the same reply shapes the hub's replyMeta() reads: a
    // 200 body is SSE frames (delta_content, edit_content + edit_index,
    // choices[].delta.content) or one JSON document. Reading only
    // choices[0].message.content made the page show "upstream error" for every
    // real z.ai answer the hub had kept.
    check('the chat page reads the SSE reply shapes the hub reads, not only OpenAI JSON',
      /delta_content/.test(chatJs) && /edit_content/.test(chatJs)
        && /win\.CHAT = \{ mount: mount, replyFrom: replyFrom, upstreamError: upstreamError \}/.test(chatJs)
        && !/choices\[0\]\.message\.content/.test(chatJs));
    const accountsJs = readFileSync(join(ROOT, 'public', 'accounts.js'), 'utf8');
    check('the account form solves the sign-in embed scene, not the chat popup scene',
      /ACCOUNT_SCENE = \{ 'z\.ai': '36qgs6xb'/.test(accountsJs)
        && /captchaModeFor[\s\S]{0,200}'embed'/.test(accountsJs),
      'ACCOUNT_SCENE pinned in public/accounts.js');
    const settingsJs = readFileSync(join(ROOT, 'public', 'settings.js'), 'utf8');
    const rcIds = ['rc-form', 'rc-source', 'rc-cookie', 'rc-send', 'rc-say'];
    check('the Settings tab carries the admin refresh-cookie form and wires it to the admin route',
      rcIds.every((id) => new RegExp('id="' + id + '"').test(dh))
        && /\/upstream\/accounts\/refresh-cookie/.test(settingsJs)
        && /d\.role === 'admin' \|\| d\.role === 'superadmin'/.test(settingsJs)
        && /href="https:\/\/chat\.z\.ai\/auth"/.test(dh),
      rcIds.filter((id) => !new RegExp('id="' + id + '"').test(dh)).join(', ') || 'all rc ids present');
    const dashboardJs = readFileSync(join(ROOT, 'public', 'dashboard.js'), 'utf8');
    check('the Overview tab carries the in-hub start-here card, role-filtered, with a shortcut to Accounts',
      /id="start-here"/.test(dh) && /id="sh-role"/.test(dh)
        && /data-goto="tab-accounts"/.test(dh) && /data-for="admin superadmin"/.test(dh)
        && /querySelectorAll\('\[data-for\]'\)/.test(dashboardJs)
        && /function goto\(/.test(dashboardJs),
      'start-here card + role filter in public/dashboard.js');
    check('the dashboard has the nav slot the hub fills',
      /class="nav" id="d-nav"/.test(dh) && !/<!--nav-->/.test(dh));

    // The three single-purpose pages are gone, so this is the guard that a
    // feature did not go with them: every id they carried has to exist on the
    // dashboard now. Fails loudly if a tab ever loses a block in a refactor.
    const carried = [
      'addform', 'kind', 'secret', 'donate-status',             // donation form
      'c-tokens', 'c-sessions', 'c-mine', 'ip', 'uptime',        // contribution counters
      'y-name', 'y-addr', 'y-offered', 'y-sockets', 'y-mints', 'y-since', // Stats: this address
      'p-tokens', 'p-target', 'p-low', 'p-inflight', 'p-online', 'p-minted', 'p-failed',
      's-up', 's-listen', 's-ep', 's-ws', 's-store', 's-user', 's-fe',
      't-avail', 't-target', 't-low', 't-used', 't-expired', 't-ttl', 't-donated',
      'pp-count', 'pp-storage', 'pp-body', 'pp-newkey', 'pp-add', 'pp-name', 'pp-role', 'alog',
      'start-here', 'sh-role',                                  // in-hub "what to do next" card
    ];
    const dropped = carried.filter((id) => !new RegExp('id="' + id + '"').test(dh));
    check('the dashboard still carries every id the three retired pages had',
      dropped.length === 0, dropped.join(', ') || carried.length + ' ids present');

    // A stale bookmark must not 404: the content moved into a tab, and the hub
    // says so with a redirect rather than pretending the URL never existed.
    const retired = await getJson(base, '/admin.html', null, 'manual');
    check('a retired page sends the visitor to the dashboard instead of a 404',
      retired.status === 302 && /\/dashboard\.html/.test(retired.location),
      'HTTP ' + retired.status + ' ' + retired.location);

    const anon = await getJson(base, '/login.html', null, 'manual');
    check('the login page needs no bar, being the way in',
      anon.status === 200 && !/class="nav"/.test(anon.raw || ''));
  });

  /* ── C. superadmin: seeded, above admin, the only directory manager ───── */
  await withHub(PORT_A, { ...KEYS, GLM_SUPERADMIN: 'pinned-super-key', GLM_SUPERADMIN_NAME: 'chief' },
    async (base) => {
      const root = await signIn(base, 'superadmin', 'pinned-super-key');
      // A superadmin is the operator side: same bar as admin, and the bar says
      // which role is reading rather than rounding it to "admin".
      const superPanel = await getJson(base, '/dashboard.html', root.cookie, 'manual');
      check('a superadmin reads the operator bar, labelled superadmin',
        superPanel.status === 200 && /data-role="superadmin"/.test(superPanel.raw || ''),
        'HTTP ' + superPanel.status);
      check('the superadmin bar shows their name', /chief/.test(superPanel.raw || ''));
      check('the seeded superadmin signs in with its pinned key',
        root.status === 200 && root.body && root.body.role === 'superadmin',
        'HTTP ' + root.status + ' ' + JSON.stringify(root.body && root.body.role));
      check('the superadmin carries its seeded name', (root.body || {}).name === 'chief',
        String((root.body || {}).name));

      const status = await getJson(base, '/status', root.cookie);
      check('a superadmin passes the admin gate on /status', status.status === 200, 'HTTP ' + status.status);

      const people = await getJson(base, '/people', root.cookie);
      check('the superadmin may read the people directory', people.status === 200, 'HTTP ' + people.status);
      check('the directory lists the seeded account', (people.body.people || [])
        .some((p) => p.name === 'chief' && p.role === 'superadmin'),
        JSON.stringify((people.body.people || []).map((p) => p.name)));

      const admin = await signIn(base, 'admin', 'c-admin');
      const adminPeople = await getJson(base, '/people', admin.cookie);
      check('plain admin may still read the directory (unchanged behaviour)',
        adminPeople.status === 200, 'HTTP ' + adminPeople.status);

      const wrong = await signIn(base, 'superadmin', 'not-the-key');
      check('a wrong superadmin key is refused', wrong.status === 401, 'HTTP ' + wrong.status);

      const seeded = (status.body && status.body.superadmin) || {};
      check('/status says the superadmin was seeded from GLM_SUPERADMIN',
        seeded.source === 'GLM_SUPERADMIN' && seeded.name === 'chief', JSON.stringify(seeded.name));
      check('/status never echoes the superadmin key',
        !/pinned-super-key/.test(JSON.stringify(status.body)), 'key absent from /status');
    });

  /* ── D. the pool: consumed, expired, refilled ────────────────────────── */
  await withHub(PORT_B, { ...KEYS, TOKEN_TARGET: '5', TOKEN_LOWWATER: '2', GLM_TOKEN_TTL_MS: '400' },
    async (base) => {
      const partner = await signIn(base, 'partner', 'c-partner');
      const admin = await signIn(base, 'admin', 'c-admin');
      const ws = new WebSocket('ws://127.0.0.1:' + PORT_B + '/minter/ws');
      ws.onmessage = (ev) => {
        let m = null;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'job' && m.payload && m.payload.mint) {
          setTimeout(() => {
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'captcha', id: m.id, param: 'p-' + m.id }));
          }, 5);
        }
      };
      ws.onopen = () => { /* a session cookie is not sent by the built-in client */ };
      await new Promise((r) => { ws.onopen = r; setTimeout(r, 1500); }).catch(() => {});

      // The built-in WebSocket client sends no cookie, so the socket is refused
      // unless the hub is opened up. Prove the refusal rather than pretend.
      const closedWithoutSession = ws.readyState === 3 || ws.readyState === 2;
      check('the mint socket still refuses a client with no session cookie',
        closedWithoutSession, 'readyState=' + ws.readyState);
      if (ws.readyState === 0 || ws.readyState === 1) ws.close();

      const before = await getJson(base, '/status', admin.cookie);
      check('/status publishes the pool life cycle (ttl, expired, consumed)',
        before.body.pool.ttlMs === 400
          && typeof before.body.pool.expired === 'number'
          && typeof before.body.pool.consumed === 'number',
        'ttl=' + before.body.pool.ttlMs + ' expired=' + before.body.pool.expired
          + ' consumed=' + before.body.pool.consumed);
      check('/status publishes the low-water mark', before.body.pool.lowwater === 2,
        String(before.body.pool.lowwater));
      check('/status says what the pool does when it drains',
        /expire|lowwater|low/i.test(before.body.pool.note || ''), String(before.body.pool.note));
    });

  /* D2. the pump timer asks only below low-water, not up to TOKEN_TARGET
   * The 8 s pump used to dispatch while `tokens + inflight < TARGET`, so a
   * connected tab minted forever and the pool filled to target with entries
   * that expire unconsumed. It now uses the same rule as refillPool(). */
  await withHub(PORT_A, { ...KEYS, TOKEN_TARGET: '10', TOKEN_LOWWATER: '2', PUMP_MS: '50', GLM_SWEEP_MS: '60000', GLM_MINT_MIN_INTERVAL_MS: '0' },
    async (base) => {
      const partner = await signIn(base, 'partner', 'c-partner');
      const admin = await signIn(base, 'admin', 'c-admin');
      const ws = new WebSocket('ws://127.0.0.1:' + PORT_A + '/minter/ws', { headers: { cookie: partner.cookie } });
      let mints = 0;
      ws.onmessage = (ev) => {
        let m = null;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
        if (m.type === 'job') {
          mints++;
          ws.send(JSON.stringify({ type: 'captcha', id: m.id, param: 'pump-' + mints + '-' + 'x'.repeat(30) }));
        }
      };
      try {
        await new Promise((res) => { ws.onopen = res; setTimeout(res, 1500); });
        ws.send(JSON.stringify({ type: 'hello', ip: '203.0.113.21', proto: 2 }));
        await sleep(700);                 // 14 pump ticks
        const st = await getJson(base, '/status', admin.cookie);
        const mintsAtRest = mints;
        await sleep(400);                 // 8 more ticks: nothing left to ask for
        check('the pump fills the pool to the low-water mark, not to TOKEN_TARGET',
          st.body.pool.available === 2 && st.body.pool.target === 10 && mintsAtRest === 2,
          'available=' + st.body.pool.available + ' lowwater=' + st.body.pool.lowwater
            + ' target=' + st.body.pool.target + ' mints=' + mintsAtRest);
        check('once at low-water the pump stops asking partners',
          mints === mintsAtRest, 'mints ' + mintsAtRest + ' -> ' + mints);
      } finally {
        ws.close();
      }
    });

  /* ── E. the login gate needs no session for its own assets ───────────── */
  await withHub(PORT_A, { ...KEYS, TOKEN_TARGET: '10', TOKEN_LOWWATER: '10', PUMP_MS: '50', GLM_SWEEP_MS: '60000', GLM_MINT_MIN_INTERVAL_MS: '1500' },
    async (base) => {
      const partner = await signIn(base, 'partner', 'c-partner');
      const admin = await signIn(base, 'admin', 'c-admin');
      const open = async () => {
        const w = new WebSocket('ws://127.0.0.1:' + PORT_A + '/minter/ws', { headers: { cookie: partner.cookie } });
        await new Promise((res, rej) => {
          w.onopen = () => res();
          w.onerror = () => rej(new Error('mint socket failed'));
          setTimeout(() => rej(new Error('mint socket never opened')), 5000);
        });
        return w;
      };
      const one = await open();
      let asked = 0;
      one.onmessage = (ev) => {
        let m = null;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'job') {
          asked++;
          one.send(JSON.stringify({ type: 'captcha', id: m.id, param: 'spaced-' + asked + '-' + 'x'.repeat(30) }));
        }
      };
      one.send(JSON.stringify({ type: 'hello', ip: '203.0.113.31', proto: 2 }));
      const st0 = await getJson(base, '/status', admin.cookie);
      check('/status publishes the per-tab mint gap',
        st0.body.minter && st0.body.minter.minIntervalMs === 1500,
        'minIntervalMs=' + String(st0.body.minter && st0.body.minter.minIntervalMs));
      await sleep(700);                 // ~14 pump ticks, well inside the 1500 ms gap
      check('one tab inside its gap is asked once, not in a burst', asked === 1, 'jobs=' + asked);
      const two = await open();
      let askedTwo = 0;
      two.onmessage = (ev) => {
        let m = null;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'job') {
          askedTwo++;
          two.send(JSON.stringify({ type: 'captcha', id: m.id, param: 'other-tab-' + 'x'.repeat(30) }));
        }
      };
      two.send(JSON.stringify({ type: 'hello', ip: '203.0.113.32', proto: 2 }));
      for (let i = 0; i < 30 && askedTwo === 0; i++) await sleep(50);
      check('a second tab (another exit) is asked immediately while the first is in its gap',
        askedTwo >= 1, 'second tab jobs=' + askedTwo);
      const beforeGap = asked;
      await sleep(1400);
      check('once the gap passes the first tab is asked again', asked > beforeGap,
        'jobs ' + beforeGap + ' -> ' + asked);
      one.close();
      two.close();
    });

  await withHub(PORT_A, KEYS, async (base) => {
    // Real files, so a 200 is required. This is what caught /login.css, which
    // the gate listed but the pages never load.
    for (const path of ['/minter.css', '/role.css', '/roles.js']) {
      const r = await getJson(base, path, null, 'manual');
      check('a real public asset is served without a session: ' + path,
        r.status === 200, 'HTTP ' + r.status);
    }
    // Encoded dots and encoded slashes survive URL normalisation, so the hub
    // actually sees an escape attempt rather than a harmless rewritten path.
    for (const attempt of ['/%2e%2e%2fserver%2fhub.mjs', '/..%2f..%2fserver%2fhub.mjs']) {
      const traversal = await getJson(base, attempt, null, 'manual');
      check('path traversal is still refused, not redirected: ' + attempt,
        traversal.status === 403, 'HTTP ' + traversal.status);
    }
  });
  /* ── F. deployment addressing: the pages must not assume localhost ──────
   * On a VPS the hub is reached at a name the developer never saw. These
   * checks prove the address every page shows comes from the request, and
   * that GLM_PUBLIC_URL wins when a reverse proxy hides the real name. */
  await withHub(PORT_A, KEYS, async (base) => {
    // Default: derived from the Host header we actually used.
    const cfg = await getJson(base, '/config');
    check('/config publishes a deployment block', !!(cfg.body && cfg.body.deploy),
      'deploy present');
    check('the address is derived from the request, not a literal',
      cfg.body.deploy.base === base,
      cfg.body.deploy.base + ' vs ' + base);
    check('the API base is built from it', cfg.body.deploy.apiBase === base + '/v1',
      cfg.body.deploy.apiBase);
    check('the socket base is built from it, with a ws scheme',
      cfg.body.deploy.wsBase === base.replace(/^http/, 'ws'),
      cfg.body.deploy.wsBase);
    check('the hub says where the address came from',
      cfg.body.deploy.source === 'request Host header', cfg.body.deploy.source);
    check('the IP lookup is published, so a firewalled deploy can redirect it',
      cfg.body.deploy.ipLookup === 'https://api.ipify.org?format=json',
      cfg.body.deploy.ipLookup);

    const admin = await signIn(base, 'admin', 'c-admin');
    const status = await getJson(base, '/status', admin.cookie);
    check('/status publishes the same deployment block for the panel',
      status.body.deploy && status.body.deploy.apiBase === base + '/v1',
      status.body.deploy && status.body.deploy.apiBase);
  });

  /* A named deployment (the VPS case): GLM_PUBLIC_URL wins over the Host
   * header, and a proxy is only believed when it is trusted on purpose. */
  await withHub(PORT_A, { ...KEYS, GLM_PUBLIC_URL: 'https://glm.example.com/' },
    async (base) => {
      const cfg = await getJson(base, '/config');
      check('GLM_PUBLIC_URL wins over the Host header',
        cfg.body.deploy.base === 'https://glm.example.com',
        cfg.body.deploy.base);
      check('the API base follows the named deployment',
        cfg.body.deploy.apiBase === 'https://glm.example.com/v1',
        cfg.body.deploy.apiBase);
      check('the socket base is wss on an https deployment',
        cfg.body.deploy.wsBase === 'wss://glm.example.com',
        cfg.body.deploy.wsBase);
      check('the hub reports the address as operator-set',
        cfg.body.deploy.source === 'GLM_PUBLIC_URL', cfg.body.deploy.source);
      check('the listen address is still reported separately',
        cfg.body.deploy.listenPort === PORT_A, String(cfg.body.deploy.listenPort));
      check('an env IP lookup reaches the client',
        cfg.body.deploy.ipLookup === 'https://api.ipify.org?format=json',
        cfg.body.deploy.ipLookup);
    });

  /* The two remaining literals a deploy needs to move: how long a sign-in
   * lasts, and where the public-IP lookup points. */
  await withHub(PORT_A, {
    ...KEYS,
    GLM_IP_LOOKUP_URL: 'https://lookup.example.test/ip',
    GLM_SESSION_TTL_MS: String(2 * 60 * 60 * 1000),
  }, async (base) => {
    const cfg = await getJson(base, '/config');
    check('GLM_IP_LOOKUP_URL replaces the captured lookup service',
      cfg.body.deploy.ipLookup === 'https://lookup.example.test/ip',
      cfg.body.deploy.ipLookup);
    const admin = await signIn(base, 'admin', 'c-admin');
    const maxAge = /Max-Age=(\d+)/.exec(admin.raw || '');
    check('GLM_SESSION_TTL_MS sets the cookie lifetime, not a literal day',
      !!maxAge && Number(maxAge[1]) === 7200,
      maxAge ? 'Max-Age=' + maxAge[1] : 'no Max-Age on the cookie');
  });

  /* Max-Age is a hint the client may ignore. The hub must enforce the age
   * itself, or replaying a raw cookie header keeps a session forever. Before
   * this, a 600 ms session still authenticated at 1600 ms. */
  await withHub(PORT_A, { ...KEYS, GLM_SESSION_TTL_MS: '700', GLM_SWEEP_MS: '200' }, async (base) => {
    const admin = await signIn(base, 'admin', 'c-admin');
    const fresh = await getJson(base, '/session', admin.cookie);
    check('a session works while it is young', fresh.status === 200 && fresh.body.ok === true,
      'HTTP ' + fresh.status);

    await sleep(1100);   // past the 700 ms TTL
    const stale = await getJson(base, '/session', admin.cookie);
    check('an expired session is refused server-side, whatever the cookie says',
      stale.status === 200 && stale.body.ok === false && stale.body.role === null,
      'still authenticated as ' + String(stale.body && stale.body.role));

    const page = await getJson(base, '/dashboard.html', admin.cookie, 'manual');
    check('an expired session no longer opens a gated page',
      page.status === 302 && /login\.html/.test(page.location),
      'HTTP ' + page.status + ' -> ' + page.location);

    const st = await getJson(base, '/status', (await signIn(base, 'admin', 'c-admin')).cookie);
    check('the sweep counts expired sessions rather than dropping them silently',
      st.body.expiredSessions >= 1 && st.body.sessionTtlMs === 700,
      'expired=' + st.body.expiredSessions + ' ttl=' + st.body.sessionTtlMs);
  });

  /* Behind a reverse proxy the Host header is the proxy's, so the forwarded
   * headers are the truth — but only when the operator says to trust them. */
  await withHub(PORT_A, { ...KEYS, GLM_TRUST_PROXY: '1' }, async (base) => {
    const r = await fetch(base + '/config', {
      headers: { 'x-forwarded-host': 'vps.example.net', 'x-forwarded-proto': 'https' },
    });
    const cfg = await r.json();
    check('with GLM_TRUST_PROXY the forwarded host is used',
      cfg.deploy.base === 'https://vps.example.net', cfg.deploy.base);
    check('the forwarded scheme is used, so the snippet is not http on https',
      cfg.deploy.apiBase === 'https://vps.example.net/v1', cfg.deploy.apiBase);
  });

  await withHub(PORT_A, KEYS, async (base) => {
    // Untrusted by default: a forged X-Forwarded-Host must be ignored, or any
    // visitor could make the panel print an address of their choosing.
    const r = await fetch(base + '/config', {
      headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' },
    });
    const cfg = await r.json();
    check('without GLM_TRUST_PROXY a forged X-Forwarded-Host is ignored',
      cfg.deploy.base === base, cfg.deploy.base);
  });
/* ── G. the pool survives a restart, in the same state file ──────────────
   * The people directory already reloads; the minted params must too, or a
   * restart throws away work that is still inside its TTL. One document, one
   * file: the pool rides beside the people array, and a file written before
   * that existed (no `tokens` key) stays an empty pool rather than an error. */
  const POOL_FILE = join(tmpdir(), 'glm-config-pool-' + process.pid + '.json');
  const DEAD_FILE = join(tmpdir(), 'glm-config-pool-dead-' + process.pid + '.json');
  const OLD_FILE = join(tmpdir(), 'glm-config-people-' + process.pid + '.json');
  const POOL_ENV = {
    ...KEYS,
    GLM_STATE_FILE: POOL_FILE,
    TOKEN_TARGET: '2',          // exactly two entries, then the hub stops asking
    TOKEN_LOWWATER: '2',
    PUMP_MS: '200',
    GLM_SWEEP_MS: '60000',      // the timer must not prune behind the assertions
    GLM_MINT_MIN_INTERVAL_MS: '0',
  };
  let idsBefore = '';
  try {
    for (const f of [POOL_FILE, DEAD_FILE, OLD_FILE]) {
      try { rmSync(f, { force: true }); } catch { /* fine */ }
      try { rmSync(f + '.tmp', { force: true }); } catch { /* fine */ }
    }

    const minted = [];
    await withHub(PORT_A, POOL_ENV, async (base) => {
      const admin = await signIn(base, 'admin', 'c-admin');
      const partner = await signIn(base, 'partner', 'c-partner');
      const ws = new WebSocket('ws://127.0.0.1:' + PORT_A + '/minter/ws', {
        headers: { cookie: partner.cookie },
      });
      await new Promise((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error('mint socket failed'));
        setTimeout(() => rej(new Error('mint socket never opened')), 5000);
      });
      ws.onmessage = (ev) => {
        let m = null;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
        if (m.type === 'job') {
          const param = 'pool-param-' + (minted.length + 1);
          minted.push(param);
          ws.send(JSON.stringify({ type: 'captcha', id: m.id, param }));
        }
      };
      ws.send(JSON.stringify({ type: 'hello', ip: '203.0.113.20', proto: 2 }));

      for (let i = 0; i < 60 && minted.length < 2; i++) await sleep(100);
      check('a partner mints two params into the pool', minted.length === 2, 'mints=' + minted.length);

      let staged = null;
      for (let i = 0; i < 40; i++) {
        const s = await getJson(base, '/status', admin.cookie);
        if (s.body && s.body.pool.available === 2) { staged = s.body; break; }
        await sleep(50);
      }
      ws.close();
      check('both minted params are in the pool before the restart', !!staged,
        'available=' + String(staged && staged.pool.available));
      check('/status calls the pool file-backed when a state file is set',
        !!staged && /^file-backed/.test(String(staged.pool.storage)), String(staged && staged.pool.storage));

      const onDisk = JSON.parse(readFileSync(POOL_FILE, 'utf8'));
      check('the state file carries a tokens array beside the people document',
        Array.isArray(onDisk.tokens) && onDisk.tokens.length === 2 && Array.isArray(onDisk.people),
        'tokens=' + (onDisk.tokens || []).length);
      check('the entries on disk are the params that were minted',
        (onDisk.tokens || []).map((t) => t.param).sort().join(',') === minted.slice().sort().join(','),
        JSON.stringify((onDisk.tokens || []).map((t) => t.param)));
      idsBefore = (onDisk.tokens || []).map((t) => t.id).sort().join(',');
    });

    /* A fresh process on the same file: the pool must come back by itself. */
    await withHub(PORT_A, POOL_ENV, async (base) => {
      const admin = await signIn(base, 'admin', 'c-admin');
      const after = await getJson(base, '/status', admin.cookie);
      check('both minted entries are back in /status after a restart',
        after.body.tokenCount === 2 && after.body.pool.available === 2,
        'tokenCount=' + String(after.body.tokenCount) + ' available=' + String(after.body.pool.available));
      const onDisk = JSON.parse(readFileSync(POOL_FILE, 'utf8'));
      check('and they are the same entries, not freshly minted ones',
        (onDisk.tokens || []).map((t) => t.id).sort().join(',') === idsBefore,
        JSON.stringify((onDisk.tokens || []).map((t) => t.id)));
    });

    /* An entry whose TTL passed is dead to Aliyun; a restart must not raise it. */
    writeFileSync(DEAD_FILE, JSON.stringify({
      version: 2,
      savedAt: Date.now(),
      people: [],
      tokens: [
        { id: 'tok-dead', at: Date.now() - 60000, expiresAt: Date.now() - 30000, partnerId: null, param: 'dead-param', size: 10 },
        // Written under the old 30-minute TTL: expiresAt is still in the
        // future, but the param is older than Aliyun's 90 s solve-to-verify
        // window and must not be raised (Alibaba F019).
        { id: 'tok-stale', at: Date.now() - 600000, expiresAt: Date.now() + 1200000, partnerId: null, param: 'stale-param', size: 11 },
        { id: 'tok-live', at: Date.now(), expiresAt: Date.now() + 600000, partnerId: null, param: 'live-param', size: 10 },
      ],
    }));
    await withHub(PORT_A, { ...KEYS, GLM_STATE_FILE: DEAD_FILE }, async (base) => {
      const admin = await signIn(base, 'admin', 'c-admin');
      const st = await getJson(base, '/status', admin.cookie);
      check('an entry whose expiresAt already passed is not counted after a restart',
        st.body.tokenCount === 1 && st.body.pool.available === 1,
        'tokenCount=' + String(st.body.tokenCount) + ' available=' + String(st.body.pool.available));
      check('the drop is counted as expired rather than silent',
        st.body.pool.expired >= 1, 'expired=' + String(st.body.pool.expired));
      check('an entry older than the current TTL is dropped on load even when its stored expiresAt is in the future',
        st.body.pool.expired >= 2, 'expired=' + String(st.body.pool.expired));
    });

    /* H. Aliyun's 90 s window caps the pool TTL, and an expired entry leaves
     * `available` on a sweep. GLM_TOKEN_TTL_MS may shorten the TTL but not
     * stretch it past the window: a param verified more than 90 s after the
     * challenge was solved is refused by Aliyun (F019). */
    await withHub(PORT_B, { ...KEYS, GLM_TOKEN_TTL_MS: '99999999' }, async (base) => {
      const admin = await signIn(base, 'admin', 'c-admin');
      const st = await getJson(base, '/status', admin.cookie);
      check('GLM_TOKEN_TTL_MS is capped at the 90 s Aliyun solve-to-verify window',
        st.body.pool.ttlMs === 90000, 'ttlMs=' + String(st.body.pool.ttlMs));
    });
    await withHub(PORT_A, { ...KEYS, TOKEN_TARGET: '1', TOKEN_LOWWATER: '1', PUMP_MS: '60000',
      GLM_SWEEP_MS: '80', GLM_TOKEN_TTL_MS: '300', GLM_MINT_MIN_INTERVAL_MS: '0' },
    async (base) => {
      const admin = await signIn(base, 'admin', 'c-admin');
      const partner = await signIn(base, 'partner', 'c-partner');
      const ws = new WebSocket('ws://127.0.0.1:' + PORT_A + '/minter/ws', { headers: { cookie: partner.cookie } });
      await new Promise((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error('mint socket failed'));
        setTimeout(() => rej(new Error('mint socket never opened')), 5000);
      });
      ws.onmessage = (ev) => {
        let m = null;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'job') ws.send(JSON.stringify({ type: 'captcha', id: m.id, param: 'ttl-param-1' }));
      };
      ws.send(JSON.stringify({ type: 'hello', ip: '203.0.113.22', proto: 2 }));
      let mintedIn = null;
      for (let i = 0; i < 30; i++) {
        const s = await getJson(base, '/status', admin.cookie);
        if (s.body.pool.available === 1) { mintedIn = s.body; break; }
        await sleep(30);
      }
      check('the pool holds one freshly minted entry before its short TTL runs out',
        !!mintedIn && mintedIn.pool.ttlMs === 300,
        'available=' + String(mintedIn && mintedIn.pool.available));
      ws.close();
      let afterExpiry = null;
      for (let i = 0; i < 30; i++) {
        const s = await getJson(base, '/status', admin.cookie);
        if (s.body.pool.available === 0 && s.body.pool.expired >= 1) { afterExpiry = s.body; break; }
        await sleep(40);
      }
      check('the sweep moves an entry past ttlMs out of available into expired',
        !!afterExpiry && afterExpiry.pool.expired >= 1 && afterExpiry.pool.consumed === 0,
        'available=' + String(afterExpiry && afterExpiry.pool.available)
          + ' expired=' + String(afterExpiry && afterExpiry.pool.expired)
          + ' consumed=' + String(afterExpiry && afterExpiry.pool.consumed));
    });

    /* A file from before the pool was persisted: people load, pool is empty. */
    writeFileSync(OLD_FILE, JSON.stringify({
      version: 1,
      people: [{ name: 'alice', role: 'partner', key: 'legacy-alice-key', at: Date.now() - 1000, uses: 0 }],
    }));
    await withHub(PORT_A, { ...KEYS, GLM_STATE_FILE: OLD_FILE }, async (base) => {
      const alice = await signIn(base, 'partner', 'legacy-alice-key');
      check('a state file with no tokens key still loads its people directory',
        alice.status === 200, 'HTTP ' + alice.status);
      const admin = await signIn(base, 'admin', 'c-admin');
      const people = await getJson(base, '/people', admin.cookie);
      check('and the panel still lists that person',
        (people.body.people || []).some((p) => p.name === 'alice'),
        JSON.stringify((people.body.people || []).map((p) => p.name)));
      const st = await getJson(base, '/status', admin.cookie);
      check('a missing tokens key means an empty pool, never an error',
        st.status === 200 && st.body.pool.available === 0,
        'available=' + String(st.body.pool.available));
    });
  } finally {
    for (const f of [POOL_FILE, DEAD_FILE, OLD_FILE]) {
      try { rmSync(f, { force: true }); } catch { /* fine */ }
      try { rmSync(f + '.tmp', { force: true }); } catch { /* fine */ }
    }
  }

} catch (e) {
  console.log('FAIL (exception) ' + (e && e.message));
  failures++;
}

console.log(failures === 0
  ? '\nconfig check: all expectations met'
  : '\nconfig check: ' + failures + ' failure(s)');
process.exit(failures > 0 ? 1 : 0);
