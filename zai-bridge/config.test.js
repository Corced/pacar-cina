// config.test.js - Environment-driven configuration, loaded without dotenv.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Config is read once at module load, so each case loads a fresh copy with a
// scrubbed + overridden environment (same approach as captcha.test.js).
function loadConfigWith(envOverrides) {
  const keys = [
    'HOST', 'PORT', 'AUTH_TOKEN', 'AUTH_ENABLED', 'ZAI_TOKEN', 'DB_PATH', 'LOG_LEVEL',
    'TIMEOUT', 'TOKEN_BATCH', 'TOKEN_TARGET', 'TOKEN_LOWWATER',
    'http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY',
  ];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  for (const k of keys) delete process.env[k];
  for (const [k, v] of Object.entries(envOverrides || {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    delete require.cache[require.resolve('./config')];
    return require('./config');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('defaults are the documented ones', () => {
  const c = loadConfigWith({});
  assert.equal(c.host, '0.0.0.0');
  assert.equal(c.port, 8080);
  assert.equal(c.authEnabled, true);
  assert.equal(c.authToken, 'zai-local');
  assert.equal(c.zaiToken, '');
  assert.equal(c.dbPath, path.resolve(process.cwd(), 'tokens.sqlite'));
  assert.equal(c.logLevel, 'info');
  assert.equal(c.timeout, 300000);
  assert.equal(c.tokenBatch, 150);
  assert.equal(c.tokenTarget, 750);
  assert.equal(c.tokenLowWater, 50);
  assert.equal(c.httpProxy, '');
  assert.equal(c.httpsProxy, '');
});

test('env overrides are parsed', () => {
  const c = loadConfigWith({
    HOST: '127.0.0.1',
    PORT: '9090',
    AUTH_TOKEN: ' secret ',
    ZAI_TOKEN: ' jwt-token ',
    DB_PATH: 'data/tokens.sqlite',
    LOG_LEVEL: 'DEBUG',
    TIMEOUT: '1000',
    TOKEN_BATCH: '7',
    TOKEN_TARGET: '9',
    TOKEN_LOWWATER: '2',
    HTTP_PROXY: 'http://proxy:8080',
    HTTPS_PROXY: 'http://proxy:8443',
  });
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 9090);
  assert.equal(c.authEnabled, true);
  assert.equal(c.authToken, 'secret');
  assert.equal(c.zaiToken, 'jwt-token');
  assert.equal(c.dbPath, path.resolve(process.cwd(), 'data/tokens.sqlite'));
  assert.equal(c.logLevel, 'debug');
  assert.equal(c.timeout, 1000);
  assert.equal(c.tokenBatch, 7);
  assert.equal(c.tokenTarget, 9);
  assert.equal(c.tokenLowWater, 2);
  assert.equal(c.httpProxy, 'http://proxy:8080');
  assert.equal(c.httpsProxy, 'http://proxy:8443');
});

test('auth can be disabled three ways', () => {
  assert.equal(loadConfigWith({ AUTH_ENABLED: 'false' }).authEnabled, false);
  assert.equal(loadConfigWith({ AUTH_TOKEN: '' }).authEnabled, false);
  assert.equal(loadConfigWith({ AUTH_TOKEN: 'none' }).authEnabled, false);
  assert.equal(loadConfigWith({ AUTH_TOKEN: 'false' }).authEnabled, false);
  // Lowercase proxy vars are honoured too.
  const c = loadConfigWith({ http_proxy: 'http://low:1', https_proxy: 'http://low:2' });
  assert.equal(c.httpProxy, 'http://low:1');
  assert.equal(c.httpsProxy, 'http://low:2');
});
