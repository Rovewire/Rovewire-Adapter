import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registry, responses } from '@rovewire-labs/common/contract-data';
import { valid, validReply } from '@rovewire-labs/common/manifest';
import { hostRpcBudgetMs } from '@rovewire-labs/common/gateway-wire';
import { alias } from '@rovewire-labs/common/session-exchange';
import { fileURLToPath } from 'node:url';
import { connect as connectZcode } from '../zcode.mjs';
import { Host } from '../host.mjs';
import { config, failure, FixtureDriver } from './fixture-driver.mjs';

const owner = 'a'.repeat(64);
const reader = 'b'.repeat(64);
const editor = 'c'.repeat(64);
const host_ref = 'opencode:fixture';
const workspace_id = 'project';
const textPart = text => ({ id: 'prompt', type: 'text', text });
const permission = preset_id => ({ scope: 'session', selection: { preset_id } });
const matchTurn = ({ attempt_id, turn_id }) => ({ attempt_id, turn_id });

// Gateway imports return a private checkpoint. Validate the durable payloads
// against the public event definitions before Gateway adds its view metadata.
function validateImport({ records, checkpoint }) {
  assert.ok(checkpoint);
  for (const { kind, payload } of records) {
    const event = responses.$defs.Event.oneOf.find(e => e.properties.kind.const === kind);
    assert.ok(event && valid(event.properties.payload, payload, responses), 'Invalid payload for ' + kind);
  }
}

function rig(t, agent = 'opencode', version = '1.0.0') {
  const native = new FixtureDriver();
  const state = mkdtempSync(join(tmpdir(), 'rw-session-host-'));
  const root = join(state, 'project');
  const other = join(state, 'other');
  mkdirSync(root);
  mkdirSync(other);
  const install = {
    agent, host: host_ref, installationId: randomUUID(), version,
    adapterVersion: '0.0.1', state, command: join(state, 'synthetic'), args: ['prefix', 'acp'], env: {},
    workspaces: {
      project: { root, read: [owner, editor, reader], write: [owner, editor], create: [owner] },
      other: { root: other, read: [owner], write: [owner], create: [owner] },
    },
  };
  // Keep cooling deterministic. Tests release or disconnect connections explicitly.
  const startHost = () => new Host(install, native.connect, { idleMs: 2 ** 30 });
  let host = startHost();
  t.after(async () => {
    try { await host.close(); }
    finally { rmSync(state, { recursive: true, force: true }); }
  });

  async function send(op, body = {}, opts = {}) {
    const { binding, peer = owner, match, route, request_id = randomUUID() } = opts;
    const rule = registry[op];
    const target = rule.target === 'G' ? {} : rule.target === 'H' ? { host_ref } :
      rule.target === 'W' ? { host_ref, workspace_id } :
        { session_id: binding.session_id, binding_id: binding.binding_id };
    const request = { method: 'host_exchange', revision: 3, request_id, op, target, body };
    if (rule.match.length) request.if_match = { profile_epoch: host.capabilities.profile_epoch, ...match };
    if (binding) {
      request.route = { workspace_id, mode: binding.mode, session: binding.binding_id,
        view_id: binding.view_id, digest: alias(op, target, body, request.if_match), ...route };
    } else if (route) request.route = route;
    if (opts.resources) request.resources = opts.resources;
    const reply = await host.exchange(peer, request, opts.signal, opts.deadlineMs);
    assert.equal(reply.request_id, request_id);
    assert.equal(reply.op, op);
    assert.doesNotMatch(JSON.stringify(reply), /private native diagnostic/);
    if (route?.import && reply.result?.records) validateImport(reply.result);
    else assert.ok(validReply(reply), 'Invalid R3 reply for ' + op);
    if (opts.error) {
      assert.equal(reply.error?.code, opts.error, op);
      return reply.error;
    }
    assert.ok(reply.result, op + ' failed with ' + reply.error?.code);
    return reply.result;
  }

  function session(binding, peer = owner) {
    const call = (op, body, opts) => send(op, body, { binding, peer, ...opts });
    const state = () => call('state.read');
    const history = checkpoint => call('history.page', {}, { route: { import: true, checkpoint } });
    const submit = (text, opts = {}) => call('message.submit', {
      mode: 'start', client_message_id: opts.request_id ?? randomUUID(), content: [textPart(text)],
    }, { ...opts, match: { head: binding.head, ...opts.match } });
    async function begin(text, opts) {
      const started = native.started.promise;
      const { receipt } = await submit(text, opts);
      assert.equal(receipt.state, 'accepted');
      return { receipt, turn: await started };
    }
    async function settled(status = 'completed') {
      let view = await state();
      while (view.state === 'busy') {
        assert.equal(view.pending_interactions_summary.blocking, false);
        view = await call('state.wait', { after: view.revision, timeout_ms: 25000 });
        assert.notEqual(view.reason, 'timeout');
      }
      const page = await history();
      assert.equal(page.records.at(-1).kind, 'turn.changed');
      assert.equal(page.records.at(-1).payload.status, status);
      return { ...page, view };
    }
    return { ...binding, call, state, history, submit, begin, settled };
  }

  const create = async fields => session(await send('session.create', { profile: {}, ...fields }));
  const bind = async (entry, mode = 'continue', peer = owner) => session(await send('session.bind',
    { native_handle: entry.native_handle, mode }, { peer }), peer);
  return {
    native, install, root, send, create, bind, session,
    get host() { return host; },
    async restart(between) {
      await host.close();
      between?.();
      host = startHost();
    },
  };
}

for (const agent of ['cline','copilot','cursor','hermes','kilo','kimi-code','minimax-code','opencode','qoder','zcode']) {
  test(agent + ' keeps a large passive import virtual across restart, append and rewrite',async t=>{
    const r=rig(t,agent);
    r.native.capabilities.readOnlyReplay=true;
    const content='native-only-'+randomUUID();
    const history=Array.from({length:4096},(_,i)=>({
      role:i%2?'assistant':'user',text:content+' '+i,
    }));
    r.native.sessions.set('origin',{cwd:r.root,title:'External',config,history});
    await r.host.inventory();
    const [item]=(await r.send('catalog.list')).sessions;
    const route={import:true,native_window:4};
    const s=await r.bind(item,'read',reader);
    const first=await s.call('history.page',{limit:50},{route});
    assert.equal(first.records.length,50);
    assert.equal(first.records.at(-1).payload.blocks[0].text,content+' 4095');
    const noRows=()=>{
      const file=join(r.install.state,readdirSync(r.install.state).find(f=>f.endsWith('.sqlite')));
      const db=new DatabaseSync(file,{readOnly:true});
      try {assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n,0)}
      finally {db.close()}
      assert.ok(!readFileSync(file).includes(content));
    };
    await r.restart(noRows);
    const again=await r.bind(item,'read',reader);
    const resume={route:{...route,checkpoint:first.checkpoint}};
    assert.deepEqual((await again.call('history.page',{limit:50},resume)).records,first.records);
    history.push({role:'user',text:'extra'});
    await r.host.inventory();
    const updated=await r.bind(item,'read',reader);
    const delta=await updated.call('sync.pull',{view_id:updated.view_id,after:first.checkpoint.head,limit:8},resume);
    assert.deepEqual(delta.records.map(e=>e.payload.blocks[0].text),['extra']);
    await r.restart(noRows);
    history[3].text='unexpected rewrite';
    await r.host.inventory();
    await r.send('session.bind',{native_handle:item.native_handle,mode:'read'},
      {peer:reader,error:'history_unavailable'});
  });
  test(agent + ' serves the latest records directly and resumes the same snapshot', async t => {
    const r = rig(t, agent);
    const session = await r.create();
    const {turn} = await session.begin('read the last step');
    turn.finish();
    const {records} = await session.settled();
    const route = {import:true, native_window:4};
    const last = await session.call('history.page', {limit:1}, {route});
    assert.equal(last.checkpoint.head, String(records.length));
    assert.deepEqual(last.records, records.slice(-1));
    const older = await session.call('history.page', {
      view_id:session.view_id, before:last.checkpoint.first, through:last.checkpoint.head, limit:2,
    }, {route:{...route,checkpoint:last.checkpoint}});
    assert.deepEqual(older.records, records.slice(-3,-1));
    assert.equal(r.native.prompts.length,1);
  });
}

test('cold open receives the original transport deadline outside the request digest', async t => {
  const r = rig(t);
  const request_id = randomUUID();
  const deadlineMs = performance.now() + 5000;
  const match = {profile_epoch:r.host.capabilities.profile_epoch};
  const first = await r.send('session.create', {profile:{}}, {request_id, deadlineMs, match});
  assert.equal(first.receipt.state, 'completed');
  assert.equal(r.native.connections[0].deadlineMs, deadlineMs);
  assert.equal(r.native.opens[0].deadlineMs, deadlineMs);
  const retry = await r.send('session.create', {profile:{}}, {request_id, deadlineMs:deadlineMs+7000, match});
  assert.equal(retry.session_id, first.session_id);
  assert.equal(r.native.opens.length, 1);
});

test('an accepted turn uses one fresh startup deadline to reconnect and load', async t => {
  const r = rig(t);
  const s = await r.create();
  await s.call('session.release');
  const before = performance.now();
  const {turn} = await s.begin('continue after cooling', {deadlineMs:before + 5000});
  const deadline = r.native.connections.at(-1).deadlineMs;
  const budget = hostRpcBudgetMs('message.submit');
  assert.ok(deadline >= before + budget && deadline <= performance.now() + budget);
  assert.equal(r.native.opens.at(-1).deadlineMs, deadline);
  turn.finish();
  await s.settled();
  assert.equal(r.native.prompts.length, 1);
});

test('create, release, resume and fork retain the native identity and isolate the branch', async t => {
  const r = rig(t);
  const [before] = (await r.send('host.describe')).hosts;
  assert.equal(before.operations['session.fork_latest'].enabled, false);
  assert.deepEqual(before.operations['message.submit'].modes, ['start']);
  assert.deepEqual(before.content, ['text']);
  const s = await r.create({ provider_id: 'remote', model_id: 'lab/large' });
  assert.equal(s.persisted, true);
  assert.equal(s.receipt.state, 'completed');
  assert.equal(s.session.read_only, false);
  assert.notEqual(s.manifest.profile_epoch, before.profile_epoch);
  assert.equal(s.manifest.operations['session.fork_latest'].enabled, true);
  assert.deepEqual(s.manifest.content, ['text', 'image']);
  assert.deepEqual(s.manifest.operations['message.submit'].modes, ['start', 'steer']);
  const [connection] = r.native.connections;
  assert.equal(connection.cwd, r.root);
  assert.equal(connection.command, r.install.command);
  assert.deepEqual(connection.args, r.install.args);
  const [nativeId] = r.native.sessions.keys();
  const { turn } = await s.begin('first');
  assert.equal(turn.config.model, 'remote/lab/large');
  turn.emit({ type: 'text', text: 'original' });
  turn.finish();
  const { checkpoint, view } = await s.settled();
  assert.equal(view.controls.can_release, true);
  const release = await s.call('session.release');
  assert.equal(release.occupancy, 'detached_idle');
  assert.equal(release.receipt.evidence.kind, 'process_exit');
  await connection.exited;
  assert.equal(r.host.processCount, 0);
  assert.equal((await s.state()).model.source, 'cached');

  await r.restart();
  const catalog = await r.send('catalog.search', { query: 'FIRST' });
  assert.deepEqual(catalog.sessions.map(item => item.native_handle), [s.session.native_handle]);
  const rebound = await r.bind(catalog.sessions[0]);
  assert.equal(rebound.session_id, s.session_id);
  assert.equal(rebound.head, view.head);
  await rebound.call('session.resume');
  assert.equal(r.native.opens.at(-1).id, nativeId);
  assert.equal((await rebound.state()).model.source, 'effective');
  assert.deepEqual((await rebound.history(checkpoint)).records, []);
  assert.equal(r.native.prompts.length, 1);

  const branch = r.session(await rebound.call('session.fork_latest'));
  assert.equal(branch.parent_session_id, s.session_id);
  assert.notEqual(branch.session_id, s.session_id);
  assert.notEqual(branch.binding_id, s.binding_id);
  assert.deepEqual(r.native.opens.at(-1), { id: nativeId, replay: true, fork: true, cwd: r.root });
  assert.deepEqual((await branch.history()).records.map(e => e.payload.blocks[0].text), ['first', 'original']);
  const follow = await branch.begin('only in the fork');
  follow.turn.finish();
  await branch.settled();
  assert.deepEqual((await rebound.history(checkpoint)).records, []);
  assert.equal((await rebound.state()).head, view.head);
});

test('paged discovery imports only exact workspace matches and replays them once on bind', async t => {
  const r = rig(t);
  const child = join(r.root, 'nested');
  mkdirSync(child);
  const known = { cwd: r.root, title: 'Existing', config, history: [
    { role: 'user', text: 'past' }, { role: 'assistant', text: 'answer' },
  ] };
  r.native.sessions.set('nested', { ...known, cwd: child, title: 'Outside grants' });
  r.native.sessions.set('native-session', known);
  r.native.sessions.set('other-session', { ...known, cwd: r.install.workspaces.other.root, title: 'Other' });
  await r.host.inventory();
  await r.host.inventory();
  assert.equal(r.native.opens.length, 0);
  const catalog = await r.send('catalog.list', {}, { peer: reader });
  assert.deepEqual(catalog.workspaces.map(w => w.workspace_id), [workspace_id]);
  assert.deepEqual(catalog.sessions.map(s => s.title), ['Existing']);
  assert.equal(catalog.sessions[0].read_only, true);
  const s = await r.bind(catalog.sessions[0]);
  assert.deepEqual(r.native.opens, [{ id: 'native-session', cwd: r.root, replay: true, fork: false }]);
  assert.deepEqual((await s.history()).records.map(e => ({
    role: e.payload.role, text: e.payload.blocks[0].text,
  })), known.history);
  await s.call('session.release');
  await s.call('session.resume');
  assert.equal(r.native.opens.at(-1).id, 'native-session');
  assert.equal((await s.history()).records.length, 2);
  assert.equal(r.native.prompts.length, 0);
});

for (const agent of ['cline','copilot','cursor','hermes','kilo','kimi-code','minimax-code','opencode','qoder','zcode']) {
  test(agent + ' retains native references and restores a cold page without a prompt',async t=>{
    const r=rig(t,agent);
    r.native.capabilities.readOnlyReplay=true;
    const original='private native reply '+randomUUID();
    const reply='verified answer '+randomUUID();
    const external={cwd:r.root,title:'Title',config,history:[
      {role:'user',text:'first'},{role:'assistant',text:original},
    ]};
    r.native.sessions.set('owned',external);
    await r.host.inventory();
    const [item]=(await r.send('catalog.list')).sessions;
    const first=await r.bind(item);
    const {turn}=await first.begin('second');
    turn.emit({type:'text',text:reply});
    turn.finish();
    const before=await first.settled();
    await first.call('session.release');
    external.history.push({role:'user',text:'again'},{role:'assistant',text:reply});
    await r.host.inventory();
    const checked=await r.bind(item,'read',reader);
    const result=await checked.history();
    assert.deepEqual(result.records.slice(0,before.records.length),before.records);
    const last=await checked.call('history.page',{limit:2},{route:{import:true,native_window:4}});
    assert.deepEqual(last.records.map(row=>row.payload.blocks[0].text),['again',reply]);
    await r.restart(()=>{
      const file=join(r.install.state,alias(agent,r.install.installationId)+'.sqlite');
      const data=readFileSync(file);
      assert.equal(data.includes(original),false);
      assert.equal(data.includes(reply),false);
    });
    const opens=r.native.opens.length;
    const cold=await r.bind(item,'read',reader);
    assert.equal(r.native.opens.length,opens);
    assert.deepEqual(await cold.history(),result);
    assert.deepEqual(await cold.history(),result);
    assert.equal(r.native.opens.length,opens+1);
    assert.equal(r.native.prompts.length,1);
    await r.restart();
    external.history[1].text='rewritten';
    await cold.call('history.page',{}, {route:{import:true},error:'history_unavailable'});
    assert.equal(r.native.prompts.length,1);
  });
}

