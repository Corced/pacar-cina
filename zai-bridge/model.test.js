// model.test.js - Model normalization and request-body shaping, mirroring the
// reference suite (zai2api/test/models.test.js) against the dependency-free port.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeModel,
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
