import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {connect} from 'node:net';
import {once} from 'node:events';
import {serve} from '../src/server.js';
import {alias,Rejection} from '@rovewire-labs/common/session-exchange';
import {validReply} from '@rovewire-labs/common/manifest';
import {Host} from '../src/host.js';
import {Writer,type Pool} from '../src/writer-pool.js';
import type {Reader} from '../src/reader.js';
import {rpcFailure,type Channel,type Native} from '../src/rpc.js';
import type {Installation} from '../src/process.js';
import {disposeLockProbes} from '../src/lock-observer.js';
import {holdLock,type LockHolder} from './lock-holder.js';

const peer='a'.repeat(64);
const userItem=(id:string,text:string)=>({id,type:'userMessage',content:[{type:'text',text}]});
const agentItem=(id:string,text:string)=>({id,type:'agentMessage',text});
const turn=(id:string,status:string,text:string)=>({id,status,itemsView:'full',items:[userItem(id+'-u',text),agentItem(id+'-a','assistant answer '+id)]});

class FakeChannel implements Channel{
  readonly exited:Promise<void>;
  readonly calls:Array<[string,Native]> =[];
  private finishExit:()=>void=()=>{};
  constructor(private readonly service:FakeService){
    this.exited=new Promise<void>(resolve=>{this.finishExit=resolve});
  }
  async initialize(_experimental?:boolean){return this}
  call(method:string,params:Native){this.calls.push([method,params]);return this.service.channelCall(method,params)}
  reply(){}
  drain(){this.service.drained.push(this)}
  finish(){this.finishExit()}
}

class FakePool{
  readonly members=new Map<string,Writer>();
  constructor(private readonly service:FakeService){}
  async acquire(key:string,_create:()=>Channel,start:(w:Writer)=>Promise<string>,cleanup:(w:Writer)=>void){
    const prior=this.members.get(key);
    if(prior){
      if(prior.draining||prior.unknown)throw new Rejection('release_pending');
      return prior;
    }
    const channel=new FakeChannel(this.service);
    this.service.channels.push(channel);
    const w=new Writer(key,channel,9000);
    void channel.exited.then(()=>{
      w.closed=true;w.refresh();
      if(this.members.get(w.key)===w)this.members.delete(w.key);
      try{cleanup(w)}catch{}
    });
    try{
      const id=await start(w);
      w.dispatch--;w.key=id;this.members.set(id,w);w.refresh();
      return w;
    }catch(error){
      w.draining=true;channel.drain();
      throw error;
    }
  }
}

class FakeService{
  readonly threads=new Map<string,Native>();
  readonly turns=new Map<string,Native[]>();
  readonly forkCalls:Native[]=[];
  readonly channelCalls:Array<[string,Native]> =[];
  readonly channels:FakeChannel[]=[];
  readonly drained:FakeChannel[]=[];
  forks=0;
  created=0;
  turnsStarted=0;
  readonly pool:FakePool;
  readonly reader={call:(method:string,params:Native)=>this.readerCall(method,params)};
  constructor(private readonly workspace:string){this.pool=new FakePool(this)}
  add(id:string,options:Native={}){
    this.threads.set(id,{id,cwd:this.workspace,modelProvider:'loop',status:{type:'idle'},turns:[],...options});
    if(!this.turns.has(id))this.turns.set(id,[]);
  }
  async readerCall(method:string,params:Native):Promise<Native>{
    if(method==='thread/list')return {data:[...this.threads.values()].map(t=>({...t})),nextCursor:null};
    if(method==='thread/read'){
      const found=this.threads.get(String(params.threadId));
      if(!found)throw new Error('thread not found: '+String(params.threadId));
      return {thread:{...found}};
    }
    if(method==='thread/turns/list'){
      const list=this.turns.get(String(params.threadId));
      if(!list)throw new Error('thread not found: '+String(params.threadId));
      const data=(params.sortDirection==='desc'?[...list].reverse():[...list]).map(t=>({...t}));
      return {data,nextCursor:null};
    }
    if(method==='thread/queue/list'||method==='thread/items/list'||method==='project/list')return {data:[],nextCursor:null};
    throw new Error('unexpected reader method '+method);
  }
  async channelCall(method:string,params:Native):Promise<Native>{
    this.channelCalls.push([method,params]);
    if(method==='thread/queue/list')return {data:[],nextCursor:null};
    if(method==='thread/start'){
      const id='created-thread-'+(++this.created);
      const thread={id,cwd:this.workspace,modelProvider:'loop',status:{type:'idle'},turns:[],name:null,preview:''};
      this.threads.set(id,thread);this.turns.set(id,[]);
      return {thread:{...thread},modelProvider:'loop',cwd:this.workspace,model:'gpt-5-codex'};
    }
    if(method==='thread/resume'){
      const found=this.threads.get(String(params.threadId));
      if(!found)throw new Error('thread not found: '+String(params.threadId));
      return {thread:{...found},modelProvider:found.modelProvider,cwd:this.workspace,model:'gpt-5-codex'};
    }
    if(method==='turn/start'){
      return {turn:{id:'submitted-turn-'+(++this.turnsStarted),status:'inProgress'}};
    }
    if(method!=='thread/fork')throw new Error('unexpected channel method '+method);
    this.forkCalls.push(params);
    const source=this.threads.get(String(params.threadId));
    const list=this.turns.get(String(params.threadId));
    if(!source||!list)throw new Error('thread not found: '+String(params.threadId));
    const at=list.findIndex(t=>t.id===params.lastTurnId);
    if(at<0)throw new Error('anchor not found: '+String(params.lastTurnId));
    const id='fork-thread-'+(++this.forks);
    const copied=list.slice(0,at+1).map(t=>({...t,items:(t.items as Native[]).map(v=>({...v}))}));
    const forked={...source,id,name:null,preview:'fork preview',forkedFromId:String(params.threadId),ephemeral:false,status:{type:'idle'}};
    this.threads.set(id,forked);this.turns.set(id,copied);
    return {thread:{...forked},modelProvider:source.modelProvider,cwd:this.workspace,model:'gpt-5-codex'};
  }
}

