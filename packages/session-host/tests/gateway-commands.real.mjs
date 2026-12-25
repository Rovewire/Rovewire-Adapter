// Run only with an isolated project, real local ZCode and loopback networking.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {networkInterfaces,tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import { requiredPath,withManagedGateway } from './gateway-support.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { createProfile } from './native-profile.mjs';

test('ZCode v4 handles a native compact after a completed exchange',{timeout:165000},async t=>{
  const agent = 'zcode';
  assert.equal(process.env.ROVEWIRE_AGENT,agent);
  assert.ok(Object.values(networkInterfaces()).flat().every(a=>a.internal));
  const entry = requiredPath('ROVEWIRE_AGENT_ENTRY');
  const installation = {entry_path:entry,kind:'managed_package',package_root:requiredPath('ROVEWIRE_AGENT_ROOT')};
  const root = mkdtempSync(join(tmpdir(),'rw-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const provider = await startLoopbackProvider({requireAuth:false,reply:info =>
    info.index === 0 ? 'RW_FIRST. This is a temporary project.' : 'RW_SUMMARY. Temporary project context.'});
  try {
    const profile = await createProfile({agent,entry,root,provider});
    await withManagedGateway(t,{agent,root,profile,entry,installation},async ({call,host_ref,version})=>{
      const {hosts} = await call('host.describe');
      const opened = await call('session.create',{host_ref,workspace_id:'ws'},
        {profile:{}},{profile_epoch:hosts[0].profile_epoch});
      const target = {session_id:opened.session_id,binding_id:opened.binding_id};
      const session = (op,body,match)=>call(op,target,body,match);
      async function submit(op,body) {
        const {head,profile_epoch} = await session('state.read');
        const {receipt} = await session(op,body,{head,profile_epoch});
        assert.equal(receipt.state,'accepted');
        let state = await session('state.read');
        while(state.state === 'busy') {
          t.signal.throwIfAborted();
          assert.equal(state.pending_interactions_summary.blocking,false);
          state = await session('state.wait',{after:state.revision,timeout_ms:15000});
        }
        const {records} = await session('history.page');
        const final = records.at(-1);
        t.diagnostic(JSON.stringify({op,end:final.payload.status,gaps:records.filter(e=>e.kind==='gap.recorded').map(e=>e.payload.code),calls:provider.requests.length}));
        assert.equal(final.payload.turn_id,receipt.turn_id);
        assert.equal(final.payload.status,'completed');
      }
      await submit('message.submit',{mode:'start',client_message_id:randomUUID(),
        content:[{id:'message',type:'text',text:'Summarize the working context of this sample.'}]});
      const {items} = await session('input.candidates',{kind:'command',query:''});
      t.diagnostic(JSON.stringify({version,commands:items.map(c=>c.id)}));
      const compact = items.find(c=>c.id.replace(/^\//,'')==='compact');
      assert.ok(compact,'No compact command published');
      await submit('command.invoke',{command_id:compact.id,arguments:''});
      const refreshed = await session('state.read');
      assert.ok(refreshed.capabilities.operations['context.compact'].enabled);
      await submit('message.submit',{mode:'start',client_message_id:randomUUID(),
        content:[{id:'followup',type:'text',text:'Summarize a second temporary task.'}]});
      await submit('context.compact',{});
      const state = await session('state.read');
      assert.ok(state.controls.can_submit);
    });
  } finally { await provider.close(); }
});
