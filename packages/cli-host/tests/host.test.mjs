import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

if(driverName==='claude-code')test('import native project transcripts once and resume their original ID',async t=>{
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
