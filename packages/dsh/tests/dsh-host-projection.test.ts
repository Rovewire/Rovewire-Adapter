import { projectDsh } from '../src/dsh-exchange.js';
import { deepStrictEqual, equal, match, doesNotMatch, rejects } from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/dsh-host.js';
import { DshFrames } from '../src/dsh-image-frame.js';

const token = 'a'.repeat(64);
type FixtureEvent = { seq: number; time?: number; type: string; data: unknown };
type WireEvent = { seq: number; type: string; data: unknown };
type ReadResult = { status: 'ok'; body: { events: WireEvent[]; cursor: number; more: boolean; running: boolean } }
  | { status: 'error'; body: { code: string } };

function user(seq: number): FixtureEvent {
  return { seq, time: 123, type: 'user/message', data: {
    id: 'user-' + seq, role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'question ' + seq, extra: 'private-property' }],
    extra: 'private-property',
  } };
}

function assistant(seq: number): FixtureEvent {
  return { seq, type: 'assistant/message', data: {
    turn: 1, step: 1, stream: [{ text: 'private-stream' }], message: {
      id: 'assistant-' + seq, role: 'assistant', source: { kind: 'model', provider: 'private-provider', token: 'private-token' },
      content: [{ type: 'reasoning', text: 'private-reasoning' }, { type: 'text', text: 'answer' },
        { type: 'tool-call', id: 'call-1', name: 'shell', arguments: 'private-arguments' }],
    },
  } };
}

function hidden(seq: number, type = 'context.injected'): FixtureEvent {
  return { seq, type, data: { context: 'private-context' } };
}

function internalUser(seq: number, kind: string): FixtureEvent {
  return { seq, type: 'user/message', data: {
    id: 'internal-' + seq, role: 'user', source: { kind },
    content: [{ type: 'text', text: 'private-' + kind }],
  } };
}

async function startHost(events: FixtureEvent[], prompts: object[] = [], imageLimits?: object) {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-host-test-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const address = reserve.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const { port } = address;
  await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
  let cleanup: (() => void) | undefined;
  const ctx = {
    get: (name: string) => name === 'attachments' && imageLimits ? { imageLimits } : undefined,
    fiber: { effect: (start: () => () => void) => { cleanup = start(); } },
    workspaceRegistry: { list: () => [{ id: 'ws', path: 'workspace', sessionIds: ['test'] }], get: () => ({ id: 'ws', path: 'workspace', sessionIds: ['test'] }) },
    sessionQuery: { observeSession: async () => ({ header: {}, events, [Symbol.dispose]() {} }) },
    sessionController: {
      observeEvent: async function* () { yield { type: 'ready' }; },
      state: async () => ({ running: false }),
      prompt: async (payload: object) => { prompts.push(payload); return { accepted: true }; },
      wait: async () => ({ reason: 'input-required', state: { running: true, pendingInput: ['question'] } }),
    },
    logger: () => ({ warn() {} }),
  } as unknown as Context;
  try { await apply(ctx, { tokenFile, port }); }
  catch (error) { cleanup?.(); await rm(dir, { recursive: true, force: true }); throw error; }
  return {
    port,
    async read(after?: number, request?: object): Promise<ReadResult> {
      return send(port, frame(request ?? { op: 'read', session_id: 'test', after }));
    },
    async close() { cleanup?.(); await rm(dir, { recursive: true, force: true }); },
  };
}

function frame(command: object, key = token) {
  const header = Buffer.from(JSON.stringify({ token: key, peer: 'b'.repeat(64), revision: 2, command }));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return Buffer.concat([size, header]);
}

async function send(port: number, ...chunks: Buffer[]) {
  const socket = connect({ port, host: '127.0.0.1' });
  for (const chunk of chunks) {
    if (!socket.write(chunk)) await once(socket, 'drain');
  }
  socket.end();
  const reply: Buffer[] = [];
  for await (const chunk of socket) reply.push(chunk as Buffer);
  const bytes = Buffer.concat(reply);
  equal(bytes.readUInt32BE(), bytes.length - 4);
  return JSON.parse(bytes.subarray(4).toString());
}

