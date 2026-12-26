import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

const protocols = new Map([
  ['/chat/completions', 'chat'],
  ['/responses', 'responses'],
  ['/messages', 'messages'],
]);
const maxBytes = 16 * 1024 * 1024;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

const compactPrompt = text => typeof text === 'string' && /^\/(?:compact|compress)(?: |$)/.test(text);

function conversation(protocol, body) {
  const items = protocol === 'responses' ? body.input : body.messages;
  if (protocol === 'responses' && typeof items === 'string') {
    return { hasToolResult:false, resumed:Boolean(body.previous_response_id),
      ...(compactPrompt(items) && {hasCompactPrompt:true}) };
  }
  if (!Array.isArray(items) || !items.length || !items.every(isObject)) throw Error();
  let hasToolResult = false, hasImage = false, hasCompactPrompt = false;
  let resumed = protocol === 'responses' && Boolean(body.previous_response_id);
  let sawAssistant = false;
  for (const item of items) {
    if (item.role === 'assistant') sawAssistant = true;
    if ((protocol === 'chat' && item.role === 'tool')
        || (protocol === 'responses' && item.type === 'function_call_output')) {
      hasToolResult = true;
    } else if (item.role === 'user') {
      hasCompactPrompt ||= Array.isArray(item.content)
        ? item.content.some(part => compactPrompt(part?.text)) : compactPrompt(item.content);
      if (Array.isArray(item.content)) hasImage ||= item.content.some(part =>
        /^(?:image|input_image|image_url)$/.test(part?.type) &&
        (typeof part.source?.data === 'string' ? !!part.source.data :
          /^data:image\/.+;base64,./.test(part.image_url?.url ?? part.image_url)));
      // Messages puts tool results in a user message, sometimes alongside text.
      hasToolResult = protocol === 'messages' && Array.isArray(item.content)
        && item.content.some(part => part?.type === 'tool_result');
      if (!hasToolResult) resumed ||= sawAssistant;
    }
  }
  return { hasToolResult, resumed, ...(hasImage && {hasImage}), ...(hasCompactPrompt && {hasCompactPrompt}) };
}

function declaredTools(protocol, body) {
  const choice = body.tool_choice;
  if (choice === 'none' || choice?.type === 'none') return [];
  const forced = choice?.function?.name ?? choice?.name;
  const tools = [];
  for (const entry of body.tools ?? []) {
    const tool = protocol === 'chat' ? entry?.function : entry;
    if (protocol !== 'messages' && entry?.type !== 'function') continue;
    if (typeof tool?.name !== 'string' || !tool.name || (forced && tool.name !== forced)) continue;
    const schema = protocol === 'messages' ? tool.input_schema : tool.parameters ?? {};
    if (isObject(schema)) tools.push({ name: tool.name, schema });
  }
  return tools;
}

// Never auto-select an arbitrary host action. Named tools are an explicit
// fixture choice. The provider only describes calls and never executes them.
const automatic = ['listdirectory', 'listdir', 'listfiles', 'ls', 'glob', 'readfile', 'read'];
const normalize = name => name.toLowerCase().replace(/[-_]/g, '');

function sampleString(field, tool) {
  switch (normalize(field)) {
    case 'path':
    case 'filepath':
    case 'file':
    case 'filename':
    case 'targetfile':
      return normalize(tool).startsWith('read') ? 'README.md' : '.';
    case 'directory':
    case 'dirpath':
    case 'cwd':
    case 'directorypath':
      return '.';
    case 'glob':
    case 'pattern':
      return '*.md';
    case 'cmd':
    case 'command':
      return 'echo RW_TOOL_OK';
    default:
      return 'loopback';
  }
}

