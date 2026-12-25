import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startLoopbackProvider } from './loopback-provider.mjs';

const user = { role: 'user', content: 'inspect fixture' };
const finalText = '结果 🧭\nRW_OK';
const reasoning = 'Check the fixture.';
const schema = {
  type: 'object', additionalProperties: false, required: ['filePath', 'limit', 'mode'],
  properties: {
    filePath: { type: 'string' },
    limit: { type: 'integer', minimum: 2 },
    mode: { type: 'string', enum: ['lines', 'bytes'] },
    offset: { type: 'integer' },
  },
};
const read = { name: 'ReadFile', parameters: schema };
const chatTools = [{ type: 'function', function: read }];
const expected = { filePath: 'README.md', limit: 2, mode: 'lines' };

async function fixture(t, options) {
  const provider = await startLoopbackProvider({ finalText, ...options });
  t.after(provider.close);
  return provider;
}

function post(provider, path, body) {
  const auth = path.includes('/messages')
    ? { 'x-api-key': provider.apiKey } : { authorization: 'Bearer ' + provider.apiKey };
  return fetch(provider.baseURL + path, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function complete(provider, path, body) {
  const res = await post(provider, path, body);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  return res.json();
}

async function events(provider, path, body) {
  const res = await post(provider, path, { ...body, stream: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const frames = (await res.text()).split('\n\n');
  assert.equal(frames.pop(), '');
  const chat = path.endsWith('/chat/completions');
  if (chat) assert.equal(frames.pop(), 'data: [DONE]');
  return frames.map(frame => {
    const lines = frame.split('\n');
    const data = lines.pop();
    assert.ok(data.startsWith('data: '));
    const event = JSON.parse(data.slice(6));
    assert.deepEqual(lines, chat ? [] : ['event: ' + event.type]);
    return event;
  });
}

test('Chat streams a declared function, a usage trailer and a final answer after its result', async t => {
  const p = await fixture(t, { tool: true, reasoning, inputTokens: 21, outputTokens: 7 });
  const request = { model: 'probe', messages: [user], tools: chatTools };
  const chunks = await events(p, '/v1/chat/completions', { ...request, stream_options: { include_usage: true } });
  assert.ok(chunks.every(c => c.object === 'chat.completion.chunk' && c.id === chunks[0].id && c.model === 'probe'));
  const trailer = chunks.pop();
  assert.deepEqual(trailer.choices, []);
  assert.equal(trailer.usage.prompt_tokens, 21);
  assert.equal(trailer.usage.completion_tokens, 7);
  assert.equal(trailer.usage.total_tokens, 28);
  assert.equal(trailer.usage.completion_tokens_details.reasoning_tokens, 1);
  assert.ok(chunks.every(c => c.usage === null));
  const choices = chunks.map(c => c.choices[0]);
  assert.equal(choices[0].delta.role, 'assistant');
  assert.equal(choices.at(-1).finish_reason, 'tool_calls');
  assert.equal(choices.map(c => c.delta.reasoning_content).join(''), reasoning);
  const calls = choices.flatMap(c => c.delta.tool_calls ?? []);
  assert.ok(calls.length >= 3 && calls.every(c => c.index === 0));
  assert.equal(calls[0].function.name, read.name);
  assert.ok(calls[0].id);
  const args = calls.map(c => c.function.arguments).join('');
  assert.deepEqual(JSON.parse(args), expected);

  const result = await events(p, '/chat/completions', { ...request, messages: [
    user, { role: 'assistant', content: null, tool_calls: [
      { id: calls[0].id, type: 'function', function: { name: read.name, arguments: args } },
    ] }, { role: 'tool', tool_call_id: calls[0].id, content: 'synthetic result' },
  ] });
  assert.ok(result.every(c => !('usage' in c)));
  assert.equal(result.at(-1).choices[0].finish_reason, 'stop');
  assert.equal(result.map(c => c.choices[0].delta.content).join(''), finalText);
  assert.equal(p.requests[1].hasToolResult, true);
  assert.equal(p.requests[1].toolCalled, false);
});

test('Chat JSON ignores old results when a new user turn starts', async t => {
  const p = await fixture(t, { tool: 'ReadFile', reasoning });
  const path = '/v1/chat/completions';
  const history = [user];
  const next = () => complete(p, path, { messages: history, tools: chatTools });
  const first = await next();
  assert.equal(first.object, 'chat.completion');
  assert.equal(first.choices[0].finish_reason, 'tool_calls');
  const message = first.choices[0].message;
  assert.equal(message.content, null);
  assert.equal(message.reasoning_content, reasoning);
  const [call] = message.tool_calls;
  assert.deepEqual(JSON.parse(call.function.arguments), expected);
  history.push(message, { role: 'tool', tool_call_id: call.id, content: 'done' });
  const second = await next();
  assert.equal(second.choices[0].message.content, finalText);
  assert.equal(second.choices[0].finish_reason, 'stop');
  assert.equal(second.usage.total_tokens, second.usage.prompt_tokens + second.usage.completion_tokens);
  history.push(second.choices[0].message, user);
  const third = await next();
  assert.notEqual(third.choices[0].message.tool_calls[0].id, call.id);
  assert.deepEqual(p.requests.map(r => [r.hasToolResult, r.resumed]), [
    [false, false], [true, false], [false, true],
  ]);
});

test('Responses streams ordered reasoning, text and call items and accepts incremental output', async t => {
  const args = { filePath: 'a🧭.md', limit: 6, mode: 'bytes' };
  const p = await fixture(t, {
    tool: { name: read.name, arguments: args }, reasoning,
  });
  const tools = [{ type: 'function', ...read }];
  const first = await events(p, '/v1/responses', { input: 'inspect', tools });
  const initial = first[0].response;
  assert.equal(first[0].type, 'response.created');
  assert.equal(initial.status, 'in_progress');
  assert.deepEqual(initial.output, []);
  const completed = first.at(-1).response;
  assert.equal(first.at(-1).type, 'response.completed');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.id, initial.id);
  const [summary, call] = completed.output;
  assert.equal(summary.summary[0].text, reasoning);
  assert.equal(call.type, 'function_call');
  assert.equal(call.name, read.name);
  assert.ok(call.call_id && call.call_id !== call.id);
  const parts = first.filter(e => e.type === 'response.function_call_arguments.delta');
  assert.ok(parts.length > 1 && parts.every(e => e.item_id === call.id && e.output_index === 1));
  assert.equal(parts.map(e => e.delta).join(''), call.arguments);
  assert.deepEqual(JSON.parse(call.arguments), args);
  assert.equal(first.find(e => e.type === 'response.function_call_arguments.done').arguments, call.arguments);
  assert.equal(first.filter(e => e.type === 'response.reasoning_summary_text.delta').map(e => e.delta).join(''), reasoning);

  const second = await events(p, '/responses', {
    previous_response_id: completed.id, tools,
    input: [{ type: 'function_call_output', call_id: call.call_id, output: 'fixture contents' }],
  });
  for (const stream of [first, second]) {
    assert.deepEqual(stream.map(e => e.sequence_number), stream.map((_, i) => i));
    const added = stream.filter(e => e.type === 'response.output_item.added');
    const done = stream.filter(e => e.type === 'response.output_item.done');
    assert.deepEqual(added.map(e => e.item.id), done.map(e => e.item.id));
    assert.deepEqual(done.map(e => e.output_index), [0, 1]);
    assert.deepEqual(done.map(e => e.item), stream.at(-1).response.output);
  }
  const result = second.at(-1).response;
  assert.equal(result.output[1].content[0].text, finalText);
  assert.equal(result.usage.total_tokens, result.usage.input_tokens + result.usage.output_tokens);
  assert.equal(result.usage.output_tokens_details.reasoning_tokens, 1);
  const text = second.filter(e => e.type === 'response.output_text.delta');
  assert.ok(text.length > 1 && text.every(e => e.output_index === 1 && e.content_index === 0));
  assert.equal(text.map(e => e.delta).join(''), finalText);
  assert.equal(second.find(e => e.type === 'response.output_text.done').text, finalText);
  assert.equal(p.requests[1].hasToolResult, true);
  assert.equal(p.requests[1].resumed, true);
});

test('Responses JSON scripts can continue after a tool and end deterministically', async t => {
  const p = await fixture(t, {
    steps: [
      { tool: 'list_dir', text: 'Inspecting.' },
      { tool: { name: read.name, arguments: declared => ({ ...expected, mode: declared.properties.mode.enum[1] }) } },
      'Script complete.',
    ],
  });
  const tools = [
    { type: 'function', name: 'list_dir', parameters: {
      type: 'object', required: ['directory'], properties: { directory: { type: 'string' } },
    } },
    { type: 'function', ...read },
  ];
  const input = [user];
  const next = () => complete(p, '/v1/responses', { input, tools });
  const first = await next();
  assert.equal(first.object, 'response');
  assert.equal(first.output[0].content[0].text, 'Inspecting.');
  const list = first.output[1];
  assert.equal(list.name, 'list_dir');
  assert.deepEqual(JSON.parse(list.arguments), { directory: '.' });
  input.push(...first.output, { type: 'function_call_output', call_id: list.call_id, output: 'README.md' });
  const second = await next();
  const [lookup] = second.output;
  assert.equal(lookup.name, read.name);
  assert.notEqual(lookup.call_id, list.call_id);
  assert.deepEqual(JSON.parse(lookup.arguments), { ...expected, mode: 'bytes' });
  input.push(lookup, { type: 'function_call_output', call_id: lookup.call_id, output: 'fixture' });
  assert.equal((await next()).output[0].content[0].text, 'Script complete.');
  assert.equal((await next()).output[0].content[0].text, finalText);
  assert.deepEqual(p.requests.map(r => r.toolCalled), [true, true, false, false]);
});

const messageTools = [{ name: read.name, input_schema: schema }];

test('Messages streams thinking, a preamble and partial tool JSON in separate blocks', async t => {
  const p = await fixture(t, { steps: [{ reasoning, text: 'Inspecting.', tool: true }, finalText] });
  const path = '/v1/messages?beta=true';
  const stream = await events(p, path, { messages: [user], tools: messageTools });
  assert.equal(stream[0].type, 'message_start');
  assert.equal(stream[0].message.stop_reason, null);
  assert.equal(stream[0].message.usage.output_tokens, 0);
  assert.ok(stream[0].message.usage.input_tokens > 0);
  const starts = stream.filter(e => e.type === 'content_block_start');
  assert.deepEqual(starts.map(e => e.content_block.type), ['thinking', 'text', 'tool_use']);
  assert.deepEqual(starts.map(e => e.index), [0, 1, 2]);
  const deltas = index => {
    const block = stream.filter(e => e.index === index);
    assert.equal(block[0].type, 'content_block_start');
    assert.equal(block.at(-1).type, 'content_block_stop');
    return block.slice(1, -1).map(e => e.delta);
  };
  const thinking = deltas(0);
  assert.equal(thinking.at(-1).type, 'signature_delta');
  assert.ok(thinking.at(-1).signature);
  assert.equal(thinking.slice(0, -1).map(d => d.thinking).join(''), reasoning);
  assert.equal(deltas(1).map(d => d.text).join(''), 'Inspecting.');
  const tool = starts[2].content_block;
  assert.equal(tool.name, read.name);
  assert.deepEqual(tool.input, {});
  const parts = deltas(2);
  assert.ok(parts.length > 1 && parts.every(d => d.type === 'input_json_delta'));
  const input = JSON.parse(parts.map(d => d.partial_json).join(''));
  assert.deepEqual(input, expected);
  assert.equal(stream.at(-2).type, 'message_delta');
  assert.equal(stream.at(-2).delta.stop_reason, 'tool_use');
  assert.ok(stream.at(-2).usage.output_tokens > 0);
  assert.equal(stream.at(-1).type, 'message_stop');

  const finish = await events(p, path, { tools: messageTools, messages: [
    user, { role: 'assistant', content: [{ ...tool, input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: 'fixture' }] },
  ] });
  assert.equal(finish.filter(e => e.type === 'content_block_delta').map(e => e.delta.text).join(''), finalText);
  assert.equal(finish.at(-2).delta.stop_reason, 'end_turn');
  assert.equal(finish.at(-1).type, 'message_stop');
  assert.equal(p.requests[1].hasToolResult, true);
});

test('Messages JSON recognizes a failed result mixed with text and never loops on it', async t => {
  const p = await fixture(t, { tool: true, reasoning, inputTokens: 31, outputTokens: 9 });
  const messages = [user];
  const next = () => complete(p, '/messages', { messages, tools: messageTools, model: 'probe' });
  const first = await next();
  assert.equal(first.stop_reason, 'tool_use');
  assert.equal(first.model, 'probe');
  assert.equal(first.content[0].thinking, reasoning);
  assert.ok(first.content[0].signature);
  const tool = first.content[1];
  assert.equal(tool.type, 'tool_use');
  assert.equal(tool.name, read.name);
  assert.deepEqual(tool.input, expected);
  messages.push({ role: 'assistant', content: first.content }, { role: 'user', content: [
    { type: 'tool_result', tool_use_id: tool.id, content: 'fixture missing', is_error: true },
    { type: 'text', text: 'Continue.' },
  ] });
  const second = await next();
  assert.equal(second.stop_reason, 'end_turn');
  assert.equal(second.content.at(-1).text, finalText);
  assert.equal(second.usage.input_tokens, 31);
  assert.equal(second.usage.output_tokens, 9);
  messages.push({ role: 'assistant', content: second.content }, user);
  assert.equal((await next()).stop_reason, 'tool_use');
  assert.equal(p.requests.at(-1).resumed, true);
});

test('automatic calls honor tool choice, skip unrelated actions and use the declared nested inputs', async t => {
  const p = await fixture(t, { tool: true });
  const list = { type: 'function', function: { name: 'list_files', parameters: {
    type: 'object', required: ['path', 'recursive', 'options'], properties: {
      path: { type: 'string' }, recursive: { type: 'boolean' },
      options: { type: 'object', required: ['mode', 'count'], properties: {
        mode: { const: 'short' }, count: { anyOf: [{ type: 'integer', default: 5 }, { type: 'null' }] },
      } },
    },
  } } };
  const other = { type: 'function', function: { name: 'edit_file', parameters: schema } };
  const next = async (tools, tool_choice) => {
    const result = await complete(p, '/chat/completions', { messages: [user], tools, tool_choice });
    return result.choices[0].message;
  };
  for (const message of [
    await next([]), await next([other]), await next([list], 'none'),
    await next([list], { type: 'function', function: { name: 'missing' } }),
  ]) {
    assert.equal(message.content, finalText);
    assert.equal(message.tool_calls, undefined);
  }
  const selected = await next([other, list, ...chatTools], { type: 'function', function: { name: read.name } });
  assert.equal(selected.tool_calls[0].function.name, read.name);
  const auto = await next([other, list]);
  assert.equal(auto.tool_calls[0].function.name, 'list_files');
  assert.deepEqual(JSON.parse(auto.tool_calls[0].function.arguments), {
    path: '.', recursive: false, options: { mode: 'short', count: 5 },
  });
});

test('schema mismatches reject a scripted call without consuming a step or reflecting input', async t => {
  const p = await fixture(t, { steps: [{ tool: { name: read.name, arguments: expected } }, 'done'] });
  for (const invalid of [
    { ...schema, required: [...schema.required, 'private-field'] },
    { ...schema, properties: { ...schema.properties, limit: { type: 'string' } } },
    { ...schema, properties: { ...schema.properties, mode: { enum: ['private-value'] } } },
  ]) {
    const res = await post(p, '/messages', { messages: [user], tools: [{ name: read.name, input_schema: invalid }] });
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /private-|README/);
  }
  assert.equal(p.requests.length, 0);
  const result = await complete(p, '/messages', { messages: [user], tools: messageTools });
  assert.equal(result.stop_reason, 'tool_use');
  assert.deepEqual(result.content[0].input, expected);
});

test('loopback authentication, discovery and malformed requests cannot advance the script or leak data', async t => {
  const p = await fixture(t, { steps: ['first'], model: 'fixture-model', inputTokens: 17 });
  assert.match(p.baseURL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(p.openAIBaseURL, p.baseURL + '/v1');
  const headers = { authorization: 'Bearer ' + p.apiKey };
  for (const unauthenticated of [{}, { 'x-api-key': 'private-marker' }]) {
    const res = await fetch(p.openAIBaseURL + '/messages', {
      method: 'POST', headers: unauthenticated, body: 'private-marker',
    });
    assert.equal(res.status, 401);
    const error = await res.json();
    assert.equal(error.type, 'error');
    assert.equal(error.error.type, 'authentication_error');
    assert.doesNotMatch(JSON.stringify(error), /private-marker/);
  }
  const models = await fetch(p.openAIBaseURL + '/models', { headers });
  assert.equal((await models.json()).data[0].id, p.model);
  assert.deepEqual(await complete(p, '/v1/messages/count_tokens', { messages: [user] }), { input_tokens: 17 });
  const missing = await post(p, '/unexpected/messages', { messages: [user] });
  assert.equal(missing.status, 404);
  await missing.text();
  for (const body of ['private-marker', 'null', '{}', '{"input":"private-marker","stream":"true"}']) {
    const res = await fetch(p.openAIBaseURL + '/responses', { method: 'POST', headers, body });
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /private-marker/);
  }
  assert.deepEqual(p.requests, []);
  const first = await complete(p, '/v1/responses?secret=private-marker', {
    input: 'private-marker', model: 'private-marker', tools: [{ type: 'function', name: 'private-marker' }],
  });
  assert.equal(first.output[0].content[0].text, 'first');
  assert.equal(p.requests.length, 1);
  assert.ok(!JSON.stringify(p).includes(p.apiKey));
  assert.doesNotMatch(JSON.stringify(p.requests), /private-marker/);
  await Promise.all([p.close(), p.close()]);
});

test('a synchronous reply can branch on tools and result metadata without access to the transcript', async t => {
  let observed;
  const p = await fixture(t, {
    reply(info) {
      observed = info;
      if (info.hasToolResult) return 'Received.';
      return { tool: info.tools[0]?.name };
    },
  });
  const first = await complete(p, '/messages', { messages: [user], tools: messageTools });
  assert.deepEqual(observed.tools, [{ name: read.name, schema }]);
  assert.equal(observed.protocol, 'messages');
  assert.equal(observed.index, 0);
  assert.equal(observed.messages, undefined);
  const second = await complete(p, '/messages', { messages: [
    user, { role: 'assistant', content: first.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: first.content[0].id, content: 'private-marker' }] },
  ] });
  assert.equal(second.content[0].text, 'Received.');
  assert.equal(observed.hasToolResult, true);
  assert.doesNotMatch(JSON.stringify([observed, p.requests]), /private-marker|inspect fixture|filePath/);
});