test('idle native replays are evicted, checked on reuse and never load without a read grant',async t=>{
  const r=rig(t);
  r.native.capabilities.readOnlyReplay=true;
  for(let n=0;n<9;n++)r.native.sessions.set('owned-'+n,{
    cwd:r.root,title:'Chat '+n,config,history:[{role:'user',text:'row '+n}],
  });
  await r.host.inventory();
  const {sessions}=await r.send('catalog.list');
  assert.equal(sessions.length,9);
  const views=[];
  for(const item of sessions)views.push(await r.bind(item,'read',reader));
  assert.equal(r.native.opens.length,9);
  assert.equal((await views[8].history()).records[0].payload.blocks[0].text,'row '+sessions[8].title.at(-1));
  assert.equal(r.native.opens.length,9);
  const workspace=r.install.workspaces[workspace_id];
  const prior=workspace.read;
  workspace.read=[owner];
  await views[0].call('history.page',{}, {route:{import:true},error:'grant_denied'});
  assert.equal(r.native.opens.length,9);
  workspace.read=prior;
  const restored=await views[0].history();
  assert.equal(restored.records[0].payload.blocks[0].text,'row '+sessions[0].title.at(-1));
  assert.deepEqual(await views[0].history(),restored);
  assert.equal(r.native.opens.length,10);
  assert.equal(r.native.opens.at(-1).replay,true);
  assert.equal(r.native.prompts.length,0);
});

test('an explicit model directory joins the pending picker without delaying state or permission reads', async t => {
  const r = rig(t,'zcode','0.18.4');
  const picker = Promise.withResolvers();
  const connect = r.host.connect;
  r.native.initial.models = [config.models[0]];
  r.host.connect = async options => ({...await connect(options), waitForModels:() => picker.promise});
  const s = await r.create();
  const first = await s.state();
  const reading = s.call('model.list');
  try {
    assert.equal((await s.call('permission.list')).items.length,config.permissions.length);
    assert.equal((await s.state()).model.revision,first.model.revision);
    assert.equal(await Promise.race([reading, new Promise(resolve => setImmediate(resolve))]),undefined);
    r.native.connections[0].onEvent({type:'config',config});
  } finally { picker.resolve(); }
  const {models} = await reading;
  assert.deepEqual(models.map(m => m.model_id),['small','lab/large']);
  assert.notEqual((await s.state()).model.revision,first.model.revision);
  assert.equal(r.native.connections.length,1);
});

test('a withdrawn workspace cannot receive the late model directory', async t => {
  const r = rig(t,'zcode','0.18.4');
  const picker = Promise.withResolvers(), joined = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => ({...await connect(options), waitForModels:() => {
    joined.resolve();
    return picker.promise;
  }});
  const s = await r.create();
  const reading = s.call('model.list',{}, {error:'grant_denied'});
  await joined.promise;
  try { await r.host.update({}); }
  finally { picker.resolve(); }
  await reading;
});

test('model, reasoning, permission and collaboration mode commit only native session choices', async t => {
  const r = rig(t);
  const s = await r.create();
  const { models } = await s.call('model.list');
  assert.deepEqual(models.map(m => [m.provider_id, m.model_id]), [['local', 'small'], ['remote', 'lab/large']]);
  assert.deepEqual(models[0].efforts, ['low', 'high']);
  const presets = await s.call('permission.list');
  assert.deepEqual(presets.items, config.permissions.map(p => ({ ...p, selectable: true })));
  const modes = await s.call('mode.list');
  assert.deepEqual(modes.items.map(m => m.id), ['plan', 'build']);
  assert.equal(modes.current.mode_id, 'plan');
  assert.equal(presets.current.preset_id, 'ask');
  const first = await s.state();
  assert.deepEqual(first.permissions, presets.current);
  assert.deepEqual(first.mode, modes.current);
  const match = { entity_revision: first.permissions.revision };
  await s.call('permission.select', { ...permission('all'), scope: 'session_and_host_default' },
    { match, error: 'unsupported_semantics' });
  await s.call('permission.select', permission('build'), { match, error: 'unsupported_semantics' });
  await s.call('model.select', { scope: 'session', provider_id: 'local', model_id: 'lab/large' },
    { match: { entity_revision: first.model.revision }, error: 'model_unavailable' });
  assert.deepEqual(r.native.selections, []);

  async function choose(kind, field, body, expected) {
    const previous = (await s.state())[field];
    const match = { entity_revision: previous.revision };
    const selection = { scope: 'session', ...body };
    const result = await s.call(kind + '.select', selection, { match });
    assert.equal(result.receipt.state, 'completed');
    assert.equal(result.scope_effect, 'session');
    assert.equal(result.revision, result.current.revision);
    assert.notEqual(result.revision, previous.revision);
    assert.deepEqual((await s.state())[field], result.current);
    assert.partialDeepStrictEqual(result.current, { ...expected, source: 'effective' });
    await s.call(kind + '.select', selection, { match, error: 'stale_revision' });
  }

  const model = { provider_id: 'remote', model_id: 'lab/large' };
  await choose('model', 'model', model, model);
  await choose('reasoning', 'model', { ...model, reasoning_effort: 'high' }, { ...model, reasoning_effort: 'high' });
  await choose('permission', 'permissions', permission('all'), { preset_id: 'all', live: true });
  await choose('mode', 'mode', { mode_id: 'build' }, { mode_id: 'build' });
  assert.equal((await s.call('permission.list')).current.preset_id, 'all');
  await choose('permission', 'permissions', permission('custom:team'), { preset_id: 'custom:team' });
  assert.deepEqual(r.native.selections, [
    ['model', 'remote/lab/large'], ['reasoning', 'high'], ['permission', 'all'],
    ['mode', 'build'], ['permission', 'custom:team'],
  ]);
  const { turn } = await s.begin('use the settings');
  assert.partialDeepStrictEqual(turn.config, {
    model: 'remote/lab/large', reasoning: 'high', permission: 'custom:team', mode: 'build',
  });
  turn.finish();
  await s.settled();
  const fresh = await r.create();
  assert.equal((await fresh.state()).permissions.preset_id, 'ask');
  assert.equal((await fresh.state()).mode.mode_id, 'plan');
});

test('a native config event enables only observed controls and invalidates stale choices', async t => {
  const r = rig(t);
  r.native.initial = { models: [], reasoningOptions: [], permissions: [], modes: config.modes, mode: 'plan' };
  r.native.capabilities = { list: false, load: false, resume: false, fork: false, steer: false, images: false };
  const s = await r.create();
  assert.equal(s.manifest.operations['mode.select'].enabled, true);
  for (const op of ['permission.list', 'model.select', 'reasoning.select', 'session.resume', 'session.fork_latest']) {
    assert.equal(s.manifest.operations[op].enabled, false, op);
  }
  assert.deepEqual(s.manifest.content, ['text']);
  await s.call('permission.list', {}, { error: 'unsupported_capability' });
  const { turn } = await s.begin('observe');
  turn.emit({ type: 'config', config });
  const fresh = await s.state();
  assert.notEqual(fresh.profile_epoch, s.manifest.profile_epoch);
  assert.equal(fresh.capabilities.operations['permission.select'].enabled, true);
  assert.equal(fresh.controls.can_steer, false);
  assert.equal(fresh.permissions.preset_id, 'ask');
  const match = { entity_revision: fresh.permissions.revision };
  await s.call('permission.select', permission('all'), { match, error: 'session_busy' });
  turn.emit({ type: 'config', config: { ...config, permission: 'custom:team' } });
  turn.finish();
  const { view } = await s.settled();
  assert.equal(view.permissions.preset_id, 'custom:team');
  assert.notEqual(view.permissions.revision, match.entity_revision);
  await s.call('permission.select', permission('all'), { match, error: 'stale_revision' });
  await s.call('permission.select', permission('all'), { error: 'stale_revision',
    match: { profile_epoch: s.manifest.profile_epoch, entity_revision: view.permissions.revision } });
  assert.equal(r.native.selections.length, 0);
});

test('a refused model or unconfirmed permission never appears as an applied choice', async t => {
  const r = rig(t);
  const s = await r.create();
  const before = await s.state();
  r.native.confirm = () => { throw failure('model_unavailable'); };
  await s.call('model.select', { scope: 'session', provider_id: 'remote', model_id: 'lab/large' },
    { match: { entity_revision: before.model.revision }, error: 'model_unavailable' });
  assert.deepEqual((await s.state()).model, before.model);
  r.native.confirm = (kind, id, current) => current;
  const opts = { match: { entity_revision: before.permissions.revision }, request_id: randomUUID(),
    error: 'outcome_unknown' };
  const error = await s.call('permission.select', permission('all'), opts);
  assert.equal(error.effect, 'unknown');
  await s.call('permission.select', permission('all'), opts);
  const after = await s.state();
  assert.equal(after.permissions.preset_id, null);
  assert.equal(after.permissions.source, 'unknown');
  assert.equal(after.permissions.live, false);
  assert.notEqual(after.permissions.revision, before.permissions.revision);
  assert.deepEqual((await s.call('permission.list')).current, after.permissions);
  await s.call('permission.select', permission('all'), {match:opts.match, error:'stale_revision'});
  assert.deepEqual(r.native.selections, [['model', 'remote/lab/large'], ['permission', 'all']]);
  await s.call('session.release');
  await s.call('session.resume');
  assert.equal((await s.state()).permissions.preset_id, 'ask');
  assert.equal((await s.state()).permissions.live, true);
});

const approval = {
  kind: 'approval', title: 'Apply this edit?', description: 'src/notes.txt',
  options: [
    { id: 'no:project', label: 'Always reject in project', kind: 'reject_always' },
    { id: 'yes:one', label: 'Allow this time', kind: 'allow_once' },
    { id: 'yes:path', label: 'Always allow for path', kind: 'allow_always' },
    { id: 'no:one', label: 'Reject this time', kind: 'reject_once' },
    { id: 'yes:project', label: 'Always allow in project', kind: 'allow_always' },
  ],
};

function respond(s, card, answer, opts = {}) {
  const { interaction_id, revision } = card;
  return s.call('interaction.respond', { interaction_id, revision, answer },
    { match: { interaction_revision: revision }, ...opts });
}

test('every native approval is forwarded, including repeated always and explicit reject choices', async t => {
  const r = rig(t);
  const s = await r.create();
  const { turn, receipt } = await s.begin('edit');
  const observer = await r.bind(s.session, 'read', reader);
  const otherWriter = await r.bind(s.session, 'continue', editor);
  const ids = new Set();
  for (const [answer, expected] of [
    [{ value: 'yes:project' }, 'yes:project'],
    [{ value: 'yes:path' }, 'yes:path'],
    [{ value: 'no:project' }, 'no:project'],
    [{ decision: 'decline' }, 'no:one'],
    [{ decision: 'allow_once' }, 'yes:one'],
    [{ decision: 'cancel' }, null],
  ]) {
    let resolved = false;
    const response = turn.ask(approval).then(value => { resolved = true; return value; });
    const { pending } = await s.call('interaction.read');
    assert.equal(pending.length, 1);
    const [card] = pending;
    assert.equal(ids.has(card.interaction_id), false);
    ids.add(card.interaction_id);
    assert.deepEqual(matchTurn(card), matchTurn(receipt));
    assert.equal(card.prompt, approval.title + '\n' + approval.description);
    assert.deepEqual(card.choices, approval.options.map(({ id, label }) => ({ id, label })));
    assert.equal(card.is_blocking, true);
    if (ids.size === 1) {
      const state = await s.state();
      assert.equal(state.controls.can_respond, true);
      assert.equal((await s.call('state.wait', { after: state.revision, timeout_ms: 25000 })).reason, 'input_required');
      assert.deepEqual((await s.call('live.baseline')).pending_ids, [card.interaction_id]);
      for (const joiner of [observer, otherWriter]) {
        const live = await joiner.call('live.baseline');
        assert.equal(live.pending_interactions_summary.blocking, true);
        assert.deepEqual(live.pending_ids, []);
        assert.equal((await joiner.state()).controls.can_respond, false);
        await joiner.call('interaction.read', {}, { error: 'grant_denied' });
      }
      await respond(observer, card, answer, { error: 'grant_denied' });
      await respond(otherWriter, card, answer, { error: 'stale_revision' });
      await respond(s, card, answer, { match: { interaction_revision: 'old' }, error: 'stale_revision' });
      await respond(s, card, { value: 'not-offered' }, { error: 'unsupported_semantics' });
      await respond(s, card, { decision: 'allow_session' }, { error: 'unsupported_semantics' });
      assert.deepEqual((await s.call('interaction.read')).pending, [card]);
    }
    assert.equal(resolved, false);
    const request_id = randomUUID();
    const result = await respond(s, card, answer, { request_id });
    assert.equal(result.receipt.entity_id, card.interaction_id);
    assert.equal(await response, expected);
    assert.deepEqual(await respond(s, card, answer, { request_id }), result);
    await respond(s, card, answer, { error: 'stale_revision' });
    assert.deepEqual((await s.call('interaction.read')).pending, []);
  }
  turn.finish();
  await s.settled();
  assert.equal(r.native.selections.length, 0);
});

test('question responses preserve choice order, question identity and free text', async t => {
  const r = rig(t);
  const s = await r.create();
  const { turn } = await s.begin('ask');
  const options = [{ id: 'b', label: 'Blue' }, { id: 'g', label: 'Green' }];
  const response = turn.ask({ kind: 'question', title: 'Preferences', questions: [
    { id: 'colors', label: 'Choose colors', multiple: true, options },
    { id: 'comment', label: 'Any notes?' },
  ] });
  const [card] = (await s.call('interaction.read')).pending;
  assert.deepEqual(card.questions.map(q => q.id), ['colors', 'comment']);
  assert.deepEqual(card.questions[0].options, options);
  assert.equal(card.questions[0].multiple, true);
  assert.equal(card.questions[1].allow_custom, true);
  const comment = { id: 'comment', selected_ids: [], custom: '  原样\nkeep spaces  ' };
  for (const answers of [
    [comment], [comment, comment], [comment, { id: 'colors', selected_ids: ['red'] }],
  ]) await respond(s, card, { answers }, { error: 'unsupported_semantics' });
  await respond(s, card, { answers: [comment, { id: 'colors', selected_ids: ['g', 'b'] }] });
  assert.deepEqual(await response, { answers: [['g', 'b'], [comment.custom]] });
  turn.finish();
  await s.settled();
});