// A small subset of JSON Schema for ordinary CLI function declarations.
// A probe can supply exact arguments for schemas with additional constraints.
function inputValue(schema, field, tool, value, depth = 0) {
  if (depth > 12 || !isObject(schema)) throw Error();
  const variants = schema.anyOf ?? schema.oneOf
    ?? (Array.isArray(schema.type) && schema.type.map(type => ({ ...schema, type })));
  if (variants) {
    for (const variant of variants) {
      if (variant.type === 'null' && value === undefined) continue;
      try {
        return inputValue(variant, field, tool, value, depth + 1);
      } catch {
        // The next alternative may accept the supplied value.
      }
    }
    throw Error();
  }
  if (value === undefined) {
    if (Object.hasOwn(schema, 'const')) value = schema.const;
    else if (Object.hasOwn(schema, 'default')) value = schema.default;
    else if (schema.enum) value = schema.enum[0];
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) throw Error();
  if (schema.enum && !schema.enum.includes(value)) throw Error();
  const type = schema.type ?? (schema.properties || !depth ? 'object' : undefined);
  if (type === 'null') {
    if (value != null) throw Error();
    return null;
  }
  if (type === 'object') {
    if (value !== undefined && !isObject(value)) throw Error();
    const properties = schema.properties ?? {};
    const required = schema.required ?? [];
    const keys = value === undefined ? required : Object.keys(value);
    if (value && required.some(key => !Object.hasOwn(value, key))) throw Error();
    return Object.fromEntries(keys.map(key => {
      if (!Object.hasOwn(properties, key)) {
        if (schema.additionalProperties === false || value === undefined) throw Error();
        return [key, value[key]];
      }
      return [key, inputValue(properties[key], key, tool, value?.[key], depth + 1)];
    }));
  }
  if (type === 'array') {
    if (value === undefined) value = (schema.minItems ?? 0) > 0 ? [undefined] : [];
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) throw Error();
    return value.map(item => inputValue(schema.items ?? {}, field, tool, item, depth + 1));
  }
  if (type === 'number' || type === 'integer') {
    if (value === undefined) value = Math.min(schema.maximum ?? Infinity, Math.max(schema.minimum ?? 1, 1));
    if (!Number.isFinite(value) || (type === 'integer' && !Number.isInteger(value))
        || value < schema.minimum || value > schema.maximum) throw Error();
    return value;
  }
  if (type === 'boolean') {
    if (value === undefined) return false;
    if (typeof value !== 'boolean') throw Error();
    return value;
  }
  if (type === undefined && value !== undefined) return value;
  if (value === undefined) value = sampleString(field, tool);
  if (typeof value !== 'string' || value.length < schema.minLength || value.length > schema.maxLength) throw Error();
  return value;
}

function chooseCall(requested, tools, id) {
  if (!requested || !tools.length) return null;
  let tool;
  if (requested === true) {
    for (const name of automatic) {
      tool = tools.find(t => normalize(t.name) === name);
      if (tool) break;
    }
  } else {
    const name = typeof requested === 'string' ? requested : requested.name;
    tool = tools.find(t => t.name === name);
  }
  if (!tool) return null;
  const args = requested.arguments;
  const input = inputValue(tool.schema, '', tool.name, typeof args === 'function' ? args(tool.schema) : args);
  if (!isObject(input)) throw Error();
  return { id, name: tool.name, input };
}

// Split at a code point boundary, including when the middle character is astral.
function fragments(text) {
  const chars = Array.from(text);
  const mid = Math.ceil(chars.length / 2);
  return chars.length < 2 ? [text] : [chars.slice(0, mid).join(''), chars.slice(mid).join('')];
}

function stream(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  return data => {
    const event = data.type ? 'event: ' + data.type + '\n' : '';
    res.write(event + 'data: ' + JSON.stringify(data) + '\n\n');
  };
}

