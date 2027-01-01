import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, openSync, closeSync, writeSync, appendFileSync, truncateSync, statSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

const load = name => import(pathToFileURL(resolve('dist', name + '.js')));
const { Host } = await load('host');
const { driverName } = await load('driver');
const connector = createRequire(resolve('dist/host.js'));
const { validReply, alias } = await import(pathToFileURL(connector.resolve('@rovewire-labs/common')).href);
const peer = 'a'.repeat(64);
const stranger = 'b'.repeat(64);
const host_ref = driverName + ':local';
const workspace_id = 'local';
const openTarget = { host_ref, workspace_id };

function rig(t, driver, models) {
  const folder = mkdtempSync(join(tmpdir(), 'rw-turns-'));
  const install = {
    models, host: host_ref, name: driverName, version: '1.0', exe: 'unused', home: join(folder, 'user'),
    state: folder, env: {}, workspaces: { local: {
      read: [peer, stranger], write: [peer], create: [peer], root: join(folder, 'workspace'),
    } },
  };
  const calls = [];
  const runTurn = async options => {
    calls.push(options);
    return driver(options);
  };
  let instance = new Host(install, runTurn);
  t.after(async () => {
    await instance.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const match = { profile_epoch: instance.capabilities.profile_epoch };
  const send = async (op, body, target = {}, opts = {}) => {
    const request = { method: 'host_exchange', revision: 3, request_id: randomUUID(), op, target, body, ...opts.request };
    if (opts.match) request.if_match = { ...match, ...opts.match };
    const reply = await instance.exchange(opts.peer ?? peer, request);
    assert.equal(reply.op, op);
    if (!request.route?.import) assert.ok(validReply(reply), op + ': ' + JSON.stringify(reply).slice(0, 340));
    if (opts.error) {
      assert.equal(reply.error?.code, opts.error, JSON.stringify(reply.error));
      return reply.error;
    }
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  };
  async function open(s, mode = 'continue', actor = peer) {
    const out = s ? await send('session.bind', { native_handle: s.session.native_handle, mode }, openTarget, { match: {}, peer: actor })
      : await send('session.create', { profile: {} }, openTarget, { match: {}, peer: actor });
    const { binding_id, session_id } = out;
    async function call(op, body = {}, options = {}) {
      const route = { session: binding_id, mode, workspace_id, view_id: out.view_id, ...options.route };
      return send(op, body, { session_id, binding_id }, {
        peer: actor, ...options, request: { route, ...options.request },
      });
    }
    const submit = (text, opts = {}) => call('message.submit', {
      client_message_id: opts.client ?? 'client', mode: 'start', content: [{ id: 'text', type: 'text', text }],
    }, { match: { head: opts.head ?? out.head }, route: { digest: opts.digest ?? alias(text) }, ...opts });
    const history = checkpoint => call('history.page', {}, { route: { import: true, checkpoint } });
    return { ...out, call, submit, history };
  }
  return { calls, send, open, install, discover:()=>instance.discoverHistory(), duplicate: () => new Host(install, runTurn),
    restart: async () => { await instance.close(); instance = new Host(install, runTurn); } };
}

function finish(options, expected = 'result') {
  const conversationId = options.conversationId ?? randomUUID();
  options.onConversation(conversationId);
  options.onText(expected);
  return { conversationId, text: expected };
}

test('catalog and bindings never spawn native writers, cross-peer access stays read-only', async t => {
  const { send, open, calls } = rig(t, finish);
  const m = (await send('host.describe', {})).hosts[0];
  assert.deepEqual(m.content, ['text']);
  assert.equal(m.operations['model.select'].enabled, false);
  assert.deepEqual(m.operations['message.submit'].modes, ['start']);
  const session = await open();
  const catalog = await send('catalog.list', {}, { host_ref }, { peer: stranger });
  assert.equal(catalog.sessions[0].read_only, true);
  assert.equal(catalog.sessions[0].native_handle, session.session.native_handle);
  const read = await open(session, 'read', stranger);
  assert.equal((await read.call('state.read')).controls.can_submit, false);
  await read.submit('forbidden', { error: 'grant_denied' });
  // Even the creating peer cannot mutate through a downgraded route.
  await session.submit('blocked', { route: { mode: 'read' }, error: 'grant_denied' });
  await session.submit('missing', { route: { mode: undefined }, error: 'grant_denied' });
  await session.call('state.read', {}, { peer: stranger, error: 'grant_denied' });
  await send('session.create', { profile: {} }, openTarget, { match: {}, peer: stranger, error: 'grant_denied' });
  await session.call('model.list', {}, { error: 'unsupported_capability' });
  assert.equal(calls.length, 0);
});

test('an empty session is durable and rebinds after restart without launching a writer', async t => {
  const { calls, open, send, restart } = rig(t, finish);
  const first = await open();
  assert.equal(first.persisted, true);
  assert.equal(first.receipt.state, 'completed');
  assert.equal(first.receipt.effect, 'applied');
  await restart();
  const catalog = () => send('catalog.list', {}, { host_ref });
  assert.deepEqual((await catalog()).sessions, [first.session]);
  assert.equal((await first.call('state.read')).state, 'idle');
  const replay = await send('session.create', { profile: {} }, openTarget, {
    match: {}, request: { request_id: first.receipt.receipt_id },
  });
  assert.deepEqual(replay.receipt, first.receipt);
  assert.equal(replay.session_id, first.session_id);
  assert.equal(replay.binding_id, first.binding_id);
  assert.equal(replay.persisted, true);
  const rebound = await open(first);
  assert.equal(rebound.persisted, true);
  assert.equal(rebound.session_id, first.session_id);
  assert.equal(rebound.head, first.head);
  assert.deepEqual((await rebound.history()).records, []);
  assert.deepEqual((await catalog()).sessions, [first.session]);
  assert.equal(calls.length, 0);
});

test('a failed receipt write cannot publish an empty session', async t => {
  const { Journal } = await load('journal');
  const { calls, send, restart } = rig(t, finish);
  const request_id = randomUUID();
  const create = () => send('session.create', { profile: {} }, openTarget, { match: {}, request: { request_id } });
  const remember = Journal.prototype.remember;
  const write = t.mock.method(Journal.prototype, 'remember', function (value, ...key) {
    if (key[0] === 'receipt') throw new Error('receipt write failed');
    return remember.call(this, value, ...key);
  });
  await assert.rejects(create(), /receipt write failed/);
  write.mock.restore();
  await restart();
  assert.deepEqual((await send('catalog.list', {}, { host_ref })).sessions, []);
  const saved = await create();
  assert.equal(saved.persisted, true);
  assert.deepEqual((await send('catalog.list', {}, { host_ref })).sessions, [saved.session]);
  assert.equal(calls.length, 0);
});

test('a single admission survives restart and resumes the exact native conversation', async t => {
  const { calls, open, send, restart, duplicate } = rig(t, finish);
  const session = await open();
  assert.throws(duplicate);
  const request_id = randomUUID();
  const first = await session.submit('first', { request: { request_id } });
  assert.equal(first.receipt.state, 'accepted');
  await setImmediate();
  const events = await session.history();
  const direct = await session.call('history.page', {limit:2}, {route:{import:true,native_window:4}});
  assert.equal(direct.checkpoint.window_revision, 4);
  assert.deepEqual(direct.records, events.records.slice(-2));
  const messages = events.records.filter(e => e.kind === 'message.committed');
  assert.deepEqual(messages.map(m => m.payload.blocks[0].text), ['first', 'result']);
  assert.equal(messages[0].payload.client_message_id, 'client');
  assert.equal(events.records.at(-1).payload.status, 'completed');
  const next = (await session.call('state.read')).head;
  await restart();
  const lookup = await send('request.lookup', { original_request_id: request_id }, {}, {
    request: { route: { session: session.binding_id, digest: alias('first') } },
  });
  assert.deepEqual(lookup.receipt, first.receipt);
  assert.deepEqual(await session.submit('first', { request: { request_id } }), first);
  await session.submit('changed', { request: { request_id }, error: 'conflict' });
  await session.submit('stale', { error: 'stale_revision' });
  assert.equal(calls.length, 1);
  const second = await open(session);
  assert.equal(second.head, next);
  assert.equal(second.persisted, true);
  await second.submit('second');
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].conversationId, undefined);
  assert.match(calls[1].conversationId, /^[0-9a-f-]{36}$/);
  const more = await second.history(events.checkpoint);
  assert.equal(more.records.length, 4);
  assert.equal(more.records[1].payload.blocks[0].text, 'second');
});

