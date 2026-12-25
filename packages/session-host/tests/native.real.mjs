// Run one explicitly named agent against a disposable project and a loopback
// provider. Do not point this script at a logged-in profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { registry, responses } from '@rovewire-labs/common/contract-data';
import { sessionAgents } from '@rovewire-labs/common/launch-contract';
import { valid, validReply } from '@rovewire-labs/common/manifest';
import { alias } from '@rovewire-labs/common/session-exchange';
import { readAdapter } from '../../../scripts/validate-contracts.mjs';
import { connect as acp } from '../acp.mjs';
import { connect as zcode } from '../zcode.mjs';
import { Host } from '../host.mjs';
import { qualify } from '../installation.mjs';
import { verifyStartedMode } from './gateway-turns.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { createProfile, readToolReply } from './native-profile.mjs';

const [agent, entry] = process.argv.slice(2);
assert.ok(process.argv.length === 4 && sessionAgents.includes(agent) && isAbsolute(entry),
  'Usage: native.real.mjs <agent> <absolute CLI entry>');
const kind = process.env.ROVEWIRE_AGENT_KIND ?? 'npm';
assert.ok(['native','npm','managed_package'].includes(kind), 'Invalid ROVEWIRE_AGENT_KIND');
const installation = {kind, entry_path:entry};
if (kind !== 'native') {
  // qualify() still requires the exact Kimi bin declaration and dist/main.mjs.
  const packageRoot = process.env.ROVEWIRE_AGENT_ROOT ??
    (agent === 'kimi-code' && kind === 'npm' ? dirname(dirname(entry)) : undefined);
  assert.ok(packageRoot && isAbsolute(packageRoot), 'Set ROVEWIRE_AGENT_ROOT to the absolute package root');
  installation.package_root = packageRoot;
}
const {version:adapterVersion} = readAdapter(agent);
assert.ok(Object.values(networkInterfaces()).flat().every(a => a.internal), 'Require loopback-only networking');
const root = mkdtempSync(join(tmpdir(), 'rw-'));
const peer = 'a'.repeat(64), workspace_id = 'project', host_ref = agent + ':local';
let host, provider, session, report;
const counts = { replies:0, approvals:0, switches:[], turns:[] };
const signal = AbortSignal.timeout(180000);
const enabled = (view, op) => view.capabilities.operations[op]?.enabled;

async function prepareInstallation() {
  // MiniMax profile setup itself runs "provider add". Give it only the
  // validated script, before any profile helper can execute the supplied path.
  let setup;
  if (agent === 'minimax-code') {
    setup = await qualify({agent, installation, home:join(root,'home'), state:root,
      env:process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot} : {}});
    assert.equal(setup.command, process.execPath);
    setup.verify();
  }
  const {home, state, env, cwd} = await createProfile({
    agent, entry:setup ? setup.args[0] : entry, root, provider,
  });
  // Use the same launch arguments, environment selection and identity checks
  // as the managed adapter. Only the disposable profile supplies credentials.
  setup?.verify();
  assert.equal(home, join(root,'home'));
  assert.ok(env && env !== process.env && env.HOME === home && env.USERPROFILE === home);
  const native = await qualify({agent, installation, home, state, env});
  assert.equal(native.env.HOME, home);
  assert.equal(native.env.USERPROFILE, home);
  return {native, state, cwd};
}