function setup(world:FakeService,extra:{homeFiles?:string[];shared?:boolean}={}){
  const dir=mkdtempSync(join(tmpdir(),'codex-host-'));
  const home=join(dir,'home'),state=join(dir,'state'),workspace=join(dir,'work');
  mkdirSync(home);mkdirSync(state);mkdirSync(workspace);
  const locks=join(home,'thread-writer-locks');
  mkdirSync(locks);
  for(const file of extra.homeFiles??[])writeFileSync(join(home,file),'');
  // The fake workspace is a fresh temp directory; the service reads this root.
  (world as unknown as {workspace:string}).workspace=workspace;
  for(const thread of world.threads.values())(thread as Native).cwd=workspace;
  const install:Installation={exe:'fake-codex',home,version:'0.179.0',verify:()=>{},
    ...(extra.shared?{sharedEndpoint:join(dir,'endpoint')}:{})};
  const host=new Host(install,{host:'codex:test',state,workspaces:{ws:{root:workspace,read:[peer],write:[peer],create:[peer]}}});
  host.domain.reader=world.reader as unknown as Reader;
  host.domain.pool=world.pool as unknown as Pool;
  return {dir,home,workspace,host,world,locks};
}

function closeJournal(host:Host){try{(host.journal as unknown as {db?:{close?:()=>void}}).db?.close?.()}catch{}}

async function call(env:{host:Host},state:{target:Native;route?:Native|undefined},op:string,body:Native={},match?:Native){
  const data:Native=await env.host.exchange(peer,{method:'host_exchange',revision:3,request_id:randomUUID(),op,target:state.target,body,
    ...(match!==undefined?{if_match:{profile_epoch:env.host.capabilities.profile_epoch,...match}}:{}),...(state.route?{route:state.route}:{})});
  if(!data.error&&!state.route?.import)assert.ok(validReply(data),op+' invalid reply');
  return data;
}

async function ownedSession(t:TestContext,shared=false){
  const env=setup(new FakeService(''),{shared});
  const {world,host}=env;
  t.after(async()=>{
    for(const channel of world.channels)channel.finish();
    await Promise.all(world.channels.map(channel=>channel.exited));
    disposeLockProbes();closeJournal(host);rmSync(env.dir,{recursive:true,force:true});
  });
  const made=await call(env,{target:{host_ref:'codex:test',workspace_id:'ws'}},'session.create',{profile:{}},{});
  const id=made.result.session_id as string;
  const state={target:{session_id:'s',binding_id:'b'},route:{session:made.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}};
  const request=(op:string,body:Native={},match:Native={})=>({
    method:'host_exchange',revision:3,request_id:randomUUID(),op,...state,body,
    if_match:{profile_epoch:host.capabilities.profile_epoch,...match}
  });
  const send=async(input:Native,signal?:AbortSignal)=>{
    const data:Native=await host.exchange(peer,input,signal);
    assert.ok(validReply(data),input.op+' invalid reply');
    return data;
  };
  return {env,world,host,id,state,request,send};
}

async function settledRelease(releasing:Promise<Native>){
  const result=await Promise.race([releasing,new Promise<undefined>(resolve=>setImmediate(()=>resolve(undefined)))]);
  assert.ok(result,'release must settle within the simulated deadline');
  return result;
}

test('session.release reports a bounded pending drain and retains the writer until close',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {env,world,host,id,state,request,send}=await ownedSession(t);
  const writer=world.pool.members.get(id)!;
  const channel=world.channels[0]!;
  const settings={peer,params:{model:'next'}};
  host.journal.put(settings,'settings',id);
  const command=request('session.release');
  const releasing=send(command);
  assert.equal(writer.draining,true);
  assert.equal((await call(env,state,'state.read')).result.controls.can_release,false);
  const concurrent=await send(request('session.release'));
  assert.equal(concurrent.error?.code,'release_pending');
  assert.equal(world.drained.length,1);
  t.mock.timers.tick(3000);
  await Promise.resolve();
  assert.equal(world.drained.length,2);
  t.mock.timers.tick(2000);
  const result=await settledRelease(releasing);
  assert.equal(result.error?.code,'release_pending');
  assert.equal(result.error.effect,'unknown');
  assert.equal(result.result,undefined);
  assert.deepEqual(host.journal.get('settings',id),settings);
  assert.equal(world.pool.members.get(id),writer);
  channel.finish();
  await channel.exited;
  assert.equal(world.pool.members.has(id),false);
  assert.deepEqual(await send(command),result,'late close cannot turn the journal entry into a success');
});

test('session.release requires a quiet writer and observed relay close, then reports shared activity',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {world,host,id,request,send}=await ownedSession(t,true);
  const writer=world.pool.members.get(id)!;
  writer.active=true;
  assert.equal((await send(request('session.release'))).error?.code,'session_busy');
  assert.equal(world.drained.length,0);
  writer.active=false;
  world.threads.get(id)!.status={type:'active'};
  host.journal.put({peer,params:{model:'next'}},'settings',id);
  const command=request('session.release');
  const releasing=send(command);
  t.mock.timers.tick(3000);
  await Promise.resolve();
  assert.equal(world.pool.members.get(id),writer);
  assert.equal(host.journal.get('result',peer,command.request_id)?.result,undefined);
  world.channels[0]!.finish();
  const released=await releasing;
  assert.equal(released.result.receipt.evidence.kind,'process_exit');
  assert.equal(released.result.occupancy,'managed_active');
  assert.deepEqual(host.journal.get('settings',id),{});
  assert.equal(world.pool.members.has(id),false);
  assert.deepEqual(await send(command),released);
});

