// responses.test.js - Responses API translation helpers and the tool-marker
// streaming interceptor (pure functions, no sockets).
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  responsesContentText,
  responsesImageParts,
  convertResponsesInput,
  convertResponsesTools,
  responsesUsage,
  responsesOutputMessage,
  responsesOutputFunctionCall,
  buildResponsesOutput,
} = require('./responses');
const {
  parseToolCalls,
  parseAgentMarkerCalls,
  extractAgentToolCalls,
  stripAgentToolCallBlocks,
  stripNakedToolJSON,
  stripToolContent,
  convertToolMessages,
  AgentToolStreamInterceptor,
} = require('./tools');

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'Bash',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  },
  {
    type: 'function',
    function: { name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  },
];

test('responsesContentText reads strings and typed parts', () => {
  assert.equal(responsesContentText('hello'), 'hello');
  assert.equal(responsesContentText(undefined), '');
  assert.equal(
    responsesContentText([
      { type: 'input_text', text: 'a' },
      { type: 'output_text', text: 'b' },
      { type: 'text', text: 'c' },
      { type: 'refusal', text: 'd' },
      { type: 'input_image', image_url: 'x' },
      null,
    ]),
    'abcd'
  );
});

test('responsesImageParts keeps only input_image parts with a url or file_id', () => {
  const parts = responsesImageParts([
    { type: 'input_text', text: 'look' },
    { type: 'input_image', image_url: 'https://example.com/a.png' },
    { type: 'input_image', image_url: '   ' },
    { type: 'input_image', file_id: 'file-abc' },
    { type: 'input_image' },
  ]);
  assert.deepEqual(parts, [
    { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    { type: 'image_url', image_url: { url: 'file-abc' } },
  ]);
  assert.deepEqual(responsesImageParts('not-an-array'), []);
});

test('convertResponsesInput handles string input and rejects empty', () => {
  assert.deepEqual(convertResponsesInput('hi'), [{ role: 'user', content: 'hi' }]);
  assert.throws(() => convertResponsesInput(undefined), /input is required/);
  assert.throws(() => convertResponsesInput(null), /input is required/);
  assert.throws(() => convertResponsesInput('   '), /input is required/);
  assert.throws(() => convertResponsesInput({}), /invalid input items/);
});

test('convertResponsesInput maps item shapes', () => {
  const msgs = convertResponsesInput([
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'reasoning', summary: [] },
    { type: 'unknown-future' },
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'describe' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
      ],
    },
    { type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' },
    { type: 'function_call', call_id: 'call_2', name: 'Read' },
    { type: 'function_call', name: '' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    { type: 'function_call_output', call_id: '', output: 'dropped' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '  ' }] },
  ]);

  assert.deepEqual(msgs, [
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'hello' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    },
    {
      role: 'assistant',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }],
    },
    {
      role: 'assistant',
      tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'Read', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
  ]);
});

test('convertResponsesInput defaults a missing call_id and rejects empty results', () => {
  const [m] = convertResponsesInput([{ type: 'function_call', name: 'Bash' }]);
  assert.match(m.tool_calls[0].id, /^call_[0-9a-f]+$/);

  assert.throws(() => convertResponsesInput([{ type: 'reasoning' }]), /input produced no usable messages/);
  assert.throws(() => convertResponsesInput([]), /input produced no usable messages/);
  assert.throws(() => convertResponsesInput([null]), /input produced no usable messages/);
});

test('convertResponsesInput keeps an image-only message with no text part', () => {
  const msgs = convertResponsesInput([
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://x/y.png' }] },
  ]);
  assert.deepEqual(msgs, [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] },
  ]);
});

test('convertResponsesTools maps flat tools to nested OpenAI shape', () => {
  const tools = convertResponsesTools([
    { type: 'function', name: 'Bash', description: 'run', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'NoParams' },
    { type: 'function', name: '' },
    { type: 'web_search' },
    { type: 'function', name: 'Str', parameters: '{}' },
  ]);
  assert.deepEqual(tools, [
    {
      type: 'function',
      function: { name: 'Bash', description: 'run', parameters: { type: 'object', properties: {} } },
    },
    { type: 'function', function: { name: 'NoParams', description: '' } },
    { type: 'function', function: { name: 'Str', description: '', parameters: '{}' } },
  ]);
  assert.deepEqual(convertResponsesTools(null), []);
});

