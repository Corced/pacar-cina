// server.test.js - the OpenAI-compatible endpoint, against a local upstream stub.
// No chat.z.ai, no captcha credentials: ZAI_BASE_URL points zai.js at a stub
// server on loopback and the captcha step is replaced via the createServer seam.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createServer } = require('./server');

// ---- upstream stub -------------------------------------------------------
// Streams whatever SSE frames a test queues, in z.ai's `data: {...}` shape,
// and answers the browser-shaped model catalog at GET /api/models.
const LIVE_MODELS = {
  data: [
    { id: 'x-preview-l', name: 'GLM-5.3-Flash', info: { name: 'GLM-5.3-Flash', meta: { description: 'lightweight', capabilities: { reasoning_effort: true } } } },
    { id: 'glm-5.3', name: 'GLM-5.3', info: { name: 'GLM-5.3', meta: { description: 'flagship', capabilities: { reasoning_effort: true } } } },
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', info: { meta: { description: 'fast' } } },
    { id: 'glm-5.2', name: 'GLM-5.2', info: { meta: { description: 'previous' } } },
    { id: 'glm-4.7', name: 'GLM-4.7', info: { meta: { description: 'classic' } } },
    { id: 'glm-4.5', name: 'GLM-4.5', info: { meta: { description: 'below the cutoff' } } },
  ],
};

