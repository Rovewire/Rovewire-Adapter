// One real installation per invocation. The Gateway starts the packaged
// adapter, qualifies the installation and projects the session to a peer.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sessionAgents } from '@rovewire-labs/common/launch-contract';
import { requiredPath, withManagedGateway } from './gateway-support.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { exerciseTurns, forkConversation, reopenDraft, scriptTurns, verifyEmptyCompaction, verifySavedTitle, verifyModeReset, verifyStartedMode } from './gateway-turns.mjs';
import { createProfile, readToolReply } from './native-profile.mjs';

const agent = process.env.ROVEWIRE_AGENT;
const extended = process.env.ROVEWIRE_AGENT_EXTENDED === '1';
const authOnly = agent === 'qoder' || agent === 'cursor';

async function controls(session) {
  const view = () => session('state.read');
  const switches = [];
  async function choose(kind, field, options) {
    const state = await view();
    const result = await session(kind + '.select', {scope:'session', ...options},
      {profile_epoch:state.profile_epoch, entity_revision:state[field].revision});
    assert.equal(result.receipt.state, 'completed');
    assert.equal(result.scope_effect, 'session');
    assert.deepEqual((await view())[field], result.current);
    switches.push(kind);
    return result.current;
  }
  async function list(op, key) {
    const seen = new Set();
    const rows = [];
    let page, current;
    do {
      const data = await session(op, page ? {page} : {});
      if (current) assert.deepEqual(data.current, current);
      current = data.current;
      rows.push(...data[key]);
      if (!data.has_more) return {current, [key]:rows};
      assert.ok(data.next && !seen.has(data.next), 'non-advancing cursor for ' + op);
      seen.add(data.next);
      page = data.next;
    } while (true);
  }
  let state = await view();
  const offers = name => state.capabilities.operations[name]?.enabled;
  if (offers('model.list')) {
    let {models} = await list('model.list','models');
    assert.ok(models.length);
    const choice = models.find(m => m.model_id.endsWith('rovewire-other'));
    if (choice && choice.model_id !== state.model.model_id) {
      const selection = { provider_id:choice.provider_id, model_id:choice.model_id };
      const model = await choose('model', 'model', selection);
      assert.equal(model.model_id, choice.model_id);
      state = await view();
      models = (await list('model.list','models')).models;
    }
    const active = models.find(m => m.provider_id === state.model.provider_id && m.model_id === state.model.model_id);
    if (offers('reasoning.select') && active?.efforts?.length) {
      const effort = active.efforts.find(v => /^(on|enabled|high|medium|true)$/i.test(v)) ?? active.efforts[0];
      const model = await choose('reasoning','model',{
        provider_id:active.provider_id, model_id:active.model_id, reasoning_effort:effort,
      });
      assert.equal(model.reasoning_effort,effort);
      state = await view();
    }
  }
  for (const [kind, field, key] of [['mode','mode','mode_id'], ['permission','permissions','preset_id']]) {
    if (!offers(kind + '.list')) continue;
    const {current, items} = await list(kind + '.list','items');
    assert.deepEqual(current, (await view())[field]);
    const original = current[key];
    if (!items.some(v => v.id === original)) continue;
    const alternative = items.find(v => v.id !== original &&
      /^(?:ask|plan|default|workspace_session|guarded|off|auto|true|false)$/.test(v.id.split('#').at(-1)));
    if (!alternative) continue;
    for (const id of [alternative.id, original]) {
      const option = kind === 'permission' ? {selection:{preset_id:id}} : {mode_id:id};
      const selected = await choose(kind, field, option);
      assert.equal(selected[key], id);
    }
  }
  if (offers('session.rename')) {
    const title = 'RW shared project';
    const renamed = await session('session.rename',{title},{profile_epoch:(await view()).profile_epoch});
    assert.equal(renamed.receipt.state,'completed');
    assert.equal(renamed.title,title);
    switches.push('rename');
  }
  return switches;
}

async function turn(session, provider) {
  let state = await session('state.read');
  assert.equal(state.controls.can_submit, true);
  const body = {mode:'start', client_message_id:randomUUID(),
    content:[{type:'text', id:'ask', text:'Find README.md in this test directory and reply RW_OK.'}]};
  const {receipt} = await session('message.submit', body, {head:state.head, profile_epoch:state.profile_epoch});
  assert.equal(receipt.state, 'accepted');
  let approvals = 0;
  await session('live.baseline');
  state = await session('state.read');
  while (state.state === 'busy') {
    if (state.pending_interactions_summary.blocking) {
      const {pending} = await session('interaction.read');
      assert.ok(pending.length && provider.requests.some(r => r.toolCalled));
      for (const {interaction_id, revision, available_decisions, prompt} of pending) {
        assert.match(prompt, /read|README\.md|glob|view/i);
        assert.ok(available_decisions.includes('allow_once'));
        await session('interaction.respond', {interaction_id, revision, answer:{decision:'allow_once'}},
          {profile_epoch:state.profile_epoch, interaction_revision:revision});
        approvals++;
      }
      state = await session('state.read');
    } else {
      state = await session('state.wait', {after:state.revision, timeout_ms:15000});
    }
  }
  assert.equal(state.state, 'idle');
  const {records} = await session('history.page');
  const last = records.at(-1);
  assert.equal(last.kind, 'turn.changed');
  assert.equal(last.payload.turn_id, receipt.turn_id);
  assert.equal(last.payload.status, 'completed');
  const blocks = records.findLast(e => e.payload.role === 'assistant')?.payload.blocks ?? [];
  const text = kind => blocks.filter(b => b.kind === kind).map(b => b.text).join('');
  assert.match(text('text'), /RW_OK/);
  assert.ok(provider.requests.some(r => r.hasToolResult), 'No tool result returned to local provider');
  assert.ok(blocks.some(b => b.tool?.status === 'completed'));
  return {approvals, reasoning:!!text('reasoning'), tool:true, answer:true};
}

