// Keep the original Gateway binding while a separate CLI continues the released session.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostRpcBudgetMs } from '@rovewire-labs/common/gateway-wire';
import { connect as acp } from '../acp.mjs';
import { connect as zcode } from '../zcode.mjs';
import { requiredPath, withManagedGateway } from './gateway-support.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { createProfile, readToolReply } from './native-profile.mjs';

const agent = process.env.ROVEWIRE_AGENT ?? 'kimi-code';
const repeated = 'Report the current project status.';
const text = row => row.payload.blocks.filter(b => b.kind === 'text').map(b => b.text).join('');

// Hermes streams paragraph separators after a tool and omits them on
// session/load. Exercise that split before another client appends text.
function answer(read, info, reply) {
  if (agent !== 'hermes' || reply !== 'RW_CREATED') return reply;
  const step = read(info);
  return {...step, text:step.tool ? '  Before  tool.  ' : '  ' + reply + '  '};
}

async function appendExternally(profile, signal, prompts) {
  const connect = agent === 'zcode' ? zcode : acp;
  const deadlineMs = performance.now() + hostRpcBudgetMs('session.create');
  const native = await connect({...profile, agent, signal, deadlineMs, onEvent:() => {},
    request:async () => assert.fail('Unexpected interaction during a text-only turn')});
  try {
    assert.ok(native.capabilities.list && native.capabilities.readOnlyReplay);
    const {items} = await native.list({all:true, signal});
    assert.equal(items.length, 1);
    const {id, history} = await native.open({deadlineMs, id:items[0].id, replay:true, readOnly:false, signal});
    assert.equal(id, items[0].id);
    assert.deepEqual(history.filter(m => m.role === 'user').map(m => m.text), prompts);
    assert.ok(history.some(m => m.role === 'assistant' && m.text.includes('RW_CREATED')));
    assert.equal((await native.prompt({text:repeated, signal})).stopReason, 'end_turn');
  } finally { await native.close(); }
}