function image(data: Buffer, id = 'image') {
  return { type: 'image', id, resource_id: 'resource-' + id, media_type: 'image/png',
    bytes: String(data.length), sha256: createHash('sha256').update(data).digest('hex'), name: id + '.png' };
}

function raw(content: object[]) {
  return { op: 'host_exchange', image_transport: 'raw_v1', exchange: {
    method: 'host_exchange', revision: 2, request_id: randomUUID(), op: 'message.submit',
    target: { workspace_id: 'ws', session_id: 'test', binding_id: 'bound' },
    body: { mode: 'queue', client_message_id: 'echo', content },
  } };
}

test('DSH opts in to raw image frames and respects the native aggregate and count ceilings', async t => {
  const prompts: object[] = [];
  const limits = { maxImageBytes: 7, maxMessageImageBytes: 5, maxImagesPerMessage: 2 };
  const host = await startHost([], prompts, limits);
  t.after(host.close);
  const base = { revision: 2, capability: 'host_session_v1_r2' };
  deepStrictEqual(await host.read(undefined, { op: 'hello' }), { status: 'ok', body: base });
  const hello = () => send(host.port, frame({ op: 'hello', image_transport: 'raw_v1' }));
  deepStrictEqual((await hello()).body, { ...base, image_transport: 'raw_v1', image_bytes: 5, image_count: 2 });
  limits.maxMessageImageBytes = 12;
  equal((await hello()).body.image_bytes, 7);
  const part = Buffer.from('abcd');
  const one = Buffer.of(1);
  for (const parts of [[part, part], [one, one, one]]) {
    const request = raw(parts.map((b, index) => image(b, String(index))));
    equal((await send(host.port, frame(request), ...parts)).body.code, 'payload_too_large');
  }
  equal(prompts.length, 0);
});

test('DSH reassembles ordered raw images at the byte boundary and admits a replay only once', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  const hello = await send(host.port, frame({ op: 'hello', image_transport: 'raw_v1' }));
  equal(hello.body.image_bytes, 8 * 1024 * 1024);
  equal(hello.body.image_count, 8);
  const first = Buffer.alloc(32769, 42);
  const second = Buffer.alloc(hello.body.image_bytes - first.length, 5);
  const request = raw([image(first, 'first'), { type: 'text', id: 't', text: 'between' }, image(second, 'second')]);
  const header = frame(request);
  const result = await send(host.port, header.subarray(0, 1), header.subarray(1, 9), header.subarray(9),
    first.subarray(0, 1), first.subarray(1), second);
  equal(result.body.result.state, 'queued');
  deepStrictEqual(await send(host.port, header, first, second), result);
  equal(prompts.length, 1);
  const { content } = prompts[0] as { content: { data: string; name: string }[] };
  equal(content[0]!.name, 'first.png');
  equal(content[0]!.data, first.toString('base64'));
  deepStrictEqual(content[1], { type: 'text', text: 'between' });
  equal(content[2]!.name, 'second.png');
  equal(content[2]!.data, second.toString('base64'));
  const over = raw([...request.exchange.body.content, image(Buffer.of(1), 'last')]);
  equal((await send(host.port, frame(over))).body.code, 'payload_too_large');
  equal(prompts.length, 1);
});

