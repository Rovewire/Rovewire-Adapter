import { valid, validReply } from '@rovewire-labs/common/manifest';
import { responses } from '@rovewire-labs/common/contract-data';
import { randomUUID } from 'node:crypto';
import {capabilities} from '../src/dsh-host.js';
import { projectDsh } from '../src/dsh-exchange.js';
import { deepStrictEqual, equal, match, doesNotMatch, rejects, throws } from 'node:assert/strict';
import { realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/dsh-host.js';
import { DshFrames, promptContent } from '../src/dsh-image-frame.js';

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

async function startHost(events: FixtureEvent[], prompts: object[] = [], imageLimits?: object, scoped=false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rovewire-host-test-')));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  let port=0;
  const grants=[{workspace_id:'w',path:dir,read:['b'.repeat(64)],write:[] as string[],create:[] as string[]}];
  let cleanup: (() => void) | undefined;
  const ctx = {
    get: (name: string) => name === 'attachments' && imageLimits ? { imageLimits } : undefined,
    fiber: { effect: (start: () => () => void) => { cleanup = start(); } },
    workspaceRegistry: { list: () => [new class {
      get id(){return 'ws'} get path(){return dir} get sessionIds(){return ['test']}
    }()], get: () => ({ id: 'ws', path: 'workspace', sessionIds: ['test'] }) },
    sessionQuery: { observeSession: async (_id: string, options?: {projectionMode:string;signal:AbortSignal}) => {
      equal(options?.projectionMode,'none');
      equal(options?.signal instanceof AbortSignal,true);
      return {header:{}, events, [Symbol.dispose]() {}};
    } },
    sessionController: {
      list: async()=>({items:[{sessionId:'test',updatedAt:0}]}),
      observeEvent: async function* () { yield { type: 'ready' }; },
      state: async () => ({ running: false }),
      prompt: async (payload: object) => { prompts.push(payload); return { accepted: true }; },
      wait: async () => ({ reason: 'input-required', state: { running: false, pendingInput: ['question'] } }),
    },
    logger: () => ({ warn() {} }),
  } as unknown as Context;
  try { await apply(ctx, { tokenFile, port,ready(p){port=p},...(scoped?{grants,hostRef:'dsh:test'}:{}) }); }
  catch (error) { cleanup?.(); await rm(dir, { recursive: true, force: true }); throw error; }
  return {
    grants,ctx,
    async read(after?: number, request?: object,peer="b".repeat(64)): Promise<ReadResult> {
      const frame = Buffer.from(JSON.stringify({ token, peer,
        revision: 3, command: request ?? { op: 'read', session_id: 'test', after } }));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(frame.length);
      const socket = connect({ port, host: '127.0.0.1' });
      socket.end(Buffer.concat([length, frame]));
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(chunk as Buffer);
      const reply = Buffer.concat(chunks);
      equal(reply.readUInt32BE(), reply.length - 4);
      return JSON.parse(reply.subarray(4).toString()) as ReadResult;
    },
    async close() { cleanup?.(); await rm(dir, { recursive: true, force: true }); },
  };
}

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

test('R3 history import keeps page cuts and never asks the native host for projections', async t => {
  const host = await startHost(Array.from({length: 513}, (_, i) => user(i)));
  t.after(host.close);
  let checkpoint = '0';
  const counts = [];
  const keys = new Set<string>();
  for (const more of [true, true, false, false]) {
    const reply = await host.read(undefined, {op:'host_exchange', exchange:{
      method:'host_exchange',revision:3,request_id:'8cc5afc1-2244-4fe8-b33f-200eb4071da1',
      op:'history.page',target:{session_id:'test',binding_id:'bound'},
      route:{workspace_id:'ws',session:'test',mode:'read',import:true,checkpoint},body:{limit:50}
    }}) as unknown as {body:{result:{records:{key:string}[];checkpoint:string;has_more:boolean}}};
    const page = reply.body.result;
    equal(page.has_more,more);
    counts.push(page.records.length);
    for (const r of page.records) keys.add(r.key);
    checkpoint=page.checkpoint;
  }
  equal(counts.join(','),'256,256,1,0');
  equal(keys.size,513);
  const direct = await host.read(undefined,{op:'host_exchange',exchange:{
    method:'host_exchange',revision:3,request_id:'8cc5afc1-2244-4fe8-b33f-200eb4071da2',
    op:'history.page',target:{session_id:'test',binding_id:'bound'},
    route:{workspace_id:'ws',session:'test',mode:'read',view_id:'v',import:true,native_window:4},body:{limit:1}
  }}) as unknown as {body:{result:{records:{key:string}[];checkpoint:{first:string;head:string}}}};
  equal(direct.body.result.checkpoint.first,direct.body.result.checkpoint.head);
  equal(direct.body.result.records[0]?.key,[...keys].at(-1));
});

test('R3 authenticated history isolates private sources and preserves pure media', async t => {
  const image = { ...user(4).data as object, content: [{ type: 'image', data: 'private-bytes' }] };
  const host = await startHost([user(0), hidden(1), internalUser(2, 'runtime-context'), assistant(3),
    { type: 'user/message', seq: 4, data: image }]);
  t.after(host.close);
  const pull = async (after: string) => (await host.read(undefined, { op: 'host_exchange', exchange: {
    method: 'host_exchange', revision: 3, request_id: '8cc5afc1-2244-4fe8-b33f-200eb4071da1',
    op: 'sync.pull', target:{session_id:'test',binding_id:'bound'}, route:{workspace_id:'ws',session:'test',mode:'continue',import:true,checkpoint:after},body:{view_id:'view',after:'0',limit:2}
  } })) as unknown as { body: { result: { records: WireEvent[]; checkpoint: string; has_more: boolean } } };
  const first = (await pull('0')).body.result;
  equal(first.records.length,4);
  equal(first.has_more,false);
  const second = (await pull(first.checkpoint)).body.result;
  equal(second.has_more, false);
  const wire = JSON.stringify([...first.records, ...second.records]);
  match(wire,/gap.recorded/);
  match(wire, /"kind":"reasoning".*"text":"private-reasoning"/);
  doesNotMatch(wire, /private-(?:stream|token|provider|arguments|context|property|bytes)|runtime-context/);
  equal((await pull(second.checkpoint)).body.result.records.length, 0);
});

test('R3 DSH keeps interleaved media, deduplicates prompts and returns passive wait reasons', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  const call = (op: string, body: object) => host.read(undefined, { op: 'host_exchange', exchange: {
    method: 'host_exchange', revision: 3, request_id: 'c10d87c0-dd80-4336-a691-4049c23e419e',
    op, target:{session_id:'test',binding_id:'bound'}, route:{workspace_id:'ws',session:'test',mode:'continue'},body,...(op==='message.submit'?{if_match:{profile_epoch:capabilities().profile_epoch,head:'0'},
      resources:{i:{media_type:'image/png',data:'eA=='}}}:{}),
  } });
  const content = [{ type: 'text', text: 'before' },
    { type: 'image', media_type: 'image/png', data: 'eA==' }, { type: 'text', text: 'after' }];
  for (let n = 0; n < 2; n++) {
    const result = await call('message.submit', { client_message_id:'echo',mode:'start',content:[{...content[0],id:'a'},{id:'i',type:'image',resource_id:'image'},{...content[2],id:'b'}], client_time_zone: 'UTC' });
    equal(result.status, 'ok');
    match(JSON.stringify(result), /queued/);
  }
  equal(prompts.length, 1);
  deepStrictEqual((prompts[0] as { content: object[] }).content, [
    content[0], { type: 'image', mediaType: 'image/png', data: 'eA==' }, content[2],
  ]);
  const waiting = JSON.stringify(await call('state.wait', {after:'0',timeout_ms:15}));
  match(waiting, /question/);
  match(waiting, /"occupancy":"managed_active"/);
  match(waiting, /"can_submit":false/);
  match(waiting, /"can_release":false/);
});