async function send(op, body = {}, {match, request_id = randomUUID(), checkpoint = false} = {}) {
  signal.throwIfAborted();
  const rule = registry[op];
  const target = rule.target === 'G' ? {} : rule.target === 'H' ? {host_ref} :
    rule.target === 'W' ? {host_ref, workspace_id} :
      {session_id:session.session_id, binding_id:session.binding_id};
  const request = { method:'host_exchange', revision:3, op, target, body, request_id };
  if (rule.match.length) request.if_match = { profile_epoch:host.capabilities.profile_epoch, ...match };
  if (target.binding_id) {
    request.route = { workspace_id, mode:session.mode, session:session.binding_id, view_id:session.view_id,
      digest:alias(op, target, body, request.if_match), ...(checkpoint && {import:true}) };
  }
  const response = await host.exchange(peer, request, signal);
  assert.equal(response.request_id, request_id);
  assert.equal(response.op, op);
  if (checkpoint && response.result?.records) {
    for (const {kind, payload} of response.result.records) {
      const event = responses.$defs.Event.oneOf.find(e => e.properties.kind.const === kind);
      assert.ok(event && valid(event.properties.payload, payload, responses), 'Invalid event ' + kind);
    }
  } else {
    assert.ok(validReply(response), 'Invalid R3 response for ' + op);
  }
  if (!response.result) {
    const code = response.error.code;
    throw Object.assign(new Error(op + ' returned ' + code), {code});
  }
  if (op.endsWith('.select')) counts.switches.push(op.split('.')[0]);
  counts.replies++;
  return response.result;
}

const state = () => send('state.read');
const history = () => send('history.page', {}, {checkpoint:true});
const fields = {model:'model', reasoning:'model', mode:'mode', permission:'permissions'};

async function list(kind) {
  const items = [], seen = new Set();
  let current, page;
  do {
    const data = await send(kind + '.list', page ? {page} : {});
    if (current) assert.deepEqual(data.current, current);
    current = data.current;
    items.push(...(kind === 'model' ? data.models : data.items));
    if (!data.has_more) return {items, current};
    assert.ok(data.next && !seen.has(data.next), 'Non-advancing cursor in ' + kind + '.list');
    seen.add(data.next);
    page = data.next;
  } while (true);
}

async function select(kind, body) {
  const field = fields[kind];
  const current = (await state())[field];
  const result = await send(kind + '.select', {scope:'session', ...body},
    {match:{entity_revision:current.revision}});
  assert.equal(result.receipt.state, 'completed');
  assert.equal(result.scope_effect, 'session');
  assert.notEqual(result.revision, current.revision);
  assert.equal(result.revision, result.current.revision);
  assert.equal(result.current.source, 'effective');
  if (kind === 'permission') assert.equal(result.current.live, true);
  assert.deepEqual((await state())[field], result.current);
  return result.current;
}

async function exerciseControls(draft) {
  if (enabled(draft, 'model.list')) {
    let {items:models} = await list('model');
    let model = draft.model;
    console.log('models', models.length, 'current', model.model_id);
    const alt = models.find(m => m.available && m.model_id.endsWith('rovewire-other'));
    if (enabled(draft, 'model.select') && alt && alt.model_id !== model.model_id) {
      model = await select('model', {provider_id:alt.provider_id, model_id:alt.model_id});
      assert.equal(model.provider_id, alt.provider_id);
      assert.equal(model.model_id, alt.model_id);
      models = (await list('model')).items;
    }
    const active = models.find(m => m.model_id === model.model_id && m.provider_id === model.provider_id);
    if (active?.efforts?.length && enabled(await state(), 'reasoning.select')) {
      const effort = active.efforts.find(v => /^(on|enabled|high|medium|true)$/i.test(v)) ?? active.efforts[0];
      const updated = await select('reasoning', {
        provider_id:model.provider_id, model_id:model.model_id, reasoning_effort:effort,
      });
      assert.equal(updated.reasoning_effort, effort);
    }
  }
  for (const kind of ['mode','permission']) {
    const view = await state();
    if (!enabled(view, kind + '.list')) continue;
    const {items, current} = await list(kind);
    assert.deepEqual(current, view[fields[kind]]);
    const field = kind === 'mode' ? 'mode_id' : 'preset_id';
    const initial = current[field];
    console.log(kind, 'initial', initial, 'options', items.map(i => i.id));
    // Only exercise switches reversible within this isolated session.
    if (!enabled(view, kind + '.select') || !items.some(i => i.selectable && i.id === initial)) continue;
    const other = items.find(i => i.selectable && i.id !== initial);
    if (!other) continue;
    for (const id of [other.id, initial]) {
      const body = kind === 'mode' ? {mode_id:id} : {selection:{preset_id:id}};
      const selected = await select(kind, body);
      assert.equal(selected[field], id);
      assert.deepEqual((await send(kind + '.list')).current, selected);
    }
  }
}