function chat(res, reply) {
  const { id, created, model, call, text, reasoning, inputTokens, outputTokens } = reply;
  const common = { id: 'chatcmpl-' + id, created, model };
  const finish = call ? 'tool_calls' : 'stop';
  const usage = {
    prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: reasoning ? 1 : 0 },
  };
  const args = call && JSON.stringify(call.input);
  const tool = call && { id: call.id, type: 'function', function: { name: call.name, arguments: args } };
  if (!reply.stream) {
    const message = { role: 'assistant', content: text || null };
    if (reasoning) message.reasoning_content = reasoning;
    if (call) message.tool_calls = [tool];
    return json(res, 200, { ...common, object: 'chat.completion', usage,
      choices: [{ index: 0, message, finish_reason: finish, logprobs: null }] });
  }

  const emit = stream(res);
  const chunk = { ...common, object: 'chat.completion.chunk' };
  if (reply.includeUsage) chunk.usage = null;
  const delta = (value, reason = null) => emit({ ...chunk,
    choices: [{ index: 0, delta: value, finish_reason: reason, logprobs: null }] });
  delta({ role: 'assistant', content: '' });
  if (reasoning) for (const part of fragments(reasoning)) delta({ reasoning_content: part });
  if (text) for (const part of fragments(text)) delta({ content: part });
  if (call) {
    delta({ tool_calls: [{ ...tool, index: 0, function: { name: call.name, arguments: '' } }] });
    for (const part of fragments(args)) delta({ tool_calls: [{ index: 0, function: { arguments: part } }] });
  }
  delta({}, finish);
  if (reply.includeUsage) emit({ ...chunk, choices: [], usage });
  res.end('data: [DONE]\n\n');
}

function messages(res, reply) {
  const { id, model, call, text, reasoning, inputTokens, outputTokens } = reply;
  const content = [];
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning,
    signature: Buffer.from('loopback').toString('base64') });
  if (text) content.push({ type: 'text', text });
  if (call) content.push({ type: 'tool_use', ...call });
  const usage = { input_tokens: inputTokens, output_tokens: outputTokens,
    cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const message = { id: 'msg_' + id, type: 'message', role: 'assistant', model, content, usage,
    stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null };
  if (!reply.stream) return json(res, 200, message);

  const emit = stream(res);
  emit({ type: 'message_start', message: { ...message, content: [], stop_reason: null,
    usage: { ...usage, output_tokens: 0 } } });
  for (const [index, block] of content.entries()) {
    const start = content_block => emit({ type: 'content_block_start', index, content_block });
    const delta = value => emit({ type: 'content_block_delta', index, delta: value });
    if (block.type === 'tool_use') {
      start({ ...block, input: {} });
      for (const partial_json of fragments(JSON.stringify(block.input))) delta({ type: 'input_json_delta', partial_json });
    } else if (block.type === 'thinking') {
      start({ type: 'thinking', thinking: '' });
      for (const thinking of fragments(block.thinking)) delta({ type: 'thinking_delta', thinking });
      delta({ type: 'signature_delta', signature: block.signature });
    } else {
      start({ type: 'text', text: '' });
      for (const text of fragments(block.text)) delta({ type: 'text_delta', text });
    }
    emit({ type: 'content_block_stop', index });
  }
  emit({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: outputTokens } });
  emit({ type: 'message_stop' });
  res.end();
}