const imagePart = (id: string) => ({ type: 'image', id, resource_id: 'resource-' + id });
const png = (data: string) => ({ media_type: 'image/png', data });
const submit = (content: object[], resources: object) => ({ op: 'host_exchange', exchange: {
  method: 'host_exchange', revision: 3, request_id: '3df2261f-2b85-4739-b0fe-9a082db4f91d',
  op: 'message.submit', target: { session_id: 'test', binding_id: 'bound' },
  route: { workspace_id: 'ws', session: 'test', mode: 'continue' },
  if_match: { profile_epoch: capabilities().profile_epoch, head: '0' },
  body: { client_message_id: 'media', mode: 'start', content }, resources,
} });

test('R3 rejects mismatched resources and invalid base64 before recording an admission', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  const part = imagePart('i');
  const valid = png('eA==');
  const cases = [
    submit([part], {}),
    submit([part], { [part.resource_id]: valid }),
    submit([part], { i: valid, extra: valid }),
    submit([part], { i: { ...valid, type: 'text', text: 'private override' } }),
    submit([part], { i: { ...valid, resource_id: part.resource_id } }),
    submit([part, part], { i: valid }),
    submit([{ type: 'text', id: 'i', text: 'hello' }, part], { i: valid }),
    submit([part, { ...part, id: 'j' }], { i: valid, j: png('YQ==') }),
    ...['', 'eA', 'eA= ', 'eA===', 'eB==', 'eA==eA==', 'eA__', 'eA-+AAAA'].map(data => submit([part], { i: png(data) })),
  ];
  for (const command of cases) {
    const result = await host.read(undefined, command);
    equal(result.status, 'ok');
    match(JSON.stringify(result), /"code":"invalid_request".*"effect":"none"/);
    doesNotMatch(JSON.stringify(result), /private override|eA==/);
  }
  equal(prompts.length, 0);
  const data = Buffer.alloc(96 * 1024, 42).toString('base64');
  const request = submit([part], { i: png(data) });
  for (let i = 0; i < 2; i++) match(JSON.stringify(await host.read(undefined, request)), /queued/);
  equal(prompts.length, 1);
  deepStrictEqual((prompts[0] as { content: object[] }).content, [{ type: 'image', mediaType: 'image/png', data }]);
});