test('session.release bounds a stalled occupancy read after confirmed relay exit',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {world,request,send}=await ownedSession(t,true);
  let finish!:(result:Native)=>void;
  const blocked=new Promise<Native>(resolve=>{finish=resolve});
  let observed=false;
  world.readerCall=async method=>{
    assert.equal(method,'thread/read');
    observed=true;
    return blocked;
  };
  const command=request('session.release');
  const releasing=send(command);
  world.channels[0]!.finish();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.ok(observed);
  t.mock.timers.tick(10000);
  const released=await settledRelease(releasing);
  assert.equal(released.result.receipt.evidence.kind,'process_exit');
  assert.equal(released.result.occupancy,'external_unknown');
  finish({thread:{status:{type:'idle'}}});
  assert.deepEqual(await send(command),released);
});

test('fork_latest preserves an unknown outcome when observing the new history fails',async t=>{
  const {world,id,host,request,send}=await ownedSession(t);
  world.turns.set(id,[turn('completed-turn','completed','question')]);
  const read=world.readerCall.bind(world);
  world.readerCall=async(method,params)=>{
    if(method==='thread/turns/list'&&params.threadId!==id)throw new Rejection('timeout');
    return read(method,params);
  };
  const fork=request('session.fork_latest');
  const result=await send(fork);
  assert.equal(result.error?.code,'outcome_unknown');
  assert.equal(result.error.effect,'unknown');
  assert.equal(result.result,undefined);
  assert.equal(world.threads.has('fork-thread-1'),true);
  assert.equal(host.journal.get('fork-origin','fork-thread-1')?.native_id,id);
  world.readerCall=read;
  // Journal replay crosses a JSON boundary. The live operations map has
  // a null prototype, while a deserialized map has the Object prototype.
  assert.deepEqual(await send(fork),JSON.parse(JSON.stringify(result)));
  assert.equal(world.forkCalls.length,1);
});

test('fork_latest stops an expired source scan but completes observation after native creation',async t=>{
  const {world,id,request,send}=await ownedSession(t);
  world.turns.set(id,[turn('completed-turn','completed','question')]);
  const read=world.readerCall.bind(world);
  const before=new AbortController();
  let pages=0;
  world.readerCall=async(method,params)=>{
    if(method==='thread/turns/list'&&++pages===1){
      before.abort();
      return {data:[],nextCursor:'more'};
    }
    return read(method,params);
  };
  const expired=await send(request('session.fork_latest'),before.signal);
  assert.equal(expired.error?.code,'timeout');
  assert.equal(expired.error.effect,'none');
  assert.equal(pages,1);
  assert.equal(world.forkCalls.length,0);
  world.readerCall=read;
  const after=new AbortController();
  const native=world.channelCall.bind(world);
  world.channelCall=async(method,params)=>{
    const reply=await native(method,params);
    if(method==='thread/fork')after.abort();
    return reply;
  };
  const fork=request('session.fork_latest');
  const result=await send(fork,after.signal);
  assert.ok(after.signal.aborted);
  assert.equal(result.result.session_id,'fork-thread-1');
  assert.equal(result.result.receipt.state,'completed');
  // Journal replay crosses a JSON boundary. The live operations map has
  // a null prototype, while a deserialized map has the Object prototype.
  assert.deepEqual(await send(fork),JSON.parse(JSON.stringify(result)));
  assert.equal(world.forkCalls.length,1);
});

