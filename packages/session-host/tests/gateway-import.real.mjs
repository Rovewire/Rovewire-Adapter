// A native conversation exists before Rovewire sees this installation. Only
// a later explicit project grant can attach its session to the Gateway.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostRpcBudgetMs } from '@rovewire-labs/common/gateway-wire';
import { connect as acp } from '../acp.mjs';
import { connect as zcode } from '../zcode.mjs';
import { requiredPath, withManagedGateway } from './gateway-support.mjs';
import { createProfile } from './native-profile.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';

const agent = process.env.ROVEWIRE_AGENT;
const original = 'Reply RW_IMPORTED to this existing project session.';
const extra = 'This message was sent from the original client after import.';
const text = records => records.flatMap(r => r.payload.blocks ?? [])
  .filter(b => b.kind === 'text').map(b => b.text).join('\n');

async function seed(agent, profile, signal, existing) {
  const connect = agent === 'zcode' ? zcode : acp;
  const deadlineMs = performance.now() + hostRpcBudgetMs('session.create');
  const native = await connect({...profile, agent, signal, deadlineMs, onEvent:() => {},
    request:async () => assert.fail('A simple reply did not require tools')});
  try {
    assert.ok(native.capabilities.list && native.capabilities.readOnlyReplay, 'No native listing and replay');
    const {id} = await native.open({deadlineMs, signal, id:existing});
    if (existing) assert.equal(id,existing);
    const {stopReason} = await native.prompt({text:existing ? extra : original, signal});
    assert.equal(stopReason,'end_turn');
    return id;
  } finally {
    await native.close();
  }
}