test('a late reader joins a running tool, sees live deltas and finds the same final blocks and diff', async t => {
  const r = rig(t);
  const s = await r.create();
  const { turn, receipt } = await s.begin('edit notes');
  const { turn_id } = receipt;
  const tool = { type: 'tool', id: 'edit-1', name: 'edit' };
  turn.emit({ type: 'reasoning', text: 'Inspect' });
  turn.emit({ ...tool, status: 'pending', input: 'src/notes.txt' });
  turn.emit({ ...tool, status: 'running' });
  const items = [{ text: 'Revise notes', state: 'in_progress' }];
  turn.emit({ type: 'plan', items });
  const observer = await r.bind(s.session, 'read', reader);
  const live = await observer.call('live.baseline');
  assert.deepEqual(matchTurn(live), matchTurn(receipt));
  assert.equal(live.active, true);
  assert.deepEqual(live.blocks.map(b => b.kind), ['reasoning', 'tool_execution']);
  const running = live.blocks[1];
  assert.equal(running.tool.status, 'running');
  assert.equal(running.tool.arguments_state, 'restricted');
  assert.equal(running.tool.arguments, undefined);
  assert.equal((await s.call('live.baseline')).blocks[1].tool.arguments, 'src/notes.txt');
  assert.deepEqual((await observer.state()).plan.items, items);
  assert.equal((await observer.state()).controls.can_cancel, false);
  const cursor = { epoch: live.epoch, after: live.after };
  const waiting = observer.call('live.pull', { ...cursor, wait_ms: 25000 });
  turn.emit({ ...tool, status: 'completed', output: 'edited' });
  const update = await waiting;
  assert.equal(update.frames.length, 1);
  assert.equal(update.frames[0].kind, 'tool.execution');
  const finalTool = update.frames[0].payload;
  assert.equal(finalTool.block_id, running.block_id);
  assert.equal(finalTool.tool.call_id, running.tool.call_id);
  assert.equal(finalTool.tool.status, 'completed');
  assert.equal(finalTool.availability, 'restricted');
  assert.equal(finalTool.tool.output, undefined);

  const diff = { type: 'diff', path: 'src/notes.txt' };
  turn.emit({ ...diff, oldText: 'old\n', newText: 'intermediate\n' });
  turn.emit({ ...diff, oldText: 'intermediate\n', newText: '更新\n' });
  turn.emit({ ...diff, path: '../other/outside.txt', oldText: null, newText: 'outside\n' });
  turn.emit({ type: 'text', text: 'done' });
  turn.emit({ type: 'text', text: ' ✓' });
  turn.emit({ type: 'usage', used: 54, total: 1024 });
  const more = await observer.call('live.pull', { ...cursor, after: update.next });
  assert.deepEqual(more.frames.map(f => f.kind), ['content.started', 'content.delta', 'usage.updated']);
  assert.equal(more.frames[1].payload.text, ' ✓');
  assert.equal(more.frames[2].payload.tokens.total, '54');
  turn.finish();
  const { records } = await s.settled();
  const blocks = records.find(e => e.payload.role === 'assistant').payload.blocks;
  assert.deepEqual(blocks.map(b => b.block_id), [live.blocks[0].block_id, running.block_id, more.frames[0].entity_id]);
  assert.deepEqual(blocks.map(b => b.text ?? b.tool.output), ['Inspect', 'edited', 'done ✓']);
  assert.equal(blocks[1].tool.arguments, 'src/notes.txt');
  const viewed = (await observer.history()).records.find(e => e.payload.role === 'assistant');
  assert.deepEqual(viewed.payload.blocks[1].tool, finalTool.tool);
  assert.equal(records.find(e => e.kind === 'usage.updated').payload.model_context_window, '1024');
  assert.equal((await observer.call('live.baseline')).active, false);
  assert.deepEqual(await observer.call('live.pull', cursor), { rebaseline_required: true, reason: 'turn_ended' });

  await r.restart();
  const summary = await observer.call('changes.summary', { turn_id });
  assert.equal(summary.change_id, records.find(e => e.kind === 'changes.updated').payload.change_id);
  assert.deepEqual(summary.files.map(f => f.path), [diff.path]);
  const key = { turn_id, change_id: summary.change_id, file_id: summary.files[0].file_id };
  const full = await observer.call('changes.diff', key);
  assert.match(full.diff, /-old\n\+更新\n/u);
  assert.doesNotMatch(full.diff, /intermediate|outside/);
  const inside = Buffer.from(full.diff).indexOf('更') + 1;
  const first = await observer.call('changes.diff', { ...key, max_bytes: inside });
  assert.equal(first.truncated, true);
  assert.equal(first.next_offset, String(Buffer.byteLength(first.diff)));
  const last = await observer.call('changes.diff', { ...key, offset: first.next_offset });
  assert.equal(first.diff + last.diff, full.diff);
  await s.call('changes.diff', { ...key, offset: String(inside) }, { error: 'stale_cursor' });
  await s.call('changes.diff', { ...key, change_id: 'old' }, { error: 'stale_revision' });
});

test('only the current attempt accepts steering and cancellation withdraws pending approvals', async t => {
  const r = rig(t);
  const s = await r.create();
  const { receipt, turn } = await s.begin('start');
  const active = await s.state();
  assert.equal(active.controls.can_steer, true);
  assert.equal(active.controls.can_cancel, true);
  assert.equal(active.controls.can_submit, false);
  const match = matchTurn(receipt);
  const stale = { ...match, turn_id: randomUUID() };
  const steer = { mode: 'steer', client_message_id: randomUUID(), content: [textPart('adjust')] };
  await s.submit('competing turn', { match: { head: active.head }, error: 'session_busy' });
  await s.call('session.release', {}, { error: 'session_busy' });
  await s.call('message.submit', steer, { match: { ...stale, head: active.head }, error: 'stale_revision' });
  const accepted = await s.call('message.submit', steer, { match: { ...match, head: active.head } });
  assert.deepEqual(matchTurn(accepted.receipt), match);
  assert.equal(accepted.persistence, 'ephemeral');
  assert.deepEqual(r.native.steers, ['adjust']);
  const response = turn.ask(approval);
  const [card] = (await s.call('interaction.read')).pending;
  const cancel = { attempt_id: receipt.attempt_id };
  await s.call('attempt.cancel', cancel, { match: stale, error: 'stale_revision' });
  await s.call('attempt.cancel', { attempt_id: randomUUID() }, { match, error: 'stale_revision' });
  await s.call('attempt.cancel', cancel, { match, route: { mode: 'read' }, error: 'grant_denied' });
  assert.equal(turn.signal.aborted, false);
  const stopped = await s.call('attempt.cancel', cancel, { match });
  assert.deepEqual(matchTurn(stopped.receipt), match);
  assert.equal(turn.signal.aborted, true);
  assert.equal(await response, null);
  const { records, view } = await s.settled('interrupted');
  assert.equal(view.controls.can_submit, true);
  assert.deepEqual(records.filter(e => e.kind === 'turn.changed').map(e => e.payload.status), ['running', 'interrupted']);
  await respond(s, card, { value: 'yes:one' }, { error: 'stale_revision' });
  const next = await s.begin('new attempt', { match: { head: view.head } });
  await s.call('attempt.cancel', cancel, { match, error: 'stale_revision' });
  assert.equal(next.turn.signal.aborted, false);
  next.turn.finish();
  await s.settled();
  assert.equal(r.native.prompts.length, 2);
});

test('peer, workspace, grant, binding and route must all authorize a write', async t => {
  const r = rig(t);
  const s = await r.create();
  const read = await r.bind(s.session, 'read');
  const edit = await r.bind(s.session, 'continue', editor);
  assert.equal((await read.state()).controls.can_submit, false);
  await r.send('session.create', { profile: {} }, { peer: editor, error: 'grant_denied' });
  await r.send('session.bind', { native_handle: s.session.native_handle, mode: 'continue' },
    { peer: reader, error: 'grant_denied' });
  await edit.call('session.fork_latest', {}, { error: 'grant_denied' });
  await s.call('state.read', {}, { peer: editor, error: 'grant_denied' });
  await s.call('state.read', {}, { route: { workspace_id: 'other' }, error: 'grant_denied' });
  await read.submit('upgrade read binding', { route: { mode: 'continue' }, error: 'grant_denied' });
  for (const route of [{ mode: 'read' }, { mode: undefined }, { workspace_id: 'other' }, { session: edit.binding_id }]) {
    await s.submit('denied', { route, error: 'grant_denied' });
  }
  await read.call('permission.select', permission('all'), { route: { mode: 'continue' },
    match: { entity_revision: (await s.state()).permissions.revision }, error: 'grant_denied' });
  assert.equal(r.native.opens.length, 1);
  assert.deepEqual(r.native.selections, []);
  assert.deepEqual(r.native.prompts, []);
  assert.deepEqual((await s.history()).records, []);
});

test('grant revocation retires cooling connections and prevents replay through an old binding', async t => {
  const r = rig(t);
  const s = await r.create();
  const request_id = randomUUID();
  const { turn } = await s.begin('once', { request_id });
  const grants = structuredClone(r.install.workspaces);
  grants.project.write = [editor];
  grants.project.create = [];
  await assert.rejects(r.host.update(grants), { message: 'session_busy' });
  assert.equal(turn.signal.aborted, false);
  turn.finish();
  await s.settled();
  await r.host.update(grants);
  await turn.connection.exited;
  assert.equal(r.host.processCount, 0);
  assert.equal((await s.state()).controls.can_submit, false);
  await s.submit('once', { request_id, error: 'grant_denied' });
  await s.call('session.resume', {}, { error: 'grant_denied' });
  await s.call('request.lookup', { original_request_id: request_id }, { error: 'grant_denied' });
  const revoked = structuredClone(grants);
  revoked.project.read = [reader, editor];
  await r.host.update(revoked);
  await s.call('state.read', {}, { error: 'grant_denied' });
  await s.call('history.page', {}, { route: { import: true }, error: 'grant_denied' });
  assert.deepEqual((await r.send('catalog.list')).sessions, []);
  assert.equal(r.native.connections.length, 1);
  assert.equal(r.native.prompts.length, 1);
});

test('malformed exchanges, stale heads and inconsistent media never reach the driver', async t => {
  const r = rig(t);
  const s = await r.create();
  const request = {
    method: 'host_exchange', revision: 3, request_id: randomUUID(), op: 'message.submit',
    target: { session_id: s.session_id, binding_id: s.binding_id },
    route: { workspace_id, session: s.binding_id, mode: 'continue' },
    if_match: { profile_epoch: s.manifest.profile_epoch, head: s.head },
    body: { mode: 'start', client_message_id: 'client', content: [textPart('valid')] },
  };
  for (const invalid of [
    { route: [] }, { resources: 'invalid' }, { body: { ...request.body, content: [] } },
    { body: { ...request.body, content: [{ ...textPart('invalid'), extra: true }] } },
  ]) await assert.rejects(r.host.exchange(owner, { ...request, ...invalid }), /Malformed local exchange/);
  await s.submit('stale', { match: { head: 'old' }, error: 'stale_revision' });
  await s.submit(' \n ', { error: 'unsupported_semantics' });
  await s.submit('字'.repeat(22000), { error: 'payload_too_large' });
  const image = { type: 'image', id: 'asset', resource_id: 'gateway-resource' };
  const media = {
    media_type: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  };
  const submit = (parts, resources, error = 'unsupported_semantics') => s.call('message.submit',
    { ...request.body, content: parts }, { resources, match: { head: s.head }, error });
  await submit([textPart('inspect'), image], {});
  await submit([textPart('inspect'), image], { asset: { ...media, data: 'bad!' } });
  await submit([textPart('inspect'), image, image], { asset: media });
  await submit([textPart('inspect')], { asset: media }, 'invalid_request');
  assert.equal(r.native.prompts.length, 0);
  assert.equal((await s.state()).head, s.head);
  const started = r.native.started.promise;
  await s.call('message.submit', { ...request.body, content: [textPart('inspect'), image] },
    { match: { head: s.head }, resources: { asset: media } });
  const turn = await started;
  assert.equal(turn.text, 'inspect');
  assert.deepEqual(turn.images, [{ mimeType: media.media_type, data: media.data }]);
  turn.finish();
  assert.doesNotMatch(JSON.stringify((await s.settled()).records), /iVBORw0KGgo/);
});

for (const cause of ['disconnect', 'outcome_unknown']) {
  test(cause + ' after dispatch preserves one admission and fences further writes across restart', async t => {
    const r = rig(t);
    const s = await r.create();
    const request_id = randomUUID();
    const route = { digest: alias('send once', request_id) };
    const opts = { request_id, route };
    const { receipt, turn } = await s.begin('send once', opts);
    assert.deepEqual((await s.submit('send once', opts)).receipt, receipt);
    await s.submit('changed', { request_id, error: 'conflict' });
    turn.emit({ type: 'text', text: 'partial' });
    const unanswered = turn.ask(approval);
    if (cause === 'disconnect') turn.connection.disconnect();
    else turn.fail(cause);
    assert.equal(await unanswered, null);
    const { view, checkpoint } = await s.settled('unknown');
    assert.equal(view.controls.can_submit, false);
    await r.restart();
    const recovered = await s.state();
    assert.equal(recovered.state, 'unknown');
    assert.equal(recovered.controls.can_submit, false);
    assert.equal(recovered.head, view.head);
    const lookup = { original_request_id: request_id };
    const found = await s.call('request.lookup', lookup, { route });
    assert.equal(found.found, true);
    assert.deepEqual(found.receipt, receipt);
    assert.deepEqual(found.result, await s.submit('send once', opts));
    await s.call('request.lookup', lookup, { route: { digest: 'different' }, error: 'conflict' });
    assert.deepEqual(await s.call('request.lookup', lookup, { peer: editor, route }), { found: false });
    const error = await s.submit('new turn', { match: { head: recovered.head }, error: 'outcome_unknown' });
    assert.equal(error.effect, 'unknown');
    await s.call('session.resume', {}, { error: 'outcome_unknown' });
    await r.send('session.bind', { native_handle: s.session.native_handle, mode: 'continue' }, { error: 'outcome_unknown' });
    const read = await r.bind(s.session, 'read', reader);
    assert.deepEqual((await read.history()).records.map(e => e.payload.status ?? e.payload.role),
      ['running', 'user', 'assistant', 'unknown']);
    assert.deepEqual((await s.history(checkpoint)).records, []);
    assert.equal(r.native.prompts.length, 1);
    assert.equal(r.native.connections.length, 1);
  });
}

for (const code of ['authentication_required', 'execution_failed']) {
  test(code + ' is a definite failure and leaves the session usable', async t => {
    const r = rig(t);
    const s = await r.create();
    const { turn } = await s.begin('try');
    turn.fail(code);
    const { view, records } = await s.settled('failed');
    assert.equal(view.controls.can_submit, true);
    assert.equal(records.filter(e => e.kind === 'turn.changed').length, 2);
    const retry = await s.begin('explicit retry', { match: { head: view.head } });
    retry.turn.finish();
    await s.settled();
    assert.equal(r.native.prompts.length, 2);
  });
}

test('loss of a non-resumable connection keeps history readable without silently starting over', async t => {
  const r = rig(t);
  r.native.capabilities.load = false;
  r.native.capabilities.resume = false;
  const s = await r.create();
  const { turn } = await s.begin('keep this message');
  turn.finish();
  const { view, records } = await s.settled();
  turn.connection.disconnect();
  await turn.connection.exited;
  assert.deepEqual((await s.history()).records, records);
  assert.equal((await s.state()).controls.can_submit, false);
  await s.submit('do not start over', { match: { head: view.head }, error: 'history_unavailable' });
  assert.equal(r.native.opens.length, 1);
  assert.equal(r.native.prompts.length, 1);
});

test('callbacks from a lost connection cannot inject output or approvals into a resumed turn', async t => {
  const r = rig(t);
  const s = await r.create();
  const [old] = r.native.connections;
  old.disconnect();
  await old.exited;
  const { turn } = await s.begin('resume');
  assert.notEqual(turn.connection, old);
  old.onEvent({ type: 'text', text: 'stale output' });
  const stale = old.request(approval);
  turn.emit({ type: 'text', text: 'current output' });
  assert.deepEqual((await s.call('interaction.read')).pending, []);
  assert.deepEqual((await s.call('live.baseline')).blocks.map(b => b.text), ['current output']);
  turn.finish();
  const { records } = await s.settled();
  assert.equal(await stale, null);
  assert.doesNotMatch(JSON.stringify(records), /stale output/);
});

test('command output on either side of a tool retains stream order in the live and durable views', async t => {
  const r = rig(t);
  const s = await r.create();
  const { items } = await s.call('input.candidates', { kind: 'command', query: '/rev' });
  assert.deepEqual(items.map(item => item.id), ['review']);
  const match = { head: s.head };
  await s.call('command.invoke', { command_id: 'unknown', arguments: '' }, { match, error: 'unsupported_capability' });
  const started = r.native.started.promise;
  await s.call('command.invoke', { command_id: 'review', arguments: 'src' }, { match });
  const turn = await started;
  assert.equal(turn.text, '/review src');
  assert.equal(turn.commandId, 'review');
  assert.equal(turn.commandArgs, 'src');
  const tool = { type: 'tool', id: 'search', name: 'search' };
  turn.emit({ type: 'text', text: 'Looking up references.' });
  turn.emit({ ...tool, status: 'running' });
  turn.emit({ ...tool, status: 'failed', output: 'No match.' });
  turn.emit({ type: 'text', text: 'None found.' });
  const live = await s.call('live.baseline');
  turn.finish();
  const { records } = await s.settled();
  const message = records.find(e => e.payload.role === 'assistant');
  for (const blocks of [live.blocks, message.payload.blocks]) {
    assert.deepEqual(blocks.map(b => b.text ?? b.tool.status), ['Looking up references.', 'failed', 'None found.']);
  }
  assert.equal(r.native.prompts.length, 1);
});

