// anthropic.js - Anthropic Messages API compatibility (/v1/messages).
// Port of internal/app/anthropic.go from the Go reference: Claude Desktop and
// Claude Code speak Anthropic's block format, Z.AI speaks OpenAI's string
// format, so this file is the translator. Pure functions only - the HTTP shape
// lives in server.js and the upstream call is sendToZAI.
const { buildToolsSystemPrompt } = require('./tools');

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

// Desktop/CLI inject billing headers and reminder blocks GLM does not need
// (~30k chars per request).
function stripAnthropicNoise(s) {
  let out = String(s == null ? '' : s).replace(SYSTEM_REMINDER, '');
  const i = out.indexOf('x-anthropic-billing-header:');
  if (i >= 0) {
    const j = out.indexOf('\n', i);
    out = j >= 0 ? out.slice(0, i) + out.slice(j + 1) : out.slice(0, i);
  }
  return out.trim();
}

// Claude Code's auxiliary requests (next-input suggestion, "stepped away"
// recap) carry the tool set but reject any tool_use in the reply, and the
// rejection lands back in the main history. They must be answered text-only.
const AUX_CC_MARKERS = [
  '[SUGGESTION MODE:',
  'The user stepped away and is coming back. Recap in under 40 words',
];

function isAuxiliaryClaudeCodeRequest(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.role !== 'user') continue;
    const text = getMessageContent(m.content);
    return AUX_CC_MARKERS.some((marker) => text.includes(marker));
  }
  return false;
}

// Anthropic content may be a string or an array of blocks.
function getMessageContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

const MAX_SYSTEM = 8000;

function sanitizeAnthropicMessages(msgs) {
  const out = [];
  for (const msg of msgs) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.content !== 'string') {
      // Typed content array (vision parts) passes through byte-exact.
      out.push(msg);
      continue;
    }
    let content = stripAnthropicNoise(msg.content);
    if (msg.role === 'system' && content.length > MAX_SYSTEM) {
      // Keep head AND tail: environment/cwd info sits at the end.
      const head = Math.floor((MAX_SYSTEM * 3) / 4);
      const tail = MAX_SYSTEM - head;
      content = content.slice(0, head) + '\n...[truncated]...\n' + content.slice(-tail);
    }
    if (content === '') continue;
    out.push({ ...msg, content });
  }
  return out;
}

// Official Claude ids -> GLM, per the reference's DESKTOP-GLM-TEST table.
// Only exact official ids map: a suffixed id like claude-opus-4-7-think has to
// fall through to the plain GLM path so parseModelId can peel the suffix off.
const CLAUDE_TO_GLM = {
  'claude-opus-4-7': 'glm-4.7',
  'claude-opus-4-8': 'GLM-5.1',
  'claude-opus-4-6': 'glm-5.2',
  'claude-sonnet-4-6': 'GLM-5-Turbo',
  'claude-3-5-haiku-latest': 'GLM-5v-Turbo',
};

function convertClaudeModelToGLM(claudeModel, knownIds) {
  const clean = String(claudeModel || '').replace(/\[1m\]$/, '');
  if (CLAUDE_TO_GLM[clean]) return CLAUDE_TO_GLM[clean];
  if (knownIds.some((id) => id.toLowerCase() === clean.toLowerCase())) return clean;
  return 'glm-4.7';
}

function getClaudeName(glmModel, prefer1m = false) {
  const reverse = {
    'glm-4.7': 'claude-opus-4-7',
    'GLM-5.1': 'claude-opus-4-8',
    'glm-5.2': 'claude-opus-4-6',
    'GLM-5-Turbo': 'claude-sonnet-4-6',
    'GLM-5v-Turbo': 'claude-3-5-haiku-latest',
  };
  const name = reverse[glmModel] || glmModel;
  if (prefer1m && ['glm-4.7', 'GLM-5-Turbo', 'GLM-5.1'].includes(glmModel)) return name + '[1m]';
  return name;
}

