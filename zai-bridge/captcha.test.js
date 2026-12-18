// captcha.test.js — Captcha signing, hashing, encryption and device-data logic
// Golden vectors were produced by the reference Go implementation
// (example-captcha/captcha.go) so the port can be checked byte-for-byte.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const path = require('node:path');
const captcha = require('./captcha');

const {
  urlEncode,
  generateAliyunSignature,
  buildQueryString,
  deviceIV,
  aesCBCEncryptB64,
  generateDeviceData,
  fingerprintFromToken,
  generateArg,
  aliHash,
  encrypt,
  computeCaptchaParam,
  truncateToken,
} = captcha;

test('urlEncode matches Go urlEncode', () => {
  assert.equal(urlEncode('/', ''), '%2F');
  assert.equal(urlEncode('a-b_c.d~e hello/%', ''), 'a-b_c.d~e%20hello%2F%25');
  assert.equal(urlEncode('a-b_c.d~e'), 'a-b_c.d~e');
});

test('generateAliyunSignature matches Go HMAC-SHA1 output', () => {
  const params = {
    AccessKeyId: 'test_key',
    Action: 'InitCaptchaV3',
    SceneId: 'didk33e0',
    Timestamp: '2026-12-17T00:00:00Z',
    CaptchaVerifyParam: '{"a":"<b>&"}',
  };
  const sig = generateAliyunSignature(params, 'secret');
  assert.equal(sig, '/brOOL8q8x3MEgUkF6jUwcOxltA=');
  assert.doesNotThrow(() => Buffer.from(sig, 'base64'));
});

test('buildQueryString is sorted and encoded', () => {
  assert.equal(
    buildQueryString({ b: 'x y', a: '/' }),
    'a=%2F&b=x%20y'
  );
});

test('deviceIV builds the 4 CryptoJS words big-endian', () => {
  assert.equal(deviceIV().toString('hex'), '30313233343536373839414243444546');
});

test('aesCBCEncryptB64 matches Go AES-128-CBC output', () => {
  assert.equal(aesCBCEncryptB64('c175a358550d02e2', 'hello world'), '8vUU8sGBSgy9cHtrXkEz+A==');
  assert.throws(() => aesCBCEncryptB64('short', 'x'));
  assert.throws(() => aesCBCEncryptB64('c175a358550d02e2', ''));
});

test('generateDeviceData matches Go two-pass AES output', () => {
  const expected =
    'KxWVE3CqqNp5Vtcgl4WlN5Yd1ubxEIy+UBI3a1BJ7YWXATn08gwPrE37rCavHFV3Okwzlndb8RAXWGvvuZW5z' +
    'r1121/kZvWDsghoT7jzRjBe6omRl7irXdwtSv/ixrx9tyqpVE/zAqvHgqS9p6ei4ZJK/EGaoJi3DW1oJm4tjOE=';
  assert.equal(generateDeviceData('didk33e0', 'no8xfe', 'sgp', 'fp123abc'), expected);
});

test('fingerprintFromToken extracts the SG_WEB hash', () => {
  const tok = Buffer.from('SG_WEB#abc123-h-1700000000-xyz', 'utf8').toString('base64');
  assert.equal(fingerprintFromToken(tok), 'abc123');
  assert.equal(fingerprintFromToken(''), '');
  assert.equal(fingerprintFromToken('not-a-token'), '');
  assert.equal(fingerprintFromToken(Buffer.from('nohash', 'utf8').toString('base64')), '');
});

test('generateArg matches Go output, including malformed percent input', () => {
  assert.equal(generateArg('test-certify-12345'), 'bmJ4MnKBW5JkEHw4cx1VdBhD');
  assert.equal(generateArg('abc%20def%2Fghi%ZZ'), 'e39oYXdeXI121IBtOVYCYkJk');
  assert.equal(generateArg('test-certify-12345'), generateArg('test-certify-12345'));
});

test('aliHash matches Go output and is 32 hex chars', () => {
  assert.equal(aliHash('{"test":"payload"}', '0000'), '075f6b1b3082030a8b7d07672c018b05');
  assert.equal(aliHash('', '0000'), 'cc55226600cc11884433224422dddd00');
  assert.match(aliHash('anything', '0000'), /^[0-9a-f]{32}$/);
});

