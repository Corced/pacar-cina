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
  parseModelId,
  normalizeModel,
  sendToZAI,
  DEFAULT_MODEL,
} = require('./zai');
const {
  convertToolMessages,
  parseToolCalls,
  stripAgentToolCallBlocks,
  AgentToolStreamInterceptor,
  stripFraming,
  stripReasoning,
  stripReasoningTags,
  flushReasoningFree,
  stripToolContent,
} = require('./tools');
const { VisionProcessor } = require('./vision');
const {
  convertResponsesInput,
  convertResponsesTools,
  responsesUsage,
  responsesOutputMessage,
  responsesOutputFunctionCall,
  buildResponsesOutput,
  createResponsesSSE,
} = require('./responses');
const { renderDashboard } = require('./dashboard');
const { ModelCatalog, adminModelsView } = require('./models');
const {
  resolveGLMModel,
  getClaudeName,
  anthropicConfig,
  isAuxiliaryClaudeCodeRequest,
  sanitizeAnthropicMessages,
  anthropicToOpenAIMessages,
  anthropicToolsToOpenAI,
  limitAnthropicTools,
  convertAnthropicToolMessages,
  dropEmptyRequiredToolCalls,
  toolCallsToAnthropicBlocks,
} = require('./anthropic');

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
  const catalog =
    options.catalog ||
    new ModelCatalog({
      baseUrl: options.zaiBaseUrl,
      getToken: () => zaiSession.token || cfg.zaiToken,
      fetchImpl: options.fetch,
      log: (msg) => {
        if (cfg.logLevel === 'debug') console.log(msg);
      },
    });

  // Vision uploads hit the same Z.AI base as the chat endpoint and ride the
  // session token; a 401 re-initializes the session once and retries.
  const vision =
    options.vision ||
    new VisionProcessor({
      baseUrl: () =>
        (options.zaiBaseUrl || process.env.ZAI_BASE_URL || 'https://chat.z.ai').replace(/\/+$/, ''),
      getToken: () => zaiSession.token || cfg.zaiToken,
      refreshToken: async () => {
        zaiSession.initialized = false;
        await zaiSession.initialize(cfg.zaiToken);
        return zaiSession.token || cfg.zaiToken;
      },
      fetchImpl: options.visionFetch,
      log: (msg) => {
        if (cfg.logLevel === 'debug') console.log(msg);
      },
    });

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

  // A model id may carry <source>/ and feature words (-think/-search/
  // -deepresearch/-low/-high/-max, stacked from the right). The words only
  // ever turn a feature ON, so a panel toggle that is already on still wins.
  // Chat keeps its old normalizeModel rules (aliases, guest remap); the
  // Anthropic/Responses routes keep their resolveGLMModel rules and never
  // alias-remap or guest-remap.
  const modelRequest = async (body, chat) => {
    let raw = String(body.model || '');
    if (!chat) {
      const knownIds = await catalog.ids();
      raw = resolveGLMModel(raw, knownIds, { force: claude.forceGlm });
    }
    const id = parseModelId(raw);
    return {
      // Chat keeps normalizeModel's alias + guest-remap rules on the base id;
      // the Anthropic/Responses routes take the base as written.
      model: chat ? normalizeModel(raw, Boolean(cfg.zaiToken)) : id.base || 'glm-4.7',
      thinking: id.thinking,
      webSearch: id.webSearch,
      deepResearch: id.deepResearch,
      effort: body.deepThink ? 'max' : id.effort,
    };
  };

  async function handleChatWithTools(res, body, prompt, model, requestID, conv, features, visionFiles, want) {
    const convertedMsgs = convertToolMessages(body.messages, body.tools);
    const convertedPrompt = messagesToPrompt(convertedMsgs);
    const opts = {
      model,
      webSearch: Boolean(body.webSearch ?? body.search ?? (features.webSearch || want.webSearch)),
      thinking: Boolean(body.deepThink ?? (features.thinking || want.thinking)),
      effort: want.effort,
      imageGen: features.imageGen,
      previewMode: features.previewMode,
      chatID: conv.chatID,
      messages: conv.messages,
      clientMessages: convertedMsgs,
      ...(visionFiles ? { files: visionFiles } : {}),
      ...(want.deepResearch ? { deepResearch: true } : {}),
    };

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

  /* ---- Anthropic Messages API (/v1/messages) ---- */
  // Claude Desktop / Claude Code speak Anthropic's block format; Z.AI speaks
  // OpenAI strings. anthropic.js holds the translation, this holds the wire.

  const claude = { ...anthropicConfig(), ...(options.anthropic || {}) };
  let lastZaiCall = 0;
  const waitZaiGap = async () => {
    const wait = claude.minGapMs - (Date.now() - lastZaiCall);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastZaiCall = Date.now();
  };
  const isWafError = (err) => /WAF|405/.test(String((err && err.message) || err));

  async function anthropicSendToZAI(prompt, opts, onChunk) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, attempt * 2000));
        if (cfg.logLevel === 'debug') console.log(`[Anthropic] WAF retry ${attempt}/2`);
      }
      await waitZaiGap();
      let text = '';
      try {
        await sendToZAI(ctx, prompt, opts, {
          onChunk: (c) => {
            text += c;
            if (onChunk) onChunk(c);
          },
          onUsage: () => {},
          onReasoning: () => {},
        });
        return text;
      } catch (err) {
        lastErr = err;
        if (!isWafError(err)) throw err;
      }
    }
    throw lastErr;
  }

  function writeAnthropicError(res, err) {
    const message = String((err && err.message) || err);
    const status = message.includes('401') ? 401 : isWafError(err) ? 529 : 500;
    if (status === 529) res.setHeader('Retry-After', '15');
    json(res, status, { type: 'error', error: { type: 'api_error', message } });
  }

  function anthropicSSE(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    return (event, data) => res.write(`event: ${event}\ndata: ${data}\n\n`);
  }

  function messageStart(write, msgID, model) {
    write(
      'message_start',
      JSON.stringify({
        type: 'message_start',
        message: { id: msgID, type: 'message', role: 'assistant', model, content: [] },
      })
    );
  }

  // Anthropic's stop sequence: one message_delta, then message_stop.
  function messageEnd(write, stopReason) {
    write(
      'message_delta',
      JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null } })
    );
    write('message_stop', '{"type":"message_stop"}');
  }

  // UTF-16 safe split: never cut a surrogate pair in half.
  function textChunks(text, size = 2000) {
    const out = [];
    let i = 0;
    while (i < text.length) {
      let end = Math.min(i + size, text.length);
      const code = text.charCodeAt(end - 1);
      if (end < text.length && code >= 0xd800 && code <= 0xdbff) end++;
      out.push(text.slice(i, end));
      i = end;
    }
    return out;
  }

  function writeAnthropicText(res, claudeModel, requestID, text, stream) {
    const msgID = `msg_${requestID}`;
    if (!stream) {
      return json(res, 200, {
        id: msgID,
        type: 'message',
        role: 'assistant',
        model: claudeModel,
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
      });
    }
    const write = anthropicSSE(res);
    messageStart(write, msgID, claudeModel);
    write('content_block_start', '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}');
    for (const chunk of textChunks(text)) {
      write(
        'content_block_delta',
        JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: chunk },
        })
      );
    }
    write('content_block_stop', '{"type":"content_block_stop","index":0}');
    messageEnd(write, 'end_turn');
    res.end();
  }

  function writeAnthropicTools(res, claudeModel, requestID, text, calls, stream) {
    const msgID = `msg_${requestID}`;
    const blocks = toolCallsToAnthropicBlocks(calls, text);

    if (!stream) {
      return json(res, 200, {
        id: msgID,
        type: 'message',
        role: 'assistant',
        model: claudeModel,
        content: blocks,
        stop_reason: 'tool_use',
      });
    }

    const write = anthropicSSE(res);
    messageStart(write, msgID, claudeModel);
    let index = 0;
    const t = String(text || '').trim();
    if (t) {
      write(
        'content_block_start',
        JSON.stringify({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      );
      write(
        'content_block_delta',
        JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: t } })
      );
      write('content_block_stop', JSON.stringify({ type: 'content_block_stop', index }));
      index++;
    }
    calls.forEach((c, i) => {
      // Tool input MUST arrive as input_json_delta: clients ignore an `input`
      // in content_block_start and the tool then runs with empty arguments.
      const id = /^toolu_/.test(c.id || '') ? c.id : `toolu_${i + 1}`;
      write(
        'content_block_start',
        JSON.stringify({
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id, name: c.function.name, input: {} },
        })
      );
      const partial = String(c.function.arguments || '').trim() || '{}';
      write(
        'content_block_delta',
        JSON.stringify({
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: partial },
        })
      );
      write('content_block_stop', JSON.stringify({ type: 'content_block_stop', index }));
      index++;
    });
    messageEnd(write, 'tool_use');
    res.end();
  }

  async function handleAnthropicMessages(req, res, body) {
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return json(res, 400, { error: 'messages is required' });
    }

    const want = await modelRequest(body, false);
    const glmModel = want.model;
    const claudeModel = body.model;

    const sessionID = req.headers['x-session-id'] || 'default';
    const conv = conversations.getOrCreate(sessionID, req.headers['x-fresh-session'] === 'true');
    const requestID = generateID();
    const stream = body.stream === true;

    let openAIMsgs = sanitizeAnthropicMessages(anthropicToOpenAIMessages(body.messages, body.system));
    let openAITools = anthropicToolsToOpenAI(limitAnthropicTools(Array.isArray(body.tools) ? body.tools : []));

    // CLI auxiliary prompts must be answered without tools, or the CLI rejects
    // the reply and the error lands in the main conversation.
    if (isAuxiliaryClaudeCodeRequest(body.messages) && openAITools.length > 0) {
      openAITools = [];
    }

    let prompt = messagesToPrompt(openAIMsgs);

    // Vision: upload image_url parts (from converted image blocks), rewrite
    // urls to Z.AI file ids, collect the "files" payload.
    let visionFiles = null;
    try {
      const processed = await vision.process(openAIMsgs);
      if (processed.files) {
        openAIMsgs = processed.messages;
        prompt = messagesToPrompt(openAIMsgs);
        visionFiles = processed.files;
      }
    } catch (err) {
      return writeAnthropicError(res, new Error('invalid_request_error: ' + err.message));
    }

    const opts = {
      model: glmModel,
      webSearch: Boolean(body.webSearch ?? (zaiSession.features.webSearch || want.webSearch)),
      thinking: Boolean(body.deepThink ?? (zaiSession.features.thinking || want.thinking)),
      effort: want.effort,
      imageGen: zaiSession.features.imageGen,
      previewMode: zaiSession.features.previewMode,
      chatID: conv.chatID,
      messages: conv.messages,
      clientMessages: openAIMsgs,
      ...(visionFiles ? { files: visionFiles } : {}),
      ...(want.deepResearch ? { deepResearch: true } : {}),
    };

    if (openAITools.length > 0) {
      const converted = convertAnthropicToolMessages(openAIMsgs, openAITools);
      const toolOpts = { ...opts, clientMessages: converted };
      let content;
      try {
        content = await anthropicSendToZAI(messagesToPrompt(converted), toolOpts, null);
      } catch (err) {
        return writeAnthropicError(res, err);
      }
      const calls = dropEmptyRequiredToolCalls(parseToolCalls(stripReasoning(content), openAITools), openAITools);
      if (calls.length > 0) {
        return writeAnthropicTools(res, claudeModel, requestID, stripToolContent(content), calls, stream);
      }
      // No parsable calls: don't leak raw contract markers to the client.
      if (content.includes('<<<TOOL_CALL>>>')) {
        content = stripAgentToolCallBlocks(content);
      }
      return writeAnthropicText(res, claudeModel, requestID, stripFraming(content).trim(), stream);
    }

    if (stream) {
      const write = anthropicSSE(res);
      const msgID = `msg_${requestID}`;
      messageStart(write, msgID, claudeModel);
      write(
        'content_block_start',
        '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}'
      );
      write('ping', '{"type":"ping"}');

      let full = '';
      let stopReason = 'end_turn';
      try {
        const finalText = await anthropicSendToZAI(prompt, opts, (chunk) => {
          full += chunk;
          write(
            'content_block_delta',
            JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: chunk },
            })
          );
        });
        if (!full) full = finalText;
      } catch (err) {
        stopReason = 'error';
        if (cfg.logLevel === 'debug') console.log('[Anthropic Stream] Error:', err.message);
      }

      write('content_block_stop', '{"type":"content_block_stop","index":0}');
      messageEnd(write, stopReason);
      res.end();

      if (zaiSession.features.persistHistory && stopReason === 'end_turn' && full) {
        conv.messages.push(
          { role: 'user', content: prompt },
          { role: 'assistant', content: full }
        );
      }
      return;
    }

    let text;
    try {
      text = await anthropicSendToZAI(prompt, opts, null);
    } catch (err) {
      return writeAnthropicError(res, err);
    }
    writeAnthropicText(res, claudeModel, requestID, text, false);
    if (zaiSession.features.persistHistory) {
      conv.messages.push(
        { role: 'user', content: prompt },
        { role: 'assistant', content: text }
      );
    }
  }

  /* ---- OpenAI Responses API (/v1/responses) ---- */
  // Codex CLI talks only to /v1/responses. Map input items onto the same Z.AI
  // pipeline as /v1/chat/completions, then assemble message / function_call
  // output items. Stateless: Codex resends the full history each request.

  async function responsesRun(prompt, opts, tools, onDelta) {
    let interceptor = null;
    let onContent = onDelta;
    if (tools.length > 0) {
      interceptor = new AgentToolStreamInterceptor();
      onContent = (delta) => {
        const { contentDelta } = interceptor.feed(delta);
        if (contentDelta && onDelta) onDelta(contentDelta);
      };
    }
    let content = '';
    try {
      await sendToZAI(ctx, prompt, opts, {
        onChunk: (c) => {
          content += c;
          if (onContent) onContent(c);
        },
        onUsage: () => {},
        onReasoning: () => {},
      });
    } catch (err) {
      return { error: err };
    }
    if (interceptor) {
      const tail = interceptor.flushFinal();
      if (tail && onDelta) onDelta(tail);
    }
    const clean = stripAgentToolCallBlocks(content);
    const calls = tools.length > 0 ? parseToolCalls(content, tools) : [];
    return {
      message: clean,
      textEmitted: clean.trim() !== '',
      calls,
    };
  }

  async function handleResponses(req, res, body) {
    if (body.previous_response_id) {
      return json(res, 400, {
        error: 'previous_response_id is not supported - this bridge is stateless, resend the full input',
      });
    }

    let msgs;
    try {
      msgs = convertResponsesInput(body.input);
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    if (typeof body.instructions === 'string' && body.instructions !== '') {
      msgs = [{ role: 'system', content: body.instructions }, ...msgs];
    }

    const want = await modelRequest(body, false);
    const model = want.model;
    const tools = convertResponsesTools(body.tools);

    const sessionID = req.headers['x-session-id'] || 'responses-default';
    const conv = conversations.getOrCreate(sessionID, false);
    const requestID = generateID();

    // Vision: upload input_image parts, rewrite urls to Z.AI file ids.
    let visionFiles = null;
    try {
      const processed = await vision.process(msgs);
      if (processed.files) {
        msgs = processed.messages;
        visionFiles = processed.files;
      }
    } catch (err) {
      return json(res, 400, { error: { message: err.message, type: 'invalid_request_error' } });
    }

    if (tools.length > 0) {
      msgs = convertToolMessages(msgs, tools);
    }
    const prompt = messagesToPrompt(msgs);
    const opts = {
      model,
      webSearch: want.webSearch,
      thinking: want.thinking,
      effort: want.effort,
      chatID: conv.chatID,
      messages: conv.messages,
      clientMessages: msgs,
      ...(visionFiles ? { files: visionFiles } : {}),
      ...(want.deepResearch ? { deepResearch: true } : {}),
    };
    const stream = body.stream === true;

    if (!stream) {
      const result = await responsesRun(prompt, opts, tools, null);
      if (result.error) {
        return json(res, 502, {
          error: { message: result.error.message, type: 'bridge_error' },
        });
      }
      const output = buildResponsesOutput(requestID, result);
      return json(res, 200, {
        id: 'resp_' + requestID,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model,
        output,
        parallel_tool_calls: true,
        tool_choice: 'auto',
        usage: responsesUsage(prompt, result.message),
      });
    }

    const respID = 'resp_' + requestID;
    const sse = createResponsesSSE(res);
    const created = { id: respID, object: 'response', status: 'in_progress', model };
    sse('response.created', { type: 'response.created', response: created });
    sse('response.in_progress', { type: 'response.in_progress', response: created });

    let outputIdx = 0;
    let textStarted = false;
    const startMessage = () => {
      if (textStarted) return;
      textStarted = true;
      sse('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIdx,
        item: {
          id: 'msg_' + requestID,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [],
        },
      });
      sse('response.content_part.added', {
        type: 'response.content_part.added',
        item_id: 'msg_' + requestID,
        output_index: outputIdx,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
    };

    const result = await responsesRun(prompt, opts, tools, (delta) => {
      startMessage();
      sse('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: 'msg_' + requestID,
        output_index: outputIdx,
        content_index: 0,
        delta,
      });
    });
    if (result.error) {
      sse('response.failed', {
        type: 'response.failed',
        response: {
          id: respID,
          object: 'response',
          status: 'failed',
          model,
          error: { code: 'bridge_error', message: result.error.message },
        },
      });
      return res.end();
    }

    const output = [];
    if (textStarted || result.textEmitted || result.calls.length === 0) {
      sse('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: 'msg_' + requestID,
        output_index: outputIdx,
        content_index: 0,
        text: result.message,
      });
      const item = responsesOutputMessage(requestID, result.message);
      sse('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: outputIdx,
        item,
      });
      output.push(item);
      outputIdx++;
    }

    result.calls.forEach((c, i) => {
      const item = responsesOutputFunctionCall(requestID, i, c);
      sse('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIdx,
        item: {
          id: item.id,
          type: 'function_call',
          status: 'in_progress',
          call_id: item.call_id,
          name: item.name,
          arguments: '',
        },
      });
      sse('response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: item.id,
        output_index: outputIdx,
        delta: c.function.arguments,
      });
      sse('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: outputIdx,
        item,
      });
      output.push(item);
      outputIdx++;
    });

    sse('response.completed', {
      type: 'response.completed',
      response: {
        id: respID,
        object: 'response',
        status: 'completed',
        model,
        output,
        usage: responsesUsage(prompt, result.message),
      },
    });
    res.end();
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
      'POST /v1/messages': true,
      'POST /v1/responses': true,
      'GET /admin/models': true,
      'POST /admin/session/clear': true,
      'POST /stop': true,
    };
    const needsAuth =
      authRoutes[method + ' ' + pathname] === true ||
      pathname === '/v1/responses' ||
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
      const models = await catalog.list();
      // CLAUDE_DESKTOP announces the catalog under Anthropic names, so a
      // Claude client can pick a model it recognises (same list, renamed).
      const data = models.map((m) =>
        claude.enabled
          ? {
              id: getClaudeName(m.id, claude.prefer1m),
              object: 'model',
              created: now,
              owned_by: 'anthropic',
              display_name: getClaudeName(m.id, claude.prefer1m),
            }
          : {
              id: m.id,
              object: 'model',
              created: now,
              owned_by: 'z-ai',
              display_name: m.name || m.id,
              description: m.description || '',
            }
      );
      return json(res, 200, { object: 'list', data });
    }

    if (method === 'GET' && pathname === '/models') {
      const ids = await catalog.ids();
      return json(res, 200, { models: ids, currentModel: ids[0] || DEFAULT_MODEL });
    }

    if (pathname === '/v1/responses' && method !== 'POST') {
      return json(res, 405, { error: 'method not allowed - POST /v1/responses' });
    }

    if (method === 'POST' && pathname === '/v1/responses') {
      return handleResponses(req, res, body);
    }

    if (method === 'POST' && pathname === '/v1/messages') {
      return handleAnthropicMessages(req, res, body);
    }

    if (method === 'POST' && pathname === '/v1/chat/completions') {
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return json(
          res,
          400,
          formatOpenAIError('messages is required and must be an array', 'invalid_request_error')
        );
      }

      const want = await modelRequest(body, true);
      const model = want.model;
      const sessionID = req.headers['x-session-id'] || 'default';
      const fresh = req.headers['x-fresh-session'] === 'true';
      const conv = conversations.getOrCreate(sessionID, fresh);
      const requestID = generateID();

      // Vision: upload image_url parts, rewrite urls to Z.AI file ids, collect
      // the "files" payload. Text-only requests never get a files key.
      let visionFiles = null;
      try {
        const processed = await vision.process(body.messages);
        if (processed.files) {
          body.messages = processed.messages;
          visionFiles = processed.files;
        }
      } catch (err) {
        return json(res, 400, formatOpenAIError(err.message, 'invalid_request_error'));
      }

      const prompt = messagesToPrompt(body.messages);
      const features = zaiSession.features;

      if (Array.isArray(body.tools) && body.tools.length > 0) {
        return handleChatWithTools(res, body, prompt, model, requestID, conv, features, visionFiles, want);
      }

      const opts = {
        model,
        webSearch: Boolean(body.webSearch ?? body.search ?? (features.webSearch || want.webSearch)),
        thinking: Boolean(body.deepThink ?? (features.thinking || want.thinking)),
        effort: want.effort,
        imageGen: features.imageGen,
        previewMode: features.previewMode,
        chatID: conv.chatID,
        messages: conv.messages,
        clientMessages: body.messages,
        ...(visionFiles ? { files: visionFiles } : {}),
        ...(want.deepResearch ? { deepResearch: true } : {}),
      };

      if (body.stream === true) {
        return handleChatStream(res, prompt, model, requestID, opts, conv, features.persistHistory);
      }
      return handleChatNonStream(res, prompt, model, requestID, opts, conv, features.persistHistory);
    }

    if (method === 'POST' && pathname === '/prompt') {
      const { prompt, search, deepThink, webSearch } = body;
      if (!prompt) return json(res, 400, { error: 'Prompt is required' });
      const want = await modelRequest(body, true);

      const sessionID = req.headers['x-session-id'] || 'default';
      const fresh = req.headers['x-fresh-session'] === 'true';
      const conv = conversations.getOrCreate(sessionID, fresh);
      const features = zaiSession.features;
      const opts = {
        model: want.model,
        webSearch: Boolean(webSearch ?? search ?? (features.webSearch || want.webSearch)),
        thinking: Boolean(deepThink ?? (features.thinking || want.thinking)),
        effort: want.effort,
        chatID: conv.chatID,
        messages: conv.messages,
        ...(want.deepResearch ? { deepResearch: true } : {}),
      };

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

    if (method === 'GET' && pathname === '/admin/models') {
      return json(res, 200, adminModelsView(await catalog.list()));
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
  ctx.catalog = catalog;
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