test('live join, writer exclusion, exact cancellation and post-settlement window disposal', async t => {
  const { calls, open } = rig(t, options => {
    options.onConversation(randomUUID());
    options.onText('partial');
    return new Promise((_, reject) => options.signal.addEventListener('abort', () =>
      reject(Object.assign(Error('aborted'), { code: 'cancelled' })), { once: true }));
  });
  const s = await open();
  const { receipt } = await s.submit('start');
  const live = await s.call('live.baseline');
  assert.equal(live.blocks[0].text, 'partial');
  const frames = await s.call('live.pull', { epoch: live.epoch, after: '0' });
  assert.equal(frames.frames.length, 1);
  assert.equal((await s.call('state.read')).controls.can_cancel, true);
  await s.submit('again', { error: 'session_busy' });
  assert.equal(calls.length, 1);
  const { attempt_id, turn_id } = receipt;
  await s.call('attempt.cancel', { attempt_id }, { match: { attempt_id, turn_id: randomUUID() }, error: 'stale_revision' });
  assert.ok(!calls[0].signal.aborted);
  const cancelled = await s.call('attempt.cancel', { attempt_id }, { match: { attempt_id, turn_id } });
  assert.equal(cancelled.receipt.state, 'accepted');
  await setImmediate();
  assert.equal((await s.history()).records.at(-1).payload.status, 'interrupted');
  assert.equal((await s.call('live.baseline')).active, false);
  assert.equal((await s.call('live.pull', { epoch: live.epoch, after: '0' })).reason, 'turn_ended');
});

test('shutdown waits for writer settlement and records an interruption exactly once', async t => {
  const { calls, open, restart } = rig(t, options => {
    options.onConversation(randomUUID());
    options.onText('partial');
    return new Promise((_, reject) => options.signal.addEventListener('abort', async () => {
      await setImmediate();
      reject({ code: 'cancelled' });
    }, { once: true }));
  });
  const session = await open();
  await session.submit('start');
  await restart();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, true);
  const { records } = await session.history();
  assert.deepEqual(records.map(e => e.payload.status ?? e.payload.role), ['running', 'user', 'interrupted']);
  assert.equal((await session.call('state.read')).controls.can_submit, true);
});

test('unknown outcomes fence further turns across restart, retaining the admission', async t => {
  const { calls, open, restart } = rig(t, () => { throw Object.assign(Error('private detail'), { code: 'outcome_unknown' }); });
  const s = await open();
  await s.submit('start');
  await setImmediate();
  await restart();
  const state = await s.call('state.read');
  assert.equal(state.controls.can_submit, false);
  assert.equal((await s.history()).records.at(-1).payload.status, 'unknown');
  await s.submit('different', { head: state.head, error: 'outcome_unknown' });
  assert.equal(calls.length, 1);
});

test('writer pressure spares reads and never evicts a live turn', async t => {
  const { calls, open } = rig(t, options => new Promise((_, reject) =>
    options.signal.addEventListener('abort', () => reject({ code: 'cancelled' }), { once: true })));
  for (let i = 0; i < 4; i++) await (await open()).submit('hold');
  const extra = await open();
  await extra.submit('overflow', { error: 'backpressure' });
  assert.equal((await extra.call('state.read')).state, 'idle');
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => !c.signal.aborted));
});

for (const [code, recoverable] of Object.entries({ authentication: true, provider_ineligible: false })) {
  test(code + ' becomes a durable gap without leaking diagnostics', async t => {
    const { calls, open, restart } = rig(t, () => {
      throw Object.assign(Error('sensitive provider details'), { code });
    });
    const s = await open();
    const { receipt } = await s.submit('prompt');
    await setImmediate();
    await restart();
    const { records } = await s.history();
    assert.equal(records.at(-2).kind, 'gap.recorded');
    assert.deepEqual(records.at(-2).payload, {
      code, path: '/assistant', disposition: 'not_recorded', required: false, recoverable,
    });
    assert.equal(records.at(-2).entity_id, receipt.turn_id);
    assert.equal(records.at(-1).kind, 'turn.changed');
    assert.deepEqual(records.at(-1).payload, { turn_id: receipt.turn_id, status: 'failed' });
    assert.equal(records.at(-1).entity_id, receipt.turn_id);
    assert.ok(!JSON.stringify(records).includes('sensitive provider details'));
    assert.equal(calls.length, 1);
  });
}

test('ordinary execution failures do not claim an account gap', async t => {
  const { open } = rig(t, () => { throw Object.assign(Error(), { code: 'execution_failed' }); });
  const s = await open();
  await s.submit('prompt');
  await setImmediate();
  const { records } = await s.history();
  assert.ok(!records.some(e => e.kind === 'gap.recorded'));
  assert.equal(records.at(-1).payload.status, 'failed');
});

test('stale and unsupported requests cannot start a native process', async t => {
  const { calls, open } = rig(t, finish);
  const s = await open();
  await s.call('message.submit', {
    client_message_id: 'media', mode: 'start',
    content: [{ id: 'file', type: 'image', resource_id: 'resource' }],
  }, { match: { head: s.head }, error: 'unsupported_semantics' });
  await s.call('state.read', { keys: ['session.model'] }, { error: 'unsupported_capability' });
  await s.submit('stale', { match: { head: s.head, profile_epoch: 'old' }, error: 'stale_revision' });
  assert.equal(calls.length, 0);
});

test('the committed assistant block retires the exact live preview', async t => {
  const ready = Promise.withResolvers();
  const { open } = rig(t, options => {
    const conversationId = randomUUID();
    options.onConversation(conversationId);
    options.onText('stream');
    return ready.promise.then(() => {
      options.onText(' complete');
      return { conversationId, text: 'stream complete' };
    });
  });
  const s = await open();
  await s.submit('start');
  const [preview] = (await s.call('live.baseline')).blocks;
  assert.equal(preview.text, 'stream');
  ready.resolve();
  await setImmediate();
  const { records } = await s.history();
  const result = records.find(e => e.payload.role === 'assistant');
  assert.equal(result.payload.blocks[0].block_id, preview.block_id);
  assert.equal(result.payload.blocks[0].text, 'stream complete');
  assert.equal(records.at(-1).payload.status, 'completed');
});

