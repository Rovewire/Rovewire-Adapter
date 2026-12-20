import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {Host,qualify,discover} from '../src/index.js';
import {validReply} from '../src/manifest.js';
import {Rpc,type Native} from '../src/rpc.js';
const root=process.env.ROVEWIRE_CODEX_TEST_ROOT;
test('isolated native stdio, two writer generations on a loopback Responses fixture',{skip:!root,timeout:120000},async t=>{
  const dir=mkdtempSync(join(root!,'rovewire-'));
  const home=join(dir,'empty'),workspace=join(dir,'workspace');
  mkdirSync(home);mkdirSync(workspace);
  const mock=createServer((request,response)=>{
    request.resume();
    if(!request.url?.endsWith('/responses')){response.writeHead(404);response.end();return}
    response.writeHead(200,{'Content-Type':'text/event-stream'});
    const emit=(type:string,value:Native)=>response.write('event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n');
    const id='resp_'+randomUUID(),text='isolated response';
    const item={id:'msg_'+randomUUID(),type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
    emit('response.created',{response:{id,object:'response',status:'in_progress',output:[]}});
    emit('response.output_item.added',{item:{...item,status:'in_progress',content:[]},output_index:0});
    emit('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:text});
    emit('response.output_item.done',{item,output_index:0});
    emit('response.completed',{response:{id,object:'response',status:'completed',output:[item],usage:{input_tokens:2,output_tokens:2,total_tokens:4}}});
    response.end();
  }).listen(0,'127.0.0.1');
  await once(mock,'listening');
  t.after(()=>{mock.closeAllConnections();mock.close()});
  const address=mock.address();assert.ok(address&&typeof address==='object');
  const install=await qualify(discover(),home,dir);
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
});

async function gateway(host:Host,base:string){
  const {createInterface}=await import('node:readline');
  const {serve}=await import('../src/server.js');
  const {connect}=await import('node:net');
  const directory=process.env.ROVEWIRE_GATEWAY_TEST_PACKAGE;
  assert.ok(directory?.startsWith('/'),'Set ROVEWIRE_GATEWAY_TEST_PACKAGE to the matching WSL Codex package directory');
  const child=cp.spawn('wsl.exe',['-d','Ubuntu','--cd',directory!,'--','node','tests/gateway.mjs',base],{windowsHide:true,stdio:['pipe','pipe','inherit']});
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
