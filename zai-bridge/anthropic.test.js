// anthropic.test.js - Claude <-> OpenAI translation, name mapping, tool framing.
// Mirrors internal/app/anthropic.go from the Go reference.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  stripAnthropicNoise,
  isAuxiliaryClaudeCodeRequest,
  sanitizeAnthropicMessages,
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
  CLAUDE_TO_GLM,
} = require('./anthropic');

const KNOWN = ['x-preview-l', 'glm-5.3', 'glm-5.2', 'GLM-5-Turbo', 'GLM-5v-Turbo', 'glm-4.7'];

test('stripAnthropicNoise removes system-reminder blocks and billing header', () => {
  const input =
    '<system-reminder>secret</system-reminder>\nHello\nx-anthropic-billing-header: x\nreal text';
  assert.equal(stripAnthropicNoise(input), 'Hello\nreal text');
  assert.equal(stripAnthropicNoise('  plain  '), 'plain');
});

test('sanitizeAnthropicMessages trims, drops empties, caps system head+tail', () => {
  const big = 'a'.repeat(12000);
  const out = sanitizeAnthropicMessages([
    { role: 'system', content: big },
    { role: 'user', content: '   ' },
    { role: 'user', content: '<system-reminder>x</system-reminder>  hi  ' },
    { role: 'user', content: [{ type: 'text', text: 'vision' }] },
  ]);
  // system capped to 8000 with truncation marker
  assert.equal(out[0].content.length, 8000 + '\n...[truncated]...\n'.length);
  assert.match(out[0].content, /\[truncated\]/);
  // empty user dropped; reminder stripped
  assert.equal(out[1].content, 'hi');
  // typed array passes through byte-exact
  assert.deepEqual(out[2].content, [{ type: 'text', text: 'vision' }]);
});

test('Claude <-> GLM model names map both ways', () => {
  assert.equal(convertClaudeModelToGLM('claude-opus-4-7', KNOWN), 'glm-4.7');
  assert.equal(convertClaudeModelToGLM('claude-opus-4-8', KNOWN), 'GLM-5.1');
  assert.equal(convertClaudeModelToGLM('claude-opus-4-6', KNOWN), 'glm-5.2');
  assert.equal(convertClaudeModelToGLM('claude-sonnet-4-6', KNOWN), 'GLM-5-Turbo');
  assert.equal(convertClaudeModelToGLM('claude-3-5-haiku-latest', KNOWN), 'GLM-5v-Turbo');
  assert.equal(convertClaudeModelToGLM('glm-5.3', KNOWN), 'glm-5.3');
  assert.equal(convertClaudeModelToGLM('claude-opus-4-7[1m]', KNOWN), 'glm-4.7');
  assert.equal(convertClaudeModelToGLM('unknown-model', KNOWN), 'glm-4.7');

  assert.equal(getClaudeName('glm-4.7'), 'claude-opus-4-7');
  assert.equal(getClaudeName('GLM-5.2'), 'GLM-5.2'); // unmapped passes through
  assert.equal(getClaudeName('glm-4.7', true), 'claude-opus-4-7[1m]');
  assert.equal(getClaudeName('glm-5.2', true), 'claude-opus-4-6');

  // resolveGLMModel: a GLM id sent by Claude Code passes through; force wins.
  assert.equal(resolveGLMModel('GLM-5v-Turbo', KNOWN), 'GLM-5v-Turbo');
  assert.equal(resolveGLMModel('claude-opus-4-7', KNOWN), 'glm-4.7');
  assert.equal(resolveGLMModel('claude-opus-4-7', KNOWN, { force: 'glm-5.3' }), 'glm-5.3');

  // Prefixed / suffixed ids keep their words for the suffix parser; an official
  // Claude id maps its base but keeps its words.
  assert.equal(resolveGLMModel('z.ai/glm-5.3-think', KNOWN), 'z.ai/glm-5.3-think');
  assert.equal(resolveGLMModel('glm-5.3-max-think', KNOWN), 'glm-5.3-max-think');
  assert.equal(resolveGLMModel('claude-opus-4-7-think', KNOWN), 'glm-4.7-think');
  assert.equal(resolveGLMModel('claude-opus-4-7-search-max', KNOWN), 'glm-4.7-search-max');
});