test('responsesUsage floors UTF-8 bytes / 4', () => {
  assert.deepEqual(responsesUsage('hello world', 'abcde'), {
    input_tokens: 2,
    output_tokens: 1,
    total_tokens: 3,
  });
  assert.deepEqual(responsesUsage('', ''), { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
});

test('buildResponsesOutput emits message item and function_call items', () => {
  const text = buildResponsesOutput('rid', { message: 'done', textEmitted: true, calls: [] });
  assert.deepEqual(text, [responsesOutputMessage('rid', 'done')]);
  assert.equal(text[0].id, 'msg_rid');
  assert.equal(text[0].content[0].text, 'done');

  // No text and calls present: only function_call items, no empty message.
  const callsOnly = buildResponsesOutput('rid', {
    message: '',
    textEmitted: false,
    calls: [{ id: 'call_1', function: { name: 'Bash', arguments: '{"command":"ls"}' } }],
  });
  assert.equal(callsOnly.length, 1);
  assert.deepEqual(callsOnly[0], {
    id: 'fc_rid_0',
    call_id: 'call_1',
    type: 'function_call',
    status: 'completed',
    name: 'Bash',
    arguments: '{"command":"ls"}',
  });

  // No text and no calls: message item with empty text.
  const empty = buildResponsesOutput('rid', { message: '', textEmitted: false, calls: [] });
  assert.equal(empty.length, 1);
  assert.equal(empty[0].type, 'message');

  const both = buildResponsesOutput('rid', {
    message: 'running',
    textEmitted: true,
    calls: [{ id: 'call_1', function: { name: 'Bash', arguments: '{}' } }],
  });
  assert.equal(both.length, 2);
  assert.equal(both[0].type, 'message');
  assert.equal(both[1].id, 'fc_rid_0');
  assert.deepEqual(both[1], responsesOutputFunctionCall('rid', 0, { id: 'call_1', function: { name: 'Bash', arguments: '{}' } }));
});

// ---- agent markers in tools.js -------------------------------------------

test('parseToolCalls Strategy 0 extracts <<<TOOL_CALL>>> blocks', () => {
  const content =
    'Let me check.\n' +
    '<<<TOOL_CALL>>>\n{"name":"Bash","arguments":{"command":"ls -la"}}\n<<<END_TOOL_CALL>>>\n' +
    '<<<TOOL_CALL>>>```json\n{"name":"Read","arguments":{"path":"a.txt"}}\n```<<<END_TOOL_CALL   >>>\n' +
    'Done.';
  const calls = parseToolCalls(content, TOOLS);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, 'call_1');
  assert.equal(calls[0].function.name, 'Bash');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { command: 'ls -la' });
  assert.equal(calls[1].function.name, 'Read');
  assert.deepEqual(JSON.parse(calls[1].function.arguments), { path: 'a.txt' });
});

test('marker parsing defaults args and repairs unescaped quotes', () => {
  const content =
    '<<<TOOL_CALL>>>{"name":"Bash"}<<<END_TOOL_CALL>>>' +
    '<<<TOOL_CALL>>>{"name":"Bash","arguments":{"command":"echo "hi" ok"}}<<<END_TOOL_CALL>>>';
  const parsed = parseAgentMarkerCalls(content);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].function.arguments, '{}');
  assert.equal(JSON.parse(parsed[1].function.arguments).command, 'echo "hi" ok');
  assert.equal(extractAgentToolCalls(content).length, 2);
  // Unknown tool names are filtered by parseToolCalls.
  assert.equal(
    parseToolCalls('<<<TOOL_CALL>>>{"name":"Nope"}<<<END_TOOL_CALL>>>', TOOLS).length,
    0
  );
  // Unterminated block yields nothing.
  assert.deepEqual(parseAgentMarkerCalls('<<<TOOL_CALL>>>{"name":"Bash"}'), []);
});

test('stripAgentToolCallBlocks removes blocks and their trailing newline', () => {
  const content =
    'before\n<<<TOOL_CALL>>>{"name":"Bash"}<<<END_TOOL_CALL>>>\nafter\n' +
    '<<<TOOL_CALL>>>{"name":"Read"}<<<END_TOOL_CALL>>>\n';
  assert.equal(stripAgentToolCallBlocks(content), 'before\nafter');
  assert.equal(stripAgentToolCallBlocks('  plain text  '), 'plain text');
  assert.equal(stripAgentToolCallBlocks('keep <<<TOOL_CALL>>>{"name":"Bash"}'), 'keep');
});