function startUpstream() {
  const state = { frames: [], lastBody: null, status: 200, modelStatus: 200 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'GET' && req.url.startsWith('/api/models')) {
        res.writeHead(state.modelStatus, { 'Content-Type': 'application/json' });
        if (state.modelStatus !== 200) return res.end('{"error":"nope"}');
        return res.end(JSON.stringify(LIVE_MODELS));
      }
      state.lastBody = JSON.parse(body || '{}');
      if (state.status !== 200) {
        res.writeHead(state.status, { 'Content-Type': 'text/plain' });
        return res.end('upstream refused');
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const frame of state.frames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

// The bridge needs a ZAI base URL before zai.js builds requests.
let upstream;
let API;

async function startBridge(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'js-captcha-'));
  const bridge = createServer({
    ...options,
    config: {
      dbPath: path.join(dir, 'tokens.sqlite'),
      authToken: 'test-key',
      authEnabled: true,
      zaiToken: 'header.payload.signature',
      ...(options.config || {}),
    },
    computeCaptcha: async () => 'stub-captcha-param',
    // No inter-call throttle in tests: the 1.5s default is for live Claude Desktop bursts.
    anthropic: { minGapMs: 0, ...(options.anthropic || {}) },
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => bridge.close(r));
    bridge.context.tokens.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return `http://127.0.0.1:${bridge.address().port}`;
}

function auth(extra = {}) {
  return { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', ...extra };
}

test.before(async () => {
  upstream = await startUpstream();
  process.env.ZAI_BASE_URL = `http://127.0.0.1:${upstream.port}`;
});

test.after(() => {
  upstream.server.close();
  delete process.env.ZAI_BASE_URL;
});

// ---- auth + public routes -------------------------------------------------

test('/v1/models requires the bearer token', async (t) => {
  API = await startBridge(t);
  const noAuth = await fetch(`${API}/v1/models`);
  assert.equal(noAuth.status, 401);
  const payload = await noAuth.json();
  assert.equal(payload.error.type, 'authentication_error');

  const okRes = await fetch(`${API}/v1/models`, { headers: auth() });
  assert.equal(okRes.status, 200);
  const list = await okRes.json();
  assert.equal(list.object, 'list');
  // The live catalog is cut at glm-4.7 (inclusive), so glm-4.5 is absent.
  assert.deepEqual(list.data.map((m) => m.id), ['x-preview-l', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-4.7']);
  assert.equal(list.data[0].owned_by, 'z-ai');
  assert.equal(list.data[0].display_name, 'GLM-5.3-Flash');
  assert.equal(list.data[1].description, 'flagship');
});

test('/models and /v1 advertise the catalog', async (t) => {
  API = await startBridge(t);
  const models = await (await fetch(`${API}/models`, { headers: auth() })).json();
  assert.deepEqual(models.models, ['x-preview-l', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-4.7']);
  assert.equal(models.currentModel, 'x-preview-l');

  const v1 = await (await fetch(`${API}/v1`)).json();
  assert.equal(v1.status, 'ready');
  assert.equal(v1.endpoints.chat, '/v1/chat/completions');
});

test('/admin/models reports the catalog with capability stats', async (t) => {
  API = await startBridge(t);
  const denied = await fetch(`${API}/admin/models`);
  assert.equal(denied.status, 401);

  const view = await (await fetch(`${API}/admin/models`, { headers: auth() })).json();
  assert.equal(view.count, 5);
  assert.equal(view.cutoff, 'glm-4.7');
  assert.deepEqual(view.capabilities.reasoning_effort.models, ['x-preview-l', 'glm-5.3']);
});

test('a model catalog the WAF refuses falls back to the static list', async (t) => {
  upstream.state.modelStatus = 403;
  API = await startBridge(t);
  t.after(() => {
    upstream.state.modelStatus = 200;
  });

  const list = await (await fetch(`${API}/v1/models`, { headers: auth() })).json();
  const ids = list.data.map((m) => m.id);
  assert.ok(ids.includes('x-preview-l'), 'fallback list wins when the live fetch fails');
  assert.equal(ids.length, 6);
});

test('CORS preflight answers 200 with the allow headers', async (t) => {
  API = await startBridge(t);
  const res = await fetch(`${API}/v1/chat/completions`, { method: 'OPTIONS' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-headers'), /Authorization/);
});

test('/healthz and /status report honest state', async (t) => {
  API = await startBridge(t);
  const health = await (await fetch(`${API}/healthz`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.healthy, false, 'no session has been initialized yet');
  assert.equal(health.tokenCount, 0);
  assert.equal(health.hasToken, false);
  assert.equal(health.model, 'glm-5.3-flash');

  const status = await (await fetch(`${API}/status`)).json();
  assert.equal(status.mode, 'direct');
  assert.equal(status.connected, false);
  assert.equal(status.tokenCount, 0);
});

test('GET / serves the dashboard', async (t) => {
  API = await startBridge(t);
  const res = await fetch(`${API}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /GLM-ZAI-2API/);
});

// ---- chat completions ----------------------------------------------------

test('non-streaming completion returns the upstream text', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Hello' } },
    { data: { delta_content: ' world' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.choices[0].message.content, 'Hello world');
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.match(body.id, /^chatcmpl-/);
  // The bridge sent a shaped Z.AI body: model alias, prompt, captcha param.
  assert.equal(upstream.state.lastBody.model, 'x-preview-l');
  assert.equal(upstream.state.lastBody.signature_prompt, 'hi');
  assert.equal(upstream.state.lastBody.captcha_verify_param, 'stub-captcha-param');
});

test('streaming completion emits content chunks then [DONE]', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Hi' } },
    { data: { delta_content: ' there' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);

  const text = await res.text();
  const dataLines = text.split('\n').filter((l) => l.startsWith('data: '));
  const payloads = dataLines.map((l) => l.slice(6)).filter((p) => p !== '[DONE]').map((p) => JSON.parse(p));
  const streamed = payloads.map((p) => (p.choices[0] && p.choices[0].delta.content) || '').join('');
  assert.equal(streamed, 'Hi there');
  assert.ok(text.trim().endsWith('data: [DONE]'), 'stream must end with [DONE]');
  const finish = payloads.filter((p) => p.choices[0] && p.choices[0].finish_reason === 'stop');
  assert.equal(finish.length, 1);
});

test('reasoning blocks are stripped from non-streaming content', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: '<details type="reasoning" done="false">\n> thinking\n</details>\nThe answer.' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);
  const body = await (await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'q' }] }),
  })).json();
  assert.equal(body.choices[0].message.content, 'The answer.');
});

test('tool calls are parsed out of the upstream text', async (t) => {
  const call = { name: 'terminal', arguments: { command: 'ls -la' } };
  upstream.state.frames = [
    { data: { delta_content: JSON.stringify(call) } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'list files' }],
      tools: [
        {
          type: 'function',
          function: { name: 'terminal', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
        },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  const [toolCall] = body.choices[0].message.tool_calls;
  assert.equal(toolCall.type, 'function');
  assert.equal(toolCall.function.name, 'terminal');
  assert.deepEqual(JSON.parse(toolCall.function.arguments), { command: 'ls -la' });
});

test('missing messages is a 400 in OpenAI error shape', async (t) => {
  API = await startBridge(t);
  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3' }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.type, 'invalid_request_error');
});

test('upstream failure surfaces as an OpenAI error, not a fake answer', async (t) => {
  upstream.state.frames = [];
  upstream.state.status = 500;
  API = await startBridge(t);
  t.after(() => {
    upstream.state.status = 200;
  });

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.match(body.error.message, /Z\.AI error 500/);
});

// ---- Anthropic Messages API (/v1/messages) -------------------------------

test('/v1/messages requires the bearer token', async (t) => {
  API = await startBridge(t);
  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-4-7', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 401);
});

test('/v1/messages non-streaming answers in Anthropic shape', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Hello' } },
    { data: { delta_content: ' from GLM' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      max_tokens: 100,
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.type, 'message');
  assert.equal(body.role, 'assistant');
  assert.equal(body.model, 'claude-opus-4-7', 'the client sees its own model name');
  assert.equal(body.stop_reason, 'end_turn');
  assert.deepEqual(body.content, [{ type: 'text', text: 'Hello from GLM' }]);
  // The upstream got the mapped GLM id, not the Claude id.
  assert.equal(upstream.state.lastBody.model, 'glm-4.7');
  assert.match(upstream.state.lastBody.signature_prompt, /be brief/);
});

test('/v1/messages streaming emits the Anthropic event sequence', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Hi' } },
    { data: { delta_content: ' there' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'claude-opus-4-6',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await res.text();
  const events = [...text.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(events, [
    'message_start',
    'content_block_start',
    'ping',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);
  const streamed = [...text.matchAll(/"type":"text_delta","text":"([^"]*)"/g)].map((m) => m[1]).join('');
  assert.equal(streamed, 'Hi there');
  assert.match(text, /"stop_reason":"end_turn"/);
  // mapped upstream model for claude-opus-4-6 is glm-5.2
  assert.equal(upstream.state.lastBody.model, 'glm-5.2');
});

test('/v1/messages tool_use: streaming sends input_json_delta, not start-input', async (t) => {
  const call = { name: 'Bash', arguments: { command: 'ls -la' } };
  upstream.state.frames = [
    { data: { delta_content: JSON.stringify(call) } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const tools = [
    {
      name: 'Bash',
      description: 'run a command',
      input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  ];
  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      stream: true,
      tools,
      messages: [{ role: 'user', content: 'list files' }],
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /"type":"tool_use","id":"toolu_1","name":"Bash","input":\{\}/);
  assert.match(text, /"type":"input_json_delta","partial_json":"\{\\"command\\":\\"ls -la\\"\}"/);
  assert.match(text, /"stop_reason":"tool_use"/);
  assert.doesNotMatch(text, /<<<TOOL_CALL>>>/);
});

test('/v1/messages non-streaming tool_use returns blocks and stop_reason tool_use', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'running\n{"name":"Bash","arguments":{"command":"pwd"}}' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      tools: [{ name: 'Bash', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
      messages: [{ role: 'user', content: 'where am I' }],
    }),
  });
  const body = await res.json();
  assert.equal(body.stop_reason, 'tool_use');
  const toolBlock = body.content.find((b) => b.type === 'tool_use');
  assert.equal(toolBlock.name, 'Bash');
  assert.deepEqual(toolBlock.input, { command: 'pwd' });
});

test('/v1/messages auxiliary prompts are answered without tools', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Here is a suggestion.' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      tools: [{ name: 'Bash', input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: '[SUGGESTION MODE: suggest next input]' }],
    }),
  });
  const body = await res.json();
  assert.equal(body.stop_reason, 'end_turn');
  assert.equal(body.content[0].type, 'text');
  // Tools were stripped, so no tool framing rode the prompt.
  assert.doesNotMatch(upstream.state.lastBody.signature_prompt, /Available functions/);
});

test('/v1/messages maps an unknown Claude model to glm-4.7', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'ok' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);
  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'claude-unknown-9', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-4.7');
});

test('CLAUDE_DESKTOP renames /v1/models to Anthropic ids', async (t) => {
  API = await startBridge(t, { anthropic: { enabled: true } });
  const list = await (await fetch(`${API}/v1/models`, { headers: auth() })).json();
  assert.equal(list.data[0].owned_by, 'anthropic');
  const ids = list.data.map((m) => m.id);
  assert.ok(ids.includes('claude-opus-4-7'), 'glm-4.7 announced as claude-opus-4-7');
  assert.ok(ids.includes('claude-opus-4-6'), 'glm-5.2 announced as claude-opus-4-6');
});

// ---- legacy + admin ------------------------------------------------------

test('/features toggles are reflected back', async (t) => {
  API = await startBridge(t);
  const res = await fetch(`${API}/features`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ webSearch: true, thinking: true, persistHistory: true }),
  });
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.features.webSearch, true);
  assert.equal(body.features.autoWebSearch, true);
  assert.equal(body.features.thinking, true);
  assert.equal(body.features.persistHistory, true);
});

test('/admin/health is 503 until a session exists', async (t) => {
  API = await startBridge(t);
  const res = await fetch(`${API}/admin/health`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.healthy, false);
});

test('/admin/stats and /admin/clients answer', async (t) => {
  API = await startBridge(t);
  const stats = await (await fetch(`${API}/admin/stats`)).json();
  assert.equal(stats.mode, 'direct');
  assert.equal(stats.activeSessions, 0);

  const clients = await (await fetch(`${API}/admin/clients`)).json();
  assert.deepEqual(clients.clients, []);
});

test('/admin/session/clear and /stop require auth', async (t) => {
  API = await startBridge(t);
  for (const route of ['/admin/session/clear', '/stop']) {
    const denied = await fetch(`${API}${route}`, { method: 'POST' });
    assert.equal(denied.status, 401, route + ' must require auth');
    const ok = await fetch(`${API}${route}`, { method: 'POST', headers: auth() });
    assert.equal(ok.status, 200, route + ' must accept the token');
  }
  const cleared = await (await fetch(`${API}/admin/session/clear`, {
    method: 'POST',
    headers: auth(),
  })).json();
  assert.equal(cleared.success, true);
  assert.equal(cleared.activeSessions, 0);
});

test('/inject.js reports direct mode; unknown routes are 404', async (t) => {
  API = await startBridge(t);
  const inject = await (await fetch(`${API}/inject.js`)).json();
  assert.equal(inject.message, 'Direct mode');

  const missing = await fetch(`${API}/nope`);
  assert.equal(missing.status, 404);
  const body = await missing.json();
  assert.equal(body.error.type, 'invalid_request_error');
});

test('auth can be disabled with AUTH_TOKEN empty', async (t) => {
  API = await startBridge(t, { config: { authEnabled: false } });
  const res = await fetch(`${API}/v1/models`);
  assert.equal(res.status, 200);
});
