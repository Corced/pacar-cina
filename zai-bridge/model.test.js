// model.test.js - Model normalization and request-body shaping, mirroring the
// reference suite (zai2api/test/models.test.js) against the dependency-free port.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeModel,
  parseModelId,
  newZAIRequestBody,
  KNOWN_MODELS,
  DEFAULT_MODEL,
} = require('./model');

test('normalizeModel mappings', () => {
  const cases = {
    '': 'glm-5.3-flash',
    'glm-5.4': 'glm-5.4',
    'glm-5.3': 'glm-5.3',
    'GLM-5.3': 'glm-5.3',
    'glm-5.3-flash': 'glm-5.3-flash',
    'GLM-5.3-FLASH': 'glm-5.3-flash',
    'glm-5.3-flashx': 'glm-5.3-flash',
    'glm-5.2': 'glm-5.2',
    'glm-4.7': 'x-preview-l',
    'glm-5v-turbo': 'x-preview-l',
    'glm-5.1': 'glm-5.3',
    'x-preview-l': 'x-preview-l',
    'some-unknown-name': 'some-unknown-name',
  };

  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(normalizeModel(input), expected, `Failed for input: ${input}`);
  }
});

test('guest mode (no ZAI token) remaps paid models to glm-5.3-flash', () => {
  // Live: only glm-5.3-flash reaches the captcha gate as a guest; every other
  // catalog id answers "Model not available for current user level".
  assert.equal(normalizeModel('glm-5.4', false), 'glm-5.3-flash');
  assert.equal(normalizeModel('glm-5.3', false), 'glm-5.3-flash');
  assert.equal(normalizeModel('glm-5.2', false), 'glm-5.3-flash');
  assert.equal(normalizeModel('glm-5.3-flash', false), 'glm-5.3-flash');
  assert.equal(normalizeModel('x-preview-l', false), 'glm-5.3-flash');
  // Unknown names pass through untouched.
  assert.equal(normalizeModel('weird', false), 'weird');
  // Empty still means the default guest model.
  assert.equal(normalizeModel('', false), DEFAULT_MODEL);
});

test('parseModelId - prefix, feature words and effort words stack from the right', () => {
  const p = (s) => parseModelId(s);

  assert.deepEqual(p('z.ai/glm-5.3-flash-think'), {
    base: 'glm-5.3-flash', thinking: true, webSearch: false, deepResearch: false, effort: '',
  });
  assert.deepEqual(p('z.ai/glm-5.3-flash-think-search-deepresearch'), {
    base: 'glm-5.3-flash', thinking: true, webSearch: true, deepResearch: true, effort: '',
  });
  // Order does not matter for feature words.
  assert.equal(p('glm-5.3-deepresearch-search-think').base, 'glm-5.3');
  assert.equal(p('glm-5.3-deepresearch-search-think').webSearch, true);
  assert.equal(p('GLM-5.3-THINK').base, 'GLM-5.3');
  assert.equal(p('GLM-5.3-THINK').thinking, true);

  // Effort words are read off when the remainder is a model this bridge knows.
  assert.deepEqual(p('z.ai/glm-5.3-think-max'), {
    base: 'glm-5.3', thinking: true, webSearch: false, deepResearch: false, effort: 'max',
  });
  assert.equal(p('glm-5.3-flash-max-think').effort, 'max');
  assert.equal(p('glm-5.3-flash-search-low').effort, 'low');
  assert.equal(p('glm-5.3-max').effort, 'max');

  // ...and stay in the base when the remainder is not a known model, so an
  // upstream name like glm-5.3-max-air is never invented or rewritten.
  assert.deepEqual(p('z.ai/glm-5.3-max-air'), {
    base: 'glm-5.3-max-air', thinking: false, webSearch: false, deepResearch: false, effort: '',
  });
  assert.equal(p('glm-9-max').base, 'glm-9-max');
  assert.equal(p('glm-9-max').effort, '');

  // No model left: the parser returns an empty base, and normalizeModel's
  // empty-input rule picks the default (covered in the string API test).
  assert.equal(p('z.ai/glm-5.3-').base, 'glm-5.3-');
  assert.equal(p('think').base, 'think');
  assert.equal(p('').base, '');

  // cn/ is not a prefix this bridge speaks; it must not silently route there.
  assert.equal(p('cn/glm-5.3').base, 'cn/glm-5.3');
});

test('normalizeModel strips words before aliasing and guest remap', () => {
  assert.equal(normalizeModel('z.ai/glm-5.3-flash-think-search'), 'glm-5.3-flash');
  assert.equal(normalizeModel('glm-5.3-think-max'), 'glm-5.3');
  assert.equal(normalizeModel('glm-4.7-think'), 'x-preview-l');
  assert.equal(normalizeModel('glm-5.4-search', false), 'glm-5.3-flash');
  assert.equal(normalizeModel('z.ai/glm-5.3-max-think', false), 'glm-5.3-flash');
});