test('inventory before a picker grant stays private and imports on the first exact grant', async t => {
  const r = rig(t);
  r.native.capabilities.readOnlyReplay = true;
  const known = { cwd:r.root, title:'Native thread', config, history:[
    {role:'user', text:'prompt'}, {role:'assistant', text:'reply'},
  ] };
  r.native.sessions.set('outside', known);
  const grants = r.install.workspaces;
  await r.host.update({});
  const roots = await r.host.inventory();
  assert.deepEqual(roots, [{path:r.root, count:1}]);
  assert.deepEqual((await r.send('catalog.list')).sessions, []);
  assert.equal(r.native.opens.length, 0);
  await r.host.update(grants);
  const {sessions} = await r.send('catalog.list', {}, {peer:reader});
  assert.equal(sessions.length, 1);
  const view = await r.bind(sessions[0], 'read', reader);
  assert.equal(r.host.processCount, 0);
  assert.deepEqual((await view.history()).records.map(r => r.payload.blocks[0].text), ['prompt','reply']);
  assert.equal(r.native.prompts.length, 0);
  assert.equal(r.native.selections.length, 0);
  await r.host.update(grants);
  assert.equal((await r.send('catalog.list')).sessions.length, 1);
  const same = await r.bind(sessions[0]);
  assert.equal(same.session_id, view.session_id);
  assert.equal((await same.history()).records.length, 2);
});

test('a read binding never opens a writable session when the driver cannot replay passively', async t => {
  const r = rig(t);
  r.native.sessions.set('private', {cwd:r.root, title:'No passive replay', config, history:[]});
  await r.host.inventory();
  const [item] = (await r.send('catalog.list', {}, {peer:reader})).sessions;
  await r.send('session.bind', { native_handle:item.native_handle, mode:'read' },
    {peer:reader, error:'history_unavailable'});
  assert.equal(r.native.opens.length, 0);
  assert.equal(r.host.processCount, 0);
});

test('closing the host cancels an in-flight native inventory without importing incomplete pages', async t => {
  const r = rig(t);
  const entered = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {
      ...driver,
      list:() => new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(failure('cancelled')), {once:true});
        entered.resolve();
      }),
    };
  };
  const scan = assert.rejects(r.host.inventory(), {code:'cancelled'});
  await entered.promise;
  await r.restart();
  await scan;
  assert.equal((await r.send('catalog.list')).sessions.length, 0);
});

test('only one recoverable agent stays warm after switching idle sessions', async t => {
  const r = rig(t);
  const first = await r.create();
  const connection = r.native.connections[0];
  const second = await r.create();
  await connection.exited;
  assert.equal(r.host.processCount, 1);
  assert.equal((await first.state()).occupancy, 'detached_idle');
  assert.equal((await second.state()).occupancy, 'managed_cooling');
  await first.call('session.resume');
  await r.native.connections[1].exited;
  assert.equal(r.host.processCount, 1);
  assert.equal(r.native.opens.at(-1).id, r.native.opens[0].id ?? [...r.native.sessions.keys()][0]);
});

test('a foreground Hermes launch stops a competing inventory before starting another runtime', {timeout:10000}, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const r = rig(t,'hermes','0.22.7+395.g36b29e8');
  const scan = await holdInventoryExit(r);
  const ordering = [];
  scan.signal.addEventListener('abort', () => ordering.push('stop'), {once:true});
  const connect = r.host.connect;
  r.host.connect = options => {
    ordering.push('launch');
    return connect(options);
  };
  let session;
  try {
    session = await r.create();
    assert.deepEqual(ordering,['stop','launch']);
    assert.equal(r.host.processCount,2);
  } finally { await scan.finish(); }
  assert.equal(r.host.processCount,1);
  assert.equal((await session.state()).occupancy,'managed_cooling');
});

for (const op of ['session.bind','session.resume']) {
  test('a cold Hermes ' + op + ' excludes a new inventory through replay', async t => {
    const r = rig(t,'hermes','0.22.7+395.g36b29e8');
    r.native.capabilities.readOnlyReplay = true;
    const s = await r.create();
    await s.call('session.release');
    await r.host.inventory();
    const before = r.native.connections.length;
    const connect = r.host.connect;
    r.host.connect = async options => {
      const driver = await connect(options);
      return {...driver, open:async input => {
        const loaded = await driver.open(input);
        await assert.rejects(r.host.inventory(), {message:'session_busy'});
        return loaded;
      }};
    };
    if (op === 'session.bind') await r.bind(s.session);
    else await s.call(op);
    assert.equal(r.native.connections.length, before + 1);
    assert.equal(r.native.opens.at(-1).replay, true);
    assert.equal((await s.state()).occupancy, 'managed_cooling');
  });
}

// Acknowledging cancellation and closing stdin do not prove process exit.
async function holdInventoryExit(r) {
  const entered = Promise.withResolvers(), stopped = Promise.withResolvers(), exit = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async ({signal}) => ({
    capabilities:{list:true}, close:stopped.resolve, exited:exit.promise,
    list:() => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(failure('cancelled')), {once:true});
      entered.resolve(signal);
    }),
  });
  const scan = assert.rejects(r.host.inventory(), {code:'cancelled'});
  const signal = await entered.promise;
  r.host.connect = connect;
  return {signal, stopped:stopped.promise, async finish() {
    r.host.abortInventory();
    exit.resolve();
    await scan;
  }};
}

test('Hermes resumes a closing session in its own slot while inventory exits', {timeout:10000}, async t => {
  const r = rig(t,'hermes','0.22.7+395.g36b29e8');
  const release = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, async close() { await release.promise; await driver.close(); }};
  };
  const s = await r.create();
  r.host.connect = connect;
  const other = await r.create(); // Starts retiring the previous idle session.
  await other.call('session.release');
  const scan = await holdInventoryExit(r);
  try {
    const opening = s.call('session.resume');
    await scan.stopped;
    release.resolve();
    await opening;
    assert.equal(r.host.processCount, 2);
    assert.equal(r.native.opens.length, 3);
  } finally {
    release.resolve();
    await scan.finish();
  }
});

test('Hermes waits for the last slot without disturbing an active session', {timeout:10000}, async t => {
  const r = rig(t,'hermes','0.22.7+395.g36b29e8');
  const s = await r.create();
  const scan = await holdInventoryExit(r);
  let turn, creating;
  try {
    ({turn} = await s.begin('keep running'));
    creating = r.create();
    await scan.stopped;
    assert.equal(r.host.processCount, 2);
    assert.equal(r.native.connections.length, 1);
  } finally { await scan.finish(); }
  await creating;
  assert.equal(r.host.processCount, 2);
  assert.equal(r.native.connections.length, 2);
  assert.equal(turn.connection.signal.aborted, false);
  turn.finish();
  await s.settled();
});

for (const [cause, error] of [['abort','timeout'], ['deadline','timeout'],
  ['exit timeout','backpressure'], ['shutdown','gateway_unavailable']]) {
  test('Hermes inventory slot wait ends on ' + cause, {timeout:10000}, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const r = rig(t,'hermes','0.22.7+395.g36b29e8');
    const s = await r.create();
    const scan = await holdInventoryExit(r);
    const controller = new AbortController();
    let closing;
    try {
      const deadlineMs = cause === 'deadline' ? performance.now() + 1000 : undefined;
      const creating = r.send('session.create', {profile:{}}, {signal:controller.signal, deadlineMs, error});
      await scan.stopped;
      if (cause === 'abort') controller.abort();
      else if (cause === 'shutdown') closing = r.restart();
      else t.mock.timers.tick(cause === 'deadline' ? 1000 : 4000);
      assert.equal((await creating).effect, 'none');
      if (!closing) {
        assert.equal(r.host.processCount, 2);
        assert.equal((await s.state()).occupancy, 'managed_cooling');
      }
    } finally {
      await scan.finish();
      await closing;
    }
    assert.equal(r.native.connections.length, 1);
  });
}

test('a native session listing shares the process budget with active sessions', async t => {
  const r = rig(t);
  const entered = Promise.withResolvers(), ready = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, list:async () => {
      entered.resolve();
      await ready.promise;
      return {items:[]};
    }};
  };
  const listing = r.host.inventory();
  try {
    await entered.promise;
    const s = await r.create();
    const {turn} = await s.begin('one active native process');
    await r.send('session.create', {profile:{}}, {error:'backpressure'});
    assert.equal(r.native.connections.length,2);
    assert.equal(r.host.processCount,2);
    turn.finish();
    await s.settled();
  } finally {
    ready.resolve();
    await listing;
  }
  assert.equal(r.host.processCount,1);
});

test('all native permission pages, including choices beyond 1,024, are selectable', async t => {
  const r = rig(t);
  const permissions = Array.from({length:1031}, (_, i) => ({id:'team-' + i, label:'Team ' + i}));
  r.native.initial = {...config, permissions, permission:permissions[0].id};
  const s = await r.create();
  assert.ok(s.manifest.operations['interaction.respond'].kinds.includes('request_user_input'));
  const items = [];
  let page, current;
  do {
    const directory = await s.call('permission.list', {limit:64, ...(page && {page})});
    current = directory.current;
    items.push(...directory.items);
    page = directory.next;
  } while (page);
  assert.deepEqual(items.map(i => i.id), permissions.map(i => i.id));
  const last = items.at(-1).id;
  const result = await s.call('permission.select', permission(last), {match:{entity_revision:current.revision}});
  assert.equal(result.current.preset_id,last);
});

test('a restricted argument replacement clears previous details in both live and committed output', async t => {
  const r = rig(t);
  const s = await r.create();
  const {turn} = await s.begin('revised tool');
  const tool = {type:'tool', id:'task', name:'Read'};
  turn.emit({...tool,status:'pending',input:'obsolete.txt'});
  turn.emit({...tool,status:'running',inputRestricted:true});
  turn.emit({...tool,status:'cancelled'});
  const live = await s.call('live.baseline');
  turn.finish();
  const {records} = await s.settled();
  for (const blocks of [live.blocks,records.find(row => row.payload.role === 'assistant').payload.blocks]) {
    const result = blocks.find(block => block.tool).tool;
    assert.equal(result.status,'cancelled');
    assert.equal(result.arguments_state,'restricted');
    assert.ok(!Object.hasOwn(result,'arguments'));
  }
});

test('Copilot local compaction cannot turn an empty draft into a lost native task', async t => {
  const r = rig(t,'copilot','1.0.129');
  r.native.initial.commands = [{id:'compact'}];
  const s = await r.create();
  const start = r.native.started.promise;
  await s.call('context.compact',{},{match:{head:s.head}});
  const compact = await start;
  compact.emit({type:'text',text:'Nothing to compact.'});
  compact.finish();
  const before = await s.settled();
  await s.call('session.release');
  r.native.sessions.clear();
  await r.restart();
  const [item] = (await r.send('catalog.list')).sessions;
  const restored = await r.bind(item);
  await restored.call('session.resume');
  assert.equal(r.native.opens.at(-1).id,undefined);
  assert.deepEqual((await restored.history()).records,before.records);
  const {turn} = await restored.begin('first prompt');
  turn.finish();
  await restored.settled();
  await restored.call('session.release');
  r.native.sessions.clear();
  await restored.call('session.resume',{}, {error:'not_found'});
  assert.equal(r.native.prompts.length,2);
});

test('Copilot command rename is hidden until dispatch and confirmed only once', async t => {
  const r = rig(t,'copilot','1.0.129');
  r.native.initial.commandRename = 'rename';
  const s = await r.create();
  const enabled = async () => (await s.state()).capabilities.operations['session.rename']?.enabled === true;
  assert.equal(await enabled(),false);
  await s.call('session.rename',{title:'Draft'},{error:'unsupported_capability'});
  const {turn} = await s.begin('first turn');
  turn.finish();
  await s.settled();
  assert.equal(await enabled(),true);
  const opts = {request_id:randomUUID()};
  const rename = () => s.call('session.rename',{title:'新标题'},opts);
  const response = await rename();
  assert.equal(response.title,'新标题');
  assert.deepEqual(await rename(),response);
  assert.deepEqual(r.native.titles,['新标题']);
  const draft = await r.create();
  assert.ok(!(await draft.state()).capabilities.operations['session.rename']?.enabled);
});

test('native session rename stores the returned title and never replays the operation', async t => {
  const r = rig(t);
  r.native.capabilities.rename = true;
  const s = await r.create();
  const opts = {request_id:randomUUID()};
  const renamed = await s.call('session.rename', {title:'  Native title  '},opts);
  assert.equal(renamed.title,'Native title');
  assert.deepEqual(await s.call('session.rename', {title:'  Native title  '},opts),renamed);
  assert.equal((await r.send('catalog.list')).sessions[0].title,renamed.title);
  const {turn} = await s.begin('first turn');
  await s.call('session.rename',{title:'while busy'},{error:'session_busy'});
  turn.finish();
  await s.settled();
  await s.call('session.release');
  await r.restart();
  assert.equal((await r.send('catalog.list')).sessions[0].title,renamed.title);
  assert.deepEqual(r.native.titles,['  Native title  ']);
});

test('an uncertain selection keeps a newly observed preset without confirming or retrying the write', async t => {
  const r = rig(t);
  const s = await r.create();
  const [connection] = r.native.connections;
  const before = (await s.state()).permissions;
  const opts = { request_id:randomUUID(), match:{entity_revision:before.revision}, error:'outcome_unknown' };
  r.native.confirm = (_kind, _id, current) => {
    connection.onEvent({type:'config', config:{...current, permission:'custom:team'}});
    throw Object.assign(failure('outcome_unknown'), {currentObserved:true});
  };
  const error = await s.call('permission.select', permission('all'), opts);
  assert.equal(error.effect,'unknown');
  assert.equal(Object.hasOwn(error,'currentObserved'),false);
  const after = (await s.state()).permissions;
  assert.equal(after.preset_id,'custom:team');
  assert.equal(after.live,true);
  assert.notEqual(after.revision,before.revision);
  assert.deepEqual((await s.call('permission.list')).current,after);
  assert.deepEqual(await s.call('permission.select',permission('all'),opts),error);
  assert.deepEqual(r.native.selections,[['permission','all']]);
  await r.restart();
  const rebound = await r.bind(s.session);
  const cached = (await rebound.state()).permissions;
  assert.equal(cached.preset_id,'custom:team');
  assert.equal(cached.source,'cached');
  assert.equal(cached.revision,after.revision);
});

test('command-only updates and absent observations cannot validate a previous model or effort', async t => {
  const r = rig(t);
  const s = await r.create();
  const [connection] = r.native.connections;
  const body = {scope:'session',provider_id:'remote',model_id:'lab/large'};
  for (const commandOnly of [true,false]) {
    const before = (await s.state()).model;
    assert.equal(before.model_id,'small');
    r.native.confirm = (_kind, _id, current) => {
      if (commandOnly) connection.onEvent({type:'config',config:{...current,commands:[{id:'help'}]}});
      throw Object.assign(failure('outcome_unknown'), {currentObserved:!commandOnly});
    };
    await s.call('model.select',body,{match:{entity_revision:before.revision},error:'outcome_unknown'});
    const state = await s.state();
    assert.equal(state.model.model_id,null);
    assert.equal(state.model.reasoning_effort,null);
    assert.equal(state.model.source,'unknown');
    assert.equal(state.permissions.preset_id,'ask');
    assert.deepEqual((await s.call('model.list')).models.map(m => m.model_id),['small','lab/large']);
    connection.onEvent({type:'config',config});
  }
});

