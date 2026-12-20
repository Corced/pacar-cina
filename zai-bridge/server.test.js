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
    { id: 'glm-5.4', name: 'GLM-5.4', info: { name: 'GLM-5.4', meta: { description: 'lightweight flagship', capabilities: { reasoning_effort: true } } } },
    { id: 'glm-5.3', name: 'GLM-5.3', info: { name: 'GLM-5.3', meta: { description: 'flagship', capabilities: { reasoning_effort: true } } } },
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', info: { meta: { description: 'fast' } } },
    { id: 'glm-5.2', name: 'GLM-5.2', info: { meta: { description: 'previous' } } },
    { id: 'glm-4.7', name: 'GLM-4.7', info: { meta: { description: 'classic' } } },
    { id: 'glm-4.5', name: 'GLM-4.5', info: { meta: { description: 'below the cutoff' } } },
  ],
};

// Minimal PNG header so vision's magic-byte sniffer recognises the bytes.
const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function startUpstream() {
  const state = {
    frames: [],
    lastBody: null,
    status: 200,
    modelStatus: 200,
    uploadStatus: 200,
    uploadId: 'file-uuid-1',
    lastUpload: null,
    uploadCount: 0,
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = raw.toString('utf8');
      if (req.method === 'GET' && req.url.startsWith('/api/models')) {
        res.writeHead(state.modelStatus, { 'Content-Type': 'application/json' });
        if (state.modelStatus !== 200) return res.end('{"error":"nope"}');
        return res.end(JSON.stringify(LIVE_MODELS));
      }
      if (req.method === 'GET' && req.url === '/image.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(PNG_BYTES);
      }
      if (req.method === 'POST' && req.url.startsWith('/api/v1/files/')) {
        state.uploadCount++;
        state.lastUpload = {
          url: req.url,
          authorization: req.headers.authorization,
          contentType: req.headers['content-type'],
          body: raw,
        };
        if (state.uploadStatus !== 200) {
          res.writeHead(state.uploadStatus, { 'Content-Type': 'text/plain' });
          return res.end('upload refused');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            id: state.uploadId,
            filename: 'image.png',
            meta: { size: raw.length },
          })
        );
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

test.beforeEach(() => {
  upstream.state.uploadStatus = 200;
  upstream.state.uploadId = 'file-uuid-1';
  upstream.state.uploadCount = 0;
  upstream.state.lastUpload = null;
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
  assert.deepEqual(list.data.map((m) => m.id), ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-4.7']);
  assert.equal(list.data[0].owned_by, 'z-ai');
  assert.equal(list.data[0].display_name, 'GLM-5.4');
  assert.equal(list.data[1].description, 'flagship');
});

test('/models and /v1 advertise the catalog', async (t) => {
  API = await startBridge(t);
  const models = await (await fetch(`${API}/models`, { headers: auth() })).json();
  assert.deepEqual(models.models, ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-4.7']);
  assert.equal(models.currentModel, 'glm-5.4');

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
  assert.deepEqual(view.capabilities.reasoning_effort.models, ['glm-5.4', 'glm-5.3']);
});

test('a model catalog the WAF refuses falls back to the static list', async (t) => {
  upstream.state.modelStatus = 403;
  API = await startBridge(t);
  t.after(() => {
    upstream.state.modelStatus = 200;
  });

  const list = await (await fetch(`${API}/v1/models`, { headers: auth() })).json();
  const ids = list.data.map((m) => m.id);
  assert.ok(ids.includes('glm-5.4'), 'fallback list wins when the live fetch fails');
  assert.equal(ids.length, 3);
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
  // The bridge sent a shaped Z.AI body: guest model, prompt, captcha param.
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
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

test('chat model ids: z.ai/ prefix and stacked -think/-search/-deepresearch/-max words', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'ok' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);
  const post = (payload) => fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...payload }),
  });

  // Prefix + one word: the wire model is the plain base, thinking flag on.
  let res = await post({ model: 'z.ai/glm-5.3-flash-think' });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
  assert.equal(upstream.state.lastBody.features.enable_thinking, true);
  assert.equal(upstream.state.lastBody.features.web_search, false);
  assert.equal('deep_research' in upstream.state.lastBody, false);
  assert.equal('mcp_servers' in upstream.state.lastBody, false);

  // Three words stacked in any order. Search rides mcp_servers, deep research
  // rides features.flags - the shape the site's own client sends.
  res = await post({ model: 'glm-5.3-flash-deepresearch-search-think' });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
  assert.equal(upstream.state.lastBody.features.enable_thinking, true);
  assert.equal(upstream.state.lastBody.features.web_search, true);
  assert.equal(upstream.state.lastBody.features.auto_web_search, true);
  assert.deepEqual(upstream.state.lastBody.mcp_servers, ['advanced-search']);
  assert.deepEqual(upstream.state.lastBody.features.flags, ['deep_research']);
  assert.equal('deep_research' in upstream.state.lastBody, false);

  // Effort word: base is glm-5.3, reasoning_effort=max, thinking forced on.
  res = await post({ model: 'z.ai/glm-5.3-think-max' });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-5.3');
  assert.equal(upstream.state.lastBody.features.enable_thinking, true);
  assert.equal(upstream.state.lastBody.features.reasoning_effort, 'max');

  // Effort after the feature word, on the other known model too.
  res = await post({ model: 'glm-5.3-flash-max-search' });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
  assert.equal(upstream.state.lastBody.features.reasoning_effort, 'max');
  assert.equal(upstream.state.lastBody.features.enable_thinking, true);
  assert.equal(upstream.state.lastBody.features.web_search, true);

  // Unknown names keep their trailing word: glm-9-max is a literal model id.
  res = await post({ model: 'glm-9-max' });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-9-max');
  assert.equal(upstream.state.lastBody.features.reasoning_effort, undefined);
});

