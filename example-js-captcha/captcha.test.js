// captcha.test.js — Captcha signing, hashing, encryption and device-data logic
// Golden vectors were produced by the reference Go implementation
// (example-captcha/captcha.go) so the port can be checked byte-for-byte.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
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