// The CLI may send GLM ids directly (`/model GLM-5v-Turbo`), with or without
// the hub's <source>/ prefix and feature words (`z.ai/glm-5.3-think-max`, or
// `claude-opus-4-7-think`). An id carrying either is handed through so the
// suffix parser can peel the words; an official Claude id keeps its words and
// maps its base to GLM. Everything else keeps the old mapping-to-glm-4.7 rule.
function resolveGLMModel(model, knownIds, opts = {}) {
  if (opts.force) return opts.force;
  const clean = String(model || '').replace(/\[1m\]$/, '');
  if (knownIds.some((id) => id.toLowerCase() === clean.toLowerCase())) return clean;
  const lower = clean.toLowerCase();
  const bare = lower.replace(/^z\.ai\//, '');
  const peeled = bare.replace(/(-(think|search|deepresearch|low|high|max))+$/, '');
  if (bare !== lower || peeled !== bare) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(peeled)) return clean;
    const mapped = CLAUDE_TO_GLM[peeled];
    return mapped ? mapped + clean.slice(clean.length - (bare.length - peeled.length)) : clean;
  }
  return convertClaudeModelToGLM(model, knownIds) || 'glm-4.7';
}

// Desktop sends 59 tools; the cap keeps the framing under ~15k chars. Core
// tools stay first - dropping Read/Write/Edit/Bash makes the model call tools
// the client then rejects as unknown.
const MAX_ANTHROPIC_TOOLS = 30;
const CORE_CLAUDE_TOOLS = [
  'Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Task', 'TodoWrite',
  'WebFetch', 'WebSearch', 'BashOutput', 'KillShell', 'NotebookEdit',
  'SlashCommand', 'ExitPlanMode',
];

function limitAnthropicTools(tools) {
  if (!Array.isArray(tools) || tools.length <= MAX_ANTHROPIC_TOOLS) return tools || [];
  const priority = new Map(CORE_CLAUDE_TOOLS.map((n, i) => [n, i]));
  const core = [];
  const rest = [];
  for (const t of tools) {
    if (t && priority.has(t.name)) core.push(t);
    else rest.push(t);
  }
  core.sort((a, b) => priority.get(a.name) - priority.get(b.name));
  return core.concat(rest).slice(0, MAX_ANTHROPIC_TOOLS);
}

function anthropicImageToPart(block) {
  const src = block && block.source;
  if (!src) return null;
  let url = '';
  if (src.type === 'base64') {
    if (!src.data) return null;
    url = 'data:' + (src.media_type || 'image/png') + ';base64,' + src.data;
  } else if (src.type === 'url') {
    if (!src.url) return null;
    url = src.url;
  } else {
    return null;
  }
  return { type: 'image_url', image_url: { url } };
}

function toolResultText(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    return v
      .filter((x) => x && typeof x.text === 'string' && x.text)
      .map((x) => x.text)
      .join('\n');
  }
  if (v == null) return '';
  return JSON.stringify(v);
}

// One Anthropic message -> one or more OpenAI messages. Thinking blocks and
// other unknown block types are dropped, matching the Go reference.
function convertAnthropicMessage(msg) {
  if (!msg || msg.content == null) return [];
  if (typeof msg.content === 'string') return [{ role: msg.role, content: msg.content }];
  if (!Array.isArray(msg.content)) return [];

  const out = [];
  let textParts = [];
  let toolCalls = [];
  let imageParts = [];

  const flushAssistant = () => {
    if (!toolCalls.length && !textParts.length) return;
    const m = { role: 'assistant', content: textParts.join('\n') };
    if (toolCalls.length) m.tool_calls = toolCalls;
    out.push(m);
    textParts = [];
    toolCalls = [];
  };

  for (const block of msg.content) {
    if (!block) continue;
    switch (block.type) {
      case 'text':
        if (block.text) textParts.push(block.text);
        break;
      case 'image': {
        const part = anthropicImageToPart(block);
        if (part) imageParts.push(part);
        break;
      }
      case 'tool_use':
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input == null ? {} : block.input),
          },
        });
        break;
      case 'tool_result':
        flushAssistant();
        out.push({
          role: 'tool',
          tool_call_id: block.tool_use_id,
          content: toolResultText(block.content),
        });
        break;
      default:
        break;
    }
  }

  if (msg.role === 'assistant') {
    flushAssistant();
    return out;
  }

  if (imageParts.length > 0) {
    const content = textParts.map((t) => ({ type: 'text', text: t })).concat(imageParts);
    out.push({ role: msg.role, content });
    return out;
  }
  if (textParts.length > 0) out.push({ role: msg.role, content: textParts.join('\n') });
  return out;
}

function anthropicToOpenAIMessages(msgs, system) {
  const out = [];
  const systemText = getMessageContent(system);
  if (systemText) out.push({ role: 'system', content: systemText });
  for (const m of msgs) out.push(...convertAnthropicMessage(m));
  return out;
}