test('R3 applies the native DSH image policy before prompt dispatch', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts, {
    mediaTypes: ['image/png'], maxImagesPerMessage: 2, maxImageBytes: 3, maxMessageImageBytes: 4,
  });
  t.after(host.close);
  const parts = ['i', 'j', 'k'].map(imagePart);
  const one = png('eA==');
  const three = png('YWJj');
  for (const media_type of ['image/webp', 'application/octet-stream']) {
    const reply = await host.read(undefined, submit(parts.slice(0, 1), { i: { ...one, media_type } }));
    match(JSON.stringify(reply), /unsupported_capability/);
  }
  for (const command of [submit(parts.slice(0, 1), { i: png('YWJjZA==') }),
    submit(parts.slice(0, 2), { i: three, j: three }), submit(parts, { i: one, j: one, k: one })]) {
    match(JSON.stringify(await host.read(undefined, command)), /payload_too_large/);
  }
  equal(prompts.length, 0);
  match(JSON.stringify(await host.read(undefined, submit(parts.slice(0, 2), { i: one, j: three }))), /queued/);
  equal(prompts.length, 1);
});

test('R3 enforces exact decoded image count, single and aggregate ceilings', () => {
  const parts = Array.from({ length: 9 }, (_, i) => imagePart(String(i)));
  const small = png('eA==');
  const data = Buffer.alloc(8 * 1024 * 1024).toString('base64');
  const max = png(data);
  const tooLarge = /payload_too_large/;
  equal(promptContent(parts.slice(0, 2), { 0: max, 1: max }).length, 2);
  throws(() => promptContent(parts.slice(0, 1), { 0: png(data.slice(0, -1) + 'A') }), tooLarge);
  throws(() => promptContent(parts.slice(0, 3), { 0: max, 1: max, 2: small }), tooLarge);
  const images = (count: number) => Object.fromEntries(parts.slice(0, count).map(p => [p.id, small]));
  equal(promptContent(parts.slice(0, 8), images(8)).length, 8);
  throws(() => promptContent(parts, images(9)), tooLarge);
});

function prefix(size: number) {
  const value = Buffer.alloc(4);
  value.writeUInt32BE(size);
  return value;
}

test('fragmented R3 frames authenticate, require exact EOF and bound concurrent reservations', async () => {
  const frames = new DshFrames(Buffer.from(token));
  const json = Buffer.from(JSON.stringify({ token, peer: 'b'.repeat(64), revision: 3, command: { op: 'hello' } }));
  const header = prefix(json.length);
  const receive = (...chunks: Buffer[]) => frames.receive(Readable.from(chunks), async (_, command) => command);
  deepStrictEqual(await receive(header.subarray(0, 1), header.subarray(1), json.subarray(0, 7), json.subarray(7)), { op: 'hello' });
  await rejects(receive(header, json.subarray(1)), { code: 'invalid_request' });
  await rejects(receive(header, json, Buffer.of(0)), { code: 'invalid_request' });
  const broken = Buffer.from(json);
  broken[broken.indexOf('hello')] = 0xff;
  await rejects(receive(header, broken), { code: 'invalid_request' });
  await rejects(receive(header, Buffer.from(json.toString().replace(token, 'c'.repeat(64)))), { code: 'authentication' });
  const MiB = 1024 * 1024;
  await rejects(receive(prefix(24 * MiB + 1)), { code: 'payload_too_large' });
  const padded = Buffer.alloc(9 * MiB, 32);
  json.copy(padded);
  await frames.receive(Readable.from([prefix(padded.length), padded]), async () => {
    await rejects(receive(prefix(24 * MiB)), { code: 'backpressure' });
    return receive(header, json);
  });
  await rejects(receive(prefix(24 * MiB)), { code: 'invalid_request' });
});