for (const [agent,version] of [['cline','3.0.77'], ['copilot','1.0.129'], ['minimax-code','0.9.2']]) {
  test(agent + ' recreates an unsent draft and pins the first dispatched task through release', async t => {
    const r = rig(t,agent,version);
    const s = await r.create();
    await s.call('session.release');
    r.native.sessions.clear(); // The native session/new ID was only in memory.
    await s.call('session.resume');
    assert.equal(r.native.opens.at(-1).id,undefined);
    const [task] = r.native.sessions.keys();
    const {turn} = await s.begin('first prompt');
    turn.finish();
    await s.settled();
    await s.call('session.release');
    await s.call('session.resume');
    assert.equal(r.native.opens.at(-1).id,task);
    assert.equal(r.native.prompts.length,1);
    await s.call('session.release');
    r.native.sessions.clear();
    await s.call('session.resume',{}, {error:'not_found'});
    assert.equal(r.native.opens.at(-1).id,task);
    assert.equal(r.native.prompts.length,1);
  });
}

for (const [field,changed] of Object.entries({
  model:'remote/lab/large',reasoning:'high',permission:'all',mode:'build',
})) {
  test('cold restore re-observes a changed ' + field + ' before forwarding any message', async t => {
    const r = rig(t);
    const s = await r.create();
    const [native] = r.native.sessions.values();
    await s.call('session.release');
    native.config[field] = changed;
    await s.submit('do not send with reset settings');
    const {view,records} = await s.settled('failed');
    assert.ok(records.some(row => row.kind === 'gap.recorded' && row.payload.code === 'stale_revision'));
    assert.equal(r.native.prompts.length,0);
    assert.equal(r.native.selections.length,0);
    if (field === 'mode') assert.equal(view.mode.mode_id,changed);
    if (field === 'permission') assert.equal(view.permissions.preset_id,changed);
    if (field === 'model') assert.equal(view.model.model_id,'lab/large');
    if (field === 'reasoning') assert.equal(view.model.reasoning_effort,changed);
    const {turn} = await s.begin('send with the reviewed settings',{match:{head:view.head}});
    assert.equal(turn.config[field],changed);
    turn.finish();
    await s.settled();
    assert.equal(r.native.prompts.length,1);
  });
}

const imagePrompt = (s,error='unsupported_semantics') => s.call('message.submit',{
  mode:'start',client_message_id:randomUUID(),content:[textPart('inspect'),
    {type:'image',id:'asset',resource_id:'gateway-resource'}],
},{match:{head:s.head},resources:{asset:{media_type:'image/png',data:'YWJj'}},error});

test('a cleared native title survives the first turn and a new adapter process', async t => {
  const r = rig(t);
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, async open(input) { return {...await driver.open(input),title:'Existing'}; }};
  };
  const s = await r.create();
  const current = async () => (await r.send('catalog.list')).sessions[0].title;
  assert.equal(s.session.title,'Existing');
  const {onEvent} = r.native.connections[0];
  onEvent({type:'title',title:'New title'});
  onEvent({type:'title'});
  assert.equal(await current(),'New title');
  onEvent({type:'title',title:null});
  assert.equal(await current(),'New conversation');
  const {turn} = await s.begin('Keep the title cleared');
  turn.finish();
  await s.settled();
  await r.restart();
  assert.equal(await current(),'New conversation');
});

test('Cline 3.0.77 exposes Plan and Act on drafts and keeps live approval choices on saved tasks', async t => {
  const r = rig(t,'cline','3.0.77');
  const s = await r.create();
  const draft = await s.state();
  const selectMode = (state,mode_id,opts) => s.call('mode.select',{scope:'session',mode_id},
    {match:{entity_revision:state.mode.revision},...opts});
  await selectMode(draft,'build');
  const {turn} = await s.begin('Start a task');
  turn.finish();
  const {view} = await s.settled();
  assert.equal(view.mode.mode_id,'build');
  assert.ok(!view.capabilities.operations['mode.select']?.enabled);
  assert.ok((await s.call('mode.list')).items.every(v => !v.selectable));
  await selectMode(view,'plan',{error:'unsupported_capability'});
  assert.deepEqual(r.native.selections,[['mode','build']]);
  await s.call('permission.select',permission('all'),{match:{entity_revision:view.permissions.revision}});
  assert.equal((await s.state()).permissions.preset_id,'all');
  await s.call('session.release');
  await s.call('session.resume');
  await selectMode(await s.state(),'plan',{error:'unsupported_capability'});
  const other = await r.create();
  assert.equal((await other.state()).capabilities.operations['mode.select'].enabled,true);
  assert.equal((await r.send('host.describe')).hosts[0].operations['mode.select'].enabled,true);
});

test('Cline 3.0.77 does not advertise or silently drop images even after cached discovery', async t => {
  const r = rig(t,'cline','3.0.77');
  const { Journal } = await import('@rovewire-labs/common/journal');
  const key = alias(r.install.agent,r.install.installationId);
  await r.restart(() => {
    const journal = new Journal(join(r.install.state,key+'.sqlite'));
    try { journal.remember({images:true},'features',r.install.version); }
    finally { journal.close(); }
  });
  assert.deepEqual(r.host.capabilities.content,['text']);
  const s = await r.create();
  assert.deepEqual(s.manifest.content,['text']);
  assert.equal(s.manifest.operations['resource.begin'].enabled,false);
  await imagePrompt(s);
  assert.equal(r.native.prompts.length,0);
  const {turn} = await s.begin('text only');
  turn.finish();
  await s.settled();
});

test('an observed model input restriction belongs to the session and does not leak through the host profile', async t => {
  const r = rig(t,'zcode');
  r.native.initial.imageInput = false;
  const text = await r.create();
  const first = await text.state();
  assert.equal(first.model.image_input,false);
  assert.deepEqual(first.capabilities.content,['text','image']);
  await imagePrompt(text);
  assert.equal(r.native.prompts.length,0);
  r.native.initial.imageInput = true;
  const vision = await r.create();
  assert.equal((await vision.state()).model.image_input,true);
  assert.equal((await text.state()).model.image_input,false);
  assert.equal((await vision.state()).profile_epoch,first.profile_epoch);
});

test('owner shutdown does not turn a lost native result into a confirmed cancellation', async t => {
  const r = rig(t);
  const started = Promise.withResolvers();
  const connect = r.native.connect;
  r.native.connect = async options => {
    const driver = await connect(options);
    driver.prompt = ({onDispatch}) => new Promise((_,reject) => {
      onDispatch();
      started.resolve();
      options.signal.addEventListener('abort',() => reject(failure('cancelled')),{once:true});
    });
    return driver;
  };
  await r.restart();
  const s = await r.create();
  await s.submit('do not retry on transport loss');
  await started.promise;
  await r.restart();
  const {view} = await s.settled('unknown');
  assert.equal(view.controls.can_submit,false);
  await s.submit('another prompt',{match:{head:view.head},error:'outcome_unknown'});
});

test('a local frame rejection before native dispatch leaves a recoverable failure', async t => {
  const r = rig(t);
  const connect = r.native.connect;
  let full = true;
  r.native.connect = async options => {
    const driver = await connect(options);
    const prompt = driver.prompt;
    driver.prompt = input => {
      if (full) throw failure('payload_too_large');
      return prompt(input);
    };
    return driver;
  };
  await r.restart();
  const s = await r.create();
  await s.submit('first');
  const {view, records} = await s.settled('failed');
  assert.ok(records.some(row => row.payload.code === 'payload_too_large'));
  assert.equal(view.controls.can_submit,true);
  assert.equal(r.native.prompts.length,0);
  full = false;
  const {turn} = await s.begin('smaller prompt',{match:{head:view.head}});
  turn.finish();
  await s.settled();
});

test('an expired cold create never reaches the native session or retries the same request', async t => {
  const r = rig(t);
  const owner = new AbortController();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    owner.abort();
    return driver;
  };
  const request_id = randomUUID();
  const request = {profile:{}};
  const error = await r.send('session.create',request,{signal:owner.signal,request_id,error:'timeout'});
  assert.equal(error.effect,'none');
  r.host.connect = connect;
  await r.send('session.create',request,{request_id,error:'timeout'});
  assert.equal(r.native.opens.length,0);
  await r.create();
  assert.equal(r.native.opens.length,1);
});

test('an expired cold selection, rename or resume cannot mutate the reopened session', async t => {
  const r = rig(t);
  r.native.capabilities.rename = true;
  const s = await r.create();
  const match = {entity_revision:(await s.state()).permissions.revision};
  await s.call('session.release');
  const connect = r.host.connect;
  for (const [op,body] of [['permission.select',permission('all')], ['session.rename',{title:'Test'}], ['session.resume',{}]]) {
    const controller = new AbortController();
    r.host.connect = async options => {
      const driver = await connect(options);
      const open = driver.open;
      driver.open = async input => {
        const result = await open(input);
        controller.abort();
        return result;
      };
      return driver;
    };
    const opts = {request_id:randomUUID(),error:'timeout', ...(op === 'permission.select' && {match})};
    assert.equal((await s.call(op,body,{...opts,signal:controller.signal})).effect,'none');
    r.host.connect = connect;
    await s.call(op,body,opts);
  }
  assert.deepEqual(r.native.selections,[]);
  assert.deepEqual(r.native.titles,[]);
  await s.call('session.resume');
  assert.equal((await s.state()).permissions.preset_id,'ask');
});

test('a dispatched native create survives expiry but an additional model write does not', async t => {
  const r = rig(t);
  const connect = r.host.connect;
  for (const select of [false,true]) {
    const controller = new AbortController();
    r.host.connect = async options => {
      const driver = await connect(options);
      const open = driver.open;
      driver.open = input => {
        input.onDispatch();
        controller.abort();
        assert.equal(options.signal.aborted,false);
        return open(input);
      };
      return driver;
    };
    const request = {profile:{},...(select && {provider_id:'remote', model_id:'lab/large'})};
    const opts = {request_id:randomUUID(),route:{digest:alias(request)},...(select && {error:'outcome_unknown'})};
    const reply = await r.send('session.create',request,{...opts,signal:controller.signal});
    if (select) assert.equal(reply.effect,'unknown');
    else assert.equal(reply.receipt.state,'completed');
    const again = await r.send('session.create',request,opts);
    assert.deepEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(reply)));
  }
  assert.equal(r.native.sessions.size,2);
  assert.equal(r.native.selections.length,0);
});

test('a failed open keeps its receipt while a stuck native process drains', async t => {
  const r = rig(t);
  const closing = Promise.withResolvers(), exit = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, open:async () => { throw failure('authentication_required'); },
      async close() {
        closing.resolve();
        await exit.promise;
        await driver.close();
        throw failure('unavailable');
      }};
  };
  const opts = {request_id:randomUUID(), error:'authentication_required'};
  const send = () => r.send('session.create', {profile:{}}, opts);
  const opening = send();
  await closing.promise;
  try {
    // Complete the microtasks for the request without releasing the child.
    const yielded = new Promise(resolve => setImmediate(() => resolve('blocked')));
    const result = await Promise.race([opening, yielded]);
    assert.notEqual(result, 'blocked');
    assert.deepEqual(await send(), result);
    assert.equal(r.native.connections.length, 1);
    assert.equal(r.host.processCount, 1);
  } finally {
    exit.resolve();
    await r.native.connections[0].exited;
    await opening.catch(() => {});
  }
  assert.equal(r.host.processCount, 0);
});

test('cancel while resuming ends the opening child without starting a prompt', {timeout:12000}, async t => {
  const r = rig(t);
  const opening = Promise.withResolvers();
  const connect = r.native.connect;
  r.native.connect = async options => {
    const driver = await connect(options);
    const open = driver.open;
    driver.open = params => !params.id ? open(params) : new Promise((_,reject) => {
      opening.resolve();
      options.signal.addEventListener('abort',() => reject(failure('unavailable')),{once:true});
    });
    return driver;
  };
  await r.restart();
  const s = await r.create();
  await s.call('session.release');
  const {receipt} = await s.submit('cancel this cold start');
  await opening.promise;
  await s.call('attempt.cancel',{attempt_id:receipt.attempt_id},{match:matchTurn(receipt)});
  const {view} = await s.settled('interrupted');
  assert.equal(view.controls.can_submit,true);
  assert.equal(r.native.prompts.length,0);
  assert.equal(r.host.processCount,0);
});

test('eviction keeps the old session managed until its native process exits', {timeout:12000}, async t => {
  const r = rig(t);
  const draining = Promise.withResolvers(), release = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    if (r.native.connections.length !== 1) return driver;
    return {...driver, async close() {
      draining.resolve();
      await release.promise;
      return driver.close();
    }};
  };
  const first = await r.create();
  const [old] = r.native.connections;
  const catalogEntry = async () => (await r.send('catalog.list')).sessions.find(
    item => item.native_handle === first.session.native_handle);
  try {
    const second = await r.create();
    await draining.promise;
    const closing = await first.state();
    assert.equal(r.host.processCount, 2);
    assert.equal(closing.occupancy, 'managed_cooling');
    assert.equal((await catalogEntry()).occupancy, 'managed_cooling');
    assert.equal(closing.model.source, 'cached');
    assert.equal(closing.controls.can_release, false);
    assert.equal(closing.controls.can_submit, false);
    assert.equal((await second.state()).controls.can_submit, true);
  } finally {
    release.resolve();
  }
  await old.exited;
  const detached = await first.state();
  assert.equal(r.host.processCount, 1);
  assert.equal(detached.occupancy, 'detached_idle');
  assert.equal((await catalogEntry()).occupancy, 'detached_idle');
  assert.equal(detached.controls.can_submit, true);
  assert.equal(detached.controls.can_release, false);
});

test('a native create still selecting its initial model cannot be imported as a second writer', async t => {
  const r = rig(t);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  r.native.confirm = async (kind, id, current) => {
    entered.resolve();
    await resume.promise;
    return { ...current, [kind]:id };
  };
  const creating = r.create({provider_id:'remote', model_id:'lab/large'});
  await entered.promise;
  try {
    assert.equal(r.native.sessions.size, 1);
    await assert.rejects(r.host.inventory(), error => error.message === 'session_busy');
  } finally { resume.resolve(); }
  const s = await creating;
  await r.host.inventory();
  const {sessions} = await r.send('catalog.list');
  assert.deepEqual(sessions.map(entry => entry.native_handle), [s.session.native_handle]);
});

test('an earlier listing cannot import a native ID before the creator has committed', async t => {
  const r = rig(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const selecting = Promise.withResolvers(), chosen = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, async list(input) {
      entered.resolve();
      await release.promise;
      return driver.list(input);
    }};
  };
  r.native.confirm = async (kind, id, current) => {
    selecting.resolve();
    await chosen.promise;
    return { ...current, [kind]:id };
  };
  const scan = r.host.inventory();
  await entered.promise;
  const creating = r.create({provider_id:'remote', model_id:'lab/large'});
  await selecting.promise;
  release.resolve();
  try {
    await assert.rejects(scan, error => error.message === 'session_busy');
    await assert.rejects(r.host.update(r.install.workspaces), error => error.message === 'session_busy');
  } finally { chosen.resolve(); }
  await creating;
  await r.host.update(r.install.workspaces);
  assert.equal((await r.send('catalog.list')).sessions.length, 1);
});

test('cancel can reach the native turn while a steering acknowledgement is pending', async t => {
  const r = rig(t);
  const connect = r.host.connect;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, async steer(text) {
      await driver.steer(text);
      entered.resolve();
      await release.promise;
    }};
  };
  const s = await r.create();
  const {turn, receipt} = await s.begin('start');
  const active = await s.state(), match = matchTurn(receipt);
  const steering = s.call('message.submit',
    {mode:'steer', client_message_id:randomUUID(), content:[textPart('change direction')]},
    {match:{...match, head:active.head}});
  await entered.promise;
  try {
    const pending = await s.state();
    assert.equal(pending.controls.can_cancel, true);
    const {receipt:cancel} = await s.call('attempt.cancel',{attempt_id:receipt.attempt_id},{match});
    assert.equal(cancel.state, 'accepted');
    assert.equal(turn.signal.aborted, true);
    assert.equal(pending.controls.can_steer, false);
  } finally { release.resolve(); }
  assert.equal((await steering).receipt.state, 'accepted');
  await s.settled('interrupted');
  assert.deepEqual(r.native.steers,['change direction']);
});