async function runTurn(text) {
  const before = await state();
  assert.ok(before.controls.can_submit);
  const start = provider.requests.length;
  const id = randomUUID();
  const body = {mode:'start', client_message_id:id, content:[{id:'p', type:'text', text}]};
  const opts = {request_id:id, match:{head:before.head}};
  const result = await send('message.submit', body, opts);
  assert.equal(result.receipt.state, 'accepted');
  assert.deepEqual(await send('message.submit', body, opts), result);
  await send('live.baseline');
  let view = await state();
  while (view.state === 'busy') {
    if (view.pending_interactions_summary.blocking) {
      const {pending} = await send('interaction.read');
      assert.ok(pending.length);
      for (const card of pending) {
        assert.ok(provider.requests.slice(start).some(r => r.toolCalled));
        assert.ok(card.available_decisions.includes('allow_once'));
        assert.match(card.prompt, /read|README\.md|glob|view/i);
        await send('interaction.respond', {
          interaction_id:card.interaction_id, revision:card.revision, answer:{decision:'allow_once'},
        }, {match:{interaction_revision:card.revision}});
        counts.approvals++;
      }
      view = await state();
    } else {
      view = await send('state.wait', {after:view.revision, timeout_ms:25000});
    }
  }
  const {records} = await history();
  assert.equal(records.at(-1)?.kind, 'turn.changed');
  assert.equal(records.at(-1).payload.turn_id, result.receipt.turn_id);
  assert.ok(provider.requests.length > start, 'Turn did not reach the simulated provider');
  const blocks = records.findLast(r => r.payload.role === 'assistant')?.payload.blocks ?? [];
  const summary = {
    status:records.at(-1)?.payload.status,
    reasoning:blocks.some(b => b.kind === 'reasoning' && b.text),
    tools:blocks.filter(b => b.tool).map(b => b.tool.status),
    text:blocks.some(b => b.kind === 'text' && b.text?.includes('RW_OK')),
    gaps:records.filter(r => r.kind === 'gap.recorded').map(r => r.payload.code),
  };
  counts.turns.push(summary);
  console.log('turn', summary);
  assert.equal(summary.status, 'completed');
  assert.ok(summary.text, 'Missing assistant output');
  assert.equal(records.filter(r => r.payload.role === 'user').length, counts.turns.length);
  assert.equal(records.filter(r => r.payload.role === 'assistant').length, counts.turns.length);
  assert.equal(view.state, 'idle');
}

function settings({model, permissions, mode}, live) {
  for (const [choice, id] of [[model, model?.model_id], [permissions, permissions?.preset_id], [mode, mode?.mode_id]]) {
    if (id) assert.equal(choice.source, live ? 'effective' : 'cached');
  }
  if (permissions?.preset_id) assert.equal(permissions.live, live);
  return [model?.provider_id, model?.model_id, model?.reasoning_effort, permissions?.preset_id, mode?.mode_id];
}

async function release() {
  const {receipt} = await send('session.release');
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.evidence.kind, 'process_exit');
  assert.equal(host.processCount, 0);
}