test('chat model ids: tool path and the suffix feature turn on together', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'ok' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);
  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'z.ai/glm-5.3-flash-search-deepresearch',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
  assert.equal(upstream.state.lastBody.features.web_search, true);
  assert.deepEqual(upstream.state.lastBody.mcp_servers, ['advanced-search']);
  assert.deepEqual(upstream.state.lastBody.features.flags, ['deep_research']);
});

test('/v1/messages and /v1/responses accept the same prefixed/suffixed ids', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'ok' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);

  let res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'z.ai/glm-5.3-flash-think-search', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
  assert.equal(upstream.state.lastBody.features.enable_thinking, true);
  assert.equal(upstream.state.lastBody.features.web_search, true);

  res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'claude-opus-4-7-think-max', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-4.7');
  assert.equal(upstream.state.lastBody.features.reasoning_effort, 'max');

  res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'z.ai/glm-5.3-flash-deepresearch-max', input: 'hi' }),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
  assert.deepEqual(upstream.state.lastBody.mcp_servers, ['advanced-search']);
  assert.deepEqual(upstream.state.lastBody.features.flags, ['deep_research']);
  assert.equal(upstream.state.lastBody.features.reasoning_effort, 'max');
  assert.equal(upstream.state.lastBody.features.enable_thinking, true);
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

// ---- /v1/responses (Codex CLI) -------------------------------------------

function parseSSE(text) {
  return text
    .split('\n\n')
    .filter((block) => block.trim() !== '')
    .map((block) => {
      const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
      const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
      return {
        event: eventLine ? eventLine.slice(7) : '',
        data: JSON.parse(dataLine.slice(6)),
      };
    });
}

