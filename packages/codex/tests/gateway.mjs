// Test-only, single outstanding request. The isolated Windows process owns every native handle.
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {GatewayTransport} from '@rovewire-labs/common/gateway-transport';
const base=process.argv[2];
const state=mkdtempSync(join(base,'paired-'));
const bridge=join(base,'owned/debug/rovewire-gateway-bridge');
const fixture=join(base,'owned/debug/rovewire-gateway-fixture');
const identity=execFileSync(bridge,['prepare',state,'ws'],{encoding:'utf8'}).trim();
const token=randomBytes(32).toString('hex');
writeFileSync(join(state,'dsh-token'),token,{mode:0o600});
const lines=createInterface({input:process.stdin});
const send=data=>process.stdout.write(JSON.stringify(data)+'\n');
send({identity,token});
await once(lines,'line');
const proxy=createServer({allowHalfOpen:true},s=>{
  const chunks=[];
  s.on('data',c=>chunks.push(c));
  s.once('end',async()=>{
    const response=once(lines,'line');
    send({bytes:Buffer.concat(chunks).toString('base64')});
    s.end(Buffer.from((await response)[0],'base64'));
  });
}).listen(0,'127.0.0.1');
await once(proxy,'listening');
const h={host_ref:'codex:local'};
const transport=new GatewayTransport({gatewayCommand:bridge,gatewayArgs:[fixture,join(state,'gateway.json'),join(state,'requester.json')],
  env:{ROVEWIRE_TEST_HOST_REF:h.host_ref,ROVEWIRE_TEST_DSH_ADDRESS:'127.0.0.1:'+proxy.address().port,
    ROVEWIRE_R3_CONTROL_GRANTS:JSON.stringify([{peer:identity,host:h.host_ref,workspace:'ws',operations:['session.release','model.list','model.select','reasoning.select','permission.list','permission.select','interaction.read','attempt.cancel']}])},
  identity,requestTimeoutMs:30000,connectTimeoutMs:30000});