test('DSH holds the byte budget through admission and releases it after failure', async () => {
  const receiver = new DshFrames(Buffer.from(token), () => undefined);
  const data = Buffer.alloc(8 * 1024 * 1024);
  const header = frame(raw([image(data)]));
  const source = () => Readable.from([header.subarray(0, 3), header.subarray(3, 23), header.subarray(23), data]);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let ready!: () => void;
  const both = new Promise<void>(resolve => { ready = resolve; });
  let count = 0;
  const hold = async () => {
    if (++count === 2) ready();
    await held;
    throw new Error('submission failed');
  };
  const pending = Promise.allSettled([receiver.receive(source(), hold), receiver.receive(source(), hold)]);
  await both;
  try {
    await rejects(receiver.receive(source(), async () => ({})), { code: 'backpressure' });
  } finally { release(); }
  deepStrictEqual((await pending).map(r => r.status), ['rejected', 'rejected']);
  deepStrictEqual(await receiver.receive(source(), async () => ({ queued: true })), { queued: true });
});

test('DSH rejects malformed, unauthenticated and incomplete raw frames before admission', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  const bytes = Buffer.from('abc');
  const part = image(bytes);
  const request = raw([part]);
  const header = frame(request);
  equal((await send(host.port, frame(request, '0'.repeat(64)))).body.code, 'authentication');
  for (const extra of [{ bytes: '03' }, { bytes: 3 }, { bytes: '0' }, { media_type: 'text/plain' },
    { sha256: part.sha256.toUpperCase() }, { resource_id: '' }, { data: 'YWJj' }]) {
    equal((await send(host.port, frame(raw([{ ...part, ...extra }])), bytes)).body.code, 'invalid_request');
  }
  for (const payload of [Buffer.from('ab'), Buffer.from('abc!'), Buffer.from('abd')]) {
    equal((await send(host.port, header, payload)).body.code, 'invalid_request');
  }
  equal((await send(host.port, frame({ op: 'hello' }), bytes)).body.code, 'invalid_request');
  equal((await send(host.port, frame({ op: 'hello', padding: 'x'.repeat(66 * 1024) }))).body.code, 'payload_too_large');
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32BE(80 * 1024 + 1);
  equal((await send(host.port, oversized)).body.code, 'payload_too_large');
  equal(prompts.length, 0);
  equal((await send(host.port, header, bytes)).body.result.state, 'queued');
  equal(prompts.length, 1);
});

test('a raw image header has separate room for metadata without raising the control frame limit', async t => {
  const host = await startHost([]);
  t.after(host.close);
  const data = Buffer.of(1);
  const request = raw([{ type: 'text', id: 't', text: 'x'.repeat(65536) }, image(data)]);
  equal((await send(host.port, frame(request), data)).body.result.state, 'queued');
});

test('the authenticated DSH host sends only explicitly projected presentation fields', async t => {
  const events: FixtureEvent[] = [hidden(0), user(1), hidden(2, 'unknown/private'), assistant(3), {
    seq: 4, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'shell', arguments: 'private-command' },
  }, {
    seq: 5, type: 'tool/result', data: { turn: 1, step: 1, message: {
      id: 'result-1', toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'private-tool-output' }],
    } },
  }, hidden(6, 'approval/request'), internalUser(7, 'runtime-context'),
  internalUser(8, 'skill-catalog'), internalUser(9, 'time-context'), internalUser(10, 'future-source'),
  { seq: 11, type: 'user/message', data: { ...user(11).data as object, source: undefined } }];
  const original = structuredClone(events);
  const host = await startHost(events);
  t.after(host.close);
  const result = await host.read();
  equal(result.status, 'ok');
  if (result.status !== 'ok') return;
  const { events: projected, cursor, more } = result.body;
  deepStrictEqual(projected.map(x => [x.seq, x.type]), [[0, 'user/message'], [1, 'assistant/message'], [2, 'tool/call'], [3, 'tool/result']]);
  equal(cursor, 3);
  equal(more, false);
  const wire = JSON.stringify(result);
  match(wire, /question 1/);
  match(wire, /answer/);
  doesNotMatch(wire, /private-|context.injected|unknown\/private/);
  deepStrictEqual(events, original);
  deepStrictEqual(await host.read(3), { status: 'ok', body: { events: [], cursor: 3, more: false, running: false } });
});