test('/v1/responses non-streaming returns a completed response', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Hello' } },
    { data: { delta_content: ' Codex' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3-flash', input: 'say hi' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, 'response');
  assert.equal(body.status, 'completed');
  assert.match(body.id, /^resp_[0-9a-f]+$/);
  assert.equal(body.model, 'glm-5.3-flash');
  assert.equal(body.parallel_tool_calls, true);
  assert.equal(body.tool_choice, 'auto');
  assert.equal(typeof body.created_at, 'number');
  assert.equal(body.output.length, 1);
  const [item] = body.output;
  assert.equal(item.type, 'message');
  assert.equal(item.status, 'completed');
  assert.equal(item.role, 'assistant');
  assert.equal(item.id, body.id.replace(/^resp_/, 'msg_'));
  assert.deepEqual(item.content, [{ type: 'output_text', text: 'Hello Codex' }]);
  // Usage is bytes/4 of prompt and message: "say hi" = 6 -> 1, "Hello Codex" = 11 -> 2.
  assert.deepEqual(body.usage, { input_tokens: 1, output_tokens: 2, total_tokens: 3 });
  // glm-5.3-flash is in the live catalog, so resolveGLMModel keeps it as-is.
  assert.equal(upstream.state.lastBody.model, 'glm-5.3-flash');
  assert.equal(upstream.state.lastBody.signature_prompt, 'say hi');
  assert.equal('files' in upstream.state.lastBody, false);
});

test('/v1/responses streaming emits the Responses event sequence', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Hi' } },
    { data: { delta_content: ' there' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3', input: 'hi', stream: true }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.equal(res.headers.get('x-accel-buffering'), 'no');

  const events = parseSSE(await res.text());
  assert.deepEqual(
    events.map((e) => e.event),
    [
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_text.done',
      'response.output_item.done',
      'response.completed',
    ]
  );
  events.forEach((e, i) => {
    assert.equal(e.data.sequence_number, i + 1, `${e.event} sequence number`);
    assert.equal(e.data.type, e.event);
  });
  const first = events[0].data.response;
  assert.equal(first.object, 'response');
  assert.equal(first.status, 'in_progress');
  assert.equal(first.model, 'glm-5.3');
  assert.deepEqual(events[1].data.response, first);

  const messageItem = {
    id: events[0].data.response.id.replace(/^resp_/, 'msg_'),
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'Hi there' }],
  };
  const deltas = events.filter((e) => e.event === 'response.output_text.delta');
  assert.equal(deltas.map((e) => e.data.delta).join(''), 'Hi there');
  assert.equal(deltas[0].data.output_index, 0);
  assert.equal(deltas[0].data.content_index, 0);
  assert.equal(deltas[0].data.item_id, messageItem.id);

  const added = events.find((e) => e.event === 'response.output_item.added');
  assert.equal(added.data.output_index, 0);
  assert.equal(added.data.item.status, 'in_progress');
  assert.deepEqual(added.data.item.content, []);
  const part = events.find((e) => e.event === 'response.content_part.added');
  assert.deepEqual(part.data.part, { type: 'output_text', text: '', annotations: [] });

  const doneText = events.find((e) => e.event === 'response.output_text.done');
  assert.equal(doneText.data.text, 'Hi there');
  const doneItem = events.find((e) => e.event === 'response.output_item.done');
  assert.deepEqual(doneItem.data.item, messageItem);

  const completed = events[events.length - 1].data.response;
  assert.equal(completed.id, events[0].data.response.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.model, 'glm-5.3');
  assert.deepEqual(completed.output, [messageItem]);
  assert.deepEqual(completed.usage, { input_tokens: 0, output_tokens: 2, total_tokens: 2 });
});