test('R3 DSH links nested tools and exposes only historical approval state', () => {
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
    const exchange = (mode = 'start') => host.read(undefined, { op: 'host_exchange', exchange: {
      method: 'host_exchange', revision: 3, request_id, op: 'message.submit',
      target:{session_id:'test',binding_id:'bound'}, route:{workspace_id:'ws',session:'test',mode:'continue'},
      if_match:{profile_epoch:capabilities().profile_epoch,head:'0',turn_id:'t',attempt_id:'a'},body: { mode, client_message_id: 'echo', content: [{ id: 't', type: 'text', text: 'same' }] }
    } });
    equal((await legacy()).status, 'error');
    equal((await exchange()).status, 'ok');
    equal((await exchange()).status, 'ok');
    match(JSON.stringify(await exchange('steer')), /stale_revision/);
    equal(prompts.length, order + 1);
  }
});

test('DSH run_code keeps each dispatched tool on the R4 wire, including a result-only page', async t => {
  const a = { rootCallId:'raw-root', parentCallId:'raw-root', subCallId:'raw-A', name:'read', arguments:{path:'a.md'} };
  const b = { ...a, subCallId:'raw-B', arguments:{path:'b.md'} };
  const events = [
    {type:'tool/call', data:{callId:'raw-root',name:'run_code',arguments:{description:'Inspect files'}}},
    {type:'tool/ptc-dispatch-start',data:a},
    {type:'tool/ptc-dispatch-start',data:b},
    {type:'tool/ptc-dispatch',data:{...b,isError:true,error:{code:'ENOENT',stack:'private'},content:[{type:'text',text:'missing'}]}},
    {type:'tool/ptc-dispatch',data:{...a,isError:false,content:[{type:'text',text:'body A'}],meta:{raw:'private'}}},
    {type:'tool/result',data:{message:{id:'r',toolCallId:'raw-root',isError:false,content:[{type:'text',text:'recovered'}]}}},
  ].map((v,seq)=>({...v,seq}));
  const host = await startHost(events, [], undefined, true);
  t.after(host.close);
  host.grants[0]!.write.push('b'.repeat(64));
  const history = async (mode:string, limit:number) => {
    const response = await host.read(undefined, {op:'host_exchange',exchange:{
      method:'host_exchange',revision:3,request_id:randomUUID(),op:'history.page',
      target:{session_id:'test',binding_id:'bound'},
      route:{workspace_id:'w',session:'test',mode,view_id:'v',import:true,native_window:4},body:{limit}
    }});
    equal(response.status,'ok');
    type Tool = {call_id:string;parent_call_id?:string;root_call_id?:string;name:string;status:string;arguments?:string;output?:string};
    const {records} = (response.body as unknown as {result:{records:{payload:{tool:Tool}}[]}}).result;
    for (const r of records) equal(valid(responses.$defs.Block, r.payload, responses), true);
    return records.map(r => r.payload.tool);
  };
  const tools = await history('continue', 10);
  deepStrictEqual(tools.map(t=>t.status),['running','running','running','failed','completed','completed']);
  equal(tools[1]!.parent_call_id,tools[0]!.call_id);
  equal(tools[3]!.root_call_id,tools[0]!.call_id);
  equal(tools[1]!.call_id,tools[4]!.call_id);
  equal(tools[2]!.call_id,tools[3]!.call_id);
  equal(new Set(tools.map(t=>t.call_id)).size,3);
  equal(tools[1]!.arguments,'{"path":"a.md"}');
  equal(tools[1]!.output,undefined);
  equal(tools[3]!.output,'missing\nENOENT');
  equal(tools[4]!.output,'body A');
  equal(tools[4]!.name,'read');
  doesNotMatch(JSON.stringify(tools),/raw-|private/);
  deepStrictEqual(await history('continue', 2), tools.slice(-2));
  const read = await history('read',10);
  equal(read[2]!.parent_call_id,read[0]!.call_id);
  equal(read[3]!.status,'failed');
  doesNotMatch(JSON.stringify(read),/raw-|private|a\.md|b\.md|missing|body A|ENOENT|recovered/);
  for (const field of ['api_key=redact', 'x'.repeat(33000)]) {
    const entry = projectDsh('scope',{seq:1,type:'tool/ptc-dispatch',data:{
      ...a,arguments:{path:field},isError:false,content:[{type:'text',text:field}],
    }},true);
    doesNotMatch(JSON.stringify(entry),/redact|xxxx/);
  }
});