test('an explicit empty plan clears the previous turn and stays cleared after restart', async t => {
  const r = rig(t);
  const s = await r.create();
  const first = await s.begin('plan it');
  const items = [{text:'One task', state:'in_progress'}];
  first.turn.emit({type:'plan', items});
  first.turn.finish();
  const {view} = await s.settled();
  assert.deepEqual(view.plan.items, items);
  const next = await s.begin('clear it', {match:{head:view.head}});
  next.turn.emit({type:'plan', items:[]});
  assert.equal((await s.state()).plan, undefined);
  next.turn.finish();
  assert.equal((await s.settled()).view.plan, undefined);
  await r.restart();
  const reopened = await r.bind(s.session, 'read', reader);
  assert.equal((await reopened.state()).plan, undefined);
});

test('a cold connection still opening cannot present cached choices as live', async t => {
  const r = rig(t);
  const s = await r.create();
  await s.call('session.release');
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, async open(input) {
      entered.resolve();
      await resume.promise;
      return driver.open(input);
    }};
  };
  const opening = s.call('session.resume');
  await entered.promise;
  let during;
  try { during = await s.state(); }
  finally { resume.resolve(); }
  await opening;
  assert.equal(during.model.source, 'cached');
  assert.equal(during.permissions.live, false);
  assert.equal(during.mode.source, 'cached');
  assert.equal((await s.state()).permissions.live, true);
});

test('a new executable version can reopen an existing conversation before discovery', async t => {
  const r = rig(t);
  const s = await r.create();
  await r.restart(() => { r.install.version = '1.1.0'; });
  const reopened = await r.bind(s.session);
  const view = await reopened.state();
  assert.equal(view.controls.can_submit, true);
  assert.equal(view.capabilities.operations['session.resume'].enabled, true);
  assert.equal(r.native.opens.length, 2);
  assert.equal(r.native.prompts.length, 0);
});

test('Cline cannot send a restored prompt to a different provider with the same model ID', async t => {
  const r = rig(t,'cline','3.0.77');
  r.native.initial.provider = 'original';
  const s = await r.create();
  const {turn} = await s.begin('first');
  turn.finish();
  const {view} = await s.settled();
  assert.equal(view.model.provider_id,'original');
  await s.call('session.release');
  const [native] = r.native.sessions.values();
  native.config.provider = 'other';
  await s.submit('check the provider before sending',{match:{head:view.head}});
  const changed = await s.settled('failed');
  assert.equal(changed.view.model.provider_id,'other');
  assert.equal(changed.view.model.model_id,view.model.model_id);
  assert.notEqual(changed.view.model.revision,view.model.revision);
  assert.ok(changed.records.some(row => row.payload.code === 'stale_revision'));
  assert.equal(r.native.prompts.length,1);
});

const detachedQuestion = {kind:'question', background:true, title:'Pick a format',
  questions:[{id:'format', label:'Format', options:[{id:'md',label:'Markdown'}]}]};
const detachedAnswer = {answers:[{id:'format',selected_ids:['md']}]};

test('a detached question belongs to the original writer and survives cooling and a later cancellation', async t => {
  const r = rig(t,'kimi-code','2.11.0');
  const s = await r.create();
  const other = await r.bind(s.session,'continue',editor);
  const {turn,receipt} = await s.begin('ask in background');
  const answer = turn.ask(detachedQuestion);
  turn.finish();
  const {view} = await s.settled();
  assert.equal(view.pending_interactions_summary.blocking,false);
  assert.equal(view.controls.can_submit,true);
  assert.equal(view.controls.can_respond,true);
  assert.equal((await other.state()).controls.can_respond,false);
  await other.call('interaction.read',{}, {error:'grant_denied'});
  await other.call('session.release',{}, {error:'session_busy'});
  const {pending:[card]} = await s.call('interaction.read');
  await respond(other,card,detachedAnswer,{error:'stale_revision'});
  assert.deepEqual(matchTurn(card),matchTurn(receipt));
  const second = await r.create();
  assert.equal(r.host.processCount,2);
  await second.call('session.release');
  const next = await s.begin('next', {match:{head:view.head}});
  const foreground = next.turn.ask({...detachedQuestion, background:false});
  await s.call('attempt.cancel',{attempt_id:next.receipt.attempt_id},{match:matchTurn(next.receipt)});
  assert.equal(await foreground,null);
  await s.settled('interrupted');
  assert.deepEqual((await s.call('interaction.read')).pending,[card]);
  const result = await respond(s,card,detachedAnswer);
  assert.deepEqual(matchTurn(result.receipt),matchTurn(receipt));
  assert.deepEqual(await answer,{answers:[['md']]});
  assert.equal((await s.state()).controls.can_respond,false);
  await s.call('session.release');
  assert.equal(r.host.processCount,0);
});

test('native withdrawal and disconnect remove background questions without answering', async t => {
  const r = rig(t,'kimi-code','2.11.0');
  const s = await r.create();
  const {turn} = await s.begin('two questions');
  const control = new AbortController();
  const first = turn.ask({...detachedQuestion,signal:control.signal});
  const second = turn.ask(detachedQuestion);
  turn.finish();
  await s.settled();
  const {pending} = await s.call('interaction.read');
  assert.equal(pending.length,2);
  control.abort();
  assert.equal(await first,null);
  assert.deepEqual((await s.call('interaction.read')).pending,[pending[1]]);
  turn.connection.disconnect();
  assert.equal(await second,null);
  assert.deepEqual((await s.call('interaction.read')).pending,[]);
  await respond(s,pending[1],detachedAnswer,{error:'stale_revision'});
});

test('an approval cannot become a background form even if an agent sends a background flag', async t => {
  const r = rig(t);
  const s = await r.create();
  const {turn} = await s.begin('edit');
  const decision = turn.ask({...approval,background:true});
  assert.equal((await s.state()).pending_interactions_summary.blocking,true);
  turn.finish();
  assert.equal(await decision,null);
  const {view} = await s.settled();
  assert.equal(view.pending_interactions_summary.count,0);
});

test('only an explicit command can submit a typed ZCode invocation', async t => {
  const r = rig(t,'zcode','0.18.4');
  r.native.initial.commands = [{id:'goal',label:'Set a goal'}];
  const s = await r.create();
  const {turn} = await s.begin('/goal explain this command');
  assert.equal(turn.commandId,undefined);
  assert.equal(turn.commandArgs,undefined);
  turn.finish();
  const {view} = await s.settled();
  const started = r.native.started.promise;
  const args = '分析界面布局  ';
  await s.call('command.invoke',{command_id:'goal',arguments:args},{match:{head:view.head}});
  const goal = await started;
  assert.equal(goal.commandId,'goal');
  assert.equal(goal.commandArgs,args);
  assert.equal(goal.text,'/goal 分析界面布局');
  goal.finish();
  await s.settled();
});

test('only an observed native ZCode compact command enables context.compact', async t => {
  const r = rig(t,'zcode','0.18.4');
  assert.equal(r.host.capabilities.operations['context.compact'].enabled,false);
  r.native.initial.commands = [{id:'/compact',label:'Compact'}];
  const s = await r.create();
  assert.equal(s.manifest.operations['context.compact'].enabled,true);
  const match = {head:s.head};
  await s.call('context.compact',{instructions:'preserve this'},{match,error:'unsupported_semantics'});
  assert.equal(r.native.prompts.length,0);
  const started = r.native.started.promise;
  const request_id = randomUUID();
  const response = await s.call('context.compact',{},{match,request_id});
  const turn = await started;
  assert.equal(turn.commandId,'/compact');
  assert.equal(turn.commandArgs,'');
  assert.equal(response.receipt.state,'accepted');
  assert.equal(response.command_id,undefined);
  assert.deepEqual(await s.call('context.compact',{},{match,request_id}),response);
  turn.finish();
  await s.settled();
  assert.equal(r.native.prompts.length,1);
});

test('ZCode reads resident ranges from a large passive session across restart',async t=>{
  const r=rig(t,'zcode');
  r.native.capabilities.readOnlyReplay=true;
  r.native.sessions.set('sess_old',{cwd:r.root,title:'Local',config,history:[]});
  await r.host.inventory();
  const [item]=(await r.send('catalog.list')).sessions;
  const peer=fileURLToPath(new URL('./zcode-fixture.mjs',import.meta.url));
  let size=131072;
  r.native.connect=options=>connectZcode({...options,command:process.execPath,env:{FIXTURE_ROWS:String(size)},
    args:[peer,'large-history','app-server','--stdio']});
  await r.restart();
  const s=await r.bind(item,'read',reader);
  const route={import:true,native_window:4};
  const first=await s.call('history.page',{limit:50},{route});
  assert.equal(first.records.length,50);
  assert.match(first.records.at(-1).payload.blocks[0].text,/^131072 /);
  await r.restart();
  const cold=await r.bind(item,'read',reader);
  const resume={route:{...route,checkpoint:first.checkpoint}};
  const page=await cold.call('history.page',{limit:50,before:first.checkpoint.first,
    through:first.checkpoint.head},resume);
  assert.equal(page.records.length,50);
  assert.match(page.records.at(-1).payload.blocks[0].text,/^131022 /);
  const delta=await cold.call('sync.pull',{view_id:cold.view_id,after:first.checkpoint.head,limit:8},resume);
  assert.deepEqual(delta.records,[]);
  size+=2;
  const more=await cold.call('sync.pull',{view_id:cold.view_id,after:first.checkpoint.head,limit:8},resume);
  assert.equal(more.records.length,2);
  assert.match(more.records[1].payload.blocks[0].text,/^131074 /);
  assert.equal(r.host.processCount,0);
});

test('a virtual prefix and a local continuation retain stable IDs across external appends',async t=>{
  const r=rig(t);
  r.native.capabilities.readOnlyReplay=true;
  const history=Array.from({length:512},(_,i)=>({role:i%2?'assistant':'user',text:'message '+i}));
  const external={cwd:r.root,title:'Local',config,history};
  r.native.sessions.set('owned',external);
  await r.host.inventory();
  const [item]=(await r.send('catalog.list')).sessions;
  const writer=await r.bind(item);
  const route={import:true,native_window:4};
  const latest=s=>s.call('history.page',{limit:10},{route});
  const {turn}=await writer.begin('continue');
  turn.emit({type:'text',text:'settled'});
  turn.finish();
  while ((await writer.state()).state==='busy') {
    const view=await writer.state();
    if (view.state==='busy')await writer.call('state.wait',{after:view.revision,timeout_ms:25000});
  }
  const before=await latest(writer);
  assert.equal(before.records.at(-1).payload.status,'completed');
  await writer.call('session.release');
  external.history.push({role:'user',text:'another'},{role:'assistant',text:'answer'});
  await r.restart();
  await r.host.inventory();
  const fresh=await latest(await r.bind(item,'read',reader));
  assert.deepEqual(fresh.records.slice(0,-2),before.records.slice(2));
  assert.deepEqual(fresh.records.slice(-2).map(e=>e.payload.blocks[0].text),['another','answer']);
});

test('rediscovery replays only the new tail and preserves cursors across restarts and repeated text', async t => {
  const r = rig(t, 'kimi-code');
  r.native.capabilities.readOnlyReplay = true;
  const pair = [{role:'user', text:'again'}, {role:'assistant', text:'yes'}];
  const history = Array.from({length:128}, () => pair).flat();
  r.native.sessions.set('local', {cwd:r.root, title:'Local', config, history});
  await r.host.inventory();
  const [item] = (await r.send('catalog.list')).sessions;
  const s = await r.bind(item, 'read', reader);
  const first = await s.history();
  assert.equal(first.records.length, 256);
  await r.restart();
  history.push(...pair);
  await r.host.inventory();
  assert.equal(r.native.opens.length, 1);
  const again = await r.bind(item, 'read', reader);
  assert.equal(again.binding_id, s.binding_id);
  assert.notEqual(again.head, s.head);
  const tail = await again.history(first.checkpoint);
  assert.deepEqual(tail.records.map(e => e.payload.blocks[0].text), ['again','yes']);
  assert.equal(r.host.processCount, 0);
  await r.host.update(r.install.workspaces);
  assert.equal((await r.bind(item, 'read', reader)).head, again.head);
  assert.equal(r.native.opens.length, 2);
  await r.host.inventory();
  assert.equal((await r.bind(item, 'read', reader)).head, again.head);
  assert.equal(r.native.opens.length, 3);
  assert.deepEqual((await again.history(tail.checkpoint)).records, []);
  assert.equal(r.native.prompts.length, 0);
  assert.equal(r.native.selections.length, 0);
});

test('a rediscovered import rejects changed or incomplete history without overwriting existing records', async t => {
  const r = rig(t, 'zcode');
  r.native.capabilities.readOnlyReplay = true;
  const user = {role:'user', text:'question'};
  const answer = {role:'assistant', text:'answer'};
  const external = {cwd:r.root, title:'Local', config, history:[user,answer]};
  r.native.sessions.set('local', external);
  await r.host.inventory();
  const [item] = (await r.send('catalog.list')).sessions;
  const s = await r.bind(item, 'read', reader);
  const first = await s.history();
  for (const history of [[user], [user,{...answer,text:'other'}, user], [answer,user,answer]]) {
    external.history = history;
    await r.host.inventory();
    await r.send('session.bind', {native_handle:item.native_handle, mode:'read'},
      {peer:reader, error:'history_unavailable'});
    assert.deepEqual(await s.history(), first);
    assert.equal(r.host.processCount, 0);
  }
  external.history = [user,answer,user];
  const ok = await r.bind(item, 'read', reader);
  assert.equal((await ok.history(first.checkpoint)).records.length, 1);
});

test('an old writer cannot dispatch over an unseen native tail after a managed turn', async t => {
  const r = rig(t);
  const history = [{role:'user', text:'original'}];
  r.native.sessions.set('local', {cwd:r.root, title:'Local', config, history});
  await r.host.inventory();
  const [item] = (await r.send('catalog.list')).sessions;
  const s = await r.bind(item);
  const {turn} = await s.begin('managed');
  turn.emit({type:'text',text:'one'});
  turn.emit({type:'reasoning',text:'notes'});
  turn.emit({type:'text',text:'two'});
  turn.finish();
  const {view,checkpoint} = await s.settled();
  await s.call('session.release');
  history.splice(-1, 1, {role:'assistant',text:'one'}, {role:'assistant',text:'two'},
    {role:'user',text:'outside'}, {role:'assistant',text:'new'});
  await r.host.inventory();
  // A later scan can omit this session (for example, native pagination).
  // Its absence cannot undo the earlier sighting and permit a stale write.
  const prior = r.native.sessions.get('local');
  r.native.sessions.delete('local');
  await r.host.inventory();
  r.native.sessions.set('local',prior);
  await s.submit('stale', {match:{head:view.head},error:'stale_revision'});
  assert.equal(r.native.prompts.length,1);
  assert.deepEqual((await s.history(checkpoint)).records.map(e => e.payload.blocks[0].text),['outside','new']);
  const next = await s.begin('fresh', {match:{head:(await s.state()).head}});
  next.turn.finish();
  await s.settled();
  assert.equal(r.native.prompts.length,2);
});

for (const [agent,version] of [['kimi-code','2.11.0'],['copilot','1.0.129'],['minimax-code','0.9.2'],
  ['hermes','0.22.7+395.g36b29e8']]) {
  test(agent + ' compaction carries instructions without adding a user prompt', async t => {
    const r = rig(t,agent,version);
    const id = agent === 'hermes' ? 'compress' : 'compact';
    r.native.initial.commands = [{id}];
    const s = await r.create();
    assert.equal(s.manifest.operations['context.compact'].enabled,true);
    const started = r.native.started.promise;
    await s.call('context.compact',{instructions:'Keep filenames.'},{match:{head:s.head}});
    const turn = await started;
    assert.equal(turn.text,'/' + id + ' Keep filenames.');
    assert.equal((await s.state()).controls.can_steer,false);
    turn.finish();
    assert.ok((await s.settled()).records.every(row=>row.payload.role !== 'user'));
  });
}