test('/v1/responses maps tools and emits function_call output items', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: '<<<TOOL_CALL>>>\n{"name":"Bash","arguments":{"command":"ls -la"}}\n<<<END_TOOL_CALL>>>' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const tools = [
    {
      type: 'function',
      name: 'Bash',
      description: 'run a command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  ];
  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3', input: 'list files', tools }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.output.length, 1, 'no empty message item when only a call was produced');
  assert.deepEqual(body.output[0], {
    id: body.output[0].id,
    call_id: 'call_1',
    type: 'function_call',
    status: 'completed',
    name: 'Bash',
    arguments: '{"command":"ls -la"}',
  });
  assert.match(body.output[0].id, /^fc_[0-9a-f]+_0$/);
  // Tools reach the model through the framing text on the last user message.
  assert.equal(upstream.state.lastBody.messages.length, 1);
  assert.match(upstream.state.lastBody.messages[0].content, /- Bash\(command: str\) — run a command/);
  assert.match(upstream.state.lastBody.messages[0].content, /User request: list files/);
  assert.match(upstream.state.lastBody.signature_prompt, /Available functions:/);
});

test('/v1/responses streaming a tool call never leaks markers', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: 'Let me check. ' } },
    { data: { delta_content: '<<<TOOL_CALL>>>\n{"name":"Bash","arguments":{"command":"ls"}}\n<<<END_TOOL_CALL>>>' } },
    { data: { delta_content: '\nDone.' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      input: 'list files',
      stream: true,
      tools: [{ type: 'function', name: 'Bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
    }),
  });
  const raw = await res.text();
  assert.doesNotMatch(raw, /TOOL_CALL/);
  const events = parseSSE(raw);
  assert.deepEqual(
    events.map((e) => e.event),
    [
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_text.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.function_call_arguments.delta',
      'response.output_item.done',
      'response.completed',
    ]
  );
  const deltas = events.filter((e) => e.event === 'response.output_text.delta');
  // The newline after the end marker arrives in a later chunk, so it streams
  // through; the final item text comes from stripAgentToolCallBlocks, which
  // trims and skips that newline.
  assert.equal(deltas.map((e) => e.data.delta).join(''), 'Let me check. \nDone.');
  const doneText = events.find((e) => e.event === 'response.output_text.done');
  assert.equal(doneText.data.text, 'Let me check. Done.');

  const [msgAdded, fcAdded] = events.filter((e) => e.event === 'response.output_item.added');
  assert.equal(msgAdded.data.output_index, 0);
  assert.equal(msgAdded.data.item.type, 'message');
  assert.equal(fcAdded.data.output_index, 1);
  assert.equal(fcAdded.data.item.type, 'function_call');
  assert.equal(fcAdded.data.item.status, 'in_progress');
  assert.equal(fcAdded.data.item.call_id, 'call_1');
  assert.equal(fcAdded.data.item.name, 'Bash');
  assert.equal(fcAdded.data.item.arguments, '');

  const argDelta = events.find((e) => e.event === 'response.function_call_arguments.delta');
  assert.equal(argDelta.data.delta, '{"command":"ls"}');
  assert.equal(argDelta.data.item_id, fcAdded.data.item.id);
  assert.equal(argDelta.data.output_index, 1);

  const completed = events[events.length - 1].data.response;
  assert.equal(completed.output.length, 2);
  assert.equal(completed.output[0].type, 'message');
  assert.equal(completed.output[0].content[0].text, 'Let me check. Done.');
  assert.equal(completed.output[1].type, 'function_call');
  assert.deepEqual(completed.output[1], events.filter((e) => e.event === 'response.output_item.done')[1].data.item);
});

test('/v1/responses input items: instructions, developer role, reasoning, function history', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'ok' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      instructions: 'be brief',
      tools: [{ type: 'function', name: 'Bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'dev rules' }] },
        { type: 'reasoning', summary: [] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'function_call', call_id: 'call_a', name: 'Bash', arguments: '{"command":"ls"}' },
        { type: 'function_call_output', call_id: 'call_a', output: 'file.txt' },
        { type: 'future_item' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const sent = upstream.state.lastBody.messages;
  assert.deepEqual(sent[0], { role: 'system', content: 'be brief' });
  assert.deepEqual(sent[1], { role: 'system', content: 'dev rules' });
  assert.equal(sent[2].role, 'user');
  assert.match(sent[2].content, /Available functions:/);
  assert.match(sent[2].content, /User request: hello$/);
  assert.equal(sent[3].role, 'assistant');
  assert.match(sent[3].content, /\{"name":"Bash","arguments":\{"command":"ls"\}\}/);
  assert.equal(sent[4].role, 'user');
  assert.match(sent[4].content, /\[Tool result for call_a\]: file\.txt/);
  assert.equal(sent.length, 5);
  assert.ok(upstream.state.lastBody.signature_prompt.includes('be brief'));
});

test('/v1/responses rejects bad requests the way Codex expects', async (t) => {
  API = await startBridge(t);

  const post = (payload) =>
    fetch(`${API}/v1/responses`, { method: 'POST', headers: auth(), body: JSON.stringify(payload) });

  const prev = await post({ input: 'hi', previous_response_id: 'resp_123' });
  assert.equal(prev.status, 400);
  assert.deepEqual(await prev.json(), {
    error: 'previous_response_id is not supported - this bridge is stateless, resend the full input',
  });

  const missing = await post({ model: 'glm-5.3' });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: 'input is required' });

  const blank = await post({ input: '   ' });
  assert.equal(blank.status, 400);
  assert.deepEqual(await blank.json(), { error: 'input is required' });

  const badItems = await post({ input: { not: 'allowed' } });
  assert.equal(badItems.status, 400);
  assert.match((await badItems.json()).error, /^invalid input items/);

  const noMsgs = await post({ input: [{ type: 'reasoning', summary: [] }] });
  assert.equal(noMsgs.status, 400);
  assert.deepEqual(await noMsgs.json(), { error: 'input produced no usable messages' });

  // Non-POST is 405, and the route still demands auth first.
  const getDenied = await fetch(`${API}/v1/responses`, { headers: auth() });
  assert.equal(getDenied.status, 405);
  assert.deepEqual(await getDenied.json(), { error: 'method not allowed - POST /v1/responses' });
  const postDenied = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hi' }),
  });
  assert.equal(postDenied.status, 401);
});