test('DSH distinguishes cancelled programs and subcalls from failed tools by native code', () => {
  for (const code of ['ABORTED','ABORTED_BEFORE_DISPATCH','APPROVAL_CANCELLED','EIO']) {
    const error = {code, reason:'aborted'};
    const status = code === 'EIO' ? 'failed' : 'cancelled';
    const root = {message:{toolCallId:'root',isError:true},error};
    const child = {subCallId:'a',name:'read',rootCallId:'root',parentCallId:'root',isError:true,error};
    for (const [type,data] of [['tool/result',root],['tool/ptc-dispatch',child]] as const) {
      const projected = projectDsh('scope',{seq:1,type,data})[0]!;
      equal((projected.payload as {status:string}).status,status);
      doesNotMatch(JSON.stringify(projected),/aborted/);
    }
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

test('R3 read route cannot dispatch a prompt to the shared DSH controller', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  const request = submit([{ type: 'text', id: 'p', text: 'blocked' }], {});
  request.exchange.route.mode = 'read';
  const reply = await host.read(undefined, request);
  match(JSON.stringify(reply), /grant_denied/);
  equal(prompts.length, 0);
});

test('dynamic port and getter-backed DSH catalog filter both sessions and roots per peer',async t=>{
  const host=await startHost([],[],undefined,true);
  t.after(host.close);
  const command={op:'host_exchange',exchange:{method:'host_exchange',op:'catalog.list',revision:3,
    request_id:'16727ac3-1e59-4e99-844b-000000000001',target:{host_ref:'dsh:test'},body:{}}};
  const list=async(peer:string)=>{
    const r=await host.read(undefined,command,peer.repeat(64)) as unknown as {body:{result:{sessions:unknown[];workspaces:unknown[]}}};
    return [r.body.result.workspaces.length,r.body.result.sessions.length];
  };
  deepStrictEqual(await list('b'),[1,1]);
  deepStrictEqual(await list('c'),[0,0]);
  host.grants.length=0;
  deepStrictEqual(await list('b'),[0,0]);
});

test('DSH preserves the catalog title and current read scope when binding an archived session', async t => {
  const host = await startHost([user(0)], [], undefined, true);
  t.after(host.close);
  let title = '回放 · 长会话';
  Object.assign(host.ctx, {sessionController:{
    list:async () => ({items:[{sessionId:'test',updatedAt:0,projections:{values:{title}}}]}),
  }});
  const target = {host_ref:'dsh:test'};
  const exchange = (op:string, fields:object) => host.read(undefined, {
    op:'host_exchange', exchange:{method:'host_exchange',op,revision:3,request_id:randomUUID(),...fields},
  });
  type Entry = {native_handle:string;title:string;read_only:boolean};
  const first = async () => {
    const res = await exchange('catalog.list',{target,body:{}}) as unknown as {body:{result:{sessions:Entry[]}}};
    return res.body.result.sessions[0]!;
  };
  const row = await first();
  equal(row.title,title);
  equal(row.read_only,true);
  const bind = (mode:string) => exchange('session.bind',{
    target:{...target,workspace_id:'w'},body:{native_handle:row.native_handle,mode},
    if_match:{profile_epoch:capabilities({hostRef:target.host_ref,port:0,tokenFile:''}).profile_epoch},
  });
  match(JSON.stringify(await bind('continue')),/grant_denied/);
  title='更新过的标题';
  const bound = await bind('read') as unknown as {body:{result:{session:Entry}}};
  equal(bound.body.result.session.title,title);
  equal(bound.body.result.session.read_only,true);
  host.grants[0]!.write.push('b'.repeat(64));
  equal((await first()).read_only,false);
  const resumed = await bind('continue') as unknown as {body:{result:{session:Entry}}};
  equal(resumed.body.result.session.title,title);
  equal(resumed.body.result.session.read_only,false);
});

test('unknown granted folder is listed virtually and registered once on first authorized create',async t=>{
  const h=await startHost([],[],undefined,true);
  t.after(h.close);
  const registry:{id:string,path:string,sessionIds:string[]}[]=[];
  let creates=0;
  Object.assign(h.ctx,{workspaceRegistry:{
    list:()=>registry,get:(id:string)=>registry.find(w=>w.id===id),
    async create(path:string){creates++;registry.push({id:'native',path,sessionIds:[]});return registry[0]}
  }});
  Object.assign((h.ctx as any).sessionController,{create:async(input:any)=>input});
  const call=(op:string,peer='b')=>h.read(undefined,{op:'host_exchange',exchange:{
    method:'host_exchange',revision:3,op,request_id:'16727ac3-1e59-4e99-844b-000000000001',
    target:{host_ref:'dsh:test',...(op==='session.create'?{workspace_id:'w'}:{})},body:op==='session.create'?{profile:{}}:{},
    ...(op==='session.create'?{if_match:{profile_epoch:capabilities({hostRef:'dsh:test',port:0,tokenFile:''}).profile_epoch}}:{})
  }},peer.repeat(64));
  match(JSON.stringify(await call('catalog.list')),/workspace_id/);
  await call('session.create');
  equal(creates,0);
  h.grants[0]!.write.push('b'.repeat(64));
  h.grants[0]!.create.push('b'.repeat(64));
  await call('session.create','c');
  equal(creates,0);
  match(JSON.stringify(await call('session.create')),/binding_id/);
  await call('session.create');
  equal(creates,1);
});

test('DSH 0.4 resolves a live workspace environment without extending the directory grant', async t => {
  const events: FixtureEvent[] = [];
  const host = await startHost(events, [], undefined, true);
  t.after(host.close);
  const grant = host.grants[0]!;
  grant.write.push('b'.repeat(64));
  grant.create.push('b'.repeat(64));
  const path = grant.path;
  const workspace = { id: 'native', defaultEnvironmentId: 'env', sessionIds: ['test'] };
  let resources = [{ kind: 'dir', path }];
  let registered = false;
  let sessionCreates = 0;
  let cwd = path;
  Object.assign(host.ctx, {
    workspaceRegistry: {
      environments: { get: (id: string) => id === 'env' ? { id, resources } : undefined },
      list: () => registered ? [workspace] : [],
      get: (id: string) => registered && id === 'native' ? workspace : undefined,
      async create(directory: string) {
        equal(directory, path);
        registered = true;
        return workspace;
      },
    },
    sessionQuery: { observeSession: async () => ({ header: { cwd }, events, [Symbol.dispose]() {} }) },
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'test', cwd, updatedAt: 0 }] }),
      create: async (input: { workspaceId: string; sessionId: string }) => {
        equal(input.workspaceId, workspace.id);
        sessionCreates++;
        return input;
      },
    },
  });
  const target = { host_ref: 'dsh:test' };
  const exchange = async (op: string, fields: object) => JSON.stringify(await host.read(undefined, {
    op: 'host_exchange', exchange: { method: 'host_exchange', revision: 3, op, request_id: randomUUID(), ...fields }
  }));
  const create = () => exchange('session.create', {
    target: { ...target, workspace_id: 'w' }, body: { profile: {} },
    if_match: { profile_epoch: capabilities({ hostRef: target.host_ref, port: 0, tokenFile: '' }).profile_epoch }
  });
  const catalog = () => exchange('catalog.list', { target, body: {} });
  const history = () => exchange('history.page', {
    target: { session_id: 'test', binding_id: 'bound' }, body: {},
    route: { session: 'test', workspace_id: 'w', import: true }
  });

  match(await create(), /binding_id/);
  match(await catalog(), /native_handle/);
  match(await history(), /"result"/);
  // The native registry may reuse a workspace by its first directory.
  resources.push({ kind: 'dir', path: join(path, 'other') });
  match(await create(), /grant_denied/);
  equal(sessionCreates, 1);
  doesNotMatch(await catalog(), /native_handle/);
  match(await history(), /grant_denied/);
  resources = [{ kind: 'dir', path }];
  cwd = join(path, 'other');
  doesNotMatch(await catalog(), /native_handle/);
  match(await history(), /grant_denied/);
  cwd = path;
  events.push({ seq: 0, type: 'environment/change', data: { id: 'other' } });
  match(await history(), /grant_denied/);
  events.push({ seq: 1, type: 'environment/change', data: { id: 'env' } });
  match(await history(), /"result"/);
  workspace.defaultEnvironmentId = 'removed';
  match(await history(), /grant_denied/);
  host.grants.length = 0;
  match(await create(), /grant_denied/);
  equal(sessionCreates, 1);
});

