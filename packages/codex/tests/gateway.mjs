// Test-only, single outstanding request. The isolated Windows process owns every native handle.
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {GatewayTransport} from '../../dsh/dist/gateway-transport.js';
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
    ROVEWIRE_R3_CONTROL_GRANTS:JSON.stringify([{peer:identity,host:h.host_ref,workspace:'ws',operations:['session.release','model.list','permission.list','interaction.read','attempt.cancel']}])},
  identity,requestTimeoutMs:30000,connectTimeoutMs:30000});
async function call(op,target,body={},if_match){
  const request_id=randomUUID();
  const r=await transport.hostExchange({op,target,body,request_id,...(if_match?{if_match}:{})});
  assert.equal(r.op,op);assert.equal(r.request_id,request_id);
  send({observed:op});
  return r.result;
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
  const snapshot=await call('sync.snapshot',b);
  assert.equal(snapshot.records.filter(v=>v.payload.role==='assistant').length,3);
  assert.match(JSON.stringify(snapshot.records),/native-middle/);
  const info=await call('state.read',b);
  assert.equal(info.occupancy,'external_unknown');
  assert.equal((await call('live.baseline',b)).active,false);
  const result=await call('message.submit',b,{client_message_id:randomUUID(),mode:'start',content:[{id:'1',type:'text',text:'gateway-fourth'}]},
    {profile_epoch:info.profile_epoch,head:info.head});
  assert.ok(result.receipt.turn_id);
  const until=Date.now()+30000;
  while((await call('state.read',b)).occupancy!=='managed_cooling')assert.ok(Date.now()<until);
  const release=await call('session.release',b,{}, {profile_epoch:info.profile_epoch});
  assert.equal(release.receipt.evidence.kind,'process_exit');
  const history=await call('history.page',b);
  assert.equal(history.records.filter(v=>v.payload.role==='assistant').length,4);
  assert.match(JSON.stringify(history.records),/gateway-fourth/);
  assert.ok((await call('request.lookup',{}, {original_request_id:result.receipt.receipt_id})).found);
  send({done:true});
}finally{
  await transport.close();
  proxy.close();lines.close();process.stdin.pause();
}
