import {replyFor,respond as reply} from './loopback-responses.js';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {discoverRoots,ensureProject} from '../src/projects.js';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {Host,qualify,discover} from '../src/index.js';
import {validReply} from '@rovewire-labs/common/manifest';
import {Rpc,type Native} from '../src/rpc.js';
const root=process.env.ROVEWIRE_CODEX_TEST_ROOT;
test('isolated native stdio, two writer generations on a loopback Responses fixture',{skip:!root,timeout:120000},async t=>{
  const dir=mkdtempSync(join(root!,'rovewire-'));
  const home=join(dir,'empty'),workspace=join(dir,'workspace');
  mkdirSync(home);mkdirSync(workspace);
  const address=await responses(t);
  const install=await qualify(discover(process.env.ROVEWIRE_CODEX_TEST_EXE),home,dir);
  // Only this fresh HOME can use the loopback transport, without API keys or configuration files.
  const peer='1'.repeat(64);
  const spawn=cp.spawn;
  const mockSpawn=t.mock.method(cp,'spawn',(cmd:string,args:string[],options:Native)=>{
    if(cmd!==install.exe)return spawn(cmd,args,options);assert.equal(options.env.CODEX_HOME,home);
    return spawn(cmd,[...args,'-c','model_providers.loop.name="Loop"','-c',
      'model_providers.loop.base_url="http://127.0.0.1:'+address.port+'/v1"','-c',
      'model_providers.loop.wire_api="responses"','-c','model_provider="loop"'],options);
  });
  syncBuiltinESMExports();
  t.after(()=>{mockSpawn.mock.restore();syncBuiltinESMExports()});
  const host=new Host(install,
    {host:'codex:local',state:dir,workspaces:{ws:{root:workspace,read:[peer],write:[peer],create:[peer]}}});
  t.after(async()=>{for(const w of host.domain.pool.members.values())w.rpc.drain();await host.domain.reader.close()});
  let target:Native={host_ref:'codex:local',workspace_id:'ws'};
  let route:Native|undefined;
  const call=async(op:string,body:Native={},match?:Native)=>{
    const data:Native=await host.exchange(peer,{method:'host_exchange',revision:3,request_id:randomUUID(),op,target,body,
      ...(match?{if_match:{profile_epoch:host.capabilities.profile_epoch,...match}}:{}),...(route?{route}:{})});
    assert.ok(!data.error,op+' '+data.error?.code);
    if(!route?.import)assert.ok(validReply(data),op);
    return data.result;
  };
  const opened=await call('session.create',{profile:{},model_id:'gpt-5-codex'},{});
  assert.equal(opened.persisted,false);
  target={session_id:'s',binding_id:'b'};
  route={session:opened.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'};
  for(let i=0;i<2;i++){
    const before=await call('state.read');
    const result=await call('message.submit',{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:i===0?'adapter-first':'adapter-last'}]},{head:before.head});
    assert.ok(result.receipt.turn_id);
    const writer=host.domain.pool.members.get(opened.session_id)!;
    const feed=host.domain.feeds.get(writer)!;
    while(writer.active&&!writer.closed)await feed.wait(20000);
    assert.equal((await call('live.baseline')).active,false);
    assert.equal((await call('session.release',{},{})).receipt.evidence.kind,'process_exit');
    assert.equal(host.domain.pool.size,0);
    route.import=true;
    const page=await call('history.page');
    delete route.import;
    assert.equal(host.domain.pool.size,0);
    assert.equal(page.records.filter((r:Native)=>r.payload.role==='assistant').length,i===0?1:3);
    assert.match(JSON.stringify(page.records),/isolated response/);
    if (i===1) {
      const history=JSON.stringify(page.records);
      for (const marker of ['adapter-first','native-middle','adapter-last']) {
        assert.equal(history.split(marker).length,2,marker);
      }
      continue;
    }

    // An independent app-server stands in for a second native writer.
    // Keep the original Reader alive for the entire round trip.
    const stale=(await call('state.read')).head;
    let finish!:(event:Native)=>void;
    const completed=new Promise<Native>(resolve=>{finish=resolve});
    const other=new Rpc(install,(method,p)=>{if(method==='turn/completed')finish(p)});
    const submit=(head:string):Promise<Native>=>host.exchange(peer,{
      method:'host_exchange',revision:3,request_id:randomUUID(),op:'message.submit',target,route,
      body:{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'blocked'}]},
      if_match:{profile_epoch:host.capabilities.profile_epoch,head}
    }) as Promise<Native>;
    try {
      await other.initialize();
      const threadId=opened.session_id;
      const native=await other.call('thread/resume',{threadId});
      assert.equal(native.thread.id,threadId);
      assert.match(JSON.stringify(native.thread),/adapter-first/);
      const started=await other.call('turn/start',{threadId,input:[{type:'text',text:'native-middle'}]});
      const event=await completed;
      assert.equal(event.turn.id,started.turn.id);
      assert.equal(event.turn.status,'completed');
      const current=await call('state.read');
      assert.notEqual(current.head,stale);
      assert.equal(current.occupancy,'external_unknown');
      assert.equal(host.domain.pool.size,0);
      const blocked=await submit(current.head);
      assert.equal(blocked.error?.code,'external_locked');
      assert.equal(blocked.error?.effect,'none');
      await host.domain.pool.members.get(threadId)?.rpc.exited;
    } finally {
      other.drain();
      await other.exited;
    }
    assert.equal((await submit(stale)).error?.code,'stale_revision');
    assert.equal(host.domain.pool.size,0);
  }

  if(process.env.ROVEWIRE_GATEWAY_TEST_BASE)await t.test('R3 paired requester to Codex through real Gateway',async()=>{await gateway(host,process.env.ROVEWIRE_GATEWAY_TEST_BASE!);assert.ok(tally.has('session.release'))});
  await host.domain.reader.close();
  mockSpawn.mock.restore();
  syncBuiltinESMExports();
  const reopened=await qualify(install.exe,home,dir);
  const reader=new Rpc(reopened,()=>{});
  try{
    await reader.initialize(true);
    const result=await reader.call('thread/read',{threadId:opened.session_id,includeTurns:true});
    assert.equal(result.thread.turns.length,3);
  }finally{reader.drain();await reader.exited}
});