test('native discovery, read import and continuation with real ' + agent, {timeout:agent === 'hermes' ? 540000 : 270000}, async t => {
  assert.ok(['kimi-code','zcode','copilot','opencode','kilo','minimax-code','hermes'].includes(agent));
  assert.ok(Object.values(networkInterfaces()).flat().every(a => a.internal), 'Require loopback-only networking');
  const entry = requiredPath('ROVEWIRE_AGENT_ENTRY');
  const kind = process.env.ROVEWIRE_AGENT_KIND;
  const installation = {entry_path:entry, kind,
    ...(kind !== 'native' && {package_root:requiredPath('ROVEWIRE_AGENT_ROOT')})};
  const root = mkdtempSync(join(tmpdir(),'rw-'));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  let retry;
  const provider = await startLoopbackProvider({requireAuth:false, reply:info =>
    retry ? retry() : info.resumed ? 'RW_CONTINUED' : 'RW_IMPORTED'});
  try {
    const profile = await createProfile({agent,entry,root,provider,compactTest:agent === 'hermes'});
    const native = await seed(agent,profile,t.signal);
    await withManagedGateway(t,{root,entry,profile,agent,installation,startEmpty:true},async gateway => {
      const {call,host_ref} = gateway;
      const {roots} = await gateway.inventory();
      assert.ok(roots.some(row => row.path === profile.cwd && row.count > 0));
      const requests = provider.requests.length;
      await gateway.readOnly();
      const catalog = await call('catalog.list',{host_ref});
      assert.equal(catalog.sessions.length,1);
      const [{native_handle,read_only}] = catalog.sessions;
      assert.notEqual(native_handle,native);
      assert.equal(read_only,true);
      async function bind(mode) {
        const {hosts} = await call('host.describe');
        const opened = await call('session.bind',{host_ref,workspace_id:'ws'},
          {native_handle,mode},{profile_epoch:hosts[0].profile_epoch});
        return (op,body,match) => call(op,{session_id:opened.session_id,binding_id:opened.binding_id},body,match);
      }
      const reader = await bind('read');
      assert.equal((await reader('state.read')).controls.can_submit,false);
      const history = await reader('history.page');
      assert.ok(text(history.records).includes(original));
      assert.ok(history.records.some(e => e.payload.role === 'assistant' && text([e]).includes('RW_IMPORTED')));
      assert.equal(provider.requests.length,requests);
      await seed(agent,profile,t.signal,native);
      const afterAppend = provider.requests.length;
      assert.ok(afterAppend > requests);
      await gateway.inventory();
      const again = await bind('read');
      const delta = await again('sync.pull',{view_id:history.view_id ?? history.records.at(-1).view_id,
        after:history.cut, limit:50});
      assert.equal(delta.events.length,2);
      assert.deepEqual(delta.events.map(r => r.payload.role),['user','assistant']);
      assert.equal(text([delta.events[0]]),extra);
      assert.match(text([delta.events[1]]),/RW_CONTINUED/);
      const updated = await reader('history.page');
      assert.deepEqual(updated.records.slice(0,history.records.length), history.records);
      assert.equal(updated.records.length,history.records.length+2);
      assert.equal(provider.requests.length,afterAppend);
      t.diagnostic('A second native turn arrived exactly once on the original view after rediscovery.');
      await gateway.writable();
      const writer = await bind('continue');
      const state = await writer('state.read');
      assert.ok(state.controls.can_submit);
      const {receipt} = await writer('message.submit',{mode:'start',client_message_id:randomUUID(),
        content:[{id:'followup',type:'text',text:'Continue this session.'}]},
        {profile_epoch:state.profile_epoch,head:state.head});
      let current = await writer('state.read');
      while (current.state === 'busy') {
        assert.equal(current.pending_interactions_summary.blocking,false);
        current = await writer('state.wait',{after:current.revision,timeout_ms:15000});
      }
      const {records} = await writer('history.page');
      assert.equal(records.at(-1).payload.turn_id,receipt.turn_id);
      assert.equal(records.at(-1).payload.status,'completed');
      assert.equal(records.filter(row => row.payload.role === 'user').length,3);
      assert.match(text(records),/RW_CONTINUED/);
      assert.ok(provider.requests.slice(afterAppend).some(r => r.resumed));
      t.diagnostic('The read-only import made no model request. The next native prompt included prior context.');
      if (agent === 'kimi-code') {
        const retried = Promise.withResolvers();
        retry = () => {
          retry = () => { retried.resolve(); return {hold:true}; };
          return {unavailable:true};
        };
        const {head,profile_epoch} = await writer('state.read');
        const {receipt:{attempt_id,turn_id}} = await writer('message.submit',{
          mode:'start',client_message_id:randomUUID(),content:[{id:'retry',type:'text',text:'Retry this message.'}],
        },{head,profile_epoch});
        await Promise.race([retried.promise,once(AbortSignal.timeout(40000),'abort')
          .then(() => assert.fail('Expected a native retry after the temporary model error'))]);
        const active = await writer('state.read');
        await writer('attempt.cancel',{attempt_id},{attempt_id,turn_id,profile_epoch:active.profile_epoch});
        current = await writer('state.read');
        while (current.state === 'busy') {
          t.signal.throwIfAborted();
          current = await writer('state.wait',{after:current.revision,timeout_ms:15000});
        }
        retry = undefined;
        const interrupted = await writer('history.page');
        assert.equal(interrupted.records.at(-1).payload.status,'interrupted');
        assert.match(text(interrupted.records),/Model request failed; retrying/);
        assert.doesNotMatch(JSON.stringify(interrupted.records),/RW_FAKE_DIAGNOSTIC/);
        await writer('session.release',{},{profile_epoch:current.profile_epoch});
        await gateway.inventory();
        await bind('read');
        assert.deepEqual((await writer('history.page')).records,interrupted.records);
        await writer('session.resume',{},{profile_epoch:current.profile_epoch});
        t.diagnostic('Cancelled a real Kimi retry and reimported the admitted prompt without a model answer.');
      }
      // Native status and compaction commands can have visible output
      // without adding a user prompt to a subsequent session/load.
      async function command(op, body) {
        const {head, profile_epoch} = await writer('state.read');
        const result = await writer(op,body,{head,profile_epoch});
        current = await writer('state.read');
        while (current.state === 'busy') {
          t.signal.throwIfAborted();
          assert.equal(current.pending_interactions_summary.blocking,false);
          current = await writer('state.wait',{after:current.revision,timeout_ms:15000});
        }
        const page = await writer('history.page');
        assert.equal(page.records.at(-1).payload.turn_id,result.receipt.turn_id);
        assert.equal(page.records.at(-1).payload.status,'completed');
      }
      if (agent === 'kimi-code') {
        const count = provider.requests.length;
        await command('command.invoke',{command_id:'help',arguments:''});
        assert.equal(provider.requests.length,count);
      }
      if (agent === 'copilot' || agent === 'hermes') {
        const before = provider.requests.length;
        await command('command.invoke',{command_id:agent === 'copilot' ? 'rename' : 'title',arguments:'First local title'});
        const title = 'RW imported 新标题';
        const renamed = await writer('session.rename',{title},{profile_epoch:current.profile_epoch});
        assert.equal(renamed.title,title);
        assert.equal(provider.requests.length,before);
      }
      if (agent === 'hermes') {
        // Keep enough history before Hermes' verbatim tail for a real summary.
        for (let i = 0; i < 5; i++) {
          const text = ('Temporary project note ' + i + '. ').repeat(350);
          await command('message.submit',{mode:'start',client_message_id:randomUUID(),
            content:[{type:'text',id:'context',text}]});
        }
      }
      const compact = ['kimi-code','zcode','copilot','minimax-code','hermes'].includes(agent);
      if (compact) await command('context.compact',['copilot','hermes'].includes(agent) ? {instructions:'Preserve project details.'} : {});
      const beforeRefresh = await writer('history.page');
      if (agent === 'hermes') {
        const summary = beforeRefresh.records.findLast(r => r.payload.role === 'assistant');
        assert.match(text([summary]),/Compressed: [0-9]+ → [0-9]+ messages/);
      }
      const count = provider.requests.length;
      await writer('session.release',{},{profile_epoch:current.profile_epoch});
      await gateway.inventory();
      await bind('read');
      if (agent === 'copilot' || agent === 'hermes') {
        const {sessions} = await call('catalog.list',{host_ref});
        assert.equal(sessions.find(s => s.native_handle === native_handle)?.title,'RW imported 新标题');
      }
      assert.deepEqual((await writer('history.page')).records,beforeRefresh.records);
      assert.equal(provider.requests.length,count);
      await seed(agent,profile,t.signal,native);
      const afterCompact = provider.requests.length;
      assert.ok(afterCompact > count);
      await gateway.inventory();
      await bind('read');
      const more = await writer('sync.pull',{view_id:beforeRefresh.view_id ?? beforeRefresh.records.at(-1).view_id,
        after:beforeRefresh.cut, limit:50});
      assert.deepEqual(more.events.map(r => r.payload.role),['user','assistant']);
      assert.equal(text([more.events[0]]),extra);
      assert.equal(provider.requests.length,afterCompact);
      t.diagnostic('Rediscovery preserved the original view and a new external turn arrived once' +
        (compact ? ' after compaction.' : '.'));
      // A removable volume may disappear before the owner's next update.
      // Revoke it while missing, then verify the same identity on return.
      const other = join(root,'secondary');
      mkdirSync(other);
      await gateway.writable(other);
      renameSync(other,join(root,'secondary-offline'));
      assert.ok((await writer('state.read')).controls.can_submit);
      const filter = {workspace_ids:['ws']};
      const scoped = await call('catalog.list',{host_ref},filter);
      assert.deepEqual(scoped.workspaces.map(w => w.workspace_id),['ws']);
      assert.ok(scoped.sessions.some(row=>row.native_handle === native_handle));
      const search = await call('catalog.search',{host_ref},{...filter,query:'test'});
      assert.deepEqual(search.workspaces,scoped.workspaces);
      assert.deepEqual((await call('catalog.list',{host_ref})).workspaces,scoped.workspaces);
      await assert.rejects(call('catalog.list',{host_ref},{workspace_ids:['extra']}),{code:'workspace_unavailable'});
      const refreshed = await gateway.inventory();
      assert.ok(refreshed.roots.some(row => row.path === profile.cwd && row.count > 0));
      assert.ok(!refreshed.roots.some(row => row.path === other));
      t.diagnostic('An offline secondary volume left both catalog reads and a fresh native scan available.');
      assert.equal(provider.requests.length,afterCompact);
      await gateway.writable();
      const detached = join(root,'disconnected');
      renameSync(profile.cwd,detached);
      try {
        await gateway.revoke();
        await assert.rejects(writer('state.read'),{code:'grant_denied'});
      } finally {
        renameSync(detached,profile.cwd);
      }
      await gateway.readOnly();
      const restored = await bind('read');
      assert.equal((await restored('state.read')).controls.can_submit,false);
      assert.match(text((await restored('history.page')).records),/RW_CONTINUED/);
      t.diagnostic('Revocation completed without the project. Read-only history returned with the same folder.');
    });
  } finally {
    await provider.close();
  }
});