test('a client without key support can explicitly opt out and gets plain text by default', async t => {
  const p = await startLoopbackProvider({ requireAuth: false });
  t.after(p.close);
  const response = await fetch(p.openAIBaseURL + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [user], tools: chatTools }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.choices[0].message, { role: 'assistant', content: 'RW_OK' });
  assert.equal(result.choices[0].finish_reason, 'stop');
  assert.equal(p.requests[0].toolCalled, false);
});

test('explicit tool arguments preserve nullable fields and arrays of host-specific file inputs', async t => {
  const parameters = {
    type: 'object', required: ['files', 'offset'], additionalProperties: false,
    properties: {
      files: { type: 'array', minItems: 1, items: {
        type: 'object', required: ['file_path'], properties: { file_path: { type: 'string' } },
      } },
      offset: { type: ['integer', 'null'] },
    },
  };
  const args = { files: [{ file_path: 'fixture.txt' }], offset: null };
  const p = await fixture(t, { tool: { name: 'read_file', arguments: args } });
  const request = { input: 'inspect', tools: [{ type: 'function', name: 'read_file', parameters }] };
  const response = await complete(p, '/responses', request);
  assert.deepEqual(JSON.parse(response.output[0].arguments), args);
  const disabled = await complete(p, '/responses', { ...request, tool_choice: 'none' });
  assert.equal(disabled.output[0].content[0].text, finalText);
});
