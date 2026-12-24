import { validReply } from '@rovewire-labs/common/manifest';
import { randomUUID } from 'node:crypto';
import {capabilities} from '../src/dsh-host.js';
import { projectDsh } from '../src/dsh-exchange.js';
import { deepStrictEqual, equal, match, doesNotMatch, rejects, throws } from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-host-test-'));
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
    sessionQuery: { observeSession: async () => ({ header: {}, events, [Symbol.dispose]() {} }) },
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