test('a Kimi skill named compact cannot be invoked by a native context operation on cold resume', async t => {
  const r = rig(t,'kimi-code','2.11.0');
  r.native.initial.commands = [{id:'compact'}];
  const s = await r.create();
  await s.call('session.release');
  const [external] = r.native.sessions.values();
  external.config.commands.push({id:'skill:compact'});
  const {receipt} = await s.call('context.compact',{},{match:{head:s.head}});
  assert.equal(receipt.state,'accepted');
  const {records,view} = await s.settled('failed');
  assert.ok(records.some(row => row.kind === 'gap.recorded' && row.payload.code === 'stale_revision'));
  await s.call('context.compact',{},{match:{head:view.head},error:'unsupported_capability'});
  assert.equal(r.native.prompts.length,0);
});

test('a cold cancellation stays visible without inventing a native prompt during re-import',
  {timeout:12000}, async t => {
    const r = rig(t,'kimi-code');
    const history = [{role:'user',text:'original'}, {role:'assistant',text:'ready'}];
    r.native.sessions.set('local', {cwd:r.root, title:'Local', config, history});
    await r.host.inventory();
    const [item] = (await r.send('catalog.list')).sessions;
    const s = await r.bind(item);
    await s.call('session.release');
    const opening = Promise.withResolvers();
    const connect = r.host.connect;
    r.host.connect = async options => {
      const driver = await connect(options);
      driver.open = () => new Promise((_,reject) => {
        opening.resolve();
        options.signal.addEventListener('abort',() => reject(failure('unavailable')),{once:true});
      });
      return driver;
    };
    const {receipt} = await s.submit('not sent');
    await opening.promise;
    await s.call('attempt.cancel',{attempt_id:receipt.attempt_id},{match:matchTurn(receipt)});
    const first = await s.settled('interrupted');
    assert.equal(first.records.at(-2).payload.blocks[0].text,'not sent');
    assert.equal(r.native.prompts.length,0);
    await r.restart();
    // The same text subsequently arrived through a different native client.
    history.push({role:'user',text:'not sent'}, {role:'assistant',text:'native reply'});
    await r.host.inventory();
    const again = await r.bind(item);
    const tail = await again.history(first.checkpoint);
    assert.deepEqual(tail.records.map(e=>e.payload.blocks[0].text),['not sent','native reply']);
    assert.equal((await again.state()).controls.can_submit,true);
    await again.call('session.release');
    await r.host.inventory();
    const last = await r.bind(item);
    assert.deepEqual((await last.history(tail.checkpoint)).records,[]);
  });

test('a stale ZCode admission fails only the command and preserves the native prefix after restart', async t => {
  const r = rig(t,'zcode','0.18.4');
  const history = [{role:'user',text:'original'}];
  r.native.sessions.set('local', {cwd:r.root, title:'Local', config:{
    ...config,commands:[{id:'goal',label:'Set a goal'}],
  }, history});
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    driver.prompt = async ({onDispatch,commandId}) => {
      assert.equal(commandId,'goal');
      onDispatch();
      throw Object.assign(failure('stale_revision'),{admissionRejected:true});
    };
    return driver;
  };
  await r.host.inventory();
  const [item] = (await r.send('catalog.list')).sessions;
  const s = await r.bind(item);
  await s.call('command.invoke',{command_id:'goal',arguments:'resume'},{match:{head:s.head}});
  const {records,view} = await s.settled('failed');
  assert.equal(view.controls.can_submit,true);
  assert.ok(records.some(e=>e.kind==='gap.recorded' && e.payload.code==='stale_revision'));
  await r.restart();
  await r.host.inventory();
  const again = await r.bind(item);
  assert.equal(again.head,view.head);
  const {turn} = await again.begin('explicit next turn');
  turn.finish();
  await again.settled();
  assert.equal(r.native.prompts.length,1);
});

test('unconfirmed stale errors after dispatch still block resubmission', async t => {
  const r = rig(t,'zcode','0.18.4');
  const s = await r.create();
  const {turn} = await s.begin('lost acknowledgement');
  turn.fail('stale_revision');
  const {view} = await s.settled('unknown');
  assert.equal(view.controls.can_submit,false);
  await s.submit('no retry',{match:{head:view.head},error:'outcome_unknown'});
});

test('mode and permission changes leave unrelated native revisions valid across reopen', async t => {
  const r = rig(t);
  const s = await r.create();
  const before = await s.state();
  const mode = await s.call('mode.select',{scope:'session',mode_id:'build'},
    {match:{entity_revision:before.mode.revision}});
  assert.notEqual(mode.revision,before.mode.revision);
  const after = await s.state();
  assert.equal(after.permissions.revision,before.permissions.revision);
  const preset = await s.call('permission.select',permission('all'),
    {match:{entity_revision:before.permissions.revision}});
  assert.notEqual(preset.revision,before.permissions.revision);
  assert.equal((await s.state()).mode.revision,mode.revision);
  await s.call('session.release');
  await r.restart();
  const restored = await s.state();
  assert.equal(restored.model.revision,before.model.revision);
  assert.equal(restored.mode.revision,mode.revision);
  assert.equal(restored.permissions.revision,preset.revision);
});

test('reconnection detects a change outside the focused native permission picker before sending', async t => {
  const r = rig(t,'copilot');
  const values = files => JSON.stringify({permission:[
    ['files','select',files],['tools','select','ask'],
  ]});
  r.native.initial.selectorState = values('workspace');
  const s = await r.create();
  const before = await s.state();
  await s.call('session.release');
  await r.restart();
  const [native] = r.native.sessions.values();
  native.config.selectorState = values('readonly');
  await s.submit('hold until the new settings are visible');
  const {view,records} = await s.settled('failed');
  assert.equal(view.permissions.preset_id,before.permissions.preset_id);
  assert.notEqual(view.permissions.revision,before.permissions.revision);
  assert.ok(records.some(row=>row.payload.code==='stale_revision'));
  assert.equal(r.native.prompts.length,0);
  assert.equal(r.native.selections.length,0);
  assert.doesNotMatch(JSON.stringify(view),/selectorState|readonly/);
  const {turn} = await s.begin('reviewed settings',{match:{head:view.head}});
  turn.finish();
  await s.settled();
});

test('only a confirmed ZCode guide from this conversation stays ephemeral on replay', async t => {
  const r = rig(t,'zcode','0.18.4');
  const history = [{role:'user',text:'original'}];
  r.native.sessions.set('local', {cwd:r.root,title:'Local',config,history});
  const connect = r.host.connect, commandId = randomUUID();
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, async steer(text) {
      await driver.steer(text);
      return {commandId};
    }};
  };
  await r.host.inventory();
  const [item] = (await r.send('catalog.list')).sessions;
  const s = await r.bind(item);
  const {receipt,turn} = await s.begin('Go');
  const {head} = await s.state();
  turn.emit({type:'text',text:'one'});
  const message = {mode:'steer',client_message_id:randomUUID(),content:[textPart('check')]};
  const reply = await s.call('message.submit',message,{match:{...matchTurn(receipt),head}});
  assert.equal(reply.persistence,'ephemeral');
  assert.ok(!JSON.stringify(reply).includes(commandId));
  assert.equal((await s.state()).head,head);
  turn.emit({type:'text',text:'two'});
  turn.finish();
  const first = await s.settled();
  await s.call('session.release');
  // The CLI stores the guide between the two fragments of this answer.
  const guide = {role:'user',text:'check',guide:commandId};
  history.splice(-1,1,{role:'assistant',text:'one'},guide,{role:'assistant',text:'two'});
  await r.restart();
  await r.host.inventory();
  const current = await r.bind(item);
  assert.equal(current.head,first.view.head);
  await current.call('session.release');
  history.push({...guide,guide:randomUUID()},{...guide,guide:undefined});
  r.native.sessions.set('other', {cwd:r.root,title:'Other',config,history:[guide]});
  await r.host.inventory();
  const next = await r.bind(item);
  const tail = await next.history(first.checkpoint);
  assert.deepEqual(tail.records.map(row=>row.payload.blocks[0].text),['check','check']);
  await next.call('session.release');
  await r.restart();
  await r.host.inventory();
  assert.equal((await r.bind(item)).head,next.head);
  const other = (await r.send('catalog.list')).sessions.find(entry=>entry.native_handle!==item.native_handle);
  const different = await r.bind(other);
  assert.deepEqual((await different.history()).records.map(row=>row.payload.blocks[0].text), ['check']);
});

test('an installation can serve two conversations with different active controls', async t => {
  const r = rig(t,'kimi-code','2.11.0');
  r.native.initial.commands = [{id:'compact'}];
  const full = await r.create();
  const limited = {models:config.models, model:'local/small'};
  r.native.initial = structuredClone(limited);
  const s = await r.create();
  const optional = ['permission.list','mode.select','reasoning.select','input.candidates','context.compact'];
  const check = (manifest,visible) => {
    for (const name of optional) assert.equal(!!manifest.operations[name]?.enabled,visible,name);
    assert.equal(manifest.operations['model.list'].enabled,true);
    for (const name of ['state.read','state.wait']) {
      const fields = manifest.operations[name].kinds;
      assert.equal(fields.includes('session.permissions'),visible);
      assert.equal(fields.includes('session.mode'),visible);
      assert.ok(fields.includes('session.model'));
    }
  };
  check(s.manifest,false);
  check((await s.state()).capabilities,false);
  check((await full.state()).capabilities,true);
  check((await r.send('host.describe')).hosts[0],true);
  await s.call('permission.list',{}, {error:'unsupported_capability'});
  await s.call('state.read',{keys:['session.mode']},{error:'unsupported_capability'});
  await s.call('context.compact',{}, {match:{head:s.head},error:'unsupported_capability'});
  const {turn} = await s.begin('wait for updates',{match:{profile_epoch:s.manifest.profile_epoch}});
  const first = await s.state();
  const all = {...config,commands:[{id:'compact'}]};
  turn.emit({type:'config',config:all});
  const current = await s.call('state.wait',{after:first.revision,timeout_ms:1000});
  check(current.capabilities,true);
  assert.equal(current.profile_epoch,current.capabilities.profile_epoch);
  turn.emit({type:'config',config:limited});
  turn.finish();
  const {view} = await s.settled();
  check(view.capabilities,false);
  assert.equal(view.profile_epoch,current.profile_epoch);
  assert.equal(view.permissions,undefined);
  await s.call('session.release',{}, {match:{profile_epoch:view.profile_epoch}});
  await r.restart();
  check((await s.state()).capabilities,false);
  check((await full.state()).capabilities,true);
});

test('a withdrawal cannot change a committed selection receipt or advertise orphaned effort choices', async t => {
  const r = rig(t);
  const s = await r.create();
  const before = await s.state();
  const opts = {request_id:randomUUID(), match:{entity_revision:before.permissions.revision}};
  const receipt = await s.call('permission.select',permission('all'),opts);
  const {turn} = await s.begin('selectors withdrawn');
  turn.emit({type:'config',config:{models:config.models,model:'unlisted',reasoningOptions:config.reasoningOptions}});
  turn.finish();
  const {view} = await s.settled();
  assert.equal(view.capabilities.operations['permission.select'].enabled,false);
  assert.equal(view.capabilities.operations['reasoning.select'].enabled,false);
  assert.deepEqual(await s.call('permission.select',permission('all'),opts),receipt);
  assert.equal(r.native.selections.length,1);
});

for (const [agent,version] of [['copilot','1.0.129'],['minimax-code','0.9.2']]) {
  test(agent + ' keeps local command output but requires the actual replies on reimport', async t => {
    const r = rig(t,agent,version);
    r.native.capabilities.readOnlyReplay = true;
    const original = [{role:'user',text:'first'}, {role:'assistant',text:'original reply'}];
    const external = {cwd:r.root,title:'Local',config:{...config,commands:[{id:'compact'}]},
      history:[...original]};
    r.native.sessions.set('local',external);
    await r.host.inventory();
    const [item] = (await r.send('catalog.list')).sessions;
    const s = await r.bind(item);
    const {turn} = await s.begin('/compact');
    turn.emit({type:'text',text:'native command output'});
    turn.finish();
    const before = await s.settled();
    await r.restart();
    external.history = [original[0]];
    await r.host.inventory();
    await r.send('session.bind',{native_handle:item.native_handle,mode:'read'},
      {peer:reader,error:'history_unavailable'});
    external.history = [...original,{role:'user',text:'another'}];
    await r.host.inventory();
    const reopened = await r.bind(item,'read');
    const more = await reopened.history(before.checkpoint);
    assert.deepEqual(more.records.map(r => r.payload.blocks[0].text),['another']);
    assert.deepEqual((await reopened.history()).records.slice(0,before.records.length),before.records);
  });
}

test('Hermes checks the confirmed compressed transcript before admitting any new messages', async t => {
  const r = rig(t,'hermes','0.22.7+395.g36b29e8');
  r.native.capabilities.readOnlyReplay = true;
  const user = text => ({role:'user',text});
  const reply = text => ({role:'assistant',text});
  const original = [user('first'),reply('a'),user('second'),reply('b'),user('last'),reply('c')];
  const external = {cwd:r.root,title:'Local',config:{...config,commands:[{id:'compress'}]},history:[...original]};
  r.native.sessions.set('local',external);
  await r.host.inventory();
  const [item] = (await r.send('catalog.list')).sessions;
  const s = await r.bind(item);
  const base = [user('first'),reply('summary'),user('last'),reply('c')];
  const {turn} = await s.begin('/compress');
  assert.equal(turn.verifyCompression,true);
  turn.emit({type:'text',text:'Compressed: 6 → 4 messages'});
  turn.finish('end_turn','local',base);
  const before = await s.settled();
  await r.restart();
  const append = [user('last'),reply('c')];
  external.history = [...base,...append];
  await r.host.inventory();
  const reopened = await r.bind(item,'read');
  const history = await reopened.history();
  assert.deepEqual(history.records.slice(0,before.records.length),before.records);
  const delta = await reopened.history(before.checkpoint);
  assert.deepEqual(delta.records.map(r => r.payload.blocks[0].text),['last','c']);
  for (const changed of [base, [user('first'),reply('modified'),...base.slice(2),...append],
    [user('first'),user('summary'),...base.slice(2),...append],
    [...base,user('last'),reply('changed')], [user('first')]]) {
    external.history = changed;
    await r.host.inventory();
    await r.send('session.bind',{native_handle:item.native_handle,mode:'read'},
      {peer:reader,error:'history_unavailable'});
    assert.deepEqual(await reopened.history(),history);
  }
  assert.equal(r.native.prompts.length,1);
});

for (const success of [true,false]) {
  test('Kimi reconciles only confirmed, earlier compaction gaps, success=' + success, async t => {
    const r = rig(t,'kimi-code','2.11.0');
    r.native.capabilities.readOnlyReplay = true;
    const user = {role:'user',text:'first'}, answer = {role:'assistant',text:'old answer'};
    const external = {cwd:r.root,title:'Local',config:{...config,commands:[{id:'compact'},{id:'help'}]},
      history:[user,answer]};
    r.native.sessions.set('local',external);
    await r.host.inventory();
    const [item] = (await r.send('catalog.list')).sessions;
    const s = await r.bind(item);
    const help = await s.begin('/help');
    help.turn.emit({type:'text',text:'available commands'});
    help.turn.finish('end_turn','local');
    const {view} = await s.settled();
    const started = r.native.started.promise;
    await s.call('context.compact',{},{match:{head:view.head}});
    const turn = await started;
    turn.emit({type:'text',text:success ? 'compacted' : 'error'});
    turn.finish(success ? 'end_turn' : 'failed',success ? 'compacted' : 'local');
    const before = await s.settled(success ? 'completed' : 'failed');
    await r.restart();
    const next = {role:'user',text:'second'}, reply = {role:'assistant',text:'new answer'};
    const retained = success ? [user] : [user,answer];
    external.history = [...retained,next,reply];
    await r.host.inventory();
    const reopened = await r.bind(item,'read');
    const more = await reopened.history(before.checkpoint);
    assert.deepEqual(more.records.map(r => r.payload.blocks[0].text), ['second','new answer']);
    const full = await reopened.history();
    assert.deepEqual(full.records.slice(0,before.records.length),before.records);
    for (const history of [[next,reply],[user,{...answer,text:'rewritten'},next,reply],
      [...retained,next],...(success ? [] : [[user,next,reply]])]) {
      external.history = history;
      await r.host.inventory();
      await r.send('session.bind',{native_handle:item.native_handle,mode:'read'},
        {peer:reader,error:'history_unavailable'});
      assert.deepEqual(await reopened.history(),full);
    }
    assert.equal(r.native.prompts.length,2);
  });
}