function responses(res, reply) {
  const { id, created, model, call, text, reasoning, inputTokens, outputTokens } = reply;
  const output = [];
  if (reasoning) output.push({ type: 'reasoning', id: 'rs_' + id, status: 'completed',
    summary: [{ type: 'summary_text', text: reasoning }] });
  if (text) output.push({ type: 'message', id: 'msg_' + id, status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [], logprobs: [] }] });
  if (call) output.push({ type: 'function_call', id: 'fc_' + id, status: 'completed',
    call_id: call.id, name: call.name, arguments: JSON.stringify(call.input) });
  const response = {
    id: 'resp_' + id, object: 'response', created_at: created, status: 'completed', model, output,
    error: null, incomplete_details: null, parallel_tool_calls: false, tools: [], tool_choice: 'auto',
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: reasoning ? 1 : 0 } },
  };
  if (!reply.stream) return json(res, 200, response);

  const send = stream(res);
  let sequence = 0;
  const emit = (type, data) => send({ type: 'response.' + type, sequence_number: sequence++, ...data });
  const initial = { ...response, status: 'in_progress', output: [], usage: null };
  emit('created', { response: initial });
  emit('in_progress', { response: initial });
  for (const [output_index, item] of output.entries()) {
    const ref = { output_index, item_id: item.id };
    const added = fields => emit('output_item.added', {
      output_index, item: { ...item, status: 'in_progress', ...fields },
    });
    if (item.type === 'function_call') {
      added({ arguments: '' });
      for (const delta of fragments(item.arguments)) emit('function_call_arguments.delta', { ...ref, delta });
      emit('function_call_arguments.done', { ...ref, name: item.name, arguments: item.arguments });
    } else if (item.type === 'reasoning') {
      added({ summary: [] });
      const position = { ...ref, summary_index: 0 };
      emit('reasoning_summary_part.added', { ...position, part: { type: 'summary_text', text: '' } });
      for (const delta of fragments(reasoning)) emit('reasoning_summary_text.delta', { ...position, delta });
      emit('reasoning_summary_text.done', { ...position, text: reasoning });
      emit('reasoning_summary_part.done', { ...position, part: item.summary[0] });
    } else {
      added({ content: [] });
      const position = { ...ref, content_index: 0 };
      emit('content_part.added', { ...position, part: { ...item.content[0], text: '' } });
      for (const delta of fragments(text)) emit('output_text.delta', { ...position, delta, logprobs: [] });
      emit('output_text.done', { ...position, text, logprobs: [] });
      emit('content_part.done', { ...position, part: item.content[0] });
    }
    emit('output_item.done', { output_index, item });
  }
  emit('completed', { response });
  res.end();
}

/**
 * Start a local model fixture. Importing this module starts nothing.
 *
 *   const provider = await startLoopbackProvider({
 *     model: 'loopback', finalText: 'RW_OK', reasoning: 'Checking fixture.',
 *     tool: { name: 'read_file', arguments: { path: 'fixture.txt' } },
 *   });
 *   // Use provider.openAIBaseURL for OpenAI or provider.baseURL for Anthropic.
 *   // Send provider.apiKey as a Bearer token or x-api-key. Always await provider.close().
 *
 * Routes accept both root and /v1 paths, including GET /models and POST
 * /messages/count_tokens. Set requireAuth: false only for a client that cannot
 * send a key. inputTokens and outputTokens set synthetic usage (default 12, 4).
 * Chat streams include a usage trailer when stream_options.include_usage is true.
 * reasoning accepts a string or true for a sample, and defaults to false.
 *
 * Each turn returns finalText ('RW_OK') by default. Set tool to true for a list/glob/read
 * tool, an exact declared name, or { name, arguments } where arguments is an
 * object or a synchronous function of the declared input schema. Omitted
 * arguments are derived from required properties. Automatic reads use README.md
 * and directory listings use ".". For absolute paths pass the fixture's path
 * explicitly. A current-turn tool result,
 * missing declaration or disabled tool choice yields the final text.
 *
 * For an exact script, steps: [{ tool: 'list_dir' }, { tool: 'read_file' }, 'done']
 * consumes one entry per accepted generation request, including tool follow-ups.
 * Use a separate instance per script. Alternatively, reply(info) can synchronously
 * choose a step based on index, protocol, stream, hasToolResult, resumed and
 * tools (an array of { name, schema }). A step is a string or { text, tool,
 * reasoning }. A { hold:true } step leaves the request open for cancellation.
 * A step with unavailable:true emits a retryable 503 with a fixture diagnostic.
 * Explicit steps may request another tool after a result. A tool
 * step's optional text precedes the call. Exhausted scripts return finalText.
 *
 * requests contains only index, protocol ('chat', 'responses', 'messages'),
 * stream, hasToolResult, resumed, optional hasImage and hasCompactPrompt, toolCount and toolCalled. No
 * headers, prompts, results, arguments or schemas are logged or written to disk.
 * The random per-instance apiKey is non-enumerable. No real credentials needed.
 */