test('isAuxiliaryClaudeCodeRequest checks only the last user message', () => {
  assert.equal(
    isAuxiliaryClaudeCodeRequest([{ role: 'user', content: '[SUGGESTION MODE: suggest]' }]),
    true
  );
  assert.equal(
    isAuxiliaryClaudeCodeRequest([
      { role: 'user', content: 'normal' },
      { role: 'user', content: 'The user stepped away and is coming back. Recap in under 40 words' },
    ]),
    true
  );
  assert.equal(
    isAuxiliaryClaudeCodeRequest([
      { role: 'user', content: '[SUGGESTION MODE: suggest]' },
      { role: 'user', content: 'normal follow-up' },
    ]),
    false
  );
});

test('convertAnthropicMessage handles text, tool_use, tool_result', () => {
  const user = convertAnthropicMessage({ role: 'user', content: 'hello' });
  assert.deepEqual(user, [{ role: 'user', content: 'hello' }]);

  const assistant = convertAnthropicMessage({
    role: 'assistant',
    content: [
      { type: 'text', text: 'Let me check.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
    ],
  });
  assert.equal(assistant.length, 1);
  assert.equal(assistant[0].role, 'assistant');
  assert.equal(assistant[0].content, 'Let me check.');
  assert.equal(assistant[0].tool_calls[0].id, 'toolu_1');
  assert.equal(assistant[0].tool_calls[0].function.name, 'Bash');
  assert.deepEqual(JSON.parse(assistant[0].tool_calls[0].function.arguments), { command: 'ls' });

  const result = convertAnthropicMessage({
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file.txt' },
      { type: 'text', text: 'thanks' },
    ],
  });
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], { role: 'tool', tool_call_id: 'toolu_1', content: 'file.txt' });
  assert.deepEqual(result[1], { role: 'user', content: 'thanks' });

  // thinking blocks are dropped
  const thinking = convertAnthropicMessage({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'answer' },
    ],
  });
  assert.equal(thinking.length, 1);
  assert.equal(thinking[0].content, 'answer');
});

test('images become image_url parts; tool results flatten blocks', () => {
  assert.deepEqual(anthropicImageToPart({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
  }), { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } });
  assert.deepEqual(anthropicImageToPart({
    type: 'image',
    source: { type: 'url', url: 'https://example.com/x.png' },
  }), { type: 'image_url', image_url: { url: 'https://example.com/x.png' } });
  assert.equal(anthropicImageToPart({ type: 'image', source: { type: 'base64', data: '' } }), null);
  assert.equal(anthropicImageToPart({}), null);

  const msg = convertAnthropicMessage({
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ],
  });
  assert.equal(msg.length, 1);
  assert.equal(msg[0].content[0].type, 'text');
  assert.equal(msg[0].content[1].type, 'image_url');

  assert.equal(toolResultText('text'), 'text');
  assert.equal(toolResultText([{ text: 'a' }, { text: 'b' }]), 'a\nb');
  assert.equal(toolResultText({ ok: true }), '{"ok":true}');
});

test('anthropicToOpenAIMessages puts system first and skips empty system', () => {
  const out = anthropicToOpenAIMessages(
    [{ role: 'user', content: 'hi' }],
    [{ type: 'text', text: 'be brief' }]
  );
  assert.equal(out[0].role, 'system');
  assert.equal(out[0].content, 'be brief');
  assert.equal(out[1].role, 'user');

  const none = anthropicToOpenAIMessages([{ role: 'user', content: 'hi' }], '');
  assert.equal(none.length, 1);
});

