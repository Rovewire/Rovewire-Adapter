// A detached Kimi question can outlive its originating model turn.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { requiredPath, withManagedGateway } from './gateway-support.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { createProfile } from './native-profile.mjs';

test('Kimi keeps an unanswered background form across a completed turn', {timeout:90000}, async t => {
  const entry = requiredPath('ROVEWIRE_KIMI_ENTRY');
  const addresses = Object.values(networkInterfaces()).flat();
  assert.ok(addresses.some(a => a.address === '127.0.0.1') && addresses.every(a => a.internal));
  const root = mkdtempSync(join(process.cwd(), 'rw-question-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  let asked = false;
  const provider = await startLoopbackProvider({reply:({tools}) => {
    const ask = tools.find(tool => tool.name === 'AskUserQuestion');
    if (!ask || asked) return 'RW_OK';
    asked = true;
    return {tool:{name:ask.name, arguments:{background:true, questions:[{
      question:'Which theme should the sample use?', header:'Theme', multi_select:false,
      options:[{label:'Blue', description:'Blue sample'}, {label:'Green', description:'Green sample'}],
    }]}}};
  }});
  try {
    const profile = await createProfile({agent:'kimi-code',entry,root,provider});
    await withManagedGateway(t,{root,entry,profile},async ({call, host_ref, version, writable}) => {
      const other = mkdtempSync(join(root,'secondary-'));
      await writable(other);
      const {hosts} = await call('host.describe');
      const opened = await call('session.create',{host_ref,workspace_id:'ws'},{profile:{}},
        {profile_epoch:hosts[0].profile_epoch});
      const target = {session_id:opened.session_id,binding_id:opened.binding_id};
      const session = (op,body,match) => call(op,target,body,match);
      async function prompt(text) {
        const {head,profile_epoch} = await session('state.read');
        await session('message.submit',{mode:'start',client_message_id:randomUUID(),
          content:[{id:'question',type:'text',text}]},{head,profile_epoch});
        let state = await session('state.read');
        while (state.state === 'busy') {
          t.signal.throwIfAborted();
          state = await session('state.wait',{after:state.revision,timeout_ms:15000});
        }
        assert.equal(state.state,'idle');
        return state;
      }
      const state = await prompt('Ask a background question and finish this turn without waiting.');
      assert.ok(asked, 'Kimi did not expose AskUserQuestion');
      assert.ok(provider.requests.some(r => r.hasToolResult));
      assert.equal(state.pending_interactions_summary.count,1);
      assert.equal(state.pending_interactions_summary.blocking,false);
      assert.equal(state.controls.can_respond,true);
      const {pending:[card]} = await session('interaction.read');
      assert.equal(card.kind,'request_user_input');
      assert.equal(card.is_blocking,false);
      await writable();
      assert.deepEqual((await session('interaction.read')).pending,[card]);
      const next = await prompt('Continue independently of the pending question.');
      assert.equal(next.pending_interactions_summary.count,1);
      assert.deepEqual((await session('interaction.read')).pending,[card]);
      const answer = {interaction_id:card.interaction_id, revision:card.revision,
        answer:{answers:[{id:card.questions[0].id,selected_ids:['Blue']}]}};
      const match = {profile_epoch:next.profile_epoch,interaction_revision:card.revision};
      assert.equal((await session('interaction.respond',answer,match)).receipt.state,'accepted');
      assert.equal((await session('interaction.read')).pending.length,0);
      await assert.rejects(session('interaction.respond',answer,match),{code:'stale_revision'});
      t.diagnostic(version + ' delivered the background form, retained it and accepted one response');
    });
  } finally { await provider.close(); }
});