test('/v1/responses upstream failure returns 502 bridge_error (and failed event when streaming)', async (t) => {
  upstream.state.frames = [];
  upstream.state.status = 500;
  API = await startBridge(t);
  t.after(() => {
    upstream.state.status = 200;
  });

  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ input: 'hi' }),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error.type, 'bridge_error');
  assert.match(body.error.message, /Z\.AI error 500/);

  const streamRes = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ input: 'hi', stream: true }),
  });
  assert.equal(streamRes.status, 200);
  const events = parseSSE(await streamRes.text());
  assert.deepEqual(events.map((e) => e.event), ['response.created', 'response.in_progress', 'response.failed']);
  assert.equal(events[2].data.response.status, 'failed');
  assert.equal(events[2].data.response.error.code, 'bridge_error');
  assert.match(events[2].data.response.error.message, /Z\.AI error 500/);
});

// ---- vision uploads across the three endpoints ---------------------------

const PNG_DATA_URL =
  'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');

test('/v1/chat/completions uploads data-URL images and sends files', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'a cat' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image_url', image_url: { url: PNG_DATA_URL } },
          ],
        },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, 'a cat');

  assert.equal(upstream.state.uploadCount, 1);
  assert.equal(upstream.state.lastUpload.url, '/api/v1/files/');
  assert.equal(upstream.state.lastUpload.authorization, 'Bearer header.payload.signature');
  assert.match(upstream.state.lastUpload.contentType, /^multipart\/form-data; boundary=/);
  assert.ok(upstream.state.lastUpload.body.includes(Buffer.from('89504e470d0a1a0a', 'hex')));

  const sent = upstream.state.lastBody;
  assert.equal(sent.files.length, 1);
  assert.equal(sent.files[0].id, 'file-uuid-1');
  assert.equal(sent.files[0].type, 'image');
  assert.equal(sent.files[0].url, '/api/v1/files/file-uuid-1');
  assert.equal(sent.files[0].status, 'uploaded');
  assert.equal(sent.files[0].media, 'image');
  assert.equal(sent.messages[0].content[1].image_url.url, 'file-uuid-1');
  assert.equal(sent.signature_prompt, 'what is this?');
});

test('/v1/chat/completions with tools forwards files too', async (t) => {
  upstream.state.frames = [
    { data: { delta_content: '{"name":"Bash","arguments":{"command":"ls"}}' } },
    { data: { phase: 'done' } },
  ];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: PNG_DATA_URL } },
          ],
        },
      ],
      tools: [
        { type: 'function', function: { name: 'Bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  const sent = upstream.state.lastBody;
  assert.equal(sent.files.length, 1);
  assert.equal(sent.files[0].id, 'file-uuid-1');
  // Typed user content survived framing: framing rides an adjacent system msg.
  const userMsg = sent.messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content), 'image parts must not be reduced to a string');
  assert.equal(userMsg.content[1].image_url.url, 'file-uuid-1');
  const framingMsg = sent.messages.find((m) => m.role === 'system' && /Available functions:/.test(m.content));
  assert.ok(framingMsg, 'framing must be placed for multipart content');
});