test('fork_latest forks through the last completed turn, records lineage and keeps the source intact',async t=>{
  const world=new FakeService('');
  world.add('source-thread',{name:'Origin thread',preview:'first line'});
  world.turns.set('source-thread',[turn('turn-1','completed','first question'),turn('turn-2','completed','second question'),turn('turn-3','inProgress','not finished')]);
  world.add('parent-thread',{name:'Parent title',preview:'parent preview'});
  world.add('child-thread',{forkedFromId:'parent-thread',preview:'child preview'});
  world.turns.set('child-thread',[turn('child-turn','completed','child question')]);
  const env=setup(world);
  t.after(()=>{for(const w of world.pool.members.values())w.closed=true;disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true})});
  const targetW={host_ref:'codex:test',workspace_id:'ws'};
  const catalogState={target:{host_ref:'codex:test'}};
  const listed=await call(env,catalogState,'catalog.list');
  assert.ok(!listed.error);
  const source=listed.result.sessions.find((s:Native)=>s.native_handle===alias('codex:test','ws','source-thread'));
  const child=listed.result.sessions.find((s:Native)=>s.native_handle===alias('codex:test','ws','child-thread'));
  assert.equal(source.occupancy,'detached_idle');
  assert.equal(source.forked_from,undefined);
  assert.deepEqual(child.forked_from,{title:'Parent title',native_id:'parent-thread'});
  const bound=await call(env,{target:targetW},'session.bind',{native_handle:alias('codex:test','ws','source-thread'),mode:'continue'},{});
  assert.ok(!bound.error);
  const binding=bound.result;
  const state={target:{session_id:'s',binding_id:'b'},route:{session:binding.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}} as {target:Native;route?:Native|undefined};
  const before=await call(env,state,'state.read');
  assert.equal(before.result.occupancy,'detached_idle');
  const sourceTurnsBefore=JSON.stringify(world.turns.get('source-thread'));
  const sourceThreadBefore=JSON.stringify(world.threads.get('source-thread'));
  const forked=await call(env,state,'session.fork_latest',{},{});
  assert.ok(!forked.error,JSON.stringify(forked.error));
  const result=forked.result;
  assert.equal(result.parent_session_id,'source-thread');
  assert.equal(result.session_id,'fork-thread-1');
  assert.equal(result.mode,'continue');
  assert.equal(result.persisted,true);
  assert.ok(typeof result.binding_id==='string'&&result.binding_id.length>0);
  assert.ok(typeof result.view_id==='string'&&result.view_id.length>0);
  assert.ok(typeof result.head==='string'&&result.head.length>0);
  assert.deepEqual(result.session.forked_from,{title:'Origin thread',native_id:'source-thread'});
  assert.equal(result.session.occupancy,'managed_cooling');
  assert.equal(result.session.read_only,false);
  assert.deepEqual(world.forkCalls,[{threadId:'source-thread',lastTurnId:'turn-2',ephemeral:false,excludeTurns:true}]);
  assert.deepEqual(world.turns.get('fork-thread-1')!.map(t=>t.id),['turn-1','turn-2']);
  assert.ok(!JSON.stringify(world.turns.get('fork-thread-1')).includes('turn-3'));
  assert.equal(JSON.stringify(world.turns.get('source-thread')),sourceTurnsBefore);
  assert.equal(JSON.stringify(world.threads.get('source-thread')),sourceThreadBefore);
  // The returned binding is journaled and immediately usable for state and history.
  const forkState={target:{session_id:result.session_id,binding_id:result.binding_id},route:{session:result.binding_id,workspace_id:'ws',mode:'continue',view_id:'fork-v'}} as {target:Native;route?:Native|undefined};
  const read=await call(env,forkState,'state.read');
  assert.equal(read.result.occupancy,'managed_cooling');
  assert.equal(read.result.controls.can_submit,true);
  assert.equal(read.result.head,result.head);
  assert.deepEqual(read.result.forked_from,{title:'Origin thread',native_id:'source-thread'});
  forkState.route!.import=true;
  const page=await call(env,forkState,'history.page');
  const history=JSON.stringify(page.result.records);
  assert.equal(history.split('first question').length,2);
  assert.equal(history.split('second question').length,2);
  assert.ok(!history.includes('not finished'));
  assert.equal(page.result.records.filter((r:Native)=>r.payload?.role==='assistant').length,2);
  delete forkState.route!.import;
  // Even after the writer is gone, catalog and state still resolve lineage from the native thread.
  world.pool.members.delete('fork-thread-1');
  const cat2=await call(env,catalogState,'catalog.list');
  const entry=cat2.result.sessions.find((s:Native)=>s.native_handle===alias('codex:test','ws','fork-thread-1'));
  assert.deepEqual(entry.forked_from,{title:'Origin thread',native_id:'source-thread'});
  assert.equal(entry.occupancy,'detached_idle');
  const read2=await call(env,forkState,'state.read');
  assert.equal(read2.result.occupancy,'detached_idle');
  assert.deepEqual(read2.result.forked_from,{title:'Origin thread',native_id:'source-thread'});
});

test('fork_latest rejects sources without a completed turn and leaves them untouched',async t=>{
  const world=new FakeService('');
  world.add('running-thread',{name:'Busy'});
  world.turns.set('running-thread',[turn('running-1','inProgress','still running')]);
  world.add('empty-thread',{name:'Empty'});
  world.turns.set('empty-thread',[]);
  const env=setup(world);
  t.after(()=>{for(const w of world.pool.members.values())w.closed=true;disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true})});
  const targetW={host_ref:'codex:test',workspace_id:'ws'};
  for(const id of ['running-thread','empty-thread']){
    const bound=await call(env,{target:targetW},'session.bind',{native_handle:alias('codex:test','ws',id),mode:'continue'},{});
    assert.ok(!bound.error);
    const state={target:{session_id:'s',binding_id:'b'},route:{session:bound.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}};
    const before=JSON.stringify(world.turns.get(id));
    const refused=await call(env,state,'session.fork_latest',{},{});
    assert.equal(refused.error?.code,'unsupported_semantics',id);
    assert.equal(refused.error?.effect,'none');
    assert.equal(JSON.stringify(world.turns.get(id)),before);
    assert.equal(world.forkCalls.length,0);
    assert.equal(world.pool.members.size,0);
  }
});