test('the projected DSH cursor stays contiguous across multiple pages and an all-private log', async t => {
  const events = [hidden(0), hidden(1)];
  const host = await startHost(events);
  t.after(host.close);
  deepStrictEqual(await host.read(), { status: 'ok', body: { events: [], cursor: -1, more: false, running: false } });
  for (let i = 0; i < 129; i++) events.push(user(i * 2 + 2), hidden(i * 2 + 3));
  const one = await host.read();
  if (one.status !== 'ok') throw new Error(one.body.code);
  deepStrictEqual(one.body.events.map(x => x.seq), Array.from({ length: 128 }, (_, i) => i));
  equal(one.body.cursor, 127);
  equal(one.body.more, true);
  const two = await host.read(127);
  if (two.status !== 'ok') throw new Error(two.body.code);
  deepStrictEqual(two.body.events.map(x => x.seq), [128]);
  equal(two.body.cursor, 128);
  equal(two.body.more, false);
  deepStrictEqual(await host.read(128), { status: 'ok', body: { events: [], cursor: 128, more: false, running: false } });
  events.push(internalUser(260, 'time-context'), hidden(261, 'approval/request'), user(262), assistant(263));
  const live = await host.read(128);
  if (live.status !== 'ok') throw new Error(live.body.code);
  deepStrictEqual(live.body.events.map(x => [x.seq, x.type]), [[129, 'user/message'], [130, 'assistant/message']]);
  equal(live.body.cursor, 130);
  equal(live.body.more, false);
  doesNotMatch(JSON.stringify(live), /private-time-context|approval\/request/);
});

test('R2 authenticated history isolates private sources and preserves pure media', async t => {
  const image = { ...user(4).data as object, content: [{ type: 'image', data: 'private-bytes' }] };
  const host = await startHost([user(0), hidden(1), internalUser(2, 'runtime-context'), assistant(3),
    { type: 'user/message', seq: 4, data: image }]);
  t.after(host.close);
  const pull = async (after: string) => (await host.read(undefined, { op: 'host_exchange', exchange: {
    method: 'host_exchange', revision: 2, request_id: '8cc5afc1-2244-4fe8-b33f-200eb4071da1',
    op: 'sync.pull', target: { workspace_id: 'ws', session_id: 'test', binding_id: 'bound' }, body: { after, limit: 2 }
  } })) as unknown as { body: { result: { records: WireEvent[]; next: string; has_more: boolean } } };
  const first = (await pull('0')).body.result;
  equal(first.records.length, 2);
  equal(first.has_more, true);
  const second = (await pull(first.next)).body.result;
  equal(second.has_more, false);
  const wire = JSON.stringify([...first.records, ...second.records]);
  match(wire, /resource.changed/);
  doesNotMatch(wire, /gap.recorded/);
  match(wire, /"type":"reasoning","text":"private-reasoning"/);
  doesNotMatch(wire, /private-(?:stream|token|provider|arguments|context|property|bytes)|runtime-context/);
  equal((await pull(second.next)).body.result.records.length, 0);
});

test('R2 DSH keeps interleaved media, deduplicates prompts and returns passive wait reasons', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  const call = (op: string, body: object) => host.read(undefined, { op: 'host_exchange', exchange: {
    method: 'host_exchange', revision: 2, request_id: 'c10d87c0-dd80-4336-a691-4049c23e419e',
    op, target: { workspace_id: 'ws', session_id: 'test', binding_id: 'bound' }, body,
  } });
  const content = [{ type: 'text', text: 'before' },
    { type: 'image', media_type: 'image/png', data: 'eA==' }, { type: 'text', text: 'after' }];
  for (let n = 0; n < 2; n++) {
    const result = await call('message.submit', { client_message_id: 'echo', mode: 'queue', content, client_time_zone: 'UTC' });
    equal(result.status, 'ok');
    match(JSON.stringify(result), /queued/);
  }
  equal(prompts.length, 1);
  deepStrictEqual((prompts[0] as { content: object[] }).content, [
    content[0], { type: 'image', mediaType: 'image/png', data: 'eA==' }, content[2],
  ]);
  match(JSON.stringify(await call('state.wait', { timeout_ms: 15 })), /input_required/);
});