async function call(op,target,body={},if_match,request_id=randomUUID()){
  const r=await transport.hostExchange({op,target,body,request_id,...(if_match?{if_match}:{})});
  assert.equal(r.op,op);assert.equal(r.request_id,request_id);
  send({observed:op});
  return r.result;
}
const workbench=process.argv[4];
async function sessionHub(ws,opened){
  const service=join(workbench,'apps/desktop/shared/service');
  const {layout}=await import(join(service,'layout.mjs'));
  layout.uiPackageDir=join(workbench,'packages/ui');
  const {SessionHub}=await import(join(service,'session-hub.mjs'));
  const hub=new SessionHub({refs:{local:h.host_ref},labels:{local:{runningEnterMode:'steer'}},
    call:(op,target,body,id,match)=>call(op,target,body,match,id)});
  const entry=hub.register(ws,opened);
  await hub.syncSession(entry);
  return {hub,entry};
}
try{
  const {hosts,failures}=await call('host.describe',{});
  assert.equal(failures.length,0);
  const ws={...h,workspace_id:'ws'};
  const epoch={profile_epoch:hosts[0].profile_epoch};
  const page=await call('catalog.list',h);
  const session=page.sessions.find(v=>v.workspace_id==='ws');
  assert.ok(session);
  const opened=await call('session.bind',ws,{native_handle:session.native_handle,mode:'continue'},epoch);
  const b={session_id:opened.session_id,binding_id:opened.binding_id};
  if(process.argv[3]==='shared'){
    const state=await call('state.read',b);
    assert.equal(state.state,'busy');
    assert.equal(state.controls.can_steer,true);
    assert.equal(state.controls.can_cancel,false);
    const observed=await call('state.wait',b,{after:'older-revision',timeout_ms:0});
    assert.equal(observed.reason,'changed');
    assert.equal(observed.controls.turn_id,state.controls.turn_id);
    const lane=state.capabilities.operations['message.submit'].placements.find(l=>l.mode==='queue');
    assert.equal(lane.requires_turn,true);
    assert.equal(lane.requires_queue_revision,true);
    const {turn_id,active_attempt_id:attempt_id}=state.controls;
    if(workbench){
      const {sendMode}=await import(join(workbench,'packages/ui/session-stream.js'));
      const {hub,entry}=await sessionHub(ws,opened);
      let view=hub.snapshot(entry);
      assert.equal(view.running,true);
      assert.equal(view.source,'native');
      for(const [modified,expected,text] of [[false,'steer','gateway-steer'],[true,'queue','gateway-queued']]){
        const mode=sendMode(view,modified);
        assert.equal(mode,expected);
        const submitted=await hub.submitMessage(view.key,{mode,requestId:randomUUID(),text,
          attemptId:view.activeAttemptId,acknowledgedQueueRevision:view.queueRevision});
        view=submitted.snapshot;
        if(expected==='steer')assert.equal(submitted.result.receipt.turn_id,turn_id);
        else assert.equal(view.queue[0].id,submitted.result.queue_id);
      }
      hub.close();
    }else{
      const steer=await call('message.submit',b,{mode:'steer',client_message_id:randomUUID(),acknowledged_queue_revision:state.queue.queue_revision,
        content:[{id:'text',type:'text',text:'gateway-steer'}]},
        {profile_epoch:state.profile_epoch,head:state.head,turn_id,attempt_id});
      assert.equal(steer.receipt.turn_id,turn_id);
      const current=await call('state.read',b);
      const queue=await call('message.submit',b,{mode:'queue',client_message_id:randomUUID(),acknowledged_queue_revision:current.queue.queue_revision,
        content:[{id:'text',type:'text',text:'gateway-queued'}]},
        {profile_epoch:current.profile_epoch,head:current.head,turn_id,attempt_id,queue_revision:current.queue.queue_revision});
      assert.equal((await call('state.read',b)).queue.items[0].queue_id,queue.queue_id);
    }
  }else{
    const snapshot=await call('sync.snapshot',b);
    assert.equal(snapshot.records.filter(v=>v.payload.role==='assistant').length,3);
    assert.match(JSON.stringify(snapshot.records),/native-middle/);
    const info=await call('state.read',b);
    assert.equal(info.occupancy,'detached_idle');
    assert.equal((await call('live.baseline',b)).active,false);
    const catalog=await call('model.list',b,{});
    const pick=catalog.models.find(m=>m.available&&m.model_id!==info.model.model_id&&
      m.provider_id===info.model.provider_id&&m.efforts.includes('low'));
    assert.ok(pick,'Expected a second selectable native model with effort choices');
    const model={provider_id:pick.provider_id,model_id:pick.model_id,scope:'session'};
    const match={profile_epoch:info.profile_epoch,entity_revision:info.model.revision};
    const service=workbench?await sessionHub(ws,opened):undefined;
    const choose=async (name,body)=>{
      const {hub,entry}=service;
      const {result,snapshot}=await hub.directory(entry.key,name,{action:'select',scope:'session',confirm:true,requestId:randomUUID(),...body});
      assert.equal(result.receipt.state,'accepted');
      return snapshot;
    };
    if(service){
      const staged=await choose('models',{model});
      assert.equal(staged.model.model_id,info.model.model_id);
      const options=(await service.hub.directory(service.entry.key,'reasoning')).result;
      assert.equal(options.model.model_id,pick.model_id);
      assert.ok(options.efforts.includes('low'));
      await choose('reasoning',{effort:'low'});
    }else{
      assert.equal((await call('model.select',b,model,match)).receipt.state,'accepted');
      assert.equal((await call('reasoning.select',b,{...model,reasoning_effort:'low'},match)).receipt.state,'accepted');
    }
    const presets=await call('permission.list',b);
    const chosen=presets.items.find(p=>p.id===':read-only'&&p.selectable);
    assert.ok(chosen,'Missing native read-only profile');
    let result;
    if(service){
      const staged=await choose('permissions',{id:chosen.id});
      assert.deepEqual(staged.pendingSettings,{model:{provider_id:pick.provider_id,model_id:pick.model_id},
        effort:'low',presetId:chosen.id});
      result=(await service.hub.submitMessage(service.entry.key,{requestId:randomUUID(),mode:'start',text:'gateway-fourth'})).result;
    }else{
      const selection=await call('permission.select',b,{scope:'session',selection:{preset_id:chosen.id}},
        {profile_epoch:info.profile_epoch,entity_revision:presets.current.revision});
      assert.equal(selection.receipt.state,'accepted');
      assert.deepEqual(selection.current,presets.current);
      result=await call('message.submit',b,{client_message_id:randomUUID(),mode:'start',content:[{id:'1',type:'text',text:'gateway-fourth'}]},
        {profile_epoch:info.profile_epoch,head:info.head});
    }
    assert.ok(result.receipt.turn_id);
    const until=Date.now()+30000;
    while((await call('state.read',b)).occupancy!=='managed_cooling')assert.ok(Date.now()<until);
    const {current}=await call('permission.list',b);
    assert.equal(current.live,true);
    assert.equal(current.preset_id,chosen.id);
    const confirmed=await call('state.read',b);
    assert.equal(confirmed.permissions.preset_id,current.preset_id);
    assert.equal(confirmed.model.model_id,pick.model_id);
    assert.equal(confirmed.model.reasoning_effort,'low');
    if(service){
      await service.hub.syncSession(service.entry);
      const view=service.hub.snapshot(service.entry);
      assert.equal(view.pendingSettings,undefined);
      assert.equal(view.model.model_id,pick.model_id);
      assert.equal(view.thinkingLevel,'low');
      assert.equal(view.permissions.current,chosen.id);
      service.hub.close();
    }
    const release=await call('session.release',b,{}, {profile_epoch:info.profile_epoch});
    assert.equal(release.receipt.evidence.kind,'process_exit');
    const history=await call('history.page',b);
    assert.equal(history.records.filter(v=>v.payload.role==='assistant').length,4);
    assert.match(JSON.stringify(history.records),/gateway-fourth/);
    assert.ok((await call('request.lookup',{}, {original_request_id:result.receipt.receipt_id})).found);
  }
  send({done:true});
}finally{
  await transport.close();
  proxy.close();lines.close();process.stdin.pause();
}
