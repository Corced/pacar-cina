// models.test.js - live model catalog: cache, cutoff, fallback, admin view.
// The Z.AI fetch is a stub; nothing outside this process is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ModelCatalog,
  FALLBACK_MODELS,
  MODEL_CUTOFF,
  isValidReasoningEffort,
  adminModelsView,
} = require('./models');

function stubFetch(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const out = typeof reply === 'function' ? reply(calls.length) : reply;
    if (out.error) throw out.error;
    return {
      ok: out.status ? out.status < 400 : true,
      status: out.status || 200,
      json: async () => out.body,
    };
  };
  return { calls, fetchImpl };
}

const LIVE = {
  data: [
    { id: 'glm-5.3', name: 'GLM-5.3', info: { name: 'GLM-5.3', meta: { description: 'flagship', capabilities: { reasoning_effort: true } } } },
    { id: 'glm-5.2', name: 'GLM-5.2', info: { meta: { description: 'previous' } } },
    { id: 'glm-4.7', name: 'GLM-4.7', info: { meta: { description: 'classic' } } },
    { id: 'glm-4.5', name: 'GLM-4.5', info: { meta: { description: 'below cutoff' } } },
    { id: 'z1', name: 'Z1', info: {} },
  ],
};

test('live list is filtered at glm-4.7 (inclusive) and mapped', async () => {
  const { calls, fetchImpl } = stubFetch({ body: LIVE });
  const catalog = new ModelCatalog({ baseUrl: 'https://stub', getToken: () => 'tok', fetchImpl });

  const models = await catalog.list();
  assert.deepEqual(models.map((m) => m.id), ['glm-5.3', 'glm-5.2', 'glm-4.7']);
  assert.equal(models[0].name, 'GLM-5.3');
  assert.equal(models[0].description, 'flagship');
  assert.deepEqual(models[0].capabilities, { reasoning_effort: true });

  // The request mirrors a browser: auth, origin, client hints.
  assert.equal(calls[0].url, 'https://stub/api/models');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
  assert.equal(calls[0].init.headers.Origin, 'https://stub');
  assert.equal(calls[0].init.headers['sec-ch-ua-platform'], '"Windows"');
});

test('results are cached for the TTL', async () => {
  const { calls, fetchImpl } = stubFetch({ body: LIVE });
  const catalog = new ModelCatalog({ baseUrl: 'https://stub', fetchImpl });
  await catalog.list();
  await catalog.list();
  await catalog.list();
  assert.equal(calls.length, 1);
});

test('a failed live fetch falls back to the static list and backs off', async () => {
  const { calls, fetchImpl } = stubFetch({ status: 403 });
  const catalog = new ModelCatalog({ baseUrl: 'https://stub', fetchImpl, backoffMs: 60000 });

  const models = await catalog.list();
  assert.deepEqual(models, FALLBACK_MODELS);
  assert.equal(models[0].id, 'glm-5.4');
  assert.ok(models.some((m) => m.id === 'glm-5.3-flash'), 'guest model is in the fallback list');

  // Inside the backoff window the WAF is not hammered again.
  await catalog.list();
  assert.equal(calls.length, 1);
});

test('network errors and bad bodies also fall back, never reject', async () => {
  const errCatalog = new ModelCatalog({
    baseUrl: 'https://stub',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.deepEqual(await errCatalog.list(), FALLBACK_MODELS);

  const badCatalog = new ModelCatalog({
    baseUrl: 'https://stub',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ nothing: true }) }),
  });
  assert.deepEqual(await badCatalog.list(), FALLBACK_MODELS);
});

test('stale cache survives a later failure', async () => {
  let reply = { body: LIVE };
  const catalog = new ModelCatalog({
    baseUrl: 'https://stub',
    ttlMs: 0,
    backoffMs: 0,
    fetchImpl: async () => {
      const out = typeof reply === 'function' ? reply() : reply;
      if (out.error) throw out.error;
      return { ok: out.status ? out.status < 400 : true, status: out.status || 200, json: async () => out.body };
    },
  });
  const first = await catalog.list();
  assert.equal(first.length, 3);

  reply = { status: 500 };
  const second = await catalog.list();
  assert.deepEqual(second.map((m) => m.id), ['glm-5.3', 'glm-5.2', 'glm-4.7'], 'cache beats fallback');
});

test('invalidate forces the next call to fetch', async () => {
  const { calls, fetchImpl } = stubFetch({ body: LIVE });
  const catalog = new ModelCatalog({ baseUrl: 'https://stub', fetchImpl });
  await catalog.list();
  catalog.invalidate();
  await catalog.list();
  assert.equal(calls.length, 2);
});

test('case-insensitive lookup, capabilities and reasoning_effort', async () => {
  const { fetchImpl } = stubFetch({ body: LIVE });
  const catalog = new ModelCatalog({ baseUrl: 'https://stub', fetchImpl });
  const m = await catalog.get('GLM-5.3');
  assert.equal(m.id, 'glm-5.3');
  assert.equal(await catalog.get('nope'), null);
  assert.equal(await catalog.get(''), null);
  assert.deepEqual(await catalog.capabilities('GLM-5.3'), { reasoning_effort: true });
  assert.equal(await catalog.capabilities('glm-5.2'), null);
  assert.equal(await catalog.supportsReasoningEffort('glm-5.3'), true);
  assert.equal(await catalog.supportsReasoningEffort('glm-5.2'), false);
  assert.equal(await catalog.supportsReasoningEffort(''), false);
});

test('reasoning effort values are the three Z.AI accepts', () => {
  for (const v of ['low', 'high', 'max']) assert.equal(isValidReasoningEffort(v), true);
  for (const v of ['none', '', 'LOW', 'medium']) assert.equal(isValidReasoningEffort(v), false);
});

test('adminModelsView reports count, cutoff and per-capability stats', () => {
  const view = adminModelsView(FALLBACK_MODELS);
  assert.equal(view.count, FALLBACK_MODELS.length);
  assert.equal(view.cutoff, MODEL_CUTOFF);
  assert.equal(view.capabilities.reasoning_effort.count, 3);
  assert.deepEqual(view.capabilities.reasoning_effort.models, ['glm-5.4', 'glm-5.3-flash', 'glm-5.3']);

  // A model with no capabilities contributes nothing.
  const empty = adminModelsView([{ id: 'a', name: 'A' }]);
  assert.deepEqual(empty.capabilities, {});
});