async function gateway(host:Host,base:string,shared=false){
  const {createInterface}=await import('node:readline');
  const {serve}=await import('../src/server.js');
  const {connect}=await import('node:net');
  const directory=process.env.ROVEWIRE_GATEWAY_TEST_PACKAGE;
  assert.ok(directory?.startsWith('/'),'Set ROVEWIRE_GATEWAY_TEST_PACKAGE to the matching WSL Codex package directory');
  const child=cp.spawn('wsl.exe',['-d','Ubuntu','--cd',directory!,'--','node','tests/gateway.mjs',base,shared?'shared':'standalone',process.env.ROVEWIRE_TEST_WORKBENCH??''],{windowsHide:true,stdio:['pipe','pipe','inherit']});
  const done=once(child,'exit');
  let completed=false;
  let server:ReturnType<typeof serve>|undefined;
  try{
    for await(const line of createInterface({input:child.stdout})){
      const m=JSON.parse(line);
      if(m.identity){
        const ws=host.config.workspaces.ws!;
        ws.read.push(m.identity);ws.write.push(m.identity);ws.create.push(m.identity);
        server=serve(host,m.token,0);await once(server,'listening');child.stdin.write('ready\n');
      }else if(m.bytes){
        const a=server!.address();assert.ok(a&&typeof a==='object');
        const s=connect(a.port,'127.0.0.1');s.end(Buffer.from(m.bytes,'base64'));
        const chunks:Buffer[]=[];
        for await(const c of s)chunks.push(c);
        child.stdin.write(Buffer.concat(chunks).toString('base64')+'\n');
      }else if(m.done)completed=true;
      else if(m.observed)tally.add(m.observed);
    }
    assert.equal((await done)[0],0);assert.ok(completed);
  }finally{child.stdin.end();server?.close()}
}
const tally=new Set<string>();