test('/v1/chat/completions upload failures surface as 400 invalid_request_error', async (t) => {
  upstream.state.uploadStatus = 500;
  upstream.state.frames = [{ data: { delta_content: 'never' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }] }],
    }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.type, 'invalid_request_error');
  assert.match(body.error.message, /file upload failed: 500/);
});

test('/v1/chat/completions rejects more than 10 images', async (t) => {
  API = await startBridge(t);
  const content = Array.from({ length: 11 }, () => ({ type: 'image_url', image_url: { url: PNG_DATA_URL } }));
  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content }] }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.type, 'invalid_request_error');
  assert.match(body.error.message, /too many images: 11 provided, max 10 per request/);
  assert.equal(upstream.state.uploadCount, 0);
});

test('/v1/chat/completions downloads http image URLs through the stub', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'fetched' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);
  const imageUrl = `http://127.0.0.1:${upstream.port}/image.png`;

  const res = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: imageUrl } }] }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.state.uploadCount, 1);
  const multipart = upstream.state.lastUpload.body.toString('latin1');
  assert.match(multipart, /filename="image\.png"/);
  assert.equal(upstream.state.lastBody.files[0].id, 'file-uuid-1');
  assert.equal(upstream.state.lastBody.messages[0].content[0].image_url.url, 'file-uuid-1');
});

test('/v1/responses uploads input_image parts and rewrites them to file ids', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'a photo' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'glm-5.3',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'describe this' },
            { type: 'input_image', image_url: PNG_DATA_URL },
          ],
        },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.output[0].content[0].text, 'a photo');
  assert.equal(upstream.state.uploadCount, 1);
  const sent = upstream.state.lastBody;
  assert.equal(sent.files.length, 1);
  assert.equal(sent.files[0].id, 'file-uuid-1');
  assert.equal(sent.files[0].type, 'image');
  assert.equal(sent.files[0].status, 'uploaded');
  assert.equal(sent.messages[0].content[1].image_url.url, 'file-uuid-1');
  assert.equal(sent.signature_prompt, 'describe this');
});

test('/v1/responses image upload failure is a 400 with nested invalid_request_error', async (t) => {
  upstream.state.uploadStatus = 500;
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: PNG_DATA_URL }] }],
    }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.type, 'invalid_request_error');
  assert.match(body.error.message, /file upload failed: 500/);
});

test('/v1/messages uploads base64 image blocks and sends files', async (t) => {
  upstream.state.frames = [{ data: { delta_content: 'described' } }, { data: { phase: 'done' } }];
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      max_tokens: 100,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_DATA_URL.split(',')[1] } },
          ],
        },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.content[0].text, 'described');
  assert.equal(upstream.state.uploadCount, 1);
  const sent = upstream.state.lastBody;
  assert.equal(sent.files.length, 1);
  assert.equal(sent.files[0].id, 'file-uuid-1');
  const userMsg = sent.messages.find((m) => m.role === 'user');
  assert.equal(userMsg.content[1].image_url.url, 'file-uuid-1');
  assert.ok(sent.signature_prompt.includes('what is this'));
});

test('/v1/messages upload 401 reports the guest-token error in Anthropic shape', async (t) => {
  upstream.state.uploadStatus = 401;
  API = await startBridge(t);

  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      max_tokens: 100,
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_DATA_URL.split(',')[1] } }],
        },
      ],
    }),
  });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.type, 'error');
  assert.equal(body.error.type, 'api_error');
  assert.match(body.error.message, /^invalid_request_error: file upload unauthorized \(401\)/);
  // One retry after the session refresh, then the honest failure.
  assert.equal(upstream.state.uploadCount, 2);
});