test('occupancy exits agree on a live external lock and on its release',async t=>{
  const world=new FakeService('');
  world.add('locked-thread',{name:'External thread'});
  world.turns.set('locked-thread',[turn('t1','completed','external question')]);
  const env=setup(world,{homeFiles:['thread-writer-locks/locked-thread.lock']});
  const lock=join(env.home,'thread-writer-locks','locked-thread.lock');
  let holder:LockHolder|undefined;
  t.after(async()=>{if(holder)await holder.release();for(const w of world.pool.members.values())w.closed=true;disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true})});
  holder=await holdLock(lock);
  const targetW={host_ref:'codex:test',workspace_id:'ws'};
  const catalogState={target:{host_ref:'codex:test'}};
  const listed=await call(env,catalogState,'catalog.list');
  assert.equal(listed.result.sessions[0].occupancy,'external_locked');
  const bound=await call(env,{target:targetW},'session.bind',{native_handle:alias('codex:test','ws','locked-thread'),mode:'continue'},{});
  assert.ok(!bound.error);
  assert.equal(bound.result.session.occupancy,'external_locked');
  const state={target:{session_id:'s',binding_id:'b'},route:{session:bound.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}} as {target:Native;route?:Native|undefined};
  const busy=await call(env,state,'state.read');
  assert.equal(busy.result.occupancy,'external_locked');
  assert.equal(busy.result.controls.can_submit,false);
  assert.equal(busy.result.controls.can_release,false);
  const blocked=await call(env,state,'message.submit',{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'must not send'}]},{head:busy.result.head});
  assert.equal(blocked.error?.code,'external_locked');
  assert.equal(blocked.error?.effect,'none');
  assert.equal(world.pool.members.size,0,'no competing writer is spawned');
  assert.equal(world.channelCalls.length,0);
  await holder.release();holder=undefined;
  assert.equal(existsSync(lock),true,'the external lock file is never deleted');
  assert.equal((await call(env,state,'state.read')).result.occupancy,'detached_idle');
  assert.equal((await call(env,state,'state.read')).result.controls.can_submit,true);
  state.route=undefined;
  const again=await call(env,catalogState,'catalog.list');
  assert.equal(again.result.sessions[0].occupancy,'detached_idle');
  const rebound=await call(env,{target:targetW},'session.bind',{native_handle:alias('codex:test','ws','locked-thread'),mode:'continue'},{});
  assert.equal(rebound.result.session.occupancy,'detached_idle');
});

test('native forkedFromId is resolved without a journal entry and falls back to the default title',async t=>{
  const world=new FakeService('');
  world.add('root-thread',{name:'Root title',preview:'root preview'});
  world.add('native-child',{forkedFromId:'root-thread',preview:'child preview'});
  world.turns.set('native-child',[turn('c1','completed','child question')]);
  world.add('untitled-parent',{name:null,preview:''});
  world.add('untitled-child',{forkedFromId:'untitled-parent',preview:'x'});
  world.turns.set('untitled-child',[turn('u1','completed','u')]);
  const env=setup(world);
  t.after(()=>{for(const w of world.pool.members.values())w.closed=true;disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true})});
  const listed=await call(env,{target:{host_ref:'codex:test'}},'catalog.list');
  const child=listed.result.sessions.find((s:Native)=>s.native_handle===alias('codex:test','ws','native-child'));
  const untitled=listed.result.sessions.find((s:Native)=>s.native_handle===alias('codex:test','ws','untitled-child'));
  const root=listed.result.sessions.find((s:Native)=>s.native_handle===alias('codex:test','ws','root-thread'));
  assert.deepEqual(child.forked_from,{title:'Root title',native_id:'root-thread'});
  assert.deepEqual(untitled.forked_from,{title:'未命名会话',native_id:'untitled-parent'});
  assert.equal(root.forked_from,undefined);
  const bound=await call(env,{target:{host_ref:'codex:test',workspace_id:'ws'}},'session.bind',{native_handle:alias('codex:test','ws','native-child'),mode:'continue'},{});
  assert.deepEqual(bound.result.session.forked_from,{title:'Root title',native_id:'root-thread'});
  const state={target:{session_id:'s',binding_id:'b'},route:{session:bound.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}};
  const read=await call(env,state,'state.read');
  assert.deepEqual(read.result.forked_from,{title:'Root title',native_id:'root-thread'});
});

for(const scenario of ['invalid params','timeout','invalid params after turn/started']){
  test('turn/start failure: '+scenario,async t=>{
    const {env,world,host,id,state,request,send}=await ownedSession(t);
    const writer=world.pool.members.get(id)!;
    const {head}=(await call(env,state,'state.read')).result;
    const submit=(text:string)=>request('message.submit',{mode:'start',client_message_id:randomUUID(),
      content:[{id:'p',type:'text',text}]},{head});
    const original=world.channelCall.bind(world);
    let starts=0;
    world.channelCall=async(method,params)=>{
      if(method==='turn/start'&&++starts===1){
        if(scenario==='invalid params after turn/started')
          host.domain.feeds.get(writer)!.push('turn/started',{threadId:id,turn:{id:'observed'}});
        const error=scenario==='timeout'?{timedOut:true}:{code:-32602};
        throw new Rejection(rpcFailure(method,params,error));
      }
      return original(method,params);
    };
    const first=submit('first');
    const failed=await send(first);
    assert.equal(failed.error?.code,scenario==='timeout'?'outcome_unknown':'invalid_request');
    assert.equal(failed.result,undefined);
    assert.deepEqual(await send(first),failed);
    assert.equal(starts,1);
    if(scenario==='invalid params'){
      assert.equal(writer.idle,true);
      assert.equal(writer.attempt,'');
      const next=submit('corrected');
      const accepted=await send(next);
      assert.equal(accepted.result.receipt.state,'accepted');
      assert.equal(accepted.result.receipt.attempt_id,next.request_id);
      assert.equal(starts,2);
    }else{
      assert.equal(writer.unknown,true);
      assert.equal((await send(submit('another'))).error?.code,'session_busy');
      assert.equal(starts,1);
    }
  });
}

