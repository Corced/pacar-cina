// src/config.js - Environment variable loader and configuration (zero dependencies)
// dotenv is gone: run with `node --env-file=.env server.js` (Node >= 20) or export
// the variables yourself; process.env is all this reads.
const path = require('path');

const rawAuthToken = process.env.AUTH_TOKEN !== undefined ? process.env.AUTH_TOKEN.trim() : 'zai-local';
const authDisabled =
  process.env.AUTH_ENABLED === 'false' ||
  rawAuthToken === '' ||
  rawAuthToken.toLowerCase() === 'none' ||
  rawAuthToken.toLowerCase() === 'false';

const config = {
  host: process.env.HOST || '0.0.0.0',
  port: parseInt(process.env.PORT || '8080', 10),
  authEnabled: !authDisabled,
  authToken: rawAuthToken || 'zai-local',
  zaiToken: (process.env.ZAI_TOKEN || '').trim(),
  dbPath: path.resolve(process.cwd(), process.env.DB_PATH || 'tokens.sqlite'),
  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
  timeout: parseInt(process.env.TIMEOUT || '300000', 10),
  tokenBatch: parseInt(process.env.TOKEN_BATCH || '150', 10),
  tokenTarget: parseInt(process.env.TOKEN_TARGET || '750', 10),
  tokenLowWater: parseInt(process.env.TOKEN_LOWWATER || '50', 10),
  httpProxy: process.env.http_proxy || process.env.HTTP_PROXY || '',
  httpsProxy: process.env.https_proxy || process.env.HTTPS_PROXY || '',
};

module.exports = config;