test('stripNakedToolJSON removes inline named tool JSON only', () => {
  assert.equal(stripNakedToolJSON('hi {"name":"Bash","arguments":{"command":"ls"}} bye'), 'hi  bye');
  assert.equal(stripNakedToolJSON('answer {"a":1}'), 'answer {"a":1}');
  assert.equal(stripNakedToolJSON('{"name":"x"'), '{"name":"x"');

  const content = 'sure\n<<<TOOL_CALL>>>{"name":"Bash","arguments":{}}<<<END_TOOL_CALL>>>\n{"name":"Bash","arguments":{}}';
  assert.equal(stripToolContent(content), 'sure');
});

test('convertToolMessages keeps typed user content and rides framing on a system message', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'file-1' } },
      ],
    },
  ];
  const out = convertToolMessages(msgs, TOOLS);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], msgs[0]);
  assert.equal(out[1].role, 'system');
  assert.match(out[1].content, /Available functions:/);
  assert.deepEqual(out[2], msgs[1]);
  // Exactly one framing, and the raw typed message is untouched.
  assert.equal(out.filter((m) => m.role === 'system' && /Available functions:/.test(m.content)).length, 1);
});

test('AgentToolStreamInterceptor passes text through and strips tool blocks', () => {
  const it = new AgentToolStreamInterceptor();
  let text = '';
  let feedText = '';
  const chunks = 'Hello world. <<<TOOL_CALL>>>\n{"name":"Bash","arguments":{"command":"ls"}}\n<<<END_TOOL_CALL>>>\nDone.';
  // Feed one character at a time to exercise the partial-marker holdback.
  for (const ch of chunks) {
    const r = it.feed(ch);
    text += r.contentDelta;
  }
  text += it.flushFinal();
  feedText = text;
  assert.equal(feedText, 'Hello world. \nDone.');
  assert.ok(!feedText.includes('<<<TOOL_CALL>>>'));
  assert.ok(!feedText.includes('TOOL_CALL'));
});

test('AgentToolStreamInterceptor emits tool call deltas with incrementing indices', () => {
  const it = new AgentToolStreamInterceptor();
  const content =
    '<<<TOOL_CALL>>>{"name":"Bash","arguments":{"command":"ls -la","n":1}}<<<END_TOOL_CALL>>>' +
    '<<<TOOL_CALL>>>{"name":"Read","arguments":{"path":"a.txt"}}<<<END_TOOL_CALL>>>';
  const deltas = [];
  let finishCount = 0;
  for (let i = 0; i < content.length; i += 5) {
    const r = it.feed(content.slice(i, i + 5));
    deltas.push(...r.toolCalls);
    if (r.finishToolCalls) finishCount++;
  }
  assert.equal(it.flushFinal(), '');
  assert.equal(finishCount, 2);
  const starts = deltas.filter((d) => d.id);
  assert.equal(starts.length, 2);
  assert.equal(starts[0].index, 0);
  assert.equal(starts[0].type, 'function');
  assert.match(starts[0].id, /^call_[0-9a-f]{8}_0$/);
  assert.deepEqual(starts[0].function, { name: 'Bash', arguments: '' });
  assert.equal(starts[1].index, 1);
  assert.equal(starts[1].function.name, 'Read');
  const args0 = deltas
    .filter((d) => d.index === 0 && d.function && d.function.arguments !== undefined)
    .map((d) => d.function.arguments)
    .join('');
  assert.equal(args0, '{"command":"ls -la","n":1}');
  const args1 = deltas
    .filter((d) => d.index === 1 && d.function && d.function.arguments !== undefined)
    .map((d) => d.function.arguments)
    .join('');
  assert.equal(args1, '{"path":"a.txt"}');
});

test('AgentToolStreamInterceptor discards an incomplete tool block at flush', () => {
  const it = new AgentToolStreamInterceptor();
  let out = it.feed('prefix <<<TOOL_CALL>>>{"name":"Bash"').contentDelta;
  out += it.flushFinal();
  assert.equal(out, 'prefix ');
});

test('AgentToolStreamInterceptor holds back a trailing partial marker', () => {
  const it = new AgentToolStreamInterceptor();
  let out = it.feed('hello <<<TOOL').contentDelta;
  // All 13 chars fit inside the len("<<<TOOL_CALL>>>")-1 = 14 tail holdback.
  assert.equal(out, '');
  out += it.feed('_CALL>>>{"name":"Bash","arguments":{"command":"ls"}}<<<END_TOOL_CALL>>>').contentDelta;
  out += it.flushFinal();
  assert.equal(out, 'hello ');
});