test('KNOWN_MODELS list', () => {
  assert.deepEqual(KNOWN_MODELS, ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2']);
});

test('newZAIRequestBody - always-think models', () => {
  const body1 = newZAIRequestBody(
    { model: 'x-preview-l', chatID: 'c', thinking: false },
    'cap',
    [],
    'prompt'
  );
  assert.ok(body1.id, 'missing top-level id');
  assert.equal(body1.features.enable_thinking, true, 'always-think must have enable_thinking=true');
  assert.equal(body1.features.reasoning_effort, 'low', 'thinking=false -> reasoning_effort=low');

  const body2 = newZAIRequestBody(
    { model: 'glm-5.3', chatID: 'c', thinking: true },
    'cap',
    [],
    'prompt'
  );
  assert.equal(body2.features.enable_thinking, true);
  assert.equal(body2.features.reasoning_effort, 'high');

  const body3 = newZAIRequestBody(
    { model: 'glm-5.3', chatID: 'c', thinking: true, effort: 'max' },
    'cap',
    [],
    'prompt'
  );
  assert.equal(body3.features.reasoning_effort, 'max');
});

test('newZAIRequestBody - think capable models (glm-5.2)', () => {
  const body = newZAIRequestBody(
    { model: 'glm-5.2', chatID: 'c', thinking: false },
    'cap',
    [],
    'prompt'
  );
  assert.equal(body.features.enable_thinking, false);
  assert.equal(body.features.reasoning_effort, undefined);
});

test('newZAIRequestBody - features and prompt pass through', () => {
  const body = newZAIRequestBody(
    {
      model: 'glm-5.2',
      chatID: 'chat-1',
      thinking: true,
      webSearch: true,
      imageGen: true,
      previewMode: true,
    },
    'captcha-param',
    [{ role: 'user', content: 'hi' }],
    'hi'
  );
  assert.equal(body.model, 'glm-5.2');
  assert.equal(body.chat_id, 'chat-1');
  assert.equal(body.signature_prompt, 'hi');
  assert.equal(body.captcha_verify_param, 'captcha-param');
  assert.equal(body.stream, true);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(body.features.web_search, true);
  assert.equal(body.features.auto_web_search, true);
  assert.equal(body.features.image_generation, true);
  assert.equal(body.features.preview_mode, true);
  assert.equal(body.features.enable_thinking, true);
  assert.deepEqual(body.features.flags, []);
});

test('newZAIRequestBody - search rides mcp_servers and deep research rides features.flags', () => {
  // The shape chat.z.ai itself posts: "advanced-search" in mcp_servers, and
  // "deep_research" in features.flags. No top-level deep_research key exists.
  const plain = newZAIRequestBody({ model: 'glm-5.2', chatID: 'c', thinking: false }, 'cap', [], 'p');
  assert.equal('deep_research' in plain, false);
  assert.equal('mcp_servers' in plain, false);
  assert.deepEqual(plain.features.flags, []);

  const search = newZAIRequestBody(
    { model: 'glm-5.2', chatID: 'c', thinking: false, webSearch: true },
    'cap',
    [],
    'p'
  );
  assert.deepEqual(search.mcp_servers, ['advanced-search']);
  assert.equal(search.features.web_search, true);
  assert.equal(search.features.auto_web_search, true);
  assert.deepEqual(search.features.flags, []);

  const deep = newZAIRequestBody(
    { model: 'glm-5.2', chatID: 'c', thinking: false, deepResearch: true },
    'cap',
    [],
    'p'
  );
  assert.equal('deep_research' in deep, false);
  assert.deepEqual(deep.features.flags, ['deep_research']);
  // Deep research implies search, as the site's own mode does.
  assert.deepEqual(deep.mcp_servers, ['advanced-search']);
  assert.equal(deep.features.auto_web_search, true);

  // Effort on a model that is not always-think: thinking must be forced on
  // or the upstream ignores reasoning_effort.
  const effort = newZAIRequestBody(
    { model: 'glm-5.3-flash', chatID: 'c', thinking: false, effort: 'max' },
    'cap',
    [],
    'p'
  );
  assert.equal(effort.features.enable_thinking, true);
  assert.equal(effort.features.reasoning_effort, 'max');
});

test('newZAIRequestBody - files rides the body only when non-empty', () => {
  const files = [{ type: 'image', id: 'file-1', url: '/api/v1/files/file-1' }];
  const withFiles = newZAIRequestBody(
    { model: 'glm-5.2', chatID: 'c', thinking: false, files },
    'cap',
    [],
    'prompt'
  );
  assert.deepEqual(withFiles.files, files);

  for (const empty of [undefined, null, []]) {
    const body = newZAIRequestBody(
      { model: 'glm-5.2', chatID: 'c', thinking: false, files: empty },
      'cap',
      [],
      'prompt'
    );
    assert.equal('files' in body, false, `files key must be absent for ${JSON.stringify(empty)}`);
  }
});