export async function startLoopbackProvider({
  model = 'rovewire-loopback', finalText = 'RW_OK', reasoning = false, tool = false,
  steps, reply, inputTokens = 12, outputTokens = 4, requireAuth = true,
} = {}) {
  if (typeof requireAuth !== 'boolean' || typeof model !== 'string' || !model
      || typeof finalText !== 'string' || !finalText
      || (typeof reasoning !== 'boolean' && typeof reasoning !== 'string')
      || ![inputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n > 0)
      || (steps !== undefined && !Array.isArray(steps)) || (reply !== undefined && typeof reply !== 'function')
      || (steps && reply)) throw TypeError('Invalid loopback options');
  const apiKey = randomBytes(32).toString('hex');
  const requests = [];
  const handlers = { chat, responses, messages };
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const path = req.url.split('?')[0].replace(/^\/v1\//, '/').replace(/\/$/, '');
    const protocol = protocols.get(path);
    const fail = (status, type, message) => {
      req.resume();
      const error = { type, message };
      json(res, status, protocol === 'messages' ? { type: 'error', error } : { error });
    };
    if (requireAuth && req.headers.authorization !== 'Bearer ' + apiKey && req.headers['x-api-key'] !== apiKey) {
      return fail(401, 'authentication_error', 'Loopback key required');
    }
    if (req.method === 'GET' && path === '/models') {
      return json(res, 200, { object: 'list', data: [
        { id: model, object: 'model', created: 0, owned_by: 'loopback' },
      ] });
    }
    const count = path === '/messages/count_tokens';
    if (req.method !== 'POST' || (!protocol && !count)) return fail(404, 'not_found_error', 'Unknown route');
    if (Number(req.headers['content-length']) > maxBytes) return fail(413, 'request_too_large', 'Request too large');
    try {
      const body = await readBody(req);
      if (body === undefined) return fail(413, 'request_too_large', 'Request too large');
      if (!isObject(body) || (body.stream != null && typeof body.stream !== 'boolean')
          || (body.tools != null && !Array.isArray(body.tools))
          || (body.model != null && typeof body.model !== 'string')) throw Error();
      const context = conversation(count ? 'messages' : protocol, body);
      if (count) return json(res, 200, { input_tokens: inputTokens });

      const tools = declaredTools(protocol, body);
      const index = requests.length;
      const info = { index, protocol, stream: body.stream === true, ...context, toolCount: tools.length };
      const scripted = reply ? reply({ ...info, tools }) : steps?.[index];
      const fallback = (steps || reply || context.hasToolResult) ? false : tool;
      const step = typeof scripted === 'string' ? { text: scripted } : scripted ?? { tool: fallback };
      if (!isObject(step) || step.then) throw Error();
      const id = 'rw_' + (index + 1);
      const call = chooseCall(step.tool, tools, (protocol === 'messages' ? 'toolu_' : 'call_') + id);
      const text = step.text ?? (call ? '' : finalText);
      const thought = step.reasoning ?? reasoning;
      if (typeof text !== 'string' || (!text && !call)
          || (typeof thought !== 'string' && typeof thought !== 'boolean')) throw Error();
      requests.push({ ...info, toolCalled: Boolean(call) });
      if (step.unavailable === true) return fail(503,'server_error','RW_FAKE_DIAGNOSTIC');
      if (step.hold === true) return;
      handlers[protocol](res, {
        id, created: Math.floor(Date.now() / 1000), model: body.model || model, stream: info.stream,
        call, text, reasoning: thought === true ? 'Loopback reasoning.' : thought,
        inputTokens, outputTokens, includeUsage: body.stream_options?.include_usage === true,
      });
    } catch {
      if (res.headersSent) res.destroy();
      else fail(400, 'invalid_request_error', 'Invalid loopback request or reply');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  let closing;
  const close = () => {
    if (!closing) {
      closing = once(server, 'close').then(() => undefined);
      server.close();
      server.closeAllConnections();
    }
    return closing;
  };
  return Object.defineProperty({ baseURL, openAIBaseURL: baseURL + '/v1', model, requests, close },
    'apiKey', { value: apiKey });
}