async function exerciseSession(cwd, version) {
  if (agent === 'cursor' || agent === 'qoder') {
    await assert.rejects(send('session.create', {profile:{}}), {code:'authentication_required'});
    assert.equal((await send('catalog.list')).sessions.length, 0);
    assert.equal(provider.requests.length, 0);
    return 'signed out only (authentication_required)';
  }
  session = await send('session.create', {profile:{}});
  const draft = await state();
  const cline = agent === 'cline' && version === '3.0.77';
  console.log('opened', agent, 'resume', enabled(draft, 'session.resume'), 'fork', enabled(draft, 'session.fork_latest'));
  if (cline) {
    assert.deepEqual(draft.capabilities.content, ['text']);
    assert.partialDeepStrictEqual(draft.model, {provider_id:'test', source:'effective'});
    assert.partialDeepStrictEqual(draft.mode, {mode_id:'act', source:'effective'});
    assert.equal(draft.permissions.live, true);
    assert.ok(enabled(draft, 'mode.select'));
  }
  await exerciseControls(draft);
  if (cline) {
    assert.ok(counts.switches.includes('mode') && counts.switches.includes('permission'));
    assert.equal((await state()).mode.mode_id, 'act');
  }
  await runTurn('Read the scratch file README.md and reply RW_OK.');
  if (provider.requests.some(r => r.toolCalled)) {
    assert.ok(provider.requests.some(r => r.hasToolResult), 'Native tool result missing');
    assert.ok(counts.turns[0].tools.includes('completed'), 'No completed tool in history');
  }
  const started = await state();
  if (cline) {
    assert.ok(!enabled(started, 'mode.select'));
    assert.ok(enabled(started, 'permission.select'));
    assert.ok(enabled(started, 'session.release'));
  }
  if (enabled(started, 'session.release')) {
    assert.ok(enabled(started, 'session.resume'));
    const before = settings(started, true);
    await release();
    assert.deepEqual(settings(await state(), false), before);
    const resumed = await send('session.resume');
    assert.equal(resumed.receipt.state, 'completed');
    assert.equal(resumed.session.native_handle, session.session.native_handle);
    const reopened = await state();
    assert.equal(reopened.head, started.head);
    // Reopening can restore native defaults. Only the live observation
    // describes what the next prompt will use.
    const after = settings(reopened, true);
    console.log('native settings after resume', after, 'changed indexes', after.flatMap((id,i) =>
      id === before[i] ? [] : [i]));
    if (cline) {
      assert.partialDeepStrictEqual(reopened.model, {provider_id:'test', source:'effective'});
      assert.equal(reopened.permissions.live, true);
      await verifyStartedMode((op, body, match) => send(op, body, {match}));
    }
    await runTurn('Continue the same conversation. Reply RW_OK.');
    await release();
  }
  if (enabled(await state(), 'session.fork_latest')) {
    const parent = session;
    session = await send('session.fork_latest');
    assert.equal(session.parent_session_id, parent.session_id);
    assert.notEqual(session.session_id, parent.session_id);
    const branch = await history();
    const transferred = branch.records.filter(r => r.payload.role);
    assert.ok(transferred.some(r => r.payload.role === 'assistant' &&
      r.payload.blocks.some(b => b.text?.includes('RW_OK'))), 'Missing forked answer');
    console.log('forked messages', transferred.length);
    if (enabled(await state(), 'session.release')) await release();
  }
  const roots = await host.inventory();
  assert.ok(roots.some(w => w.path === cwd && w.count >= 1));
  const {sessions} = await send('catalog.list');
  assert.ok(sessions.some(s => s.native_handle === session.session.native_handle));
  return 'simulated provider ' + JSON.stringify(counts);
}

try {
  provider = await startLoopbackProvider({requireAuth:false, reasoning:true, reply:readToolReply(join(root,'project'))});
  const {native, state, cwd} = await prepareInstallation();
  host = new Host({
    ...native, state, host:host_ref, installationId:randomUUID(), adapterVersion,
    workspaces:{[workspace_id]:{root:cwd, read:[peer], write:[peer], create:[peer]}},
  }, agent === 'zcode' ? zcode : acp);
  const {hosts, failures} = await send('host.describe');
  assert.deepEqual(failures, []);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].native_version, native.version);
  assert.equal(hosts[0].adapter_version, adapterVersion);
  console.log('qualified', agent, kind, native.version, 'adapter', adapterVersion);
  report = await exerciseSession(cwd, native.version);
} finally {
  try { await host?.close(); }
  finally {
    try { await provider?.close(); }
    finally { rmSync(root, {recursive:true, force:true, maxRetries:3}); }
  }
}
console.log('provider requests', provider.requests.length, 'with result', provider.requests.some(r => r.hasToolResult));
console.log('PASS', agent, host.install.version, report);
