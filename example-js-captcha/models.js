// models.js - live model list from Z.AI /api/models, cached.
// Port of internal/app/models.go (itself a port of GLM-Free-API's
// fetchModelsFromZAI). The live endpoint is WAF-gated against non-browser
// clients, so the fallback list is the normal answer, not an edge case.
const FALLBACK_MODELS = [
  {
    id: 'x-preview-l',
    name: 'GLM-5.3-Flash',
    description: 'Lightweight flagship model, premium quality, instant response',
    capabilities: { reasoning_effort: true },
  },
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    description: 'Flagship model, excels at coding and long-horizon tasks',
    capabilities: { reasoning_effort: true },
  },
  { id: 'glm-5.2', name: 'GLM-5.2', description: 'Previous flagship model' },
  { id: 'GLM-5-Turbo', name: 'GLM-5-Turbo', description: 'New model for chat, coding, and agentic tasks' },
  { id: 'GLM-5v-Turbo', name: 'GLM-5V-Turbo', description: 'Vision model with evolved intelligence' },
  { id: 'glm-4.7', name: 'GLM-4.7', description: 'Classic high-performance model' },
];

// glm-4.7 is the supported floor: the API returns newest-first, so the scan
// stops at it (inclusive) and legacy entries below are dropped.
const MODEL_CUTOFF = 'glm-4.7';
const CACHE_TTL_MS = 5 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60 * 1000;

// Mirror the browser: without Origin/Referer and client hints the WAF answers
// 403 even for a valid session token (HAR 2026-08, entry #4).
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

class ModelCatalog {
  constructor(options = {}) {
    this.baseUrl = () => (options.baseUrl || process.env.ZAI_BASE_URL || 'https://chat.z.ai').replace(/\/+$/, '');
    this.getToken = options.getToken || (() => '');
    this.fetchImpl = options.fetchImpl || ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs || 15000;
    this.ttlMs = options.ttlMs || CACHE_TTL_MS;
    this.backoffMs = options.backoffMs || FAILURE_BACKOFF_MS;
    this.log = options.log || (() => {});
    this.cache = [];
    this.cacheAt = 0;
    this.lastFailure = 0;
    this.inFlight = null;
  }

  invalidate() {
    this.cache = [];
    this.cacheAt = 0;
    this.lastFailure = 0;
  }

  // Resolves to a model list, never rejects: a broken upstream means the
  // cached list or the fallback, exactly like the Go reference.
  async list() {
    if (this.cache.length > 0 && Date.now() - this.cacheAt < this.ttlMs) return this.cache;
    // Inside the backoff window: answer silently, no request and no log spam.
    if (this.lastFailure && Date.now() - this.lastFailure < this.backoffMs) return this.current();
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.fetchModels().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  current() {
    return this.cache.length > 0 ? this.cache : FALLBACK_MODELS;
  }

  async fetchModels() {
    const base = this.baseUrl();
    const token = this.getToken();
    const headers = {
      Origin: base,
      Referer: base + '/',
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Accept-Language': 'en-US',
      'User-Agent': UA,
      'sec-ch-ua': '"Chromium";v="146", "Google Chrome";v="146", "Not)A;Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
    };
    if (token) headers.authorization = 'Bearer ' + token;

    let body;
    try {
      const signal = AbortSignal.timeout(this.timeoutMs);
      const resp = await this.fetchImpl(base + '/api/models', { headers, signal });
      if (!resp.ok) return this.fail(`fetchModels status: ${resp.status}`);
      body = await resp.json();
    } catch (err) {
      return this.fail('fetchModels: ' + err.message);
    }

    const data = Array.isArray(body && body.data) ? body.data : [];
    const filtered = [];
    for (const m of data) {
      if (!m || !m.id) continue;
      const meta = (m.info && m.info.meta) || {};
      filtered.push({
        id: m.id,
        name: m.name || (m.info && m.info.name) || m.id,
        description: meta.description || '',
        capabilities: meta.capabilities,
      });
      if (m.id === MODEL_CUTOFF) break;
    }

    if (filtered.length > 0) {
      this.cache = filtered;
      this.cacheAt = Date.now();
      this.log(`[Models] fetched ${filtered.length} models from Z.AI`);
    }
    return this.current();
  }

  fail(message) {
    this.lastFailure = Date.now();
    if (message) this.log(`[Models] ${message}`);
    return this.current();
  }

  // Case-insensitive: Z.AI mixes `glm-4.7` with `GLM-5-Turbo`.
  async get(modelID) {
    if (!modelID) return null;
    const models = await this.list();
    return models.find((m) => m.id.toLowerCase() === String(modelID).toLowerCase()) || null;
  }

  async capabilities(modelID) {
    const m = await this.get(modelID);
    return (m && m.capabilities) || null;
  }

  async ids() {
    return (await this.list()).map((m) => m.id);
  }

  async supportsReasoningEffort(modelID) {
    const caps = await this.capabilities(modelID);
    return Boolean(caps && caps.reasoning_effort === true);
  }
}

const VALID_REASONING_EFFORTS = ['low', 'high', 'max'];
function isValidReasoningEffort(value) {
  return VALID_REASONING_EFFORTS.includes(value);
}

// GET /admin/models: the catalog plus per-capability stats.
function adminModelsView(models) {
  const stats = {};
  for (const m of models) {
    for (const [name, value] of Object.entries(m.capabilities || {})) {
      if (value === true) {
        stats[name] = stats[name] || [];
        stats[name].push(m.id);
      }
    }
  }
  const capabilities = {};
  for (const [name, ids] of Object.entries(stats)) {
    capabilities[name] = { count: ids.length, models: ids };
  }
  return {
    count: models.length,
    cutoff: MODEL_CUTOFF,
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      description: m.description,
      capabilities: m.capabilities,
    })),
    capabilities,
  };
}

module.exports = {
  ModelCatalog,
  FALLBACK_MODELS,
  MODEL_CUTOFF,
  isValidReasoningEffort,
  adminModelsView,
};