test('encrypt matches Go output', () => {
  assert.equal(encrypt(Buffer.from('test_data', 'utf8')), 'NAg4X3gwai1a');
  assert.equal(encrypt(Buffer.from('', 'utf8')), '');
  assert.doesNotThrow(() => Buffer.from(encrypt('text'), 'base64'));
});

test('truncateToken keeps short tokens and elides long ones', () => {
  assert.equal(truncateToken(''), '');
  assert.equal(truncateToken('short'), 'short');
  assert.equal(truncateToken('12345678901234567890123'), '12345678901234567890123');
  assert.equal(truncateToken('1234567890abcdefghij12345'), '1234567890...fghij12345');
});

test('computeCaptchaParam refuses without a token store or tokens', async () => {
  assert.equal(await computeCaptchaParam(null), null);
  const empty = { getNext: () => null, remove() {} };
  assert.equal(await computeCaptchaParam(empty), null);
});

test('no captcha credentials are hardcoded in the source', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, 'captcha.js'), 'utf8');
  assert.doesNotMatch(src, /LTAI[0-9A-Za-z]{12,}/);
  assert.doesNotMatch(src, /CAPTCHA_SECRET_KEY\s*=\s*'[^']+'/);
});

test('missing credentials fail honestly instead of minting', () => {
  const script =
    "const c = require('./captcha');" +
    "c.initCaptcha('').then(() => console.log('resolved'), (e) => console.log(e.message));";
  const env = { ...process.env };
  delete env.CAPTCHA_ACCESS_KEY;
  delete env.CAPTCHA_SECRET_KEY;
  const out = execFileSync(process.execPath, ['-e', script], {
    cwd: __dirname,
    env,
    encoding: 'utf8',
  }).trim();
  assert.match(out, /captcha credentials missing/);
  assert.match(out, /CAPTCHA_ACCESS_KEY/);
});