test('catalog results cannot survive a revoked grant or an expanded environment', async t => {
  const host = await startHost([], [], undefined, true);
  t.after(host.close);
  const path = host.grants[0]!.path;
  const workspace = { id: 'native', defaultEnvironmentId: 'env', sessionIds: ['test'] };
  const resources = [{ kind: 'dir', path }];
  let change = () => { resources.push({ kind: 'dir', path: join(path, 'other') }); };
  Object.assign(host.ctx, {
    workspaceRegistry: {
      environments: { get: () => ({ id: 'env', resources }) },
      list: () => [workspace],
      get: () => workspace,
    },
    sessionController: {
      async list() {
        change();
        return { items: [{ sessionId: 'test', cwd: path, updatedAt: 0 }] };
      },
    },
  });
  const catalog = async () => JSON.stringify(await host.read(undefined, {
    op: 'host_exchange', exchange: {
      method: 'host_exchange', revision: 3, op: 'catalog.list', request_id: randomUUID(),
      target: { host_ref: 'dsh:test' }, body: {}
    }
  }));
  match(await catalog(), /grant_denied/);
  resources.pop();
  change = () => { host.grants.length = 0; };
  match(await catalog(), /grant_denied/);
});

test('DSH permission replies use the committed sandbox and R3 approval policy across consecutive selections', async t => {
  const host = await startHost([]);
  t.after(host.close);
  let preset = 'workspace-write';
  let observers = 0;
  const services = new Map<string, unknown>([
    ['agents', new Map([['test', {session:{id:'test'}}]])],
    ['permissionPresets', {
      current: () => preset,
      catalog: () => ({options:['workspace-write','danger-full-access','read-only'].map(value => ({value,name:value}))}),
      set: (_session:unknown, value:string) => { preset = value; },
    }],
  ]);
  Object.assign(host.ctx, {
    get: (name:string) => services.get(name),
    sessionQuery: {observeSession:async () => {
      observers++;
      return {header:{}, events:[
        {seq:1,type:'sandbox/mode',data:{mode:preset}},
        {seq:2,type:'approval/policy',data:{policy:preset==='danger-full-access'?'never':'ask'}},
      ], [Symbol.dispose]() { observers--; }};
    }},
  });
  type Policy = {revision:string; preset_id:string; sandbox:string; approval_policy:string};
  type Result = {current:Policy; permissions:Policy; revision:string};
  const call = async (op:string, body:object={}, revision?:string) => {
    const reply = await host.read(undefined, {op:'host_exchange',exchange:{
      method:'host_exchange', revision:3, request_id:randomUUID(), op, body,
      target:{session_id:'test',binding_id:'bound'}, route:{workspace_id:'ws',session:'test',mode:'continue'},
      ...(revision && {if_match:{profile_epoch:capabilities().profile_epoch, entity_revision:revision}}),
    }});
    equal(reply.status,'ok');
    equal(validReply(reply.body),true,op);
    equal(observers,0);
    const {result,error} = reply.body as unknown as {result:Result;error?:{code:string}};
    if (error) throw new Error(op + ': ' + error.code);
    return result;
  };
  let {current} = await call('permission.list');
  equal(current.approval_policy,'on-request');
  for (const [id,approval] of [['danger-full-access','never'],['read-only','on-request']]) {
    const result = await call('permission.select',{selection:{preset_id:id},scope:'session'},current.revision);
    current = result.current;
    equal(current.preset_id,id);
    equal(current.sandbox,id);
    equal(current.approval_policy,approval);
    equal(result.revision,current.revision);
    deepStrictEqual((await call('state.read')).permissions,current);
  }
});

