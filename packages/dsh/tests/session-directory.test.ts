import assert from 'node:assert/strict';
import test from 'node:test';
import {directory} from '../src/dsh-directory.js';
import type {LocalExchange} from '@rovewire-labs/common/session-exchange';

test('DSH permission setter targets the live session and model selection requires the host default scope',async()=>{
  const session={id:'demo'};
  let preset='workspace-write';
  let model={provider:'local',model:'first'};
  const ctx={
    agents:new Map([[session.id,{session,model:{current:()=>model}}]]),
    permissionPresets:{
      catalog:()=>({options:[{value:'plugin',name:'Custom plugin'}]}),
      current:()=>preset,
      set:(target:unknown,name:string)=>{assert.equal(target,session);preset=name},
    },
    sessionController:{selectModel:async(next:typeof model)=>({selected:model=next})},
  };
  const dir=directory(ctx,session.id,[{seq:1,type:'approval/policy',data:{policy:'ask'}}]);
  assert.equal(dir.status().permissions?.approval,'ask');
  await assert.rejects(dir.selectPreset('plugin',true),/session_busy/);
  await assert.rejects(dir.selectPreset('missing',false),/unsupported_semantics/);
  assert.equal(preset,'workspace-write');
  await dir.selectPreset('plugin',false);
  assert.equal(dir.status().permissions?.current,'plugin');
  const run=(scope:string,busy=false)=>dir.invoke({op:'model.select',body:{
    scope,model:{provider:'local',model_id:'second'},
  }} as unknown as LocalExchange,new AbortController().signal,busy);
  await assert.rejects(run('session'),/unsupported_semantics/);
  await assert.rejects(run('session_and_host_default',true),/session_busy/);
  assert.equal(model.model,'first');
  await run('session_and_host_default');
  assert.equal(dir.status().model?.model_id,'second');
});