test('Kimi retry-only cancellation replays the user prompt but never requires the notice', async t => {
  const r = rig(t,'kimi-code','2.11.0');
  r.native.capabilities.readOnlyReplay = true;
  const original = {role:'user',text:'original'};
  const external = {cwd:r.root,title:'Local',config,history:[original]};
  r.native.sessions.set('local',external);
  await r.host.inventory();
  const [item] = (await r.send('catalog.list')).sessions;
  const s = await r.bind(item);
  const {turn} = await s.begin('retry me');
  turn.emit({type:'text',text:'Retrying',notice:true});
  turn.finish('cancelled');
  const before = await s.settled('interrupted');
  assert.match(JSON.stringify(before.records),/Retrying/);
  await r.restart();
  external.history = [original];
  await r.host.inventory();
  await r.send('session.bind',{native_handle:item.native_handle,mode:'read'},{peer:reader,error:'history_unavailable'});
  external.history.push({role:'user',text:'retry me'},{role:'user',text:'new'});
  const again = await r.bind(item,'read');
  assert.deepEqual((await again.history(before.checkpoint)).records.map(e => e.payload.blocks[0].text),['new']);
});

for (const scenario of ['notice','limit','first-block']) {
  test('imported answers compare the complete native stream after ' + scenario, async t => {
    const r = rig(t,'kimi-code','2.11.0');
    r.native.capabilities.readOnlyReplay = true;
    const user = {role:'user',text:'original'};
    const external = {cwd:r.root, title:'Local',config, history:[user]};
    r.native.sessions.set('local',external);
    await r.host.inventory();
    const [item] = (await r.send('catalog.list')).sessions;
    const s = await r.bind(item);
    const {turn} = await s.begin('again');
    const answer = scenario === 'notice' ? 'answer 🧪' : 'A'.repeat(400*1024) + 'final';
    const chunk = (text, tagged) => turn.emit({type:'text',text,tagged});
    if (scenario === 'notice') {
      chunk('retrying');
      chunk(answer.slice(0,-1),true);
      chunk('second notice');
      chunk(answer.slice(-1),true);
    } else if (scenario === 'limit') {
      chunk(answer.slice(0,10));
      chunk(answer.slice(10));
    } else chunk(answer);
    turn.finish();
    const before = await s.settled();
    const visible = JSON.stringify(before.records);
    if (scenario === 'notice') assert.match(visible,/retrying/);
    else {
      assert.match(visible,/window_limit/);
      assert.doesNotMatch(visible,/final/);
    }
    assert.doesNotMatch(visible,/digest|tagged/);
    await r.restart();
    const request = {role:'user',text:'again'};
    external.history = [user,request,{role:'assistant',text:answer.slice(0,-1)+'X'}];
    await r.host.inventory();
    await r.send('session.bind',{native_handle:item.native_handle,mode:'read'},{error:'history_unavailable'});
    external.history = [user,request,{role:'assistant',text:answer.slice(0,2)},
      {role:'assistant',text:answer.slice(2)},user];
    await r.host.inventory();
    const again = await r.bind(item,'read');
    const delta = await again.history(before.checkpoint);
    assert.deepEqual(delta.records.map(e=>e.payload.blocks[0].text),['original']);
    assert.equal(r.native.prompts.length,1);
  });
}

test('R3 preserves native unavailability and never infers restrictions for other presets', async t => {
  const r = rig(t);
  r.native.initial.models[1].selectable = false;
  r.native.initial.reasoningOptions[1].selectable = false;
  r.native.initial.permissions[1].selectable = false;
  r.native.initial.modes[1].selectable = false;
  const s = await r.create();
  const {models} = await s.call('model.list');
  assert.equal(models[1].available,false);
  assert.deepEqual(models[0].efforts,['low']);
  const p = await s.call('permission.list');
  const m = await s.call('mode.list');
  assert.deepEqual(p.items.map(i=>i.selectable),[true,false,true]);
  assert.deepEqual(m.items.map(i=>i.selectable),[true,false]);
  const model = {entity_revision:(await s.state()).model.revision};
  await s.call('model.select',{provider_id:'remote',model_id:'lab/large',scope:'session'},
    {match:model,error:'model_unavailable'});
  await s.call('reasoning.select',{provider_id:'local',model_id:'small',scope:'session',reasoning_effort:'high'},
    {match:model,error:'unsupported_semantics'});
  const match = {entity_revision:p.current.revision};
  await s.call('permission.select',permission('all'),{match,error:'unsupported_semantics'});
  await s.call('mode.select',{scope:'session',mode_id:'build'},
    {match:{entity_revision:m.current.revision},error:'unsupported_semantics'});
  assert.deepEqual(r.native.selections,[]);
  await s.call('permission.select',permission('custom:team'),{match});
  assert.deepEqual(r.native.selections,[['permission','custom:team']]);
});

test('catalog verification sees only readable requested workspaces and never returns offline entries', async t => {
  const r = rig(t);
  const selected = [];
  r.install.verify = ({catalog,op}) => {
    if (op === 'state.read') throw new Error('private native diagnostic');
    if (!catalog) return;
    selected.push([...catalog]);
    return new Set([...catalog].filter(id => id === 'project'));
  };
  const s = await r.create();
  const own = await r.send('catalog.list');
  assert.deepEqual(own.workspaces.map(w=>w.workspace_id),['project']);
  assert.equal(own.sessions.length,1);
  await r.send('catalog.search',{query:'item'},{peer:reader});
  await r.send('catalog.list',{workspace_ids:['other']},{error:'workspace_unavailable'});
  const hidden = await r.send('catalog.list',{workspace_ids:['other']},{peer:reader});
  assert.deepEqual(hidden.workspaces,[]);
  assert.deepEqual(selected,[['project','other'],['project'],['other'],[]]);
  await s.call('state.read',{}, {error:'host_unavailable'});
  assert.equal((await r.send('catalog.list')).sessions.length,1);
});

for (const fork of [false,true]) {
  test('Kimi reconciles repeated external turns on a released ' + (fork ? 'fork' : 'created session'), async t => {
    const r = rig(t,'kimi-code','2.11.0');
    r.native.capabilities.readOnlyReplay = true;
    const created = await r.create();
    const {turn} = await created.begin('again');
    turn.emit({type:'text',text:'yes'});
    turn.finish();
    await created.settled();
    const s = fork ? r.session(await created.call('session.fork_latest')) : created;
    const {checkpoint} = await s.history();
    const {head} = await s.state();
    await s.call('session.release');
    await r.restart();
    const record = [...r.native.sessions.values()].at(-1);
    record.history.push({role:'user',text:'again'}, {role:'assistant',text:'yes'});
    await r.host.inventory();
    // An adapter restart can interrupt the gap between discovery and
    // opening a session. A failed startup inventory must not lose the sighting.
    if (!fork) await r.restart();
    await s.submit('do not dispatch', {match:{head},error:'stale_revision'});
    assert.equal(r.native.prompts.length,1);
    const tail = await s.history(checkpoint);
    assert.deepEqual(tail.records.map(e => e.payload.blocks[0].text), ['again','yes']);
    const refreshed = await s.state();
    assert.notEqual(refreshed.head,head);
    await s.call('session.release');
    await r.host.inventory();
    const readerView = await r.bind(s.session,'read',reader);
    assert.equal(readerView.head,refreshed.head);
    assert.deepEqual((await s.history(tail.checkpoint)).records,[]);
    assert.equal(r.host.processCount,0);
    const follow = await s.begin('new', {match:{head:refreshed.head}});
    follow.turn.finish();
    await s.settled();
  });
}

test('withdrawing another workspace keeps the original native background form answerable', async t => {
  const r = rig(t,'kimi-code','2.11.0');
  const s = await r.create();
  const {turn} = await s.begin('background');
  const answer = turn.ask(detachedQuestion);
  turn.finish();
  await s.settled();
  const {pending:[card]} = await s.call('interaction.read');
  await r.host.update({project:r.install.workspaces.project});
  const reconnected = await r.bind(s.session);
  assert.deepEqual((await reconnected.call('interaction.read')).pending,[card]);
  await respond(reconnected,card,detachedAnswer);
  assert.deepEqual(await answer,{answers:[['md']]});
  assert.equal(r.native.connections.length,1);
  const next = await reconnected.begin('another form');
  const withdrawn = next.turn.ask(detachedQuestion);
  next.turn.finish();
  await reconnected.settled();
  await r.host.update({});
  assert.equal(await withdrawn,null);
  assert.equal(r.host.processCount,0);
});

test('a native scan checks grants again after listing and isolates a replaced project', async t => {
  const r = rig(t);
  r.native.sessions.set('first',{cwd:r.root,title:'First',history:[],config});
  r.native.sessions.set('second',{cwd:r.install.workspaces.other.root,title:'Second',history:[],config});
  let checks = 0, probes = 0;
  r.install.verify = ({catalog,project}) => {
    if (project) {
      assert.ok(project.startsWith(join(r.install.state,'inventory-')));
      probes++;
      return;
    }
    assert.deepEqual([...catalog],['project','other']);
    return ++checks === 2 ? new Set(['project']) : catalog;
  };
  await r.host.inventory();
  assert.equal(checks,2);
  assert.equal(probes,1);
  // Even when both paths are available again, no record from the replaced
  // directory should have been attached to the previous grant.
  const {sessions} = await r.send('catalog.list');
  assert.deepEqual(sessions.map(item => item.title),['First']);
  await r.host.inventory();
  assert.equal((await r.send('catalog.list')).sessions.length,2);
  const started = r.native.connections.length;
  r.install.verify = () => { throw failure('invalid_host_binary'); };
  await assert.rejects(r.host.inventory(), {code:'invalid_host_binary'});
  assert.equal(r.native.connections.length,started);
  assert.equal(r.host.processCount,0);
});

test('owner disconnect aborts only the running inventory and releases its slot', async t => {
  const r = rig(t);
  const s = await r.create();
  const [session] = r.native.connections;
  const scan = r.host.inventory();
  const listing = r.native.connections.at(-1);
  assert.notEqual(listing, session);
  r.host.abortInventory();
  assert.equal(listing.signal.aborted, true);
  await assert.rejects(scan, {message:'host_unavailable'});
  await listing.exited;
  assert.equal(session.signal.aborted, false);
  assert.equal((await s.state()).controls.can_submit, true);
  await r.host.inventory();
  assert.notEqual(r.native.connections.at(-1), listing);
});

test('a newer native listing survives an older load, restart and failed startup scan', async t => {
  const r = rig(t, 'kimi-code', '2.11.0');
  r.native.capabilities.readOnlyReplay = true;
  const s = await r.create();
  const {turn} = await s.begin('initial');
  turn.emit({type:'text', text:'first'});
  turn.finish();
  const {view,checkpoint} = await s.settled();
  await s.call('session.release');
  const [native] = r.native.sessions.values();
  native.history.push({role:'user', text:'again'}, {role:'assistant', text:'second'});
  await r.host.inventory();
  const connect = r.host.connect;
  r.host.connect = async options => {
    const driver = await connect(options);
    return {...driver, open:async params => {
      const firstLoad = await driver.open(params);
      native.history.push({role:'user', text:'again'}, {role:'assistant', text:'third'});
      await r.host.inventory();
      return firstLoad;
    }};
  };
  const stale = () => s.submit('do not dispatch', {match:{head:view.head},error:'stale_revision'});
  await stale();
  assert.equal((await s.state()).head, view.head);
  assert.equal(r.native.prompts.length, 1);
  await r.restart();
  r.host.connect = async () => { throw failure('unavailable'); };
  await assert.rejects(r.host.inventory(), {code:'unavailable'});
  r.host.connect = connect;
  await stale();
  assert.equal(r.native.prompts.length, 1);
  const tail = await s.history(checkpoint);
  assert.deepEqual(tail.records.map(e => e.payload.blocks[0].text), ['again','second','again','third']);
  const latest = await s.state();
  await s.call('session.release');
  await r.restart();
  const opens = r.native.opens.length;
  assert.equal((await r.bind(s.session,'read',reader)).head, latest.head);
  assert.equal(r.native.opens.length, opens);
});

for (const [agent, oversized] of [['hermes',false],['hermes',true],['kimi-code',false]]) {
  test(agent + ' checks a tool-separated stream against native history, oversize=' + oversized, async t => {
    const r = rig(t,agent,agent === 'hermes' ? '0.22.7+395.g36b29e8' : '2.11.0');
    r.native.capabilities.readOnlyReplay = true;
    const user = text => ({role:'user',text});
    const answer = text => ({role:'assistant',text});
    const original = user('original');
    const external = {cwd:r.root,title:'Local',config,history:[original]};
    r.native.sessions.set('local',external);
    await r.host.inventory();
    const [item] = (await r.send('catalog.list')).sessions;
    const s = await r.bind(item);
    const prompt = '\t read   the file \n';
    const {turn} = await s.begin(prompt);
    const chunk = text => turn.emit({type:'text',text});
    chunk('  Before ');
    chunk(' ');
    chunk('tool. \n');
    const tool = {type:'tool',id:'file',name:'Read'};
    turn.emit({...tool,status:'pending'});
    turn.emit({...tool,status:'completed',output:'ok'});
    turn.emit({type:'reasoning',text:'local thought'});
    chunk('\n\n');
    const body = oversized ? 'A'.repeat(400 * 1024) : 'RW';
    chunk('  ' + body + ' ');
    chunk(' ');
    chunk('OK\n');
    chunk('\n');
    turn.finish();
    const before = await s.settled();
    if (!oversized) {
      const payload = before.records.findLast(row => row.payload.role === 'assistant').payload;
      assert.equal(payload.blocks.filter(b => b.kind === 'text').map(b => b.text).join(''),
        '  Before  tool. \n\n\n  RW  OK\n\n');
    }
    await r.restart();
    const normalized = [original,user('read   the file'),answer('Before  tool.'),answer(body + '  OK')];
    const more = [user('read   the file'),answer('next')];
    for (const changed of [
      [...normalized.slice(0,-1),answer(body + ' OK')], [original,user('read the file'),...normalized.slice(2)],
      ...(agent === 'hermes' ? [] : [normalized]),
    ]) {
      external.history = [...changed,...more];
      await r.host.inventory();
      await r.send('session.bind',{native_handle:item.native_handle,mode:'read'},
        {peer:reader,error:'history_unavailable'});
    }
    const expected = agent === 'hermes' ? normalized :
      [original,user(prompt),answer('  Before  tool. \n'),answer('\n\n  RW  OK\n\n')];
    external.history = [...expected,...more];
    await r.host.inventory();
    const reopened = await r.bind(item,'read');
    const expectedRecords = structuredClone(before.records);
    const entry = expectedRecords.findLast(row => row.payload.role === 'assistant').payload.blocks.find(b => b.tool);
    assert.equal(entry.tool.output, 'ok');
    delete entry.tool.output;
    entry.availability = entry.tool.arguments_state = 'restricted';
    assert.deepEqual((await reopened.history()).records.slice(0,before.records.length),expectedRecords);
    const appended = await reopened.history(before.checkpoint);
    assert.deepEqual(appended.records.map(e => e.payload.blocks[0].text), more.map(m => m.text));
    assert.equal(r.native.prompts.length,1);
  });
}