test('anthropicToolsToOpenAI maps input_schema to parameters', () => {
  const out = anthropicToolsToOpenAI([
    {
      name: 'Bash',
      description: 'run a command',
      input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
    { description: 'no name' },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'function');
  assert.equal(out[0].function.name, 'Bash');
  assert.equal(out[0].function.parameters.required[0], 'command');
});

test('limitAnthropicTools keeps core tools first and caps at 30', () => {
  const tools = [];
  for (let i = 0; i < 40; i++) tools.push({ name: `Tool${i}`, input_schema: {} });
  tools.push({ name: 'Bash' }, { name: 'Read' }, { name: 'Write' });
  const limited = limitAnthropicTools(tools);
  assert.equal(limited.length, 30);
  // core tools sorted by priority: Read before Write before Bash
  assert.equal(limited[0].name, 'Read');
  assert.equal(limited[1].name, 'Write');
  assert.equal(limited[2].name, 'Bash');

  const small = [{ name: 'A' }, { name: 'B' }];
  assert.equal(limitAnthropicTools(small), small);
});

test('convertAnthropicToolMessages frames the last user message in place', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'first' },
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'toolu_1', content: 'ok' },
    { role: 'user', content: 'do the thing' },
  ];
  const tools = [{ type: 'function', function: { name: 'Bash', parameters: { type: 'object', properties: {} } } }];

  const out = convertAnthropicToolMessages(msgs, tools);
  assert.equal(out[0].role, 'system');
  assert.equal(out[1].content, 'first'); // non-last user untouched
  // assistant tool_calls flattened into text
  assert.match(out[2].content, /\{"name":"Bash","arguments":\{"command":"ls"\}\}/);
  // tool result becomes a user message
  assert.deepEqual(out[3], { role: 'user', content: '[Tool result for toolu_1]: ok' });
  // last user carries the framing contract
  assert.match(out[4].content, /Available functions/);
  assert.match(out[4].content, /User: do the thing$/);

  // empty continuation nudge gets the explicit "execute now" prompt
  const nudge = convertAnthropicToolMessages(
    [
      { role: 'assistant', content: 'I will run it.' },
      { role: 'user', content: '(no content)' },
    ],
    tools
  );
  assert.match(nudge[1].content, /Continue the CURRENT task NOW/);

  // no user message at all -> framing is prepended as a system message
  const sysOnly = convertAnthropicToolMessages([{ role: 'assistant', content: 'hi' }], tools);
  assert.equal(sysOnly[0].role, 'system');
  assert.match(sysOnly[0].content, /Available functions/);
});

test('dropEmptyRequiredToolCalls drops calls the client would reject', () => {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'Bash',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
    },
    {
      type: 'function',
      function: { name: 'TodoWrite', parameters: { type: 'object', properties: {} } },
    },
  ];
  const calls = [
    { id: 'a', type: 'function', function: { name: 'Bash', arguments: '{}' } }, // dropped: required field
    { id: 'b', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }, // kept
    { id: 'c', type: 'function', function: { name: 'TodoWrite', arguments: '{}' } }, // kept: no required
    { id: 'd', type: 'function', function: { name: 'Unknown', arguments: '{}' } }, // dropped: no schema
  ];
  const out = dropEmptyRequiredToolCalls(calls, tools);
  assert.deepEqual(out.map((c) => c.id), ['b', 'c']);
});

test('toolCallsToAnthropicBlocks emits text then tool_use with toolu_ ids', () => {
  const calls = [
    { id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } },
    { id: 'toolu_ok', type: 'function', function: { name: 'Read', arguments: 'bad json' } },
  ];
  const blocks = toolCallsToAnthropicBlocks(calls, ' checking ');
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], { type: 'text', text: 'checking' });
  assert.deepEqual(blocks[1], { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } });
  assert.deepEqual(blocks[2], { type: 'tool_use', id: 'toolu_ok', name: 'Read', input: {} });

  // no text -> no text block
  assert.equal(toolCallsToAnthropicBlocks(calls, '').length, 2);
});

test('CLAUDE_TO_GLM table is non-empty and stable', () => {
  assert.equal(Object.keys(CLAUDE_TO_GLM).length, 5);
});
