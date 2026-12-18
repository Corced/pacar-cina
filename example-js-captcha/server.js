// server.js - OpenAI-compatible HTTP endpoint for the Z.AI bridge (zero deps).
// Port of src/index.js from the GLM-ZAI-2API Node reference. Express is gone:
// routing is a switch over pathname/method, body parsing is a size-capped read,
// and SSE is a plain write loop on node:http.
const crypto = require('crypto');
const http = require('http');
const config = require('./config');
const TokenStore = require('./db');
const {
  ZaiSession,
  ConversationStore,
  normalizeModel,
  sendToZAI,
  KNOWN_MODELS,
  DEFAULT_MODEL,
} = require('./zai');
const {
  convertToolMessages,
  parseToolCalls,
  stripFraming,
  stripReasoning,
  stripReasoningTags,
  flushReasoningFree,
  stripToolContent,
} = require('./tools');
const { renderDashboard } = require('./dashboard');

const BODY_LIMIT = 50 * 1024 * 1024;

function generateID() {
  return crypto.randomBytes(16).toString('hex');
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil((text.length + 3) / 4);
}

function messagesToPrompt(messages) {
  let sb = '';
  for (const raw of messages) {
    const msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!msg) continue;
    let content = '';
    if (typeof msg.content === 'string') {
      content = msg.content;
    } else if (Array.isArray(msg.content)) {
      content = msg.content
        .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
    }
    sb += content + '\n\n';
  }
  return sb.trim();
}

function formatOpenAIError(msg, errType = 'api_error') {
  return { error: { message: msg, type: errType, code: null, param: null } };
}

function newChunk(content, model, requestID, finishReason = null) {
  return {
    id: 'chatcmpl-' + requestID,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { content }, finish_reason: finishReason }],
  };
}

function newChunkReasoning(reasoning, model, requestID) {
  return {
    id: 'chatcmpl-' + requestID,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }],
  };
}

function newCompletion(content, prompt, model, requestID, usage = null) {
  const pt = estimateTokens(prompt);
  const ct = estimateTokens(content);
  const finalUsage =
    usage && usage.totalTokens > 0
      ? {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.totalTokens,
        }
      : { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct };

  return {
    id: 'chatcmpl-' + requestID,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: finalUsage,
  };
}

function sseHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(new Error('request body exceeds 50mb'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// A lazy tree of the reference's route surface. `ctx` is the server object the
// zai module expects, and it doubles as the test seam (computeCaptcha).
function createServer(options = {}) {
  const cfg = { ...config, ...(options.config || {}) };
  const tokens = options.tokens || new TokenStore(cfg.dbPath);
  const zaiSession = options.zaiSession || new ZaiSession();
  const conversations = new ConversationStore();
  const ctx = {
    config: cfg,
    tokens,
    zaiSession,
    conversations,
    computeCaptcha: options.computeCaptcha,
  };

  const authorized = (req) => {
    if (!cfg.authEnabled) return true;
    const header = req.headers.authorization || '';
    return header.replace(/^Bearer\s+/i, '').trim() === cfg.authToken;
  };

  const deny = (res) =>
    json(res, 401, {
      type: 'error',
      error: {
        type: 'authentication_error',
        message:
          `Invalid or missing authentication token. In your client app, set API Key to '${cfg.authToken}', ` +
          'or set AUTH_TOKEN= in the environment to disable authentication.',
      },
    });

  /* ---- chat handlers ---- */

  async function handleChatWithTools(res, body, prompt, model, requestID, conv, features) {
    const convertedMsgs = convertToolMessages(body.messages, body.tools);
    const convertedPrompt = messagesToPrompt(convertedMsgs);
    const opts = {
      model,
      webSearch: Boolean(body.webSearch ?? body.search ?? features.webSearch),
      thinking: Boolean(body.deepThink ?? features.thinking),
      imageGen: features.imageGen,
      previewMode: features.previewMode,
      chatID: conv.chatID,
      messages: conv.messages,
      clientMessages: convertedMsgs,
    };
    if (body.deepThink) opts.effort = 'max';

    let fullContent = '';
    let zaiUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    try {
      await sendToZAI(ctx, convertedPrompt, opts, {
        onChunk: (c) => (fullContent += c),
        onUsage: (u) => (zaiUsage = u),
        onReasoning: () => {},
      });
    } catch (err) {
      const status = err.message.includes('401') ? 401 : 500;
      return json(res, status, formatOpenAIError(err.message));
    }

    const content = stripReasoning(fullContent);
    const toolCalls = parseToolCalls(content, body.tools);

    if (toolCalls && toolCalls.length > 0) {
      const cleanContent = stripToolContent(content);
      const entries = toolCalls.map((c, i) => ({
        index: i,
        id: c.id,
        type: c.type,
        function: { name: c.function.name, arguments: c.function.arguments },
      }));

      if (body.stream === true) {
        sseHeaders(res);
        const created = Math.floor(Date.now() / 1000);
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-' + requestID,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: null, tool_calls: entries },
                finish_reason: null,
              },
            ],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-' + requestID,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      return json(res, 200, {
        id: 'chatcmpl-' + requestID,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: cleanContent, tool_calls: entries },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: zaiUsage.promptTokens,
          completion_tokens: zaiUsage.completionTokens,
          total_tokens: zaiUsage.totalTokens,
        },
      });
    }

    const cleanReply = stripFraming(content).trim();
    if (body.stream === true) {
      sseHeaders(res);
      const chunkSize = 2000;
      for (let i = 0; i < cleanReply.length; i += chunkSize) {
        res.write(
          `data: ${JSON.stringify(newChunk(cleanReply.slice(i, i + chunkSize), model, requestID))}\n\n`
        );
      }
      res.write(`data: ${JSON.stringify(newChunk('', model, requestID, 'stop'))}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    return json(
      res,
      200,
      newCompletion(cleanReply, prompt, model, requestID, zaiUsage)
    );
  }

  async function handleChatStream(res, prompt, model, requestID, opts, conv, persist) {
    sseHeaders(res);
    res.write(`data: ${JSON.stringify(newChunk('', model, requestID))}\n\n`);

    const keepAlive = setInterval(() => {
      res.write(`data: ${JSON.stringify(newChunk('', model, requestID))}\n\n`);
    }, 5000);
    keepAlive.unref();

    let fullContent = '';
    const pending = { text: '' };
    let zaiUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    try {
      await sendToZAI(ctx, prompt, opts, {
        onChunk: (chunk) => {
          fullContent += chunk;
          pending.text += chunk;
          const { text: out, hold } = flushReasoningFree(pending);
          if (!hold && out) {
            res.write(`data: ${JSON.stringify(newChunk(out, model, requestID))}\n\n`);
          }
        },
        onUsage: (u) => (zaiUsage = u),
        onReasoning: (r) => {
          const clean = stripReasoningTags(r);
          if (clean) {
            res.write(`data: ${JSON.stringify(newChunkReasoning(clean, model, requestID))}\n\n`);
          }
        },
      });

      if (pending.text) {
        const remaining = stripReasoning(pending.text).trim();
        if (remaining) {
          res.write(`data: ${JSON.stringify(newChunk(remaining, model, requestID))}\n\n`);
        }
      }
    } catch (err) {
      res.write(
        `data: ${JSON.stringify(newChunk(`⚠️ Error: ${err.message}`, model, requestID))}\n\n`
      );
    } finally {
      clearInterval(keepAlive);
    }

    res.write(`data: ${JSON.stringify(newChunk('', model, requestID, 'stop'))}\n\n`);

    if (zaiUsage.totalTokens > 0) {
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-' + requestID,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          usage: {
            prompt_tokens: zaiUsage.promptTokens,
            completion_tokens: zaiUsage.completionTokens,
            total_tokens: zaiUsage.totalTokens,
          },
        })}\n\n`
      );
    }

    res.write('data: [DONE]\n\n');
    res.end();

    if (persist && fullContent) {
      conv.messages.push(
        { role: 'user', content: prompt },
        { role: 'assistant', content: fullContent }
      );
    }
  }

  async function handleChatNonStream(res, prompt, model, requestID, opts, conv, persist) {
    let fullContent = '';
    let zaiUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    try {
      await sendToZAI(ctx, prompt, opts, {
        onChunk: (c) => (fullContent += c),
        onUsage: (u) => (zaiUsage = u),
        onReasoning: () => {},
      });
    } catch (err) {
      const status = err.message.includes('401') ? 401 : 500;
      return json(res, status, formatOpenAIError(err.message));
    }

    const content = stripReasoning(fullContent);
    if (persist) {
      conv.messages.push(
        { role: 'user', content: prompt },
        { role: 'assistant', content }
      );
    }

    json(res, 200, newCompletion(content, prompt, model, requestID, zaiUsage));
  }

  /* ---- one handler, one switch ---- */

  async function handle(req, res) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const method = req.method;

    // CORS, on every response including errors.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Session-Id, X-Fresh-Session'
    );
    if (method === 'OPTIONS') {
      res.writeHead(200);
      return res.end();
    }

    const authRoutes = {
      'GET /v1/models': true,
      'GET /models': true,
      'POST /v1/chat/completions': true,
      'POST /admin/session/clear': true,
      'POST /stop': true,
    };
    const needsAuth =
      authRoutes[method + ' ' + pathname] === true ||
      pathname.startsWith('/admin/clients/');

    if (needsAuth && !authorized(req)) return deny(res);

    let body = {};
    if (method === 'POST') {
      let raw;
      try {
        raw = await readBody(req);
      } catch (err) {
        return json(res, 413, formatOpenAIError(err.message, 'invalid_request_error'));
      }
      if (raw.trim()) {
        try {
          body = JSON.parse(raw);
        } catch (err) {
          return json(res, 400, formatOpenAIError('invalid JSON body: ' + err.message, 'invalid_request_error'));
        }
      }
    }

    if (method === 'GET' && (pathname === '/v1' || pathname === '/v1/')) {
      return json(res, 200, {
        status: 'ready',
        message: 'GLM-ZAI-2API OpenAI endpoint is active.',
        endpoints: { models: '/v1/models', chat: '/v1/chat/completions' },
        auth: {
          enabled: cfg.authEnabled,
          apiKey: cfg.authEnabled ? cfg.authToken : '(disabled)',
          hint: cfg.authEnabled
            ? `In your client app, set API Key to '${cfg.authToken}' (or set AUTH_TOKEN= to disable)`
            : 'Authentication is disabled',
        },
      });
    }

    if (method === 'GET' && pathname === '/') {
      const html = renderDashboard(req.headers.host || `localhost:${cfg.port}`, 'sk-zai-••••••••');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (method === 'GET' && pathname === '/status') {
      const snap = zaiSession.snapshot();
      return json(res, 200, {
        connected: snap.initialized,
        userName: snap.userName,
        userId: snap.initialized ? snap.userId : '',
        feVersion: snap.feVersion,
        activeSessions: conversations.count(),
        features: snap.features,
        mode: 'direct',
        port: String(cfg.port),
        tokenCount: tokens.count(),
      });
    }

    if (method === 'GET' && pathname === '/healthz') {
      const tokenCount = tokens.count();
      return json(res, 200, {
        ok: true,
        healthy: zaiSession.initialized,
        tokenCount,
        hasToken: tokenCount > 0,
        model: DEFAULT_MODEL,
        authEnabled: cfg.authEnabled,
      });
    }

    if (method === 'GET' && pathname === '/v1/models') {
      const now = Math.floor(Date.now() / 1000);
      const data = KNOWN_MODELS.map((m) => ({
        id: m,
        object: 'model',
        created: now,
        owned_by: 'z-ai',
        display_name: m,
      }));
      return json(res, 200, { object: 'list', data });
    }

    if (method === 'GET' && pathname === '/models') {
      return json(res, 200, { models: KNOWN_MODELS, currentModel: DEFAULT_MODEL });
    }

    if (method === 'POST' && pathname === '/v1/chat/completions') {
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return json(
          res,
          400,
          formatOpenAIError('messages is required and must be an array', 'invalid_request_error')
        );
      }

      const model = normalizeModel(body.model, Boolean(cfg.zaiToken));
      const sessionID = req.headers['x-session-id'] || 'default';
      const fresh = req.headers['x-fresh-session'] === 'true';
      const conv = conversations.getOrCreate(sessionID, fresh);
      const requestID = generateID();
      const prompt = messagesToPrompt(body.messages);
      const features = zaiSession.features;

      if (Array.isArray(body.tools) && body.tools.length > 0) {
        return handleChatWithTools(res, body, prompt, model, requestID, conv, features);
      }

      const opts = {
        model,
        webSearch: Boolean(body.webSearch ?? body.search ?? features.webSearch),
        thinking: Boolean(body.deepThink ?? features.thinking),
        imageGen: features.imageGen,
        previewMode: features.previewMode,
        chatID: conv.chatID,
        messages: conv.messages,
        clientMessages: body.messages,
      };
      if (body.deepThink) opts.effort = 'max';

      if (body.stream === true) {
        return handleChatStream(res, prompt, model, requestID, opts, conv, features.persistHistory);
      }
      return handleChatNonStream(res, prompt, model, requestID, opts, conv, features.persistHistory);
    }

    if (method === 'POST' && pathname === '/prompt') {
      const { prompt, search, deepThink, webSearch } = body;
      if (!prompt) return json(res, 400, { error: 'Prompt is required' });

      const sessionID = req.headers['x-session-id'] || 'default';
      const fresh = req.headers['x-fresh-session'] === 'true';
      const conv = conversations.getOrCreate(sessionID, fresh);
      const features = zaiSession.features;
      const opts = {
        model: DEFAULT_MODEL,
        webSearch: Boolean(webSearch ?? search ?? features.webSearch),
        thinking: Boolean(deepThink ?? features.thinking),
        chatID: conv.chatID,
        messages: conv.messages,
      };
      if (deepThink) opts.effort = 'max';

      let fullContent = '';
      try {
        await sendToZAI(ctx, prompt, opts, {
          onChunk: (c) => (fullContent += c),
          onUsage: () => {},
          onReasoning: () => {},
        });
      } catch (err) {
        return json(res, 500, { success: false, error: err.message });
      }

      if (features.persistHistory) {
        conv.messages.push(
          { role: 'user', content: prompt },
          { role: 'assistant', content: fullContent }
        );
      }
      return json(res, 200, { success: true, response: fullContent });
    }

    if (method === 'POST' && pathname === '/features') {
      const f = zaiSession.features;
      if (typeof body.webSearch === 'boolean') {
        f.webSearch = body.webSearch;
        f.autoWebSearch = body.webSearch;
      }
      if (typeof body.thinking === 'boolean') f.thinking = body.thinking;
      if (typeof body.imageGen === 'boolean') f.imageGen = body.imageGen;
      if (typeof body.previewMode === 'boolean') f.previewMode = body.previewMode;
      if (typeof body.persistHistory === 'boolean') f.persistHistory = body.persistHistory;
      return json(res, 200, { success: true, features: f });
    }

    if (method === 'GET' && pathname === '/admin/stats') {
      return json(res, 200, {
        mode: 'direct',
        totalClients: zaiSession.initialized ? 1 : 0,
        activeSessions: conversations.count(),
        stats: { totalRequests: Math.floor(conversations.totalMessages() / 2) },
      });
    }

    if (method === 'GET' && pathname === '/admin/health') {
      return json(res, zaiSession.initialized ? 200 : 503, {
        healthy: zaiSession.initialized,
        mode: 'direct',
      });
    }

    if (method === 'GET' && pathname === '/admin/clients') {
      return json(res, 200, {
        clients: zaiSession.initialized ? [{ id: 'session', status: 'idle' }] : [],
      });
    }

    if (method === 'POST' && pathname === '/admin/session/clear') {
      conversations.clear();
      return json(res, 200, {
        success: true,
        message: 'All session histories cleared',
        activeSessions: 0,
      });
    }

    if (pathname.startsWith('/admin/clients/')) {
      conversations.clear();
      return json(res, 200, { success: true, message: 'History cleared' });
    }

    if (method === 'GET' && pathname === '/inject.js') {
      return json(res, 200, { message: 'Direct mode' });
    }

    if (method === 'POST' && pathname === '/stop') {
      return json(res, 200, { success: true, message: 'Stop acknowledged' });
    }

    return json(res, 404, formatOpenAIError('not found: ' + pathname, 'invalid_request_error'));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, formatOpenAIError(err.message));
      else res.end();
    });
  });
  server.context = ctx;
  return server;
}

function startServer(options = {}) {
  const cfg = { ...config, ...(options.config || {}) };
  const server = createServer(options);
  const TokenWorker = require('./worker');
  const worker = new TokenWorker(server.context.tokens, cfg);
  worker.start();

  server.listen(cfg.port, cfg.host, () => {
    console.log(`[Server] Listening on http://${cfg.host}:${cfg.port}`);
    console.log(`[Server] OpenAI API: http://localhost:${cfg.port}/v1/chat/completions`);
    console.log(`[Server] Token DB: ${cfg.dbPath} (${server.context.tokens.count()} tokens)`);
    if (cfg.authEnabled) console.log(`[Server] Auth: set API key to '${cfg.authToken}'`);
  });

  const zaiSession = server.context.zaiSession;
  zaiSession.initialize(cfg.zaiToken).catch((err) => {
    console.log(`[Startup] Session init deferred - will retry on request: ${err.message}`);
  });

  return { server, worker };
}

if (require.main === module) {
  startServer().server.on('error', (err) => {
    console.error('Fatal server startup error:', err.message);
    process.exit(1);
  });
}

module.exports = { createServer, startServer };