async function responses(t:import("node:test").TestContext, before?:(payload:string)=>Promise<void>){
  const mock=createServer(async(request,response)=>{
    let payload='';
    for await(const chunk of request)payload+=chunk;
    if(!request.url?.endsWith('/responses')){response.writeHead(404);response.end();return}
    await before?.(payload);
    reply(response,before?replyFor(JSON.parse(payload).input):'isolated response');
  }).listen(0,'127.0.0.1');
  await once(mock,'listening');
  t.after(()=>{mock.closeAllConnections();mock.close()});
  const address=mock.address();assert.ok(address&&typeof address==='object');
  return address;
}

test('shared desktop stdio and R3 adapter alternate without owner exit or manual release',
  {skip:!root,timeout:90000}, async t=>{
  const dir=mkdtempSync(join(root!,'shared-'));
  const home=join(dir,'home'),workspace=join(dir,'project'),endpoint=join(dir,'endpoint');
  mkdirSync(home);mkdirSync(workspace);
  let count=0,notify!:()=>void,finishRequest!:()=>void;
  const pending=new Promise<void>(r=>notify=r),resume=new Promise<void>(r=>finishRequest=r);
  const payloads:string[]=[];
  let receivedQueue!:()=>void;
  const queuedRequest=new Promise<void>(r=>receivedQueue=r);
  let reverseReady!:()=>void,continueReverse!:()=>void,reverseDone!:()=>void;
  const reverseStart=new Promise<void>(r=>reverseReady=r);
  const releaseReverse=new Promise<void>(r=>continueReverse=r);
  const eighth=new Promise<void>(r=>reverseDone=r);
  let gatewayReady!:()=>void,unblock!:()=>void,queueDone!:()=>void;
  const tenth=new Promise<void>(r=>queueDone=r);
  const live=new Promise<void>(r=>gatewayReady=r),wait=new Promise<void>(r=>unblock=r);
  const address=await responses(t,async payload=>{
    payloads.push(payload);
    if(++count===5){notify();await resume}
    if(count===7&&payload.includes('queued-six'))receivedQueue();
    if(count===8){reverseReady();await releaseReverse}
    if(count===11){gatewayReady();await wait}
  });
  const install=await qualify(discover(process.env.ROVEWIRE_CODEX_TEST_EXE),home,dir);
  const spawn=cp.spawn;
  const mockSpawn=t.mock.method(cp,'spawn',(cmd:string,args:string[],options:Native)=>{
    if(cmd!==install.exe)return spawn(cmd,args,options);
    assert.equal(options.env.CODEX_HOME,home);
    return spawn(process.execPath,[fileURLToPath(new URL('../src/desktop-bridge.js',import.meta.url)),
      'serve',endpoint,install.exe,'-c','model_providers.loop.name="Loop"','-c',
      'model_providers.loop.base_url="http://127.0.0.1:'+address.port+'/v1"','-c',
      'model_providers.loop.wire_api="responses"','-c','model_provider="loop"'],options);
  });
  syncBuiltinESMExports();
  t.after(()=>{mockSpawn.mock.restore();syncBuiltinESMExports()});
  let finish:(v:Native)=>void=()=>{};
  let completed=0,turnDone!:()=>void;
  const sixth=new Promise<void>(r=>turnDone=r);
  const desktop=new Rpc(install,(method,p)=>{
    if(method==='turn/completed'){
      finish(p.turn);
      if(++completed===6)turnDone();
      if(completed===8)reverseDone();
      if(completed===10)queueDone();
    }
  });
  t.after(()=>desktop.drain());
  await desktop.initialize(true);
  const projectId=await ensureProject(desktop,workspace);
  assert.equal(await ensureProject(desktop,workspace),projectId);
  const {thread}=await desktop.call('thread/start',{projectId,cwd:workspace,threadSource:'user',model:'gpt-5-codex'});
  async function native(text:string){
    const done=new Promise<Native>(r=>finish=r);
    await desktop.call('turn/start',{threadId:thread.id,input:[{type:'text',text}]});
    assert.equal((await done).status,'completed');
  }
  await native('desktop-one');
  assert.deepEqual(await discoverRoots({...install,sharedEndpoint:endpoint}),[workspace]);
  const peer='1'.repeat(64),target={host_ref:'codex:local',workspace_id:'ws'};
  const host=new Host({...install,sharedEndpoint:endpoint},{host:target.host_ref,state:dir,
    workspaces:{ws:{root:workspace,read:[peer],write:[peer],create:[peer]}}});
  t.after(async()=>{for(const w of host.domain.pool.members.values())w.rpc.drain();await host.domain.reader.close()});
  let route:Native|undefined;
  async function call(op:string,body:Native={},match?:Native){
    const r:Native=await host.exchange(peer,{method:'host_exchange',revision:3,request_id:randomUUID(),op,body,
      target:route?{session_id:'s',binding_id:'b'}:op==='catalog.list'?{host_ref:target.host_ref}:target,
      ...(route?{route}:{}),...(match?{if_match:{profile_epoch:host.capabilities.profile_epoch,...match}}:{})});
    assert.ok(!r.error,op+' '+r.error?.code);
    if(!route?.import)assert.ok(validReply(r),op+' invalid reply');
    return r.result;
  }
  const entries=await call('catalog.list');
  assert.equal(entries.sessions.length,1);
  const opened=await call('session.bind',{native_handle:entries.sessions[0].native_handle,mode:'continue'},{});
  assert.equal(opened.session_id,thread.id);
  route={session:opened.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'};
  async function adapter(text:string){
    const {head}=await call('state.read');
    const done=new Promise<Native>(r=>finish=r);
    const result=await call('message.submit',{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text}]},{head});
    const turn=await done;
    assert.equal(turn.status,'completed');
    assert.equal(turn.id,result.receipt.turn_id);
    const writer=host.domain.pool.members.get(thread.id)!;
    while(writer.active&&!writer.closed)await host.domain.feeds.get(writer)!.wait(5000);
    assert.equal(writer.closed,false);
  }
  const sharedIdle=async()=>{
    const state=await call('state.read');
    assert.equal(state.occupancy,'detached_idle');
    assert.equal(state.controls.can_submit,true);
    assert.equal(state.controls.can_release,false);
  };
  await sharedIdle();
  await adapter('workbench-two');
  await sharedIdle();
  await native('desktop-three');
  await adapter('workbench-four');
  const read=await desktop.call('thread/read',{threadId:thread.id,includeTurns:true});
  assert.equal(read.thread.turns.length,4);
  route.import=true;
  const {records}=await call('history.page');
  for(const text of ['desktop-one','workbench-two','desktop-three','workbench-four']){
    assert.equal(JSON.stringify(read.thread.turns).split(text).length,2);
    assert.equal(JSON.stringify(records).split(text).length,2);
  }
  assert.equal(records.filter((r:Native)=>r.payload.role==='assistant').length,4);
  delete route.import;
  const fifth=native('desktop-five');
  await pending;
  try{
    const state=await call('state.read');
    const {head,controls,queue}=state;
    assert.equal(controls.source,'native');
    assert.equal(controls.can_steer,true);
    assert.equal(controls.can_cancel,false);
    assert.equal(queue.items.length,0);
    const blocked:Native=await host.exchange(peer,{method:'host_exchange',revision:3,request_id:randomUUID(),
      op:'message.submit',route,target:{session_id:'s',binding_id:'b'},
      body:{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'do-not-send'}]},
      if_match:{head,profile_epoch:host.capabilities.profile_epoch}});
    assert.equal(blocked.error?.code,'external_locked');
    assert.equal(blocked.error?.effect,'none');
    const stale:Native=await host.exchange(peer,{method:'host_exchange',revision:3,request_id:randomUUID(),
      op:'message.submit',route,target:{session_id:'s',binding_id:'b'},
      body:{mode:'steer',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'do-not-send'}]},
      if_match:{head,profile_epoch:host.capabilities.profile_epoch,turn_id:'old',attempt_id:controls.active_attempt_id}});
    assert.equal(stale.error?.code,'stale_revision');
    const steer=await call('message.submit',{mode:'steer',client_message_id:randomUUID(),
      content:[{id:'p',type:'text',text:'steer-five'}]},
      {head,attempt_id:controls.active_attempt_id,turn_id:controls.turn_id});
    assert.equal(steer.receipt.turn_id,controls.turn_id);
    const current=await call('state.read');
    const wrongQueue:Native=await host.exchange(peer,{method:'host_exchange',revision:3,request_id:randomUUID(),
      op:'message.submit',route,target:{session_id:'s',binding_id:'b'},
      body:{mode:'queue',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'do-not-send'}]},
      if_match:{head:current.head,profile_epoch:host.capabilities.profile_epoch,turn_id:'old',
        attempt_id:controls.active_attempt_id,queue_revision:current.queue.queue_revision}});
    assert.equal(wrongQueue.error?.code,'stale_revision');
    const queued=await call('message.submit',{mode:'queue',client_message_id:randomUUID(),
      content:[{id:'p',type:'text',text:'queued-six'}]},
      {head:'older-stream-head',turn_id:controls.turn_id,attempt_id:controls.active_attempt_id,queue_revision:current.queue.queue_revision});
    assert.equal(queued.receipt.state,'queued');
    const observed=await desktop.call('thread/queue/list',{threadId:thread.id});
    assert.equal(observed.data[0].id,queued.queue_id);
    assert.equal(observed.data[0].input[0].text,'queued-six');
    const visible=await call('state.read');
    const extra=await call('message.submit',{mode:'queue',client_message_id:randomUUID(),
      content:[{id:'p',type:'text',text:'withdraw-this'}]},
      {head:visible.head,turn_id:controls.turn_id,attempt_id:controls.active_attempt_id,queue_revision:visible.queue.queue_revision});
    const listed=await call('state.read');
    assert.equal(listed.queue.items.length,2);
    const updated=await call('queue.update',{action:'edit',item_id:extra.queue_id,
      content:[{id:'text',type:'text',text:'remove-this'}]},{queue_revision:listed.queue.queue_revision});
    assert.equal((await desktop.call('thread/queue/list',{threadId:thread.id})).data[1].input[0].text,'remove-this');
    await call('queue.update',{action:'remove',item_id:extra.queue_id},{queue_revision:updated.queue_revision});
    assert.equal((await desktop.call('thread/queue/list',{threadId:thread.id})).data.length,1);
    const writer=host.domain.pool.members.get(thread.id)!;
    writer.rpc.drain();
    await Promise.all([writer.rpc.exited,host.domain.reader.close()]);
  }finally{finishRequest()}
  await fifth;
  const timeout=AbortSignal.timeout(12000);
  await Promise.race([queuedRequest,once(timeout,'abort').then(()=>assert.fail('native queue did not dispatch'))]);
  await sixth;
  assert.equal((await desktop.call('thread/queue/list',{threadId:thread.id})).data.length,0);
  assert.ok(payloads[5]?.includes('steer-five'));
  assert.ok(!payloads[5]?.includes('queued-six'));
  const after=await desktop.call('thread/read',{threadId:thread.id,includeTurns:true});
  assert.equal(after.thread.turns.length,6);
  assert.equal(count,7);
  const seventh=adapter('workbench-seven');
  await reverseStart;
  try{
    const state=await call('state.read');
    assert.equal(state.controls.source,'panel');
    assert.equal(state.controls.can_steer,true);
    const threadId=thread.id;
    await desktop.call('turn/steer',{threadId,expectedTurnId:state.controls.turn_id,
      input:[{type:'text',text:'reverse-steer'}]});
    const queued=await desktop.call('thread/queue/add',{threadId,clientUserMessageId:randomUUID(),
      input:[{type:'text',text:'reverse-queue'}]});
    const seen=await call('state.read');
    assert.equal(seen.queue.items[0].queue_id,queued.queuedSubmission.id);
    assert.equal(seen.queue.items[0].content[0].text,'reverse-queue');
  }finally{continueReverse()}
  await seventh;
  await eighth;
  assert.equal(count,10);
  assert.doesNotMatch(JSON.stringify(payloads),/withdraw-this|remove-this|do-not-send/);
  assert.ok(payloads[8]?.includes('reverse-steer')&&!payloads[8]?.includes('reverse-queue'));
  assert.ok(payloads[9]?.includes('reverse-queue'));
  assert.equal((await call('state.read')).queue.items.length,0);
  assert.doesNotMatch(JSON.stringify(after.thread.turns),/do-not-send/);
  if(process.env.ROVEWIRE_GATEWAY_TEST_BASE)await t.test('paired Gateway steering and queue on a desktop turn',async()=>{
    const idle=await call('state.read');
    const relay=host.domain.pool.members.get(thread.id);
    assert.ok(relay);
    const waiting=call('state.wait',{after:idle.revision,timeout_ms:3000});
    await relay.release();
    const refreshed=await waiting;
    assert.equal(refreshed.occupancy,'detached_idle');
    assert.equal(refreshed.controls.can_submit,true);
    const current=native('desktop-nine');
    await live;
    try{await gateway(host,process.env.ROVEWIRE_GATEWAY_TEST_BASE!,true)}
    finally{unblock()}
    await current;
    await tenth;
    assert.ok(payloads[11]?.includes('gateway-steer')&&!payloads[11]?.includes('gateway-queued'));
    assert.ok(payloads[12]?.includes('gateway-queued'));
    assert.equal(count,13);
    const final=await desktop.call('thread/read',{threadId:thread.id,includeTurns:true});
    assert.equal(final.thread.turns.length,10);
    const answers=final.thread.turns.slice(-2).map((turn:Native)=>
      turn.items.filter((item:Native)=>item.type==='agentMessage').at(-1)?.text);
    assert.match(answers[0],/当前轮/);
    assert.match(answers[1],/下一轮/);
    assert.ok(final.thread.turns.every((turn:Native)=>turn.status==='completed'));
    assert.equal((await desktop.call('thread/queue/list',{threadId:thread.id})).data.length,0);
  });
});

