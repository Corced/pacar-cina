// model.js - Model catalog, normalization and Z.AI request-body shaping.
// Pure module (no config, no network) so it can be tested without a session.
// Port of the model half of zai.js (GLM-ZAI-2API reference).
const crypto = require('crypto');

const KNOWN_MODELS = ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2'];
const DEFAULT_MODEL = 'glm-5.3-flash';

// Guest accounts only get glm-5.3-flash on the wire; every other id comes back
// "Model not available for current user level" (live probe 2026-12).
const GUEST_MODEL = 'glm-5.3-flash';

const MODEL_ALIASES = {
  'glm-5.4': 'glm-5.4',
  'glm-5.3': 'glm-5.3',
  'glm-5.3-flash': 'glm-5.3-flash',
  'glm-5.3-flashx': 'glm-5.3-flash',
  'glm-5.2': 'glm-5.2',
  'glm-4.7': 'x-preview-l',
  'glm-5.1': 'glm-5.3',
  'glm-5': 'glm-5.3',
  'glm-5-turbo': 'x-preview-l',
  'glm-5v-turbo': 'x-preview-l',
  'x-preview-l': 'x-preview-l',
};

const ALWAYS_THINK_MODELS = {
  'x-preview-l': true,
  'glm-5.3': true,
};

// Request ids may carry the hub's z.ai/ prefix and stack feature/effort words
// from the right: z.ai/glm-5.3-flash-think-search, glm-5.3-think-max,
// glm-5.3-max-think. Effort words only peel off when the remainder is a model
// this file knows, so an unknown upstream name like glm-9-max stays literal.
// `cn/` is not stripped on purpose: this bridge only speaks chat.z.ai, and a
// cn/ id must fail upstream rather than quietly route to the wrong site.
const PREFIX = 'z.ai/';
const SUFFIX_WORDS = {
  think: 'thinking',
  search: 'webSearch',
  deepresearch: 'deepResearch',
};
const EFFORTS = ['low', 'high', 'max'];

// Grammar only: returns the base id with source prefix and trailing words
// removed, plus which words were there. Case of the base is preserved.
function parseModelId(raw) {
  const original = String(raw || '').trim();
  let base = original;
  let lower = original.toLowerCase();
  const id = { base: '', thinking: false, webSearch: false, deepResearch: false, effort: '' };
  if (lower.startsWith(PREFIX)) {
    base = base.slice(PREFIX.length);
    lower = lower.slice(PREFIX.length);
  }
  let effort = '';
  for (;;) {
    const m = /-(think|search|deepresearch|low|high|max)$/.exec(lower);
    if (!m) break;
    const tok = m[1];
    if (tok in SUFFIX_WORDS) {
      id[SUFFIX_WORDS[tok]] = true;
    } else {
      if (effort) break;
      effort = tok;
    }
    base = base.slice(0, -m[0].length);
    lower = lower.slice(0, -m[0].length);
  }
  const known = Object.hasOwn(MODEL_ALIASES, lower) || KNOWN_MODELS.includes(lower);
  if (effort && !known) base += '-' + effort;
  else id.effort = EFFORTS.includes(effort) ? effort : '';
  id.base = base;
  return id;
}

// String API kept for callers that only want a wire model id: lowercased,
// aliases applied, guest sessions remapped to the one model they may use.
function normalizeModel(m, hasZaiToken = true) {
  const key = parseModelId(m).base.toLowerCase();
  if (!key) return DEFAULT_MODEL;
  const resolved = MODEL_ALIASES[key] || key;
  if (!hasZaiToken && resolved !== GUEST_MODEL && (KNOWN_MODELS.includes(resolved) || resolved === 'x-preview-l')) {
    return GUEST_MODEL;
  }
  return resolved;
}

// The two real wire levers, copied from what chat.z.ai's own client sends
// (ChatPage-*.js body builder, read 2026-12-20):
//   search        -> mcp_servers includes "advanced-search" (the Search pill)
//   deep research -> features.flags includes "deep_research", and network
//                    search is on in that mode ("In deep research mode,
//                    network search is enabled by default.")
// There is no top-level `deep_research` key in the shipped bundle; sending one
// was our invention. Upstream still gates both per account (the site only
// offers them when the account's plan carries the advanced-search server), so
// this shapes the request correctly without promising the effect.
const ADVANCED_SEARCH = 'advanced-search';

function newZAIRequestBody(opts, captchaParam, messages, prompt) {
  // Deep research without search is not a mode the site has: it turns search
  // on. One flag keeps the two in step.
  const search = Boolean(opts.webSearch || opts.deepResearch);
  const features = {
    image_generation: opts.imageGen || false,
    web_search: search,
    auto_web_search: search,
    preview_mode: opts.previewMode || false,
    flags: opts.deepResearch ? ['deep_research'] : [],
    enable_thinking: opts.thinking || false,
  };

  if (ALWAYS_THINK_MODELS[opts.model] || opts.effort) {
    features.enable_thinking = true;
    if (opts.effort) {
      features.reasoning_effort = opts.effort;
    } else if (opts.thinking) {
      features.reasoning_effort = 'high';
    } else {
      features.reasoning_effort = 'low';
    }
  }

  return {
    id: crypto.randomUUID(),
    model: opts.model,
    chat_id: opts.chatID,
    messages,
    signature_prompt: prompt,
    stream: true,
    captcha_verify_param: captchaParam,
    features,
    ...(search ? { mcp_servers: [ADVANCED_SEARCH] } : {}),
    ...(Array.isArray(opts.files) && opts.files.length ? { files: opts.files } : {}),
  };
}

module.exports = {
  KNOWN_MODELS,
  DEFAULT_MODEL,
  GUEST_MODEL,
  MODEL_ALIASES,
  ALWAYS_THINK_MODELS,
  parseModelId,
  normalizeModel,
  newZAIRequestBody,
};