test('DSH model.list calls the catalog with the Cordis receiver it was read from', async t => {
  const host = await startHost([]);
  t.after(host.close);
  const controller = {
    async modelCatalog() {
      return {groups:[{id:'local',models:[{id:'alpha',name:'Alpha'}]}],failures:[],routableProviders:['local']};
    },
  };
  Object.defineProperty(host.ctx,'sessionController',{get() {
    const receiver = Object.create(controller);
    return Object.defineProperty(receiver,'modelCatalog',{value:function(this:unknown) {
      equal(this,receiver);
      return controller.modelCatalog();
    }});
  }});
  const reply = await host.read(undefined, {op:'host_exchange',exchange:{
    method:'host_exchange',revision:3,request_id:randomUUID(),op:'model.list',body:{},
    target:{session_id:'test',binding_id:'bound'},route:{workspace_id:'ws',session:'test',mode:'continue'},
  }});
  equal(reply.status,'ok');
  equal(validReply(reply.body),true);
  deepStrictEqual((reply.body as unknown as {result:{models:unknown[]}}).result.models,
    [{provider_id:'local',model_id:'alpha',label:'Alpha',available:true,efforts:[]}]);
});

test('paging a frozen DSH observation does not scan distant events again', async t => {
  const events = Array.from({length: 1024}, (_, i) => user(i));
  let visits = 0;
  const early = events[12]!;
  Object.defineProperty(events, 12, {get() { visits++; return early; }});
  Object.freeze(events);
  const host = await startHost(events);
  t.after(host.close);
  type Page = {records: {key: string}[]; checkpoint: {head:string;first:string}};
  const read = async (previous?: Page['checkpoint']) => {
    const response = await host.read(undefined, {op:'host_exchange',exchange:{
      method:'host_exchange',revision:3,request_id:randomUUID(),target:{session_id:'test',binding_id:'bound'},
      op:'history.page',route:{workspace_id:'ws',mode:'continue',session:'test',
        import:true,native_window:4,view_id:'v',checkpoint:previous},
      body:previous ? {before:previous.first,through:previous.head,limit:50} : {limit:50},
    }}) as unknown as {body:{result:Page}};
    return response.body.result;
  };
  const tail = await read();
  equal(tail.records.length, 50);
  equal(visits, 0);
  const older = await read(tail.checkpoint);
  equal(older.records.length, 50);
  equal(Number(older.checkpoint.first) + 50, Number(tail.checkpoint.first));
  equal(visits, 0);
});