test(agent + ' reconciles a repeated native prompt on the original created binding', {timeout:270000}, async t => {
  assert.ok(['kimi-code','zcode','copilot','opencode','kilo','minimax-code','hermes'].includes(agent));
  assert.ok(Object.values(networkInterfaces()).flat().every(a => a.internal), 'Require loopback-only networking');
  const entry = requiredPath('ROVEWIRE_AGENT_ENTRY');
  const kind = process.env.ROVEWIRE_AGENT_KIND ?? 'npm';
  const installation = {entry_path:entry, kind,
    ...(kind !== 'native' && {package_root:requiredPath('ROVEWIRE_AGENT_ROOT')})};
  const root = mkdtempSync(join(tmpdir(), 'rw-'));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  let reply = 'RW_CREATED';
  const read = readToolReply(join(root,'project'));
  const provider = await startLoopbackProvider({requireAuth:false, reasoning:agent === 'hermes',
    reply:info => answer(read,info,reply)});
  try {
    const profile = await createProfile({agent, entry, root, provider});
    await withManagedGateway(t, {root, entry, agent, profile, installation}, async ({call, host_ref, inventory, restart}) => {
      const {hosts} = await call('host.describe');
      const opened = await call('session.create', {host_ref, workspace_id:'ws'}, {profile:{}},
        {profile_epoch:hosts[0].profile_epoch});
      assert.equal(opened.receipt.state, 'completed');
      const target = {session_id:opened.session_id, binding_id:opened.binding_id};
      const session = (op, body, match) => call(op, target, body, match);
      const submit = ({head, profile_epoch}, prompt) => session('message.submit', {
        mode:'start', client_message_id:randomUUID(), content:[{id:'prompt', type:'text', text:prompt}],
      }, {head, profile_epoch});

      async function complete(state, prompt) {
        assert.equal(state.controls.can_submit, true);
        const {receipt} = await submit(state, prompt);
        assert.equal(receipt.state, 'accepted');
        let current = await session('state.read');
        while (current.state === 'busy') {
          t.signal.throwIfAborted();
          assert.equal(current.pending_interactions_summary.blocking, false);
          current = await session('state.wait', {after:current.revision, timeout_ms:15000});
        }
        assert.equal(current.state, 'idle');
        const page = await session('history.page');
        const last = page.records.at(-1);
        assert.equal(last.kind, 'turn.changed');
        assert.equal(last.payload.turn_id, receipt.turn_id);
        assert.equal(last.payload.status, 'completed');
        assert.ok(text(page.records.findLast(r => r.payload.role === 'assistant')).includes(reply));
        return page;
      }

      async function release() {
        const {profile_epoch} = await session('state.read');
        const {receipt, occupancy} = await session('session.release', {}, {profile_epoch});
        assert.equal(receipt.state, 'completed');
        assert.equal(receipt.evidence.kind, 'process_exit');
        assert.equal(occupancy, 'detached_idle');
      }

      const first = await complete(await session('state.read'), repeated);
      if (agent === 'hermes') {
        assert.ok(provider.requests.some(r => r.toolCalled) && provider.requests.some(r => r.hasToolResult));
        assert.match(text(first.records.findLast(r => r.payload.role === 'assistant')), /Before  tool\./);
        t.diagnostic('Hermes returned text on both sides of the native tool call.');
      }
      await release();
      const detached = await session('state.read');
      reply = 'RW_EXTERNAL';
      const before = provider.requests.length;
      await appendExternally(profile, t.signal, [repeated]);
      assert.ok(provider.requests.slice(before).some(r => r.resumed));
      const afterAppend = provider.requests.length;
      const {roots} = await inventory();
      assert.ok(roots.some(row => row.path === profile.cwd && row.count > 0));

      // No rebind or resume before this write. The stale submission itself must reconcile the tail.
      await assert.rejects(submit(detached, 'Do not dispatch this stale message.'), {code:'stale_revision'});
      const refreshed = await session('state.read');
      assert.notEqual(refreshed.head, detached.head);
      const {events} = await session('sync.pull', {view_id:opened.view_id, after:first.cut, limit:50});
      assert.deepEqual(events.map(r => r.payload.role), ['user','assistant']);
      assert.equal(text(events[0]), repeated);
      assert.match(text(events[1]), /RW_EXTERNAL/);
      assert.deepEqual((await session('history.page')).records, [...first.records, ...events]);
      assert.equal(provider.requests.length, afterAppend);

      reply = 'RW_CONTINUED';
      const followup = 'Continue with the updated project status.';
      const final = await complete(refreshed, followup);
      assert.ok(provider.requests.slice(afterAppend).some(r => r.resumed));
      assert.deepEqual(final.records.filter(r => r.payload.role === 'user').map(text), [repeated, repeated, followup]);

      // Force another cold replay with both identical prompts already in the journal.
      await release();
      const count = provider.requests.length;
      await inventory();
      const {profile_epoch} = await session('state.read');
      assert.equal((await session('session.resume', {}, {profile_epoch})).receipt.state, 'completed');
      assert.deepEqual((await session('history.page')).records, final.records);
      assert.equal((await session('state.read')).controls.can_submit, true);
      assert.equal(provider.requests.length, count);

      // Stop the plugin after the listing but before loading the conversation.
      // Its next generation must honor that sighting without a new scan.
      await release();
      reply = 'RW_RESTARTED';
      await appendExternally(profile, t.signal, [repeated, repeated, followup]);
      const saved = provider.requests.length;
      await inventory();
      const next = await restart();
      const {sessions} = await call('catalog.list', {host_ref:next});
      assert.equal(sessions.length, 1);
      const {hosts:current} = await call('host.describe');
      const rebound = await call('session.bind', {host_ref:next, workspace_id:'ws'},
        {native_handle:sessions[0].native_handle, mode:'read'}, {profile_epoch:current[0].profile_epoch});
      const {records} = await call('history.page', {session_id:rebound.session_id, binding_id:rebound.binding_id});
      assert.deepEqual(records.filter(r => r.payload.role === 'user').map(text), [repeated, repeated, followup, repeated]);
      assert.match(text(records.findLast(r => r.payload.role === 'assistant')), /RW_RESTARTED/);
      assert.equal(provider.requests.length, saved);
      t.diagnostic('A new adapter generation replayed the pending native tail without scanning or prompting again.');
    });
  } finally { await provider.close(); }
});