test('message.submit waits for an auto-releasing writer to exit, then resumes a fresh writer',async t=>{
  const world=new FakeService('');
  const env=setup(world);
  t.after(()=>{for(const w of world.pool.members.values())w.closed=true;disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true})});
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const targetW={host_ref:'codex:test',workspace_id:'ws'};
  const created=await call(env,{target:targetW},'session.create',{profile:{},model_id:'gpt-5-codex'},{});
  assert.ok(!created.error,JSON.stringify(created.error));
  const id=created.result.session_id as string;
  const first=world.pool.members.get(id)!;
  assert.ok(first);
  const state={target:{session_id:'s',binding_id:'b'},route:{session:created.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}} as {target:Native;route?:Native|undefined};
  const before=await call(env,state,'state.read');
  assert.ok(!before.error,JSON.stringify(before.error));
  assert.equal(before.result.occupancy,'managed_cooling');
  assert.equal(first.idle,true);
  // The 9s cooldown starts Writer.release(); its child has not exited yet.
  t.mock.timers.tick(9000);
  assert.equal(first.draining,true);
  assert.equal(world.channels.length,1);
  assert.equal(world.drained[0],world.channels[0]);
  const submit=call(env,state,'message.submit',{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'sent during auto-release'}]},{head:before.result.head});
  let settled=false;
  void submit.then(()=>{settled=true},()=>{settled=true});
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(settled,false,'submit waits instead of failing with release_pending');
  assert.equal(world.channels.length,1,'no competing writer while the old child is alive');
  assert.equal(first.closed,false);
  // The old child exits; the waiting submit retries against a fresh writer.
  world.channels[0]!.finish();
  const sent=await submit;
  assert.ok(!sent.error,JSON.stringify(sent.error));
  assert.equal(sent.error?.code,undefined);
  assert.equal(world.channels.length,2);
  const next=world.channels[1]!;
  assert.equal(first.closed,true);
  assert.equal(world.pool.members.get(id)?.rpc,next);
  assert.equal(world.pool.members.size,1);
  assert.deepEqual(next.calls.map(c=>c[0]),['thread/resume','turn/start']);
  assert.deepEqual(next.calls[0]![1],{threadId:id});
  assert.equal(next.calls[1]![1].input[0].text,'sent during auto-release');
  assert.equal(sent.result.receipt.turn_id,'submitted-turn-1');
});

test('a drain that never exits is bounded and keeps the original release_pending error',async t=>{
  const world=new FakeService('');
  const env=setup(world);
  t.after(()=>{for(const w of world.pool.members.values())w.closed=true;disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true})});
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const targetW={host_ref:'codex:test',workspace_id:'ws'};
  const created=await call(env,{target:targetW},'session.create',{profile:{},model_id:'gpt-5-codex'},{});
  assert.ok(!created.error,JSON.stringify(created.error));
  const id=created.result.session_id as string;
  const first=world.pool.members.get(id)!;
  const state={target:{session_id:'s',binding_id:'b'},route:{session:created.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}} as {target:Native;route?:Native|undefined};
  const before=await call(env,state,'state.read');
  t.mock.timers.tick(9000);
  assert.equal(first.draining,true);
  const submit=call(env,state,'message.submit',{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'never dispatched'}]},{head:before.result.head});
  let settled=false;
  void submit.then(()=>{settled=true},()=>{settled=true});
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(settled,false);
  // Advance past host's 6s drain bound, release's 3s+2s deadlines included.
  t.mock.timers.tick(6000);
  const refused=await submit;
  assert.equal(refused.error?.code,'release_pending');
  assert.equal(refused.error?.effect,'unknown');
  assert.equal(world.channels.length,1,'the stuck writer is never replaced by a competing process');
  assert.equal(world.pool.members.get(id),first);
  assert.equal(first.closed,false);
});

for(const chooseEffort of [true,false]){
  test('pending Codex model choices replace prior effort, with new effort='+chooseEffort,async t=>{
    const world=new FakeService('');
    const env=setup(world);
    t.after(()=>{
      for(const w of world.pool.members.values())w.closed=true;
      disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true});
    });
    const read=world.readerCall.bind(world);
    world.readerCall=async(method,params)=>{
      if(method==='modelProvider/list')return {data:[{id:'loop'}]};
      if(method==='model/list')return {data:[
        {id:'gpt-5-codex',supportedReasoningEfforts:[{reasoningEffort:'high'}]},
        {id:'next',supportedReasoningEfforts:[{reasoningEffort:'low'}]},
      ]};
      if(method==='permissionProfile/list')return {data:[{id:':read-only',allowed:true}]};
      return read(method,params);
    };
    const created=await call(env,{target:{host_ref:'codex:test',workspace_id:'ws'}},'session.create',{profile:{}},{});
    const target={session_id:'s',binding_id:'b'};
    const route={session:created.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'};
    const state={target,route};
    const before=(await call(env,state,'state.read')).result;
    const match={entity_revision:before.model.revision};
    const model={scope:'session',provider_id:'loop',model_id:'next'};
    const prior={...model,model_id:'gpt-5-codex',reasoning_effort:'high'};
    assert.equal((await call(env,state,'reasoning.select',prior,match)).result.receipt.state,'accepted');
    assert.equal((await call(env,state,'model.select',model,match)).result.receipt.state,'accepted');
    assert.equal((await call(env,state,'reasoning.select',prior,match)).error.code,'unsupported_semantics');
    if(chooseEffort){
      const low=await call(env,state,'reasoning.select',{...model,reasoning_effort:'low'},match);
      assert.equal(low.result.receipt.state,'accepted');
    }
    const preset=await call(env,state,'permission.select',{scope:'session',selection:{preset_id:':read-only'}},
      {entity_revision:before.permissions.revision});
    assert.equal(preset.result.receipt.state,'accepted');
    const viewer='b'.repeat(64);
    env.host.config.workspaces.ws!.read.push(viewer);
    const opened:Native=await env.host.exchange(viewer,{method:'host_exchange',revision:3,request_id:randomUUID(),
      op:'session.bind',target:{host_ref:'codex:test',workspace_id:'ws'},
      body:{native_handle:created.result.session.native_handle,mode:'read'},if_match:{profile_epoch:env.host.capabilities.profile_epoch}});
    assert.ok(opened.result);
    const check:Native=await env.host.exchange(viewer,{method:'host_exchange',revision:3,request_id:randomUUID(),
      op:'state.read',target,body:{},route:{...route,mode:'read',session:opened.result.binding_id}});
    assert.equal(check.result.controls.can_submit,false);
    assert.deepEqual((await call(env,state,'state.read')).result.model,before.model);
    const sent=await call(env,state,'message.submit',{mode:'start',client_message_id:randomUUID(),
      content:[{id:'p',type:'text',text:'one turn'}]},{head:before.head});
    assert.ok(sent.result.receipt.turn_id);
    const calls=world.channelCalls.filter(([method])=>method==='turn/start');
    assert.equal(calls.length,1);
    const params=calls[0]![1];
    assert.equal(params.model,'next');
    assert.equal(params.effort,chooseEffort?'low':undefined);
    assert.equal(params.permissions,':read-only');
  });
}