test('adopt an independently initialized native store, restart, and reject a different volume/file identity',
  {skip:!root,timeout:180000},async()=>{
    const dir=mkdtempSync(join(root!,'adoption-'));
    const home=join(dir,'native'),other=join(dir,'other'),state=join(dir,'state');
    for(const path of [home,other,state])mkdirSync(path);
    const exe=discover(process.env.ROVEWIRE_CODEX_TEST_EXE);
    const {versionOf}=await import('../src/compatibility.js');
    const {environment}=await import('../src/process.js');
    const version=versionOf(cp.execFileSync(exe,['--version'],{encoding:'utf8',cwd:dir,env:environment(dir)}));
    const independent=new Rpc({exe,home,version,verify:()=>{}},()=>{});
    try{await independent.initialize()}finally{independent.drain();await independent.exited}
    const fs=await import('node:fs');
    const identity=()=>fs.statSync(join(home,'state_5.sqlite'),{bigint:true}).ino;
    const before=identity();
    const adopted=await qualify(exe,home,state);
    adopted.verify();
    assert.ok(fs.existsSync(join(state,'codex-source.json')));
    const resumed=await qualify(exe,home,state);
    resumed.verify();
    assert.equal(identity(),before);
    await assert.rejects(qualify(exe,other,state),/source_mismatch/);
    assert.deepEqual(fs.readdirSync(other),[]);
    await assert.rejects(qualify(exe,home,state,version),/incompatible_store/);
});