test('R2 DSH links nested tools and exposes only historical approval state', () => {
  const event = (seq: number, type: string, data: object) => projectDsh('binding', { seq, type, data });
  const call = { rootCallId: 'root', parentCallId: 'parent', subCallId: 'child', name: 'echo' };
  const start = event(1, 'tool/ptc-dispatch-start', { ...call, arguments: 'private' });
  const result = event(2, 'tool/ptc-dispatch', { ...call, isError: true, content: 'private' });
  equal(start[0]!.entity_id, (result[0]!.payload as Record<string, unknown>).call_id);
  const asked = event(3, 'approval/asked', { id: 'private-id', reason: 'private', callId: 'child' });
  const decided = event(4, 'approval/decided', { id: 'private-id', outcome: 'private' });
  equal(asked[0]!.entity_id, decided[0]!.entity_id);
  const raw = JSON.stringify([start, result, asked, decided,
    event(5, 'compaction/summary', { compactionId: 'private', summary: 'private', rawOutput: 'private',
      shadowedTokenCount: 12, usage: { inputTokens: 0 } }),
    event(6, 'request/context', { contextWindow: 4096, systemPromptUpdate: 'private' }),
    event(7, 'job/settled', { jobId: 'private', status: 'done', detail: 'private' }),
    event(8, 'llm/retry', { retryId: 'private', retry: 1, delayMs: 0, failure: 'private' })]);
  doesNotMatch(raw, /private/);
  match(raw, /"actionable":false/);
  match(raw, /"delay_ms":"0"/);
  match(raw, /"input":"0"/);
  match(raw, /"context_window":"4096"/);
  match(raw, /"shadowed_tokens":"12"/);
});

test('DSH plain text rejects legacy submit, deduplicates replay and separates steering', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  for (const [order, request_id] of ['aa112233-4455-4677-8899-aabbccddeeff', 'bb112233-4455-4677-8899-aabbccddeeff'].entries()) {
    const legacy = () => host.read(undefined, {
      op: 'submit', request_id: request_id.replaceAll('-', ''), session_id: 'test', prompt: 'same'
    });
    const exchange = (mode = 'queue') => host.read(undefined, { op: 'host_exchange', exchange: {
      method: 'host_exchange', revision: 2, request_id, op: 'message.submit',
      target: { workspace_id: 'ws', session_id: 'test', binding_id: 'bound' },
      body: { mode, client_message_id: 'echo', content: [{ id: 't', type: 'text', text: 'same' }] }
    } });
    equal((await legacy()).status, 'error');
    equal((await exchange()).status, 'ok');
    equal((await exchange()).status, 'ok');
    match(JSON.stringify(await exchange('steer')), /conflict/);
    equal(prompts.length, order + 1);
  }
});

test('R3 DSH tool details are bounded, explicit and omit host metadata', () => {
  const call = { type: 'tool/call', seq: 1, data: { callId: '1', name: 'any', arguments: { command: 'example' } } };
  const output = { type: 'tool/result', seq: 2, data: { message: { toolCallId: '1', content: [{ type: 'text', text: 'visible' }] },
    error: { name: 'bad', code: 'E', reason: 'why', stack: 'private' }, meta: { private: true } } };
  doesNotMatch(JSON.stringify([call, output].map(e => projectDsh('scope', e))), /example|visible|why/);
  const wire = JSON.stringify([call, output].map(e => projectDsh('scope', e, true)));
  match(wire, /example.*visible.*why/);
  doesNotMatch(wire, /private/);
  for (const command of ['x'.repeat(33000), 'Authorization: Bearer test']) {
    call.data.arguments.command = command;
    match(JSON.stringify(projectDsh('scope', call, true)), /restricted/);
  }
});