test('state.wait observes changes, idle and input before subscribing, then refreshes after wakeup',async t=>{
  const world=new FakeService('');
  const env=setup(world);
  t.after(()=>{for(const w of world.pool.members.values()){w.closed=true;w.refresh();env.host.domain.feeds.get(w)?.close()}
    disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true})});
  const made=await call(env,{target:{host_ref:'codex:test',workspace_id:'ws'}},'session.create',{profile:{}},{});
  const id=made.result.session_id;
  const state={target:{session_id:'s',binding_id:'b'},route:{session:made.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'}};
  const read=async()=> (await call(env,state,'state.read')).result;
  const wait=async(after:string)=> (await call(env,state,'state.wait',{after,timeout_ms:25000})).result;
  const feed=env.host.domain.feeds.get(world.pool.members.get(id)!)!;
  feed.wait=async()=>assert.fail('a ready state must not subscribe');
  const idle=await read();
  assert.equal((await wait(idle.revision)).reason,'idle');
  feed.push('turn/started',{threadId:id,turn:{id:'turn-1'}});
  const busy=await wait(idle.revision);
  assert.equal(busy.reason,'changed');
  assert.equal(busy.state,'busy');
  const original=world.channelCall.bind(world);
  world.channelCall=async(method,params)=>{
    const reply=await original(method,params);
    if(method==='thread/queue/list')feed.push('item/fileChange/requestApproval',{threadId:id,turnId:'turn-1'},1);
    return reply;
  };
  const blocked=await wait(busy.revision);
  world.channelCall=original;
  assert.equal(blocked.reason,'input_required');
  assert.equal(blocked.controls.can_respond,true);
  assert.equal((await wait(blocked.revision)).reason,'input_required');
  feed.push('serverRequest/resolved',{threadId:id,requestId:1});
  const ready=await read();
  let subscribed=0;
  feed.wait=async ms=>{
    assert.ok(ms>0&&ms<=25000);
    subscribed++;
    feed.push('turn/completed',{threadId:id,turn:{id:'turn-1'}});
  };
  const done=await wait(ready.revision);
  assert.equal(subscribed,1);
  assert.equal(done.reason,'changed');
  assert.equal(done.state,'idle');
  assert.equal(done.controls.can_cancel,false);
});

for(const action of ['edit','remove']){
  test('queue.update '+action+' stops on expiry before dispatch and preserves a dispatched result',async t=>{
    const {world,id,request,send}=await ownedSession(t);
    const original=[{id:'queued',input:[{type:'text',text:'original'}]}];
    const updated=action==='remove'?[]:[{id:'queued',input:[{type:'text',text:'edited'}]}];
    const command=()=>request('queue.update',{action,item_id:'queued',
      ...(action==='edit'?{content:[{id:'text',type:'text',text:'edited'}]}:{})},{queue_revision:alias(id,original)});
    const mutation=action==='edit'?'thread/queue/update':'thread/queue/delete';
    const list='thread/queue/list';
    const calls:string[]=[];
    const before=new AbortController();
    world.channelCall=async(method,params)=>{
      calls.push(method);
      assert.equal(params.threadId,id);
      assert.equal(method,list);
      // Expire on a continuation page or just as the final recheck finishes.
      if(calls.length===2){
        before.abort();
        if(action==='edit')return {data:[],nextCursor:'more'};
      }
      return {data:original};
    };
    const first=command();
    const expired=await send(first,before.signal);
    assert.equal(expired.error?.code,'timeout');
    assert.equal(expired.error.effect,'none');
    assert.deepEqual(await send(first),expired);
    assert.deepEqual(calls,[list,list]);

    calls.length=0;
    const after=new AbortController();
    world.channelCall=async(method,params)=>{
      calls.push(method);
      if(method===list)return {data:after.signal.aborted?updated:original};
      assert.equal(method,mutation);
      assert.equal(params.queuedSubmissionId,'queued');
      assert.equal(params.input?.[0]?.text,action==='edit'?'edited':undefined);
      after.abort();
      return {deleted:true};
    };
    const second=command();
    const result=await send(second,after.signal);
    assert.equal(result.result.receipt.state,'completed');
    assert.equal(result.result.queue_revision,alias(id,updated));
    assert.deepEqual(await send(second),result);
    assert.deepEqual(calls,[list,list,mutation,list]);
  });
}