// Load a fresh copy of captcha.js with the given env so module-load constants
// are re-read; restores process.env afterwards.
function loadCaptchaWith(envOverrides) {
  const saved = {};
  for (const k of Object.keys(envOverrides)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    delete require.cache[require.resolve('./captcha')];
    return require('./captcha');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Replace https.request with a scripted responder. `reply` is either an object
// or a function(call) returning { json } | { body } | { error } | { timeout }.
function mockHttps(t, reply) {
  const calls = [];
  t.mock.method(https, 'request', (url, options, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.write = (chunk) => {
      calls.push({ url: String(url), options, body: String(chunk), params: new URLSearchParams(String(chunk)) });
    };
    req.end = () => {
      const call = calls[calls.length - 1];
      const out = typeof reply === 'function' ? reply(call, calls.length) : reply;
      process.nextTick(() => {
        if (out.timeout) return req.emit('timeout');
        if (out.error) return req.emit('error', out.error);
        const res = new EventEmitter();
        cb(res);
        process.nextTick(() => {
          const body = out.body != null ? out.body : JSON.stringify(out.json === undefined ? {} : out.json);
          res.emit('data', Buffer.from(body));
          res.emit('end');
        });
      });
    };
    return req;
  });
  return calls;
}

const CREDS = { CAPTCHA_ACCESS_KEY: 'test-access-key', CAPTCHA_SECRET_KEY: 'test-secret' };

test('requireCreds passes with credentials and refuses without', () => {
  const ok = loadCaptchaWith(CREDS);
  assert.doesNotThrow(() => ok.requireCreds());

  const missing = loadCaptchaWith({ CAPTCHA_ACCESS_KEY: undefined, CAPTCHA_SECRET_KEY: undefined });
  assert.throws(() => missing.requireCreds(), /captcha credentials missing/);
});

test('initCaptcha posts a signed InitCaptchaV3 body and returns CertifyId', async (t) => {
  const mod = loadCaptchaWith(CREDS);
  const calls = mockHttps(t, { json: { CertifyId: 'cid-123' } });
  const certifyId = await mod.initCaptcha('device-data-xyz');
  assert.equal(certifyId, 'cid-123');
  assert.equal(calls.length, 1);
  const { url, options, params } = calls[0];
  assert.equal(url, 'https://no8xfe.captcha-open-southeast.aliyuncs.com/');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded; charset=UTF-8');
  assert.match(options.headers['User-Agent'], /Chrome\//);
  assert.equal(params.get('Action'), 'InitCaptchaV3');
  assert.equal(params.get('AccessKeyId'), 'test-access-key');
  assert.equal(params.get('SceneId'), 'didk33e0');
  assert.equal(params.get('DeviceData'), 'device-data-xyz');
  assert.ok(params.get('Signature') && params.get('SignatureNonce') && params.get('Timestamp'));

  // No DeviceData unless provided.
  const calls2 = mockHttps(t, { json: { CertifyId: 'cid-456' } });
  assert.equal(await mod.initCaptcha(), 'cid-456');
  assert.equal(calls2[0].params.get('DeviceData'), null);
});

test('initCaptcha throws without CertifyId, on bad JSON, and on transport errors', async (t) => {
  const mod = loadCaptchaWith(CREDS);
  mockHttps(t, { json: { Error: 'nope' } });
  await assert.rejects(() => mod.initCaptcha(), /InitCaptchaV3 returned no CertifyId/);

  mockHttps(t, { body: 'not-json' });
  await assert.rejects(() => mod.initCaptcha(), SyntaxError);

  mockHttps(t, { error: new Error('socket hang up') });
  await assert.rejects(() => mod.initCaptcha(), /socket hang up/);

  mockHttps(t, { timeout: true });
  await assert.rejects(() => mod.initCaptcha(), /Captcha HTTP POST timed out/);
});

test('verifyCaptcha parses the verdict and builds the signed payload', async (t) => {
  const mod = loadCaptchaWith(CREDS);
  const calls = mockHttps(t, {
    json: {
      Success: true,
      Result: { VerifyResult: true, securityToken: 'sec-tok', certifyId: 'cid-1' },
    },
  });
  const payload = await mod.verifyCaptcha('cid-1', 'data-val', 'dev-token');
  assert.ok(payload);
  const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  assert.deepEqual(decoded, {
    certifyId: 'cid-1',
    isSign: true,
    sceneId: 'didk33e0',
    securityToken: 'sec-tok',
  });

  const { url, options, params } = calls[0];
  assert.equal(url, 'https://no8xfe-verify.captcha-open-southeast.aliyuncs.com/');
  assert.equal(options.headers.Referer, '');
  assert.equal(params.get('Action'), 'VerifyCaptchaV3');
  assert.equal(params.get('CertifyId'), 'cid-1');
  assert.equal(params.get('SceneId'), 'didk33e0');
  const cvp = JSON.parse(params.get('CaptchaVerifyParam'));
  assert.deepEqual(cvp, {
    certifyId: 'cid-1',
    data: 'data-val',
    deviceToken: 'dev-token',
    sceneId: 'didk33e0',
  });
  assert.ok(params.get('Signature'));
});

test('verifyCaptcha returns null for rejected/empty verdicts and throws on bad JSON', async (t) => {
  const mod = loadCaptchaWith(CREDS);

  mockHttps(t, { json: { Success: true, Result: { VerifyResult: false } } });
  assert.equal(await mod.verifyCaptcha('cid', 'data', 'tok'), null);

  mockHttps(t, { json: { Success: true, Result: { VerifyResult: true } } });
  assert.equal(await mod.verifyCaptcha('cid', 'data', 'tok'), null);

  mockHttps(t, { json: { Success: false, Result: {} } });
  assert.equal(await mod.verifyCaptcha('cid', 'data', 'tok'), null);

  mockHttps(t, { body: '<html>' });
  await assert.rejects(() => mod.verifyCaptcha('cid', 'data', 'tok'), /parse VerifyCaptchaV3 response/);

  mockHttps(t, { error: new Error('ECONNRESET') });
  await assert.rejects(() => mod.verifyCaptcha('cid', 'data', 'tok'), /ECONNRESET/);
});

test('computeCaptchaParam mints end to end, binds DeviceData, consumes token', async (t) => {
  const mod = loadCaptchaWith(CREDS);
  const deviceToken = Buffer.from('SG_WEB#fpABC-h-1700000000-rand', 'utf8').toString('base64');
  const tokens = [deviceToken];
  const store = {
    getNext: () => tokens[0] || null,
    remove: (tok) => {
      const i = tokens.indexOf(tok);
      if (i >= 0) tokens.splice(i, 1);
    },
  };
  const calls = mockHttps(t, (call) => {
    if (call.params.get('Action') === 'InitCaptchaV3') {
      return { json: { CertifyId: 'cid-e2e' } };
    }
    return {
      json: {
        Success: true,
        Result: { VerifyResult: true, securityToken: 'token-e2e', certifyId: 'cid-e2e' },
      },
    };
  });

  const payload = await mod.computeCaptchaParam(store);
  assert.ok(payload);
  const out = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  assert.equal(out.securityToken, 'token-e2e');
  assert.equal(out.certifyId, 'cid-e2e');
  assert.equal(out.isSign, true);
  assert.equal(tokens.length, 0, 'consumed token is removed');

  assert.equal(calls.length, 2);
  const expectedDD = mod.generateDeviceData('didk33e0', 'no8xfe', 'sgp', 'fpABC');
  assert.equal(calls[0].params.get('DeviceData'), expectedDD);
  const cvp = JSON.parse(calls[1].params.get('CaptchaVerifyParam'));
  assert.equal(cvp.deviceToken, deviceToken);
  assert.equal(cvp.certifyId, 'cid-e2e');
  assert.ok(cvp.data && cvp.data.length > 0);
});

test('computeCaptchaParam retries past a failed token and returns null when exhausted', async (t) => {
  const mod = loadCaptchaWith(CREDS);
  const tokA = Buffer.from('SG_WEB#fpA-h-1-a', 'utf8').toString('base64');
  const tokB = Buffer.from('SG_WEB#fpB-h-2-b', 'utf8').toString('base64');
  const tokens = [tokA, tokB];
  const removed = [];
  const store = {
    getNext: () => tokens[0] || null,
    remove: (tok) => {
      removed.push(tok);
      const i = tokens.indexOf(tok);
      if (i >= 0) tokens.splice(i, 1);
    },
  };
  const calls = mockHttps(t, (call) => {
    if (call.params.get('Action') === 'InitCaptchaV3') {
      return { json: { CertifyId: 'cid-' + (call.params.get('DeviceData') ? 'dd' : 'x') } };
    }
    const cvp = JSON.parse(call.params.get('CaptchaVerifyParam'));
    if (cvp.deviceToken === tokB) {
      return { json: { Success: true, Result: { VerifyResult: true, securityToken: 'good-tok', certifyId: cvp.certifyId } } };
    }
    return { json: { Success: true, Result: { VerifyResult: false } } };
  });

  const payload = await mod.computeCaptchaParam(store);
  assert.ok(payload);
  assert.equal(JSON.parse(Buffer.from(payload, 'base64').toString('utf8')).securityToken, 'good-tok');
  assert.deepEqual(removed, [tokA, tokB]);
  assert.equal(calls.length, 4, 'two attempts, each init + verify');

  // All tokens fail -> null after CAPTCHA_MAX_RETRIES.
  const badTokens = [
    Buffer.from('SG_WEB#f1-h-1', 'utf8').toString('base64'),
    Buffer.from('SG_WEB#f2-h-2', 'utf8').toString('base64'),
  ];
  const badStore = {
    getNext: () => badTokens[0] || null,
    remove: (tok) => {
      const i = badTokens.indexOf(tok);
      if (i >= 0) badTokens.splice(i, 1);
    },
  };
  mockHttps(t, (call) => {
    if (call.params.get('Action') === 'InitCaptchaV3') return { json: { CertifyId: 'cid-bad' } };
    return { json: { Success: true, Result: { VerifyResult: false } } };
  });
  assert.equal(await mod.computeCaptchaParam(badStore), null);
  assert.equal(badTokens.length, 0);
});