test('restart fences an unclosed admission without replaying its native writer', async t => {
  const { Journal } = await load('journal');
  const folder = mkdtempSync(join(tmpdir(), 'rw-recovery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'host.sqlite');
  const turn = randomUUID();
  const s = { id: randomUUID(), active: turn, root: folder, workspace: workspace_id,
    title: 'Interrupted', sequence: 0 };
  const journal = new Journal(path);
  try {
    journal.atomic(() => {
      journal.event(s, 'turn.changed', turn, { turn_id: turn, status: 'running' });
      journal.message(s, 'user', 'once', 'client');
      journal.save(s);
      journal.remember({ turn }, 'receipt', peer, 'request');
    });
  } finally {
    journal.close();
  }
  for (let i = 0; i < 2; i++) {
    const recovered = new Journal(path);
    try {
      const current = recovered.session(s.id, folder);
      assert.equal(current.uncertain, true);
      assert.equal(current.active, undefined);
      assert.deepEqual(recovered.find('receipt', peer, 'request'), { turn });
      const history = recovered.history(current, { view_id: 'view' });
      assert.deepEqual(history.records.map(e => e.payload.status ?? e.payload.role), ['running', 'user', 'unknown']);
      assert.equal(history.records.at(-1).payload.turn_id, turn);
      assert.equal(recovered.history(current, { view_id: 'view', checkpoint: history.checkpoint }).records.length, 0);
      assert.throws(() => recovered.history(current, { view_id: 'other', checkpoint: history.checkpoint }), /stale_cursor/);
    } finally {
      recovered.close();
    }
  }
});

test('escaped text is lossless across serialized R3 block boundaries', async t => {
  const answer = ('"\0' + String.fromCodePoint(0x1f30d)).repeat(10_000);
  const { open } = rig(t, options => finish(options, answer));
  const s = await open();
  const { receipt } = await s.submit('start');
  await setImmediate();
  const { records } = await s.history();
  const { blocks } = records.find(e => e.payload.role === 'assistant').payload;
  assert.ok(blocks.length > 1);
  assert.equal(blocks[0].block_id, receipt.turn_id);
  assert.equal(new Set(blocks.map(b => b.block_id)).size, blocks.length);
  for (const [index, b] of blocks.entries()) {
    assert.equal(b.order, String(index));
    assert.equal(b.truncated, false);
    assert.ok(b.text.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(b)) <= 64 * 1024);
  }
  assert.equal(blocks.map(b => b.text).join(''), answer);
});

if(driverName==='claude-code')test('read native project transcripts on demand and resume their original ID',async t=>{
  const {send,open,calls,install,discover,restart}=rig(t,finish);
  const folder=join(install.home,'.claude','projects','sample');
  const cwd=install.workspaces.local.root;
  mkdirSync(cwd);mkdirSync(folder,{recursive:true});
  const sessionId=randomUUID();
  const user={sessionId,cwd,type:'user',message:{content:'first prompt'}};
  const assistant={sessionId,cwd,type:'assistant',message:{content:[{type:'text',text:'first reply'}]}};
  writeFileSync(join(folder,sessionId+'.jsonl'),[user,assistant].map(x=>JSON.stringify(x)).join('\n'));
  const hidden=randomUUID();
  writeFileSync(join(folder,hidden+'.jsonl'),JSON.stringify({...user,sessionId:hidden,cwd:install.home}));
  await discover();
  await restart();await discover();
  const list=await send('catalog.list',{},{host_ref});
  assert.equal(list.sessions.length,1);
  const entry=await open({session:list.sessions[0]});
  assert.deepEqual((await entry.history()).records.map(r=>r.payload.role),['user','assistant']);
  assert.equal(calls.length,0);
  await entry.submit('continue');
  assert.equal(calls[0].conversationId,sessionId);
});

if(driverName==='claude-code')test('native pages follow external changes and never persist an imported transcript',async t=>{
  const {send,open,install,discover,restart,calls}=rig(t,finish);
  const folder=join(install.home,'.claude','projects','sample');
  const cwd=install.workspaces.local.root;
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const sessionId=randomUUID(), file=join(folder,sessionId+'.jsonl');
  const sentinel='original reply '+randomUUID();
  const save=items=>writeFileSync(file,items.map((content,i)=>JSON.stringify({
    sessionId,cwd,type:i%2?'assistant':'user',message:{content},
  })).join('\n'));
  const read=async()=>open({session:(await send('catalog.list',{},{host_ref})).sessions[0]});
  const check=()=>{
    for(const path of readdirSync(install.state).filter(path=>path.includes('.sqlite'))) {
      assert.equal(readFileSync(join(install.state,path)).includes(sentinel),false);
    }
  };
  save(['title',sentinel]);
  await discover();
  let session=await read();
  const route={import:true,native_window:4};
  const baseline=await session.call('history.page',{limit:2},{route});
  assert.equal(baseline.records[1].payload.blocks[0].text,sentinel);
  check();
  await restart();
  await discover();
  session=await read();
  save(['title',sentinel,'external question','external reply']);
  const current=await session.call('history.page',{limit:2},{route:{...route,checkpoint:baseline.checkpoint}});
  assert.deepEqual(current.records.map(r=>r.payload.blocks[0].text),['external question','external reply']);
  await session.submit('obsolete',{error:'stale_revision'});
  save(['title','rewritten','external question','external reply']);
  const reset=await session.call('history.page',{limit:2},{route:{...route,checkpoint:current.checkpoint}});
  assert.deepEqual(reset,{resync_required:true,reason:'history_reverted',head:'unknown'});
  session=await read();
  assert.equal(calls.length,0);
  assert.equal((await session.history()).records[1].payload.blocks[0].text,'rewritten');
  await session.submit('continue');
  await setImmediate();
  const mixed=await session.history();
  assert.deepEqual(mixed.records.filter(r=>r.kind==='message.committed').map(r=>r.payload.blocks[0].text),
    ['title','rewritten','external question','external reply','continue','result']);
  assert.equal((await session.call('history.page',{limit:8},{route})).records.length,mixed.records.length);
  check();
  save(['moved']);
  await session.call('history.page',{limit:2},{route,error:'history_unavailable'});
});

if(driverName==='antigravity')test('a locally created headless session absent from listings verifies native history on restart',async t=>{
  const id=randomUUID(), prompt='A'.repeat(90)+' question '+randomUUID(), answer='response '+randomUUID();
  const {install,open,calls,discover,restart}=rig(t,options=>finish({...options,conversationId:id},answer));
  mkdirSync(install.workspaces.local.root);
  const methods=[];
  let last=answer;
  t.mock.method(childProcess,'spawn',(_exe,args)=>{
    assert.deepEqual(args,['acp']);
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    child.kill=()=>child.emit('close');
    child.stdin.on('data',line=>{
      const query=JSON.parse(line);
      const send=message=>child.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
      const respond=result=>send({id:query.id,result});
      methods.push(query.method);
      if(query.method==='initialize')return respond({agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}});
      if(query.method==='session/list')return respond({sessions:[]});
      assert.equal(query.method,'session/load');
      assert.equal(query.params.sessionId,id);
      // The native reader resolves the granted directory. Windows TEMP can
      // use short names or a different spelling of the same directory.
      assert.equal(query.params.cwd,fs.realpathSync.native(install.workspaces.local.root));
      for(const [sessionUpdate,text] of [['user_message_chunk',prompt],['agent_message_chunk',last]]) {
        send({method:'session/update',params:{sessionId:id,update:{sessionUpdate,content:{type:'text',text}}}});
      }
      respond({sessionId:id});
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    await discover();
    const session=await open();
    await session.submit(prompt);
    await setImmediate();
    const stored=await session.history();
    const texts=page=>page.records.filter(e=>e.kind==='message.committed').map(e=>e.payload.blocks[0].text);
    assert.deepEqual(texts(stored),[prompt,answer]);
    await restart();
    await discover();
    assert.deepEqual((await session.history()).records,stored.records);
    const loads=()=>methods.filter(m=>m==='session/load').length;
    const before=loads();
    assert.ok(before>=3);
    const concurrent=await Promise.all([session.history(),session.history(),session.history()]);
    assert.equal(loads(),before+1);
    for (const page of concurrent)assert.deepEqual(page.records,stored.records);
    for(const path of readdirSync(install.state).filter(path=>path.includes('.sqlite'))) {
      const data=readFileSync(join(install.state,path));
      assert.equal(data.includes(prompt)||data.includes(answer),false);
    }
    last='rewritten';
    await session.call('history.page',{}, {route:{import:true},error:'history_unavailable'});
    assert.equal(calls.length,1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

if(driverName==='claude-code')test('newly persisted native messages use references across restart and preserve stable live IDs',async t=>{
  const native=randomUUID();
  const answer='verified reply '+randomUUID();
  const prompt='A'.repeat(80)+' native question '+randomUUID();
  const {open,install,discover,restart}=rig(t,options=>{
    const messages=[{type:'user',text:options.prompt},{type:'assistant',text:answer}];
    writeFileSync(file,messages.map(({type,text})=>JSON.stringify({
      sessionId:native,cwd,type,message:{content:text},
    })).join('\n'));
    return finish({...options,conversationId:native},answer);
  });
  const folder=join(install.home,'.claude','projects','sample'),cwd=install.workspaces.local.root;
  const file=join(folder,native+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  await discover();
  const session=await open();
  const {receipt}=await session.submit(prompt);
  await setImmediate();
  const stored=await session.history();
  const body=stored.records.filter(row=>row.kind==='message.committed');
  assert.deepEqual(body.map(r=>r.payload.blocks[0].text),[prompt,answer]);
  assert.equal(body[0].payload.client_message_id,'client');
  assert.equal(body[1].payload.blocks[0].block_id,receipt.turn_id);
  const route={import:true,native_window:4};
  const direct=await session.call('history.page',{limit:10},{route});
  assert.deepEqual(direct.records,stored.records);
  await restart();
  await discover();
  assert.deepEqual((await session.history()).records,stored.records);
  for(const path of readdirSync(install.state).filter(path=>path.includes('.sqlite'))) {
    const bytes=readFileSync(join(install.state,path));
    assert.equal(bytes.includes(answer),false);
    assert.equal(bytes.includes(prompt),false);
  }
  const appended=['external question','external reply'].map((content,i)=>JSON.stringify({
    sessionId:native,cwd,type:i?'assistant':'user',message:{content},
  }));
  writeFileSync(file,[readFileSync(file,'utf8'),...appended].join('\n'));
  const more=await session.call('history.page',{limit:2},{route:{...route,checkpoint:direct.checkpoint}});
  assert.deepEqual(more.records.map(r=>r.payload.blocks[0].text),['external question','external reply']);
  assert.equal((await session.history()).records.length,stored.records.length+2);
  writeFileSync(file,readFileSync(file,'utf8').replace(answer,'different'));
  await session.call('history.page',{limit:10},{route,error:'history_unavailable'});
});

if(driverName==='claude-code')test('pending native scans recheck both read and continuation grants before replying',async t=>{
  const {send,install,discover,calls,open}=rig(t,finish);
  const ws=install.workspaces.local,folder=join(install.home,'.claude','projects','sample');
  mkdirSync(ws.root);
  mkdirSync(folder,{recursive:true});
  const sessionId=randomUUID();
  const row=JSON.stringify({sessionId,cwd:ws.root,type:'user',message:{content:'item'.repeat(2048)}});
  writeFileSync(join(folder,sessionId+'.jsonl'),(row+'\n').repeat(620));
  await discover();
  const [item]=(await send('catalog.list',{},{host_ref})).sessions;
  const pending=send('session.bind',{native_handle:item.native_handle,mode:'continue'},openTarget,
    {match:{},error:'grant_denied'});
  ws.write=[];
  await pending;
  const s=await open({session:item},'read');
  const page=s.call('history.page',{limit:1},{route:{import:true,native_window:4},error:'grant_denied'});
  ws.read=[];
  await page;
  assert.equal(calls.length,0);
});

if(driverName==='claude-code')test('native checkpoints survive a file growing past the streaming threshold and reject mixed roots',async t=>{
  const {send,open,install,discover,calls}=rig(t,finish);
  const folder=join(install.home,'.claude','projects','sample');
  const cwd=install.workspaces.local.root;
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const sessionId=randomUUID(), file=join(folder,sessionId+'.jsonl');
  const line=(content,root=cwd)=>JSON.stringify({sessionId,cwd:root,type:'user',message:{content}});
  const first=line('origin');
  writeFileSync(file,first); // A final record without a line terminator is valid.
  await discover();
  const [item]=(await send('catalog.list',{},{host_ref})).sessions;
  const s=await open({session:item},'read');
  const route={import:true,native_window:4};
  const page=await s.call('history.page',{limit:1},{route});
  const checkpoint=page.checkpoint;
  const extra=('\n'+line('甲'.repeat(4096))).repeat(91);
  appendFileSync(file,extra);
  const pull=error=>s.call('sync.pull',{view_id:s.view_id,after:'1',limit:2},{route:{...route,checkpoint},error});
  assert.equal((await pull()).records.length,2);
  appendFileSync(file,'\n'+line('outside',install.home));
  await pull('history_unavailable');
  writeFileSync(file,first+extra+'\n');
  assert.equal((await pull()).records.length,2);
  // A growth with an earlier edit must never reuse the old prefix.
  writeFileSync(file,line('change')+extra+'\n'+line('tail'));
  assert.equal((await pull()).resync_required,true);
  assert.equal(calls.length,0);
});

if(driverName==='claude-code')test('a bounded opening is writable and loading an older page rejects a foreign workspace',async t=>{
  const {send,open,install,discover,calls,restart}=rig(t,finish);
  const folder=join(install.home,'.claude','projects','sample');
  const cwd=install.workspaces.local.root,sessionId=randomUUID(),file=join(folder,sessionId+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const line=(content,root=cwd)=>JSON.stringify({sessionId,cwd:root,type:'user',message:{content}})+'\n';
  const part=line('payload'.repeat(1400)).repeat(480);
  writeFileSync(file,part+part+line('last'));
  await discover();
  const [item]=(await send('catalog.list',{},{host_ref})).sessions;
  const s=await open({session:item});
  const route={import:true,native_window:4};
  const recent=()=>s.call('history.page',{limit:1},{route});
  assert.equal((await recent()).records[0].payload.blocks[0].text,'last');
  assert.equal((await s.call('state.read')).controls.can_submit,true);
  appendFileSync(file,line('during scan'));
  await s.history();
  assert.equal((await recent()).records[0].payload.blocks[0].text,'during scan');
  await s.submit('stale preview',{error:'stale_revision'});
  assert.equal((await s.call('state.read')).controls.can_submit,true);
  await restart();
  writeFileSync(file,part+line('not shared',install.home)+part+line('still visible'));
  await discover();
  const reader=await open({session:item},'read');
  const preview=await reader.call('history.page',{limit:1},{route});
  assert.equal(preview.records[0].payload.blocks[0].text,'still visible');
  const cp=preview.checkpoint;
  await reader.call('history.page',{limit:1,view_id:reader.view_id,before:String(Number(cp.head)-480),through:cp.head},
    {route:{...route,checkpoint:cp},error:'history_unavailable'});
  await reader.call('history.page',{limit:1},{route,error:'history_unavailable'});
  assert.equal(calls.length,0);
});

if(driverName==='claude-code')test('a middle rewrite combined with growth blocks stale sends and old pages',async t=>{
  const {send,open,install,discover,calls}=rig(t,finish);
  const folder=join(install.home,'.claude','projects','sample');
  const cwd=install.workspaces.local.root,sessionId=randomUUID(),file=join(folder,sessionId+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const line=content=>JSON.stringify({sessionId,cwd,type:'user',message:{content}})+'\n';
  const part=line('origin'.repeat(1500)).repeat(300);
  writeFileSync(file,part+line('old')+part);
  await discover();
  const [item]=(await send('catalog.list',{},{host_ref})).sessions;
  const s=await open({session:item});
  const route={import:true,native_window:4};
  const cp=(await s.call('history.page',{limit:1},{route})).checkpoint;
  const edit=(value,n)=>{
    const fd=openSync(file,'r+');
    try {
      const changed=Buffer.from(line(value));
      assert.equal(writeSync(fd,changed,0,changed.length,Buffer.byteLength(part)),changed.length);
    } finally {closeSync(fd)}
    appendFileSync(file,line('appended '+n));
  };
  const firstRead=await s.call('history.page',{limit:1,view_id:s.view_id,before:String(Number(cp.head)-299),through:cp.head},
    {route:{...route,checkpoint:cp}});
  assert.equal(firstRead.records[0].payload.blocks[0].text,'old');
  edit('new',1);
  const delta=await s.call('sync.pull',{view_id:s.view_id,after:cp.head,limit:1},{route:{...route,checkpoint:cp}});
  assert.equal(delta.records[0].payload.blocks[0].text,'appended 1');
  const old=await s.call('history.page',{limit:1,view_id:s.view_id,before:String(Number(cp.head)-299),through:cp.head},
    {route:{...route,checkpoint:delta.checkpoint}});
  assert.equal(old.resync_required,true);
  const next=await s.call('history.page',{limit:1},{route});
  const fixed=await s.call('history.page',{limit:1,view_id:s.view_id,before:String(Number(next.checkpoint.head)-300),through:next.checkpoint.head},
    {route:{...route,checkpoint:next.checkpoint}});
  assert.equal(fixed.records[0].payload.blocks[0].text,'new');
  edit('bad',2);
  await s.call('sync.pull',{view_id:s.view_id,after:next.checkpoint.head,limit:1},
    {route:{...route,checkpoint:next.checkpoint}});
  const head=(await s.call('state.read')).head;
  await s.submit('must recheck',{head,error:'history_unavailable'});
  assert.equal(calls.length,0);
});

if(driverName==='claude-code')test('unseen edits stay dormant across growth until the user reads that block',async t=>{
  const {TranscriptIndex,source}=await load('transcript-index');
  const folder=mkdtempSync(join(tmpdir(),'rw-demand-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const file=join(folder,'source.jsonl');
  const block=256*1024;
  const row=JSON.stringify({role:'user',text:'before'}).padEnd(8191)+'\n';
  const chunk=row.repeat(32);
  assert.equal(chunk.length,block);
  writeFileSync(file,chunk.repeat(39)+row.repeat(18));
  const parse=line=>JSON.parse(line);
  const build=prior=>TranscriptIndex.open(file,'fixture',parse,source(file),()=>false,prior);
  let current=await build();
  const append=async bytes=>{
    const old=current, length=old.length;
    appendFileSync(file,bytes);
    assert.ok(old.canExtend(source(file)));
    current=await build(old);
    assert.equal(old.length,length);
    assert.equal(current.length,length+bytes.length/row.length);
  };
  t.mock.timers.enable({apis:['setTimeout']});
  const reads=countReads(t);
  const edit=(i)=>{
    const fd=openSync(file,'r+');
    try {
      const changed=Buffer.from(row.replace('before','edited'));
      assert.equal(writeSync(fd,changed,0,changed.length,i*row.length),changed.length);
    } finally {closeSync(fd)}
  };
  // The altered record is in the previous partial block, outside the
  // tail marker. A full block formed later must retain the original proof.
  const target=39*32+3;
  edit(target);
  await append(row);
  assert.ok(reads()<32*1024);
  await append(row.repeat(13));
  await append(chunk+row);
  for(let i=0;i<20;i++)await append(row);
  const settled=reads();
  for(let i=0;i<1440;i++)t.mock.timers.tick(60000);
  assert.equal(reads(),settled);
  assert.ok(current.matches(source(file)));
  assert.equal(current.at(17*32+3).text,'before');
  const checked=reads();
  assert.equal(current.at(17*32+4).text,'before');
  assert.equal(reads()-checked,row.length-1);
  assert.throws(()=>current.at(target),/stale_cursor/);
  assert.ok(!current.matches(source(file)));
  current=await build();
  assert.equal(current.at(target).text,'edited');
  // A block that was checked on a previous snapshot must be checked again.
  await append(row);
  assert.equal(current.at(13*32).text,'before');
  edit(13*32);
  await append(row);
  assert.throws(()=>current.at(13*32),/stale_cursor/);
});

if(driverName==='claude-code')test('old rows crossing multiple blocks verify every part and rotate recent markers',async t=>{
  const {TranscriptIndex,source}=await load('transcript-index');
  const folder=mkdtempSync(join(tmpdir(),'rw-markers-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const file=join(folder,'fixture.jsonl');
  const line=text=>JSON.stringify({role:'user',text})+'\n';
  const short=line('x'.repeat(4000));
  const large=line('z'.repeat(700000));
  writeFileSync(file,short.repeat(200)+large+short.repeat(200));
  const build=prior=>TranscriptIndex.open(file,'fixture',JSON.parse,source(file),()=>false,prior);
  let index=await build();
  for(let i=0;i<200;i++)index.at(i);
  assert.equal(index.at(200).text.length,700000);
  const fd=openSync(file,'r+');
  try {
    assert.equal(writeSync(fd,Buffer.from('X'),0,1,short.length*5+90),1);
    assert.equal(writeSync(fd,Buffer.from('Z'),0,1,short.length*200+340000),1);
  } finally {closeSync(fd)}
  appendFileSync(file,short);
  assert.ok(index.canExtend(source(file)));
  index=await build(index);
  const reads=countReads(t);
  index.verifyRecent();
  assert.ok(reads()>0 && reads()<=32*1024);
  assert.throws(()=>index.at(200),/stale_cursor/);
});

if(driverName==='claude-code')test('recent cursors verify the raw row and both delimiters without reading the whole block',async t=>{
  const {TranscriptIndex,source}=await load('transcript-index');
  const folder=mkdtempSync(join(tmpdir(),'rw-delimiters-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const file=join(folder,'fixture.jsonl');
  const row=JSON.stringify({role:'user',text:'test'}).padEnd(4095)+'\n';
  const build=prior=>TranscriptIndex.open(file,'fixture',JSON.parse,source(file),()=>false,prior);
  const reads=countReads(t);
  for(const offset of [-1,0,row.length-1]) {
    writeFileSync(file,row.repeat(400));
    let index=await build();
    assert.equal(index.at(250).text,'test');
    const fd=openSync(file,'r+');
    try {writeSync(fd,Buffer.from(' '),0,1,250*row.length+offset)}
    finally {closeSync(fd)}
    appendFileSync(file,row);
    assert.ok(index.canExtend(source(file)));
    index=await build(index);
    const before=reads();
    assert.throws(()=>index.at(250),/stale_cursor/);
    assert.equal(reads()-before,row.length+1);
  }
});

if(driverName==='claude-code')test('a managed turn cannot hide a rewrite of a recently opened older page',async t=>{
  const {open,send,install,discover,calls}=rig(t,options=>{
    const fd=openSync(file,'r+');
    try {
      const changed=Buffer.from(line('user','edited'));
      assert.equal(writeSync(fd,changed,0,changed.length,Buffer.byteLength(part)),changed.length);
    } finally {closeSync(fd)}
    appendFileSync(file,line('user',options.prompt)+line('assistant','reply'));
    return finish(options,'reply');
  });
  const sessionId=randomUUID(),cwd=install.workspaces.local.root;
  const folder=join(install.home,'.claude','projects','sample'),file=join(folder,sessionId+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const line=(type,content)=>JSON.stringify({type,sessionId,cwd,message:{content}})+'\n';
  const part=line('user','payload'.repeat(1250)).repeat(640);
  writeFileSync(file,part+line('user','before')+part);
  await discover();
  const [item]=(await send('catalog.list',{},{host_ref})).sessions;
  const s=await open({session:item});
  await s.history();
  const route={import:true,native_window:4};
  const cp=(await s.call('history.page',{limit:1},{route})).checkpoint;
  const page=await s.call('history.page',{limit:1,view_id:s.view_id,before:String(Number(cp.head)-639),through:cp.head},
    {route:{...route,checkpoint:cp}});
  assert.equal(page.records[0].payload.blocks[0].text,'before');
  const submit=async (client,error)=>s.submit(client,{client,head:(await s.call('state.read')).head,error});
  await submit('accepted');
  await setImmediate();
  await submit('stale','history_unavailable');
  assert.equal(calls.length,1);
});

if(driverName==='claude-code')test('persisted tail marks resume a reverse walk after restart, eviction and offline append',async t=>{
  const {open,install,discover,restart}=rig(t,finish);
  const cwd=install.workspaces.local.root;
  const folder=join(install.home,'.claude','projects','sample');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const sessionId=randomUUID(),file=join(folder,sessionId+'.jsonl');
  const bind=()=>open({session:{native_handle:alias(host_ref,workspace_id,sessionId)}},'read');
  const line=n=>JSON.stringify({sessionId,cwd,type:'user',message:{content:n+' '+('w'.repeat(2048))}})+'\r\n';
  const total=1250;
  writeFileSync(file,Array.from({length:total},(_,n)=>line(n+1)).join(''));
  await discover();
  let s=await bind();
  const route={import:true,native_window:4};
  const first=await s.call('history.page',{limit:50},{route});
  const cut=first.checkpoint.head;
  let page=first, expected=total;
  for(let p=1;p<=25;p++) {
    assert.equal(page.records.length,50);
    for(const row of page.records.toReversed())assert.equal(row.payload.blocks[0].text.split(' ')[0],String(expected--));
    assert.equal(page.has_more,expected>0);
    if(!expected)break;
    if(p===17) {
      await restart();
      appendFileSync(file,line(total+1));
      await discover();
      s=await bind();
    }
    page=await s.call('history.page',{view_id:s.view_id,limit:50,before:page.checkpoint.first,through:cut},
      {route:{...route,checkpoint:page.checkpoint}});
  }
  assert.equal(expected,0);
  assert.equal(page.checkpoint.floor,String(Number(cut)-total+1));
  const delta=await s.call('sync.pull',{view_id:s.view_id,after:cut,limit:2},{route:{...route,checkpoint:first.checkpoint}});
  assert.equal(delta.records.length,1);
  assert.ok(delta.records[0].payload.blocks[0].text.startsWith('1251 '));
  assert.equal((await s.call('sync.pull',{view_id:s.view_id,after:'0',limit:2},{route})).resync_required,true);
});

if(driverName==='claude-code')test('persisted managed references preserve IDs, byte import and body privacy across restart',async t=>{
  const reply=randomUUID();
  const {open,install,discover,restart}=rig(t,options=>{
    appendFileSync(file,line(options.prompt)+line(reply,'assistant'));
    return finish(options,reply);
  });
  const cwd=install.workspaces.local.root,sessionId=randomUUID();
  const folder=join(install.home,'.claude','projects','sample'),file=join(folder,sessionId+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const line=(content,type='user')=>JSON.stringify({sessionId,cwd,type,message:{content}})+'\n';
  const prompt='new question '+randomUUID();
  const marker=randomUUID();
  const total=310;
  writeFileSync(file,Array.from({length:total},(_,n)=>line(n+' '+(n?marker:'title')+'x'.repeat(4100))).join(''));
  await discover();
  const s=await open({session:{native_handle:alias(host_ref,workspace_id,sessionId)}});
  const route={import:true,native_window:4};
  const recent=checkpoint=>s.call('history.page',{limit:6},{route:{...route,checkpoint}});
  await recent();
  const {receipt}=await s.submit(prompt);
  await setImmediate();
  const page=await recent();
  const response=page.records.find(r=>r.payload.role==='assistant');
  assert.equal(response.payload.blocks[0].block_id,receipt.turn_id);
  await restart();
  const reads=countReads(t);
  await discover();
  assert.deepEqual((await recent(page.checkpoint)).records,page.records);
  assert.ok(reads()<128*1024);
  const all=[];
  let chunk;
  do {
    chunk=await s.history(chunk?.checkpoint);
    for(const row of chunk.records)if(row.kind==='message.committed')all.push(row.payload.blocks[0].text);
    assert.ok(all.length<=total+2);
  } while(chunk.has_more);
  assert.equal(all.length,total+2);
  assert.deepEqual(all.slice(-2),[prompt,reply]);
  for(let i=0;i<total;i++)assert.ok(all[i].startsWith(i+' '));
  for(const path of readdirSync(install.state).filter(path=>path.includes('.sqlite'))) {
    const bytes=readFileSync(join(install.state,path));
    assert.ok(!bytes.includes(marker) && !bytes.includes(reply));
  }
});

if(driverName==='claude-code')test('older numbered receipts migrate once and never reassign their native messages',async t=>{
  const {open,install,discover,restart}=rig(t,options=>{
    appendFileSync(file,line(options.prompt)+line('legacy reply','assistant'));
    return finish(options,'legacy reply');
  });
  const cwd=install.workspaces.local.root,sessionId=randomUUID();
  const folder=join(install.home,'.claude','projects','sample'),file=join(folder,sessionId+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const line=(content,type='user')=>JSON.stringify({sessionId,cwd,type,message:{content}})+'\n';
  writeFileSync(file,line('original question'));
  await discover();
  const s=await open({session:{native_handle:alias(host_ref,workspace_id,sessionId)}});
  const route={import:true,native_window:4};
  await s.submit('managed');
  await setImmediate();
  const before=await s.call('history.page',{limit:8},{route});
  appendFileSync(file,line('x'.repeat(16384)).repeat(88));
  await restart();
  await discover();
  const old=()=>s.call('history.page',{view_id:s.view_id,through:before.checkpoint.head,limit:8},{route});
  assert.deepEqual((await old()).records,before.records);
  await restart();
  const reads=countReads(t);
  await discover();
  assert.deepEqual((await old()).records,before.records);
  assert.ok(reads()<192*1024);
});

if(driverName==='claude-code')test('damaged or mismatched bookmarks never restore a stale cursor or expose a stored body',async t=>{
  const {TailIndex}=await load('tail-index');
  const {source}=await load('transcript-index');
  const folder=mkdtempSync(join(tmpdir(),'rw-seek-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const file=join(folder,'data.jsonl');
  const text='private '+randomUUID();
  const row=JSON.stringify({role:'user',text}).padEnd(4095)+'\n';
  writeFileSync(file,row.repeat(420));
  let saved;
  const store={load:()=>saved,save:value=>{saved=structuredClone(value)},fixed:false};
  const read=(key='reader')=>TailIndex.open(file,key,JSON.parse,source(file),store);
  const index=read();
  const revision=index.revision(index.length);
  index.prepare(index.length,180);
  index.prepare(index.length-180,180);
  assert.equal(index.at(index.length-241).text,text);
  index.commit();
  assert.ok(saved.state.marks.length<=192);
  assert.ok(!JSON.stringify(saved).includes(text));
  const intact=structuredClone(saved);
  const reads=countReads(t);
  const restored=read();
  assert.equal(reads(),8192);
  assert.equal(restored.revision(restored.length),revision);
  const fd=openSync(file,'r+');
  try {writeSync(fd,Buffer.from(row.replace('private','changed')),0,row.length,179*row.length)}
  finally {closeSync(fd)}
  appendFileSync(file,row);
  const grown=read();
  assert.equal(grown.revision(index.length),revision);
  assert.throws(()=>grown.at(index.length-241),/stale_cursor/);
  assert.notEqual(read().revision(index.length),revision);
  const current=structuredClone(saved);
  saved.state.marks[0].start++;
  read();
  assert.notEqual(saved.state.epoch,current.state.epoch);
  saved=intact;
  store.fixed=true;
  assert.throws(()=>read('other'),/history_unavailable/);
  assert.throws(()=>TailIndex.open(file,'other',JSON.parse,source(file),store,index),/history_unavailable/);
});

if(driverName==='claude-code')test('a long header uses a bounded title probe and a settled offline burst preserves the latest rows',async t=>{
  const {open,send,install,discover,restart}=rig(t,options=>{
    appendFileSync(file,line(options.prompt)+line('reply','assistant'));
    return finish(options,'reply');
  });
  const cwd=install.workspaces.local.root,sessionId=randomUUID();
  const folder=join(install.home,'.claude','projects','sample'),file=join(folder,sessionId+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const line=(content,type='user')=>JSON.stringify({sessionId,cwd,type,message:{content}})+'\n';
  const meta=JSON.stringify({isMeta:true}).padEnd(4095)+'\n';
  writeFileSync(file,meta.repeat(900)+line('visible title'));
  const reads=countReads(t);
  await discover();
  assert.ok(reads()<=320*1024);
  const [item]=(await send('catalog.list',{},{host_ref})).sessions;
  assert.equal(item.title,'visible title');
  const s=await open({session:item});
  const route={import:true,native_window:4};
  await s.submit('managed');
  await setImmediate();
  const first=await s.call('history.page',{limit:5},{route});
  await restart();
  const batch=line('new'.repeat(2300)).repeat(800)+line('last');
  appendFileSync(file,batch);
  const start=reads();
  await discover();
  const next=await s.call('history.page',{limit:2},{route:{...route,checkpoint:first.checkpoint}});
  assert.equal(next.records.at(-1).payload.blocks[0].text,'last');
  assert.equal(Number(next.checkpoint.head)-Number(first.checkpoint.head),801);
  assert.ok(reads()-start<2*Buffer.byteLength(batch)+512*1024);
});

// Count positional reads without retaining the buffers in a mock call log.
function countReads(t) {
  let bytes=0;
  const read=fs.readSync;
  fs.readSync=function(...args){
    const n=read(...args);
    bytes+=n;
    return n;
  };
  syncBuiltinESMExports();
  t.after(()=>{fs.readSync=read;syncBuiltinESMExports()});
  return ()=>bytes;
}

if(driverName==='claude-code')test('many native conversations stay incremental in the same host',async t=>{
  const total=Number(process.env.ROVEWIRE_HISTORY_SESSIONS??12);
  const rounds=Number(process.env.ROVEWIRE_HISTORY_ROUNDS??2);
  const lines=Number(process.env.ROVEWIRE_HISTORY_ROWS??160);
  const width=Number(process.env.ROVEWIRE_HISTORY_WIDTH??8192);
  assert.ok([total,rounds,lines,width].every(n=>Number.isSafeInteger(n)&&n>0));
  assert.ok(total<=128 && rounds<=60 && lines<=20000 && width<=16384);
  const files=new Map();
  const {open,install,discover,calls,restart}=rig(t,options=>{
    const item=files.get(options.conversationId);
    appendFileSync(item.file,item.line(options.prompt)+item.line('reply','assistant'));
    return finish(options,'reply');
  });
  const cwd=install.workspaces.local.root;
  const folder=join(install.home,'.claude','projects','sample');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  let size=0;
  for(let i=0;i<total;i++) {
    const sessionId=randomUUID(),file=join(folder,sessionId+'.jsonl');
    const line=(content,type='user')=>JSON.stringify({type,sessionId,cwd,message:{content}})+'\n';
    const row=Buffer.from(line('x'.repeat(width)));
    const batch=Buffer.from(row.toString().repeat(Math.min(128,lines)));
    const fd=openSync(file,'wx');
    try {
      for(let n=0;n<lines;n+=128) {
        const chunk=batch.subarray(0,Math.min(128,lines-n)*row.length);
        assert.equal(writeSync(fd,chunk),chunk.length);
        size+=chunk.length;
      }
    } finally {closeSync(fd)}
    files.set(sessionId,{file,line});
  }
  const reads=countReads(t);
  await discover();
  const discovery=reads();
  const route={import:true,native_window:4},sessions=[];
  for(const [id,item] of files) {
    const s=await open({session:{native_handle:alias(host_ref,workspace_id,id)}});
    if((await s.call('state.read')).truncated)await s.history();
    let cp=(await s.call('history.page',{limit:1},{route})).checkpoint;
    if(statSync(item.file).size<256*1024)assert.equal(cp.head,String(lines));
    else assert.ok(Number(cp.head)>=2**47);
    sessions.push({...item,s,async pull(){
      const result=await s.call('sync.pull',{view_id:s.view_id,after:cp.head,limit:8},{route:{...route,checkpoint:cp}});
      cp=result.checkpoint;
      return result.records.filter(r=>r.kind==='message.committed').map(r=>r.payload.blocks[0].text);
    }});
  }
  const cold=reads()-discovery;
  assert.ok(discovery<=total*32768);
  assert.ok(cold<total*1200*1024);
  t.mock.timers.enable({apis:['setTimeout']});
  const samples=[];
  for(let n=0;n<rounds;n++) {
    const start=reads();
    for(const {file,line} of sessions)appendFileSync(file,line('external '+n));
    for(const {pull} of sessions)assert.deepEqual(await pull(),['external '+n]);
    const delta=reads()-start;
    const prompt='local '+n;
    // Respect the real four-writer admission limit. All bindings stay open.
    for(let i=0;i<total;i+=4) {
      await Promise.all(sessions.slice(i,i+4).map(async({s})=>{
        const head=(await s.call('state.read')).head;
        await s.submit(prompt,{head,client:'client'+n});
      }));
      await setImmediate();
    }
    for(const {pull} of sessions)assert.deepEqual(await pull(),[prompt,'reply']);
    const turns=reads()-start-delta;
    for(let sec=0;sec<60;sec++)t.mock.timers.tick(1000);
    const background=reads()-start-delta-turns;
    for(const {pull} of sessions)assert.deepEqual(await pull(),[]);
    samples.push({delta,turns,background,empty:reads()-start-delta-turns-background});
  }
  const beforeRestart=reads();
  await restart();
  await discover();
  const restartDiscovery=reads()-beforeRestart;
  for(const {pull} of sessions)assert.deepEqual(await pull(),[]);
  const resume=reads()-beforeRestart-restartDiscovery;
  if(size>=total*256*1024)assert.equal(resume,total*8192);
  t.diagnostic(JSON.stringify({total,lines,size,rounds,discovery,cold,restartDiscovery,resume,samples,peakRSSKiB:process.resourceUsage().maxRSS}));
  assert.equal(calls.length,total*rounds);
  for(const sample of samples) {
    assert.equal(sample.background,0);
    assert.equal(sample.empty,0);
    assert.ok(sample.delta<total*32*1024);
    assert.ok(sample.turns<total*64*1024);
  }
});

// Keep actual native reads and host calls. Only the passage of time is
// simulated so any recurring history work contributes to the measurement.
if(driverName==='claude-code')test('minute-spaced sends and pulls leave old history idle',async t=>{
  const MiB=1024*1024;
  const mib=Number(process.env.ROVEWIRE_HISTORY_STRESS_MIB??32);
  assert.ok(Number.isInteger(mib) && mib>=18 && mib<=2048);
  const {open,send,install,discover,calls}=rig(t,options=>{
    const reply='answer '+options.prompt;
    appendFileSync(file,line('user',options.prompt)+line('assistant',reply));
    return finish(options,reply);
  });
  const sessionId=randomUUID(),cwd=install.workspaces.local.root;
  const folder=join(install.home,'.claude','projects','sample'),file=join(folder,sessionId+'.jsonl');
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const line=(type,content)=>JSON.stringify({type,sessionId,cwd,message:{content}})+'\n';
  const batch=Buffer.from((line('user','a'.repeat(8050))+line('assistant','b'.repeat(8050))).repeat(32));
  const fd=openSync(file,'wx');
  let size=0;
  try {
    while(size<mib*MiB) {
      assert.equal(writeSync(fd,batch),batch.length);
      size+=batch.length;
    }
  } finally {closeSync(fd)}
  await discover();
  const [item]=(await send('catalog.list',{},{host_ref})).sessions;
  const s=await open({session:item});
  await s.history();
  const route={import:true,native_window:4};
  let cp=(await s.call('history.page',{limit:50},{route})).checkpoint;
  const pull=async()=>{
    const result=await s.call('sync.pull',{view_id:s.view_id,after:cp.head,limit:50},{route:{...route,checkpoint:cp}});
    cp=result.checkpoint;
    return result.records;
  };
  const reads=countReads(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const samples=[];
  for(let i=0;i<6;i++) {
    const start=reads();
    const head=(await s.call('state.read')).head;
    const prompt='message '+i;
    await s.submit(prompt,{head,client:'client'+i});
    await setImmediate();
    assert.equal(calls.length,i+1);
    const records=await pull();
    assert.deepEqual(records.filter(r=>r.kind==='message.committed').map(r=>r.payload.blocks[0].text),
      [prompt,'answer '+prompt]);
    const active=reads()-start;
    for(let ms=0;ms<60000;ms+=8)t.mock.timers.tick(8);
    const background=reads()-start-active;
    assert.deepEqual(await pull(),[]);
    samples.push({active,background,idlePull:reads()-start-active-background});
  }
  t.diagnostic(JSON.stringify({size,minutes:samples.length,bytes:reads(),samples}));
  for(const {active,background,idlePull} of samples) {
    assert.ok(active<64*1024,'native write and readback');
    assert.equal(background,0);
    assert.equal(idlePull,0);
  }
});

if(driverName==='claude-code')test('large native JSONL pages stay bounded across appends, edits and restart',async t=>{
  const mib=Number(process.env.ROVEWIRE_HISTORY_STRESS_MIB??18);
  assert.ok(Number.isInteger(mib) && mib>=18 && mib<=2048);
  const {send,open,install,discover,restart,calls}=rig(t,finish);
  const folder=join(install.home,'.claude','projects','sample');
  const cwd=install.workspaces.local.root;
  mkdirSync(cwd);
  mkdirSync(folder,{recursive:true});
  const sessionId=randomUUID(),file=join(folder,sessionId+'.jsonl');
  const fill='目录🚀'.repeat(1570);
  const body=n=>'row '+String(n).padStart(8,'0')+' '+fill+' end '+n;
  const line=n=>JSON.stringify({sessionId,cwd,type:n%2?'assistant':'user',message:{content:body(n)}})+'\n';
  let bytes=0,count=0;
  const fd=openSync(file,'wx');
  try {
    while(bytes<mib*1024*1024) {
      const chunk=Buffer.from(line(count++));
      assert.equal(writeSync(fd,chunk),chunk.length);
      bytes+=chunk.length;
    }
  } finally {closeSync(fd)}
  const reads=countReads(t);
  const report={bytes,count};
  async function measure(label,fn) {
    const start=performance.now(),before=reads();
    const value=await fn();
    report[label]={ms:Math.round(performance.now()-start),readBytes:reads()-before};
    return value;
  }
  const binding=async()=>{
    const [item]=(await send('catalog.list',{},{host_ref})).sessions;
    assert.equal(item.title,body(0).slice(0,128));
    return open({session:item},'read');
  };
  const route={import:true,native_window:4};
  const page=(s,checkpoint,extra={})=>s.call('history.page',{limit:50,...extra},{route:{...route,checkpoint}});
  function verify(result,last) {
    assert.equal(result.records.length,50);
    for (const [j,event] of result.records.entries()){
      const n=last-49+j;
      assert.equal(event.payload.role,n%2?'assistant':'user');
      assert.ok(event.payload.blocks.map(b=>b.text).join('')===body(n));
    }
    assert.ok(Buffer.byteLength(JSON.stringify(result.records))<=1024*1024);
  }
  await measure('discovery',discover);
  const s=await measure('bind',binding);
  const quick=await measure('recent',()=>page(s));
  verify(quick,count-1);
  const state=await s.call('state.read');
  assert.equal(state.truncated,false);
  assert.equal(state.controls.can_submit,false);
  assert.doesNotMatch(state.head,/^history-preview-/);
  // No deferred scan after the first page has returned.
  await measure('idle',async()=>{for(let n=0;n<8;n++)await setImmediate()});
  assert.equal(report.idle.readBytes,0);
  const cp=quick.checkpoint;
  assert.ok(Number(cp.head)>=2**47);
  verify(await measure('tail',()=>page(s,cp)),count-1);
  const older=await measure('older',()=>page(s,cp,{view_id:s.view_id,before:cp.first,through:cp.head}));
  verify(older,count-51);
  const unchanged=await measure('unchanged',()=>s.call('sync.pull',{view_id:s.view_id,after:cp.head,limit:50},{route:{...route,checkpoint:cp}}));
  assert.equal(unchanged.records.length,0);
  for(const name of ['discovery','bind','recent','tail','older','unchanged'])assert.ok(report[name].readBytes<2*1024*1024,name);
  assert.equal(report.unchanged.readBytes,0);
  appendFileSync(file,line(count)+line(count+1));
  const delta=await measure('append',()=>s.call('sync.pull',{view_id:s.view_id,after:cp.head,limit:50},{route:{...route,checkpoint:cp}}));
  assert.equal(delta.records.length,2);
  assert.ok(delta.records[0].payload.blocks[0].text===body(count));
  assert.ok(delta.records[1].payload.blocks[0].text===body(count+1));
  assert.ok(report.append.readBytes<2*1024*1024);
  let latest=delta.checkpoint;
  await measure('burst',async()=>{
    for(let i=0;i<10;i++) {
      count+=2;
      appendFileSync(file,line(count)+line(count+1));
      const more=await s.call('sync.pull',{view_id:s.view_id,after:latest.head,limit:50},
        {route:{...route,checkpoint:latest}});
      assert.equal(more.records.length,2);
      assert.ok(more.records[1].payload.blocks[0].text===body(count+1));
      latest=more.checkpoint;
    }
  });
  assert.ok(report.burst.readBytes<16*1024*1024);
  await measure('legacyPage',()=>s.history());
  assert.ok(report.legacyPage.readBytes<4*1024*1024);
  await restart();
  await measure('restartDiscovery',discover);
  const restored=await measure('restartBind',binding);
  verify(await measure('restartPage',()=>page(restored,latest)),count+1);
  assert.ok(report.restartBind.readBytes<32*1024);
  assert.ok(report.restartPage.readBytes<1024*1024);
  assert.ok(report.restartDiscovery.readBytes<64*1024);
  const changed=openSync(file,'r+');
  try {
    const replacement=Buffer.from(line(1).replace('row 00000001','ROW 00000001'));
    assert.equal(writeSync(changed,replacement,0,replacement.length,Buffer.byteLength(line(0))),replacement.length);
  } finally {closeSync(changed)}
  const invalidated=await measure('rewrite',()=>page(restored,latest));
  assert.equal(invalidated.resync_required,true);
  const refreshed=await page(restored);
  verify(refreshed,count+1);
  truncateSync(file,bytes);
  assert.equal((await page(restored,refreshed.checkpoint)).resync_required,true);
  assert.equal(calls.length,0);
  report.sqliteBytes=readdirSync(install.state).filter(p=>p.includes('.sqlite'))
    .reduce((sum,p)=>sum+statSync(join(install.state,p)).size,0);
  assert.ok(report.sqliteBytes<1024*1024);
  report.peakRSSKiB=process.resourceUsage().maxRSS;
  t.diagnostic(JSON.stringify(report));
});

test('model selection survives restart and is bound to the next native turn', async t => {
  const { open, restart, calls } = rig(t, finish, ['one','two']);
  const session = await open();
  const { models } = await session.call('model.list');
  assert.deepEqual(models.map(m => m.model_id), ['one','two']);
  const { model } = await session.call('state.read');
  const match = { entity_revision: model.revision };
  const body = { scope:'session', provider_id:driverName, model_id:'two' };
  const read = await open(session, 'read');
  await read.call('model.select', body, { match, error:'grant_denied' });
  await session.call('model.select', body, { match });
  await session.call('model.select', body, { match, error:'stale_revision' });
  await restart();
  await session.submit('use selected model');
  await setImmediate();
  assert.equal(calls[0].model, 'two');
});

test('native permissions stay session-scoped across busy, read-only and restart boundaries', async t => {
  const gate = Promise.withResolvers();
  const { open, restart, calls } = rig(t, async options => {
    await gate.promise;
    return finish(options);
  });
  const session = await open();
  const { items, current } = await session.call('permission.list');
  assert.ok(items.length >= 2 && items.every(p => p.label && p.description && p.selectable));
  assert.equal(current.live, true);
  assert.deepEqual((await session.call('state.read', { keys:['session.permissions'] })).permissions, current);
  const body = { scope:'session', selection:{ preset_id:items[1].id } };
  const match = { entity_revision:current.revision };
  for (const actor of [peer, stranger]) {
    const read = await open(session, 'read', actor);
    await read.call('permission.select', body, { match, error:'grant_denied' });
  }
  await session.submit('first');
  try {
    await session.call('permission.select', body, { match, error:'session_busy' });
    assert.equal(calls[0].signal.aborted, false);
    assert.equal(calls[0].permissionMode, undefined);
  } finally { gate.resolve(); }
  await setImmediate();
  const selected = await session.call('permission.select', body, { match });
  assert.equal(selected.scope_effect, 'session');
  assert.equal(selected.current.preset_id, items[1].id);
  await session.call('permission.select', body, { match, error:'stale_revision' });
  await restart();
  const resumed = await open(session);
  assert.deepEqual((await resumed.call('state.read')).permissions, selected.current);
  await resumed.submit('second', { client:'second' });
  await setImmediate();
  assert.equal(calls[1].permissionMode, items[1].id);
  assert.ok(calls[1].conversationId);
});

test('restore host default, observe the inherited mode, then select again with the returned revision', async t => {
  const [inherited, next] = driverName === 'antigravity'
    ? ['request-review', 'always-proceed'] : ['manual', 'plan'];
  const { open, restart, calls } = rig(t, options => {
    options.onPermissionMode(options.permissionMode ?? inherited);
    return finish(options);
  });
  const session = await open();
  const initial = (await session.call('permission.list')).current;
  const select = (preset_id, entity_revision, error) => session.call('permission.select',
    { scope:'session', selection:{preset_id} }, { match:{entity_revision}, error });
  const first = await select(inherited, initial.revision);
  const reset = await select('default', first.revision);
  assert.equal(reset.current.preset_id, 'default');
  assert.equal(reset.current.revision, reset.revision);
  assert.notEqual(reset.revision, initial.revision);
  await select(next, first.revision, 'stale_revision');
  await session.submit('use host default');
  await setImmediate();
  assert.equal(calls[0].permissionMode, undefined);
  await restart();
  const { current } = await session.call('permission.list');
  assert.equal(current.preset_id, inherited);
  assert.equal(current.source, 'effective');
  assert.equal(current.revision, reset.revision);
  assert.deepEqual((await session.call('state.read')).permissions, current);
  await select(next, initial.revision, 'stale_revision');
  const changed = await select(next, reset.revision);
  assert.equal(changed.current.preset_id, next);
  assert.notEqual(changed.revision, reset.revision);
  const resumed = await open(session);
  await resumed.submit('use explicit selection', { client:'again' });
  await setImmediate();
  assert.equal(calls[1].permissionMode, next);
});