function anthropicToolsToOpenAI(tools) {
  const result = [];
  for (const t of tools || []) {
    if (!t || !t.name) continue;
    result.push({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema,
      },
    });
  }
  return result;
}

// The framing rides the LAST user message, like the Go reference: GLM treats a
// leading system block as advice and will narrate an action instead of
// emitting the tool block.
function convertAnthropicToolMessages(messages, tools) {
  const framing = buildToolsSystemPrompt(tools);
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && m.tool_call_id === undefined) {
      lastUserIdx = i;
      break;
    }
  }

  const result = [];
  messages.forEach((msg, i) => {
    if (!msg || typeof msg !== 'object') {
      result.push(msg);
      return;
    }
    switch (msg.role) {
      case 'system':
        result.push(msg);
        break;
      case 'tool':
        result.push({
          role: 'user',
          content: `[Tool result for ${msg.tool_call_id}]: ${msg.content}`,
        });
        break;
      case 'assistant':
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
          const calls = msg.tool_calls
            .filter((c) => c && c.function)
            .map((c) => `{"name":"${c.function.name}","arguments":${c.function.arguments}}`)
            .join('\n');
          result.push({
            role: 'assistant',
            content: String(msg.content || '').trim() + '\n' + calls,
          });
        } else {
          result.push(msg);
        }
        break;
      case 'user': {
        if (i !== lastUserIdx) {
          result.push(msg);
          break;
        }
        const trimmed = String(msg.content || '').trim();
        if (trimmed === '' || trimmed === '(no content)') {
          // CLI continuation nudge after an intent-only assistant turn:
          // framing it with an empty input makes GLM narrate instead of act.
          result.push({
            role: 'user',
            content:
              framing +
              '\n\nUser: (empty continuation nudge)\n\n' +
              'Continue the CURRENT task NOW: you already announced the next action - emit its tool call block immediately. Do not answer in prose.',
          });
          break;
        }
        result.push({ role: 'user', content: framing + '\n\nUser: ' + trimmed });
        break;
      }
      default:
        result.push(msg);
    }
  });

  if (lastUserIdx < 0) result.unshift({ role: 'system', content: framing });
  return result;
}

// A tool call with empty input for a tool that requires fields would fail the
// client's own validation ("required parameter command is missing"), poisoning
// the loop. Drop it instead.
function dropEmptyRequiredToolCalls(calls, tools) {
  const schemas = {};
  for (const t of tools || []) {
    if (t && t.function && t.function.name) schemas[t.function.name] = t.function.parameters || {};
  }
  return (calls || []).filter((c) => {
    const args = String(c.function.arguments || '').trim();
    if (args !== '' && args !== '{}') return true;
    const schema = schemas[c.function.name];
    if (!schema) return false;
    return !(Array.isArray(schema.required) && schema.required.length > 0);
  });
}

function toolCallsToAnthropicBlocks(calls, text) {
  const blocks = [];
  const t = String(text || '').trim();
  if (t) blocks.push({ type: 'text', text: t });
  (calls || []).forEach((c, i) => {
    let input;
    try {
      input = JSON.parse(c.function.arguments);
    } catch (e) {
      input = null;
    }
    const id = /^toolu_/.test(c.id || '') ? c.id : `toolu_${i + 1}`;
    blocks.push({ type: 'tool_use', id, name: c.function.name, input: input || {} });
  });
  return blocks;
}

function anthropicConfig(env = process.env) {
  return {
    // CLAUDE_DESKTOP announces the models under Anthropic names.
    enabled: env.CLAUDE_DESKTOP === 'true',
    prefer1m: env.CLAUDE_DESKTOP_PREFER_1M === 'true',
    forceGlm: env.CLAUDE_DESKTOP_FORCE_GLM || '',
    minGapMs: Number(env.ANTHROPIC_ZAI_MIN_MS || 1500),
  };
}

module.exports = {
  stripAnthropicNoise,
  isAuxiliaryClaudeCodeRequest,
  sanitizeAnthropicMessages,
  getMessageContent,
  convertClaudeModelToGLM,
  getClaudeName,
  resolveGLMModel,
  limitAnthropicTools,
  convertAnthropicMessage,
  anthropicToOpenAIMessages,
  anthropicToolsToOpenAI,
  convertAnthropicToolMessages,
  dropEmptyRequiredToolCalls,
  toolCallsToAnthropicBlocks,
  anthropicImageToPart,
  toolResultText,
  anthropicConfig,
  CLAUDE_TO_GLM,
};
