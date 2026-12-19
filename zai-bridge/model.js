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

function normalizeModel(m, hasZaiToken = true) {
  const model = (m || '').toLowerCase().trim();
  if (!model) return DEFAULT_MODEL;
  const resolved = MODEL_ALIASES[model] || model;
  if (!hasZaiToken && resolved !== GUEST_MODEL && (KNOWN_MODELS.includes(resolved) || resolved === 'x-preview-l')) {
    return GUEST_MODEL;
  }
  return resolved;
}

function newZAIRequestBody(opts, captchaParam, messages, prompt) {
  const features = {
    image_generation: opts.imageGen || false,
    web_search: opts.webSearch || false,
    auto_web_search: opts.webSearch || false,
    preview_mode: opts.previewMode || false,
    flags: [],
    enable_thinking: opts.thinking || false,
  };

  if (ALWAYS_THINK_MODELS[opts.model]) {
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
    ...(Array.isArray(opts.files) && opts.files.length ? { files: opts.files } : {}),
  };
}

module.exports = {
  KNOWN_MODELS,
  DEFAULT_MODEL,
  GUEST_MODEL,
  MODEL_ALIASES,
  ALWAYS_THINK_MODELS,
  normalizeModel,
  newZAIRequestBody,
};
