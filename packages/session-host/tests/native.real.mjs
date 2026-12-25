// Run one explicitly named agent against a disposable project and a loopback
// provider. Do not point this script at a logged-in profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { registry, responses } from '@rovewire-labs/common/contract-data';
import { valid, validReply } from '@rovewire-labs/common/manifest';
import { alias } from '@rovewire-labs/common/session-exchange';
import { connect as acp } from '../acp.mjs';
import { connect as zcode } from '../zcode.mjs';
import { Host } from '../host.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { createProfile, readToolReply } from './native-profile.mjs';

const [agent, entry] = process.argv.slice(2);
assert.ok(agent && entry && isAbsolute(entry), 'Usage: native.real.mjs <agent> <absolute CLI entry>');
const root = mkdtempSync(join(tmpdir(), 'rw-native-'));
const peer = 'a'.repeat(64), workspace_id = 'project', host_ref = agent + ':local';
let host, provider, session;
const counts = { replies:0, approvals:0, switches:[], turns:[] };
const signal = AbortSignal.timeout(180000);
const enabled = op => host.capabilities.operations[op]?.enabled;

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
  assert.ok(response.result, op + ' returned ' + response.error?.code);
  counts.replies++;
  return response.result;
}

const state = () => send('state.read');
const history = () => send('history.page', {}, {checkpoint:true});
const fields = {model:'model', reasoning:'model', mode:'mode', permission:'permissions'};
async function select(kind, body) {
  const field = fields[kind];
  const current = (await state())[field];
  const result = await send(kind + '.select', {scope:'session', ...body},
    {match:{entity_revision:current.revision}});
  assert.equal(result.scope_effect, 'session');
  assert.equal(result.revision, result.current.revision);
  assert.deepEqual((await state())[field], result.current);
  counts.switches.push(kind);
  return result.current;
}

async function exerciseControls() {
  if (enabled('model.list')) {
    let {models} = await send('model.list');
    let model = (await state()).model;
    console.log('models', models.length, 'current', model.model_id);
    const alt = models.find(m => m.model_id.endsWith('rovewire-other'));
    if (alt && alt.model_id !== model.model_id) {
      model = await select('model', {provider_id:alt.provider_id, model_id:alt.model_id});
      assert.equal(model.model_id, alt.model_id);
      models = (await send('model.list')).models;
    }
    const active = models.find(m => m.model_id === model.model_id && m.provider_id === model.provider_id);
    if (enabled('reasoning.select') && active?.efforts?.length) {
      const effort = active.efforts.find(v => /^(on|enabled|high|medium|true)$/i.test(v)) ?? active.efforts[0];
      const updated = await select('reasoning', {
        provider_id:model.provider_id, model_id:model.model_id, reasoning_effort:effort,
      });
      assert.equal(updated.reasoning_effort, effort);
    }
  }
  for (const kind of ['mode','permission']) {
    if (!enabled(kind + '.list')) continue;
    const {items, current} = await send(kind + '.list');
    const field = kind === 'mode' ? 'mode_id' : 'preset_id';
    const initial = current[field];
    console.log(kind, 'initial', initial, 'options', items.map(i => i.id));
    // Only exercise switches reversible within this isolated session.
    if (!items.some(i => i.id === initial)) continue;
    const other = items.find(i => i.id !== initial && /^(plan|ask|default|review|build|normal|workspace_session|guarded|auto|off|true|false|read[_-]?only)$/i.test(i.id.split("#").at(-1)));
    for (const id of other ? [other.id, initial] : [initial]) {
      const body = kind === 'mode' ? {mode_id:id} : {selection:{preset_id:id}};
      assert.equal((await select(kind, body))[field], id);
      assert.equal((await send(kind + '.list')).current[field], id);
    }
  }
}

async function runTurn(text) {
  const before = await state();
  assert.ok(before.controls.can_submit);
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
        assert.ok(provider.requests.some(r => r.toolCalled));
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

try {
  provider = await startLoopbackProvider({requireAuth:false, reasoning:true, reply:readToolReply(join(root,'project'))});
  const settings = await createProfile({agent, entry, root, provider});
  const install = {
    ...settings, agent, host:host_ref, installationId:randomUUID(), version:'1.0.0', adapterVersion:'0.0.1',
    workspaces:{[workspace_id]:{root:settings.cwd, read:[peer], write:[peer], create:[peer]}},
  };
  host = new Host(install, agent === 'zcode' ? zcode : acp);
  await send('host.describe');
  session = await send('session.create', {profile:{}});
  console.log('opened', agent, 'resume', enabled('session.resume'), 'fork', enabled('session.fork_latest'));
  await exerciseControls();
  await runTurn('Read the scratch file README.md and reply RW_OK.');
  if (provider.requests.some(r => r.toolCalled)) {
    assert.ok(provider.requests.some(r => r.hasToolResult), 'Native tool result missing');
    assert.ok(counts.turns[0].tools.includes('completed'), 'No completed tool in history');
  }
  if (enabled('session.release')) {
    const config = ({model, permissions, mode}) =>
      [model?.provider_id, model?.model_id, model?.reasoning_effort, permissions?.preset_id, mode?.mode_id];
    const before = config(await state());
    await send('session.release');
    assert.equal(host.processCount, 0);
    await send('session.resume');
    const after = config(await state());
    console.log('native settings after resume', after, 'changed indexes', after.flatMap((id,i) =>
      id === before[i] ? [] : [i]));
    await runTurn('Continue the same conversation. Reply RW_OK.');
    await send('session.release');
  }
  if (enabled('session.fork_latest')) {
    const parent = session;
    session = await send('session.fork_latest');
    assert.equal(session.parent_session_id, parent.session_id);
    assert.notEqual(session.session_id, parent.session_id);
    const branch = await history();
    const transferred = branch.records.filter(r => r.payload.role);
    assert.ok(transferred.some(r => r.payload.role === 'assistant' &&
      r.payload.blocks.some(b => b.text?.includes('RW_OK'))), 'Missing forked answer');
    console.log('forked messages', transferred.length);
    if (enabled('session.release')) await send('session.release');
  }
  const roots = await host.inventory();
  assert.ok(roots.some(w => w.path === settings.cwd));
  const {sessions} = await send('catalog.list');
  assert.ok(sessions.some(s => s.native_handle === session.session.native_handle));
  assert.ok(provider.requests.length, 'No local model request');
  console.log('PASS', agent, JSON.stringify(counts));
} finally {
  if (host) await host.close();
  if (provider) {
    console.log('provider requests', provider.requests.length, 'with result', provider.requests.some(r => r.hasToolResult));
    await provider.close();
  }
  rmSync(root, {recursive:true, force:true, maxRetries:3});
}