test('turn/end closes only unanswered tools after the last published cursor', async t => {
  const events: FixtureEvent[] = [
    {seq:0,type:'turn/start',data:{turn:1}},
    {seq:1,type:'tool/call',data:{callId:'done',name:'read'}},
    {seq:2,type:'tool/result',data:{message:{id:'result',toolCallId:'done',content:[]}}},
    {seq:3,type:'tool/call',data:{callId:'open',name:'write'}},
    {seq:4,type:'tool/ptc-dispatch-start',data:{rootCallId:'open',parentCallId:'open',subCallId:'child'}},
  ];
  const host = await startHost(events);
  t.after(host.close);
  type Page = {records:{kind:string;payload:{turn_id?:string;status?:string;tool?:{status:string;call_id:string}}}[];
    checkpoint:{head:string}};
  const read = async (previous?: Page['checkpoint']) => {
    const response = await host.read(undefined,{op:'host_exchange',exchange:{
      method:'host_exchange',revision:3,request_id:randomUUID(),target:{session_id:'test',binding_id:'bound'},
      op:previous ? 'sync.pull' : 'history.page',route:{workspace_id:'ws',mode:'continue',session:'test',
        import:true,native_window:4,view_id:'v',checkpoint:previous},
      body:previous ? {view_id:'v',after:previous.head,limit:50} : {limit:50},
    }}) as unknown as {body:{result:Page}};
    return response.body.result;
  };
  const start = await read();
  const open = start.records.slice(-2).map(v=>v.payload.tool!.call_id);
  events.push({seq:5,type:'assistant/message',data:{message:{role:'assistant',id:'hidden',
    source:{kind:'internal'},content:[{type:'tool-call',id:'hidden-call'}]}}});
  events.push({seq:6,type:'turn/end',data:{turn:1,reason:{kind:'aborted',reason:{kind:'user'}}}});
  const end = await read(start.checkpoint);
  deepStrictEqual(end.records.map(r=>r.kind),['tool.result','tool.result','turn.changed']);
  deepStrictEqual(end.records.slice(0,2).map(r=>r.payload.tool!.call_id),open);
  deepStrictEqual(end.records.slice(0,2).map(r=>r.payload.tool!.status),['cancelled','cancelled']);
  equal(end.records.at(-1)?.payload.status,'interrupted');
  equal(end.records.at(-1)?.payload.turn_id,start.records[0]?.payload.turn_id);
  deepStrictEqual((await read()).records,[...start.records,...end.records]);
  deepStrictEqual((await read(end.checkpoint)).records,[]);
});

test('a queued receipt links a fast turn only through its first native user RPC', async t => {
  const events: FixtureEvent[] = [];
  const h = await startHost(events);
  t.after(h.close);
  const ctx = h.ctx as unknown as {
    get(name:string):unknown;
    sessionController:{prompt(input:{requestId:string}):Promise<{accepted:boolean}>};
  };
  const session = {id:'test',get seq(){return events.length},snapshotEvents:(i:number)=>events.slice(i)};
  ctx.get = name => name === 'agents' ? new Map([['test',{session,status:'idle'}]]) : undefined;
  for (const own of [true,false]) {
    ctx.sessionController.prompt = async ({requestId}) => {
      const seq = events.length;
      const input = (i:number,rpcId:string) => ({seq:i,type:'user/message',data:{
        id:'user-'+i,role:'user',content:[],source:{kind:'user',rpcId},
      }});
      events.push({seq,type:'turn/start',data:{turn:1}},input(seq+1,own ? requestId : 'other'));
      if (!own) events.push(input(seq+2,requestId));
      events.push({seq:events.length,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
      return {accepted:true};
    };
    const call = async (op:string,body:object) => {
      const reply = await h.read(undefined,{op:'host_exchange',exchange:{
        method:'host_exchange',revision:3,request_id:randomUUID(),op,body,
        target:{session_id:'test',binding_id:'bound'},
        route:{workspace_id:'ws',session:'test',mode:'continue',view_id:'v',
          ...(op==='history.page' && {import:true,native_window:4})},
        ...(op==='message.submit' && {if_match:{profile_epoch:capabilities().profile_epoch,head:String(events.length)}}),
      }});
      equal(reply.status,'ok');
      equal('result' in reply.body,true);
      if (op==='message.submit') equal(validReply(reply.body),true);
      return (reply.body as unknown as {result:{
        receipt:{turn_id?:string;state:string};records:{payload:{turn_id?:string}}[];
        controls:{source:string;turn_id?:string;active_attempt_id?:string;can_cancel:boolean};
      }}).result;
    };
    const {receipt} = await call('message.submit',{mode:'start',client_message_id:'echo',
      content:[{id:'text',type:'text',text:'fixture'}]});
    equal(receipt.state,'queued');
    const {records} = await call('history.page',{limit:50});
    const terminal = records.at(-1)!.payload.turn_id;
    equal(typeof terminal,'string');
    equal(receipt.turn_id,own ? terminal : undefined);
    const {controls} = await call('state.read',{});
    equal(controls.source,own ? 'panel' : 'native');
    equal(controls.can_cancel,false);
    equal(controls.turn_id,undefined);
    equal(controls.active_attempt_id,undefined);
  }
});
