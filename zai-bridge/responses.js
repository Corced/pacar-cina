// responses.js - OpenAI Responses API (/v1/responses) translation helpers.
// Port of internal/app/responses.go: Codex CLI speaks only the Responses
// surface; input items map onto OpenAI-style messages for the Z.AI pipeline
// and the result is assembled back into message / function_call items.
const crypto = require('crypto');

function generateID() {
  return crypto.randomBytes(16).toString('hex');
}

// Concatenated text from a Responses content value: string or typed parts.
function responsesContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text' || p.type === 'refusal') {
      out += typeof p.text === 'string' ? p.text : '';
    }
  }
  return out;
}

// input_image parts (Responses format) as OpenAI image_url parts.
function responsesImageParts(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const p of content) {
    if (!p || typeof p !== 'object' || p.type !== 'input_image') continue;
    let u = typeof p.image_url === 'string' ? p.image_url.trim() : '';
    if (u === '' && typeof p.file_id === 'string' && p.file_id !== '') u = p.file_id;
    if (u === '') continue;
    out.push({ type: 'image_url', image_url: { url: u } });
  }
  return out;
}

// Map Responses `input` (string or item array) onto OpenAI-style messages.
function convertResponsesInput(input) {
  if (input === undefined || input === null) {
    throw new Error('input is required');
  }
  if (typeof input === 'string') {
    if (input.trim() === '') throw new Error('input is required');
    return [{ role: 'user', content: input }];
  }
  if (!Array.isArray(input)) {
    throw new Error('invalid input items: expected a string or an array');
  }

  const msgs = [];
  for (const it of input) {
    if (it === null) continue;
    if (typeof it !== 'object' || Array.isArray(it)) {
      throw new Error('invalid input items: expected item objects');
    }
    const type = typeof it.type === 'string' ? it.type : '';
    switch (type) {
      case '':
      case 'message': {
        let role = typeof it.role === 'string' && it.role !== '' ? it.role : 'user';
        if (role === 'developer') role = 'system';
        const text = responsesContentText(it.content);
        const imgParts = responsesImageParts(it.content);
        if (imgParts.length > 0) {
          const content = [];
          if (text.trim() !== '') content.push({ type: 'text', text });
          content.push(...imgParts);
          msgs.push({ role, content });
          break;
        }
        if (text.trim() === '') break;
        msgs.push({ role, content: text });
        break;
      }
      case 'function_call': {
        const name = typeof it.name === 'string' ? it.name : '';
        if (name === '') break;
        const callID = typeof it.call_id === 'string' && it.call_id !== '' ? it.call_id : 'call_' + generateID();
        const args = typeof it.arguments === 'string' && it.arguments !== '' ? it.arguments : '{}';
        msgs.push({
          role: 'assistant',
          tool_calls: [{ id: callID, type: 'function', function: { name, arguments: args } }],
        });
        break;
      }
      case 'function_call_output': {
        const callID = typeof it.call_id === 'string' ? it.call_id : '';
        if (callID === '') break;
        msgs.push({
          role: 'tool',
          tool_call_id: callID,
          content: typeof it.output === 'string' ? it.output : '',
        });
        break;
      }
      case 'reasoning':
        // Codex reasoning items - skipped: Z.AI has its own thinking.
        break;
      default:
        // unknown item types are ignored for forward compatibility
        break;
    }
  }
  if (msgs.length === 0) throw new Error('input produced no usable messages');
  return msgs;
}

// Flat Responses tools -> nested OpenAI function tools.
function convertResponsesTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const raw of tools) {
    let t = raw;
    if (typeof raw === 'string') {
      try {
        t = JSON.parse(raw);
      } catch (e) {
        continue;
      }
    }
    if (!t || typeof t !== 'object' || t.type !== 'function' || !t.name) continue;
    const fn = { name: t.name, description: typeof t.description === 'string' ? t.description : '' };
    if (t.parameters !== undefined && t.parameters !== null) fn.parameters = t.parameters;
    out.push({ type: 'function', function: fn });
  }
  return out;
}

// Token estimate = bytes / 4, matching Go's len(string)/4 on UTF-8.
function responsesUsage(prompt, message) {
  const inputTokens = Math.floor(Buffer.byteLength(String(prompt || ''), 'utf8') / 4);
  const outputTokens = Math.floor(Buffer.byteLength(String(message || ''), 'utf8') / 4);
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  };
}

function responsesOutputMessage(requestID, text) {
  return {
    id: 'msg_' + requestID,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  };
}

function responsesOutputFunctionCall(requestID, index, call) {
  return {
    id: `fc_${requestID}_${index}`,
    call_id: call.id,
    type: 'function_call',
    status: 'completed',
    name: call.function.name,
    arguments: call.function.arguments,
  };
}

function buildResponsesOutput(requestID, res) {
  const output = [];
  if (res.textEmitted || res.calls.length === 0) {
    output.push(responsesOutputMessage(requestID, res.message));
  }
  res.calls.forEach((c, i) => output.push(responsesOutputFunctionCall(requestID, i, c)));
  return output;
}

// SSE writer: every event carries a monotonic sequence_number starting at 1.
function createResponsesSSE(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let seq = 0;
  return (event, payload) => {
    seq++;
    res.write(`event: ${event}\ndata: ${JSON.stringify({ ...payload, sequence_number: seq })}\n\n`);
  };
}

module.exports = {
  responsesContentText,
  responsesImageParts,
  convertResponsesInput,
  convertResponsesTools,
  responsesUsage,
  responsesOutputMessage,
  responsesOutputFunctionCall,
  buildResponsesOutput,
  createResponsesSSE,
};