test('session.bind leaves no new binding when the last history page arrives after expiry',async t=>{
  const {world,host,send}=await ownedSession(t,true);
  const id='existing-thread';
  world.add(id);
  const native_handle=alias('codex:test','ws',id);
  const binding=alias(peer,native_handle,'continue');
  const command={method:'host_exchange',revision:3,request_id:randomUUID(),op:'session.bind',
    target:{host_ref:'codex:test',workspace_id:'ws'},body:{native_handle,mode:'continue'},
    if_match:{profile_epoch:host.capabilities.profile_epoch}};
  const controller=new AbortController();
  const read=world.readerCall.bind(world);
  world.readerCall=async(method,params)=>{
    const result=await read(method,params);
    if(method==='thread/turns/list'&&params.threadId===id)controller.abort();
    return result;
  };
  const expired=await send(command,controller.signal);
  assert.equal(expired.error?.code,'timeout');
  assert.equal(expired.error.effect,'none');
  assert.equal(host.journal.get('binding',peer,binding),undefined);
  world.readerCall=read;
  const retried=await send({...command,request_id:randomUUID()});
  assert.equal(retried.result.binding_id,binding);
  assert.equal(host.journal.get('binding',peer,binding)?.id,id);
});

test('session.create cannot register a project after project discovery expires',async t=>{
  const {world,host,send}=await ownedSession(t);
  host.config.register_projects=true;
  const controller=new AbortController();
  const calls:string[]=[];
  world.channelCall=async method=>{
    calls.push(method);
    controller.abort();
    return {data:[]};
  };
  const command={method:'host_exchange',revision:3,request_id:randomUUID(),op:'session.create',
    target:{host_ref:'codex:test',workspace_id:'ws'},body:{profile:{}},if_match:{profile_epoch:host.capabilities.profile_epoch}};
  const result=await send(command,controller.signal);
  assert.equal(result.error?.code,'timeout');
  assert.equal(result.error.effect,'none');
  assert.deepEqual(await send(command),result);
  assert.deepEqual(calls,['project/list']);
});

for(const op of ['message.submit','queue.update'])
test(op+' gets the session deadline but cannot dispatch after expiry',{timeout:10000},async t=>{
  const world=new FakeService('');
  const env=setup(world);
  const token='b'.repeat(64);
  const made=await call(env,{target:{host_ref:'codex:test',workspace_id:'ws'}},'session.create',{profile:{}},{});
  const id=made.result.session_id;
  const target={session_id:'s',binding_id:'b'};
  const route={session:made.result.binding_id,workspace_id:'ws',mode:'continue',view_id:'v'};
  const state=await call(env,{target,route},'state.read');
  world.pool.members.get(id)!.attempt='previous';
  const request=op==='queue.update'?{method:'host_exchange',revision:3,request_id:randomUUID(),op,target,route,
    if_match:{profile_epoch:env.host.capabilities.profile_epoch,queue_revision:alias(id,[])},
    body:{action:'remove',item_id:'queued'}}:{method:'host_exchange',revision:3,request_id:randomUUID(),op,target,route,
    if_match:{profile_epoch:env.host.capabilities.profile_epoch,head:state.result.head},
    body:{mode:'start',client_message_id:randomUUID(),content:[{id:'p',type:'text',text:'expired draft'}]}};
  const original=world.channelCall.bind(world);
  let entered!:()=>void,proceed!:()=>void,done!:(value:Native)=>void;
  const checking=new Promise<void>(r=>{entered=r});
  const gate=new Promise<void>(r=>{proceed=r});
  const settled=new Promise<Native>(r=>{done=r});
  world.channelCall=async(method,params)=>{
    if(method==='thread/queue/list'){entered();await gate}
    return original(method,params);
  };
  let signal:AbortSignal|undefined;
  const server=serve({
    async exchange(p,x,s){signal=s;const result=await env.host.exchange(p,x,s);done(result);return result},
    async close(){},
  },token,0);
  t.after(async()=>{
    proceed();await server.shutdown();
    for(const w of world.pool.members.values()){w.closed=true;w.refresh();env.host.domain.feeds.get(w)?.close()}
    disposeLockProbes();closeJournal(env.host);rmSync(env.dir,{recursive:true,force:true});
  });
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  t.mock.timers.enable({apis:['setTimeout']});
  const socket=connect(address.port,'127.0.0.1');
  socket.on('error',()=>socket.destroy());
  const message=Buffer.from(JSON.stringify({revision:3,command:{op:'host_exchange',exchange:request},peer,token}));
  const length=Buffer.alloc(4);length.writeUInt32BE(message.length);
  socket.end(Buffer.concat([length,message]));
  await checking;
  assert.ok(signal);
  t.mock.timers.tick(35000);
  assert.equal(signal.aborted,false);
  t.mock.timers.tick(65000);
  assert.ok(signal.aborted);
  proceed();
  const failed=await settled;
  assert.equal(failed.error?.code,'timeout');
  assert.equal(failed.error.effect,'none');
  assert.equal(world.turnsStarted,0);
  const replay:Native=await env.host.exchange(peer,request);
  assert.deepEqual(replay,failed);
  assert.equal(world.turnsStarted,0);

  if(op==='queue.update')return;
  // Losing the connection after turn/start was sent has a different outcome.
  const controller=new AbortController();
  const sent={...request,request_id:randomUUID(),body:{...request.body,client_message_id:randomUUID()}};
  world.channelCall=async(method,params)=>{
    const result=await original(method,params);
    if(method==='turn/start')controller.abort();
    return result;
  };
  const accepted:Native=await env.host.exchange(peer,sent,controller.signal);
  assert.ok(controller.signal.aborted);
  assert.equal(accepted.result.receipt.state,'accepted');
  assert.deepEqual(await env.host.exchange(peer,sent),accepted);
  assert.equal(world.turnsStarted,1);
});