test('packaged adapter and installed CLI — ' + agent, {timeout:extended ? 330000 : 210000}, async t => {
  assert.ok(sessionAgents.includes(agent));
  assert.ok(Object.values(networkInterfaces()).flat().every(a => a.internal), 'Require loopback-only networking');
  const entry = requiredPath('ROVEWIRE_AGENT_ENTRY');
  const kind = process.env.ROVEWIRE_AGENT_KIND ?? 'npm';
  const installation = {kind, entry_path:entry,
    ...(kind !== 'native' && {package_root:requiredPath('ROVEWIRE_AGENT_ROOT')})};
  // ZCode creates a Unix socket with a UUID under TMPDIR. Keep the prefix short.
  const root = mkdtempSync(join(tmpdir(), 'rw-'));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  const script = scriptTurns(readToolReply(join(root,'project')));
  const provider = await startLoopbackProvider({reasoning:true, requireAuth:false, reply:script.reply});
  try {
    const profile = await createProfile({agent, entry, root, provider});
    await withManagedGateway(t, {agent, root, entry, profile, installation}, async gateway => {
      const {call, host_ref, version} = gateway;
      const {hosts, failures} = await call('host.describe');
      assert.deepEqual(failures, []);
      assert.equal(hosts.length, 1);
      assert.equal(hosts[0].native_version, version);
      const create = () => call('session.create', {host_ref, workspace_id:'ws'}, {profile:{}},
        {profile_epoch:hosts[0].profile_epoch});
      if (authOnly) {
        await assert.rejects(create(), {code:'authentication_required'});
        assert.equal(provider.requests.length, 0);
        assert.equal((await call('catalog.list', {host_ref})).sessions.length, 0);
        t.diagnostic(version + ' reported authentication_required. No authenticated turn attempted.');
        return;
      }
      const opened = await create();
      const target = {session_id:opened.session_id, binding_id:opened.binding_id};
      const session = (op, body, match) => call(op, target, body, match);
      let state = await session('state.read');
      for (const op of ['model.select','reasoning.select','mode.select','permission.select']) {
        assert.equal(opened.manifest.operations[op]?.enabled, state.capabilities.operations[op]?.enabled, op);
      }
      const clineDraft = extended && agent === 'cline' && version === '3.0.77';
      if (clineDraft) assert.deepEqual(state.capabilities.content,['text']);
      const draftReopened = extended && await reopenDraft(session,state,provider);
      if (draftReopened && agent === 'copilot' && version === '1.0.129')
        await verifyEmptyCompaction(session,provider);
      if (clineDraft) await verifyModeReset(session,provider);
      const switches = await controls(session);
      if ((agent === 'copilot' && version === '1.0.129') ||
          (agent === 'opencode' && version === '1.19.6') || (agent === 'kilo' && version === '7.11.3')) {
        assert.ok(switches.includes('model') && switches.includes('reasoning'));
      }
      const result = await turn(session, provider);
      if (extended && (agent === 'copilot' && version === '1.0.129' ||
          agent === 'hermes' && version === '0.22.7+395.g36b29e8')) {
        await verifySavedTitle(session,state,provider);
        switches.push('rename');
        state = await session('state.read');
      }
      if (draftReopened) result.draftReopened = true;
      if (clineDraft) {
        await verifyStartedMode(session);
        result.resetPreventedDispatch = true;
        result.livePermissionChange = true;
        state = await session('state.read');
      }
      if (extended) Object.assign(result, await exerciseTurns(session,script));
      if (state.capabilities.operations['session.release']?.enabled) {
        const {profile_epoch} = await session('state.read');
        const {receipt} = await session('session.release', {}, {profile_epoch});
        assert.equal(receipt.evidence.kind, 'process_exit');
        const {roots} = await gateway.inventory();
        assert.ok(roots.some(item => item.path === profile.cwd && item.count >= 1));
      }
      if (extended && state.capabilities.operations['session.fork_latest']?.enabled)
        result.forkMessages = await forkConversation(session, target, call);
      const advertised = Object.entries(state.capabilities.operations)
        .filter(([,v]) => v.enabled).map(([op]) => op);
      t.diagnostic(JSON.stringify({agent, version, switches, ...result, advertised}));
    });
  } finally { await provider.close(); }
});
