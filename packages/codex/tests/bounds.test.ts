import {test} from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {PassThrough} from 'node:stream';
import {Windows} from '@rovewire-labs/common/live-window';
import {Feed} from '../src/live.js';
import {policy} from '../src/permissions.js';
import {Pool,Writer} from '../src/writer-pool.js';
import {Interactions} from '../src/interactions.js';
import {Reader} from '../src/reader.js';
import {Journal} from '../src/journal.js';
import {valid} from '@rovewire-labs/common/manifest';
import {responses} from '@rovewire-labs/common/contract-data';
import {versionOf,checkStore,questions} from '../src/compatibility.js';
import {discover} from '../src/discovery.js';
import {exchange,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {project} from '../src/projection.js';
import {Changes} from '../src/changes.js';
import {select} from '../src/permissions.js';
import {models} from '../src/models.js';
import {Rpc,rpcFailure} from '../src/rpc.js';
import type {Native,Channel} from '../src/rpc.js';
const size=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
const fixtures=JSON.parse(readFileSync('../contract-fixtures.json','utf8'));
function shape(k:string,v:unknown){assert.ok(valid(responses.$defs[k],v,responses),k)}
function channel(){
  let exit!:()=>void;
  const replies:Native[]=[];
  const exited=new Promise<void>(resolve=>{exit=resolve});
  return {call:async()=>({}),reply:(id:string|number,data:Native,failed=false)=>{replies.push({id,data,failed})},
    exited,drain:()=>exit(),replies} satisfies Channel&{replies:Native[]};
}
test('writer single flight, soft 3, hard 4, pending, unknown and stale timer exclusion',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const a=new Pool(),b=new Pool();
  const open=(pool:Pool,key:string)=>pool.acquire(key,channel,async w=>{w.active=true;return key},()=>{});
  const [first,second]=await Promise.all([open(a,'1'),open(a,'1')]);
  assert.equal(first,second);
  await open(a,'2');await open(a,'3');
  await assert.rejects(open(a,'4'),/backpressure/);
  await open(b,'4');
  assert.equal(Pool.count,4);
  await assert.rejects(open(b,'5'),/backpressure/);
  await assert.rejects(first.release(),/session_busy/);
  first.active=false;first.pending=1;first.refresh();
  t.mock.timers.tick(10000);assert.equal(a.size,3);
  first.pending=0;first.refresh();const due=first.due;
  t.mock.timers.tick(8999);first.refresh();assert.equal(first.due,due);
  await first.write(async()=>{t.mock.timers.tick(2);assert.equal(first.draining,false)});
  t.mock.timers.tick(9000);await first.rpc.exited;assert.equal(a.size,2);
  for(const w of [...a.members.values(),...b.members.values()]){w.active=false;await w.release()}
  assert.equal(Pool.count,0);
});
test('five server request kinds, decision subset, scoped resolution, no replay',()=>{
  const rpc=channel(),dialogs=new Interactions(rpc,()=>{});
  const params=[{availableDecisions:['decline']},{grantRoot:'/work'},{permissions:{network:{enabled:true}}},
    {questions:[{id:'q',question:'Q',options:[{label:'L'}]}]},{mode:'form',message:'form',requestedSchema:{properties:{count:{type:'integer'}}}}];
  questions.forEach((m,i)=>dialogs.open(m,params[i]!,i));
  const cards=dialogs.list();assert.equal(cards.length,5);
  const answer=(i:number,answer:Native)=>{
    const {interaction_id,revision}=cards[i]!;
    dialogs.respond({body:{interaction_id,revision,answer},if_match:{interaction_revision:revision}} as unknown as LocalExchange);
  };
  for(const v of cards)shape('Interaction',v);
  assert.throws(()=>answer(0,{decision:'allow_once'}));
  answer(0,{decision:'decline'});assert.throws(()=>answer(0,{decision:'decline'}));
  dialogs.resolved('1');assert.equal(dialogs.list().length,4);
  dialogs.resolved(1);assert.throws(()=>answer(1,{decision:'cancel'}));
  assert.throws(()=>answer(2,{decision:'allow_once',grant_ids:['invented']}));
  answer(2,{decision:'allow_once',grant_ids:[cards[2]!.permissions[0].id]});
  answer(3,{answers:[{id:'q',selected_ids:['0']}]});
  assert.throws(()=>answer(4,{decision:'allow_once',fields:{count:'x'}}));
  answer(4,{decision:'allow_once',fields:{count:2}});
  assert.equal(dialogs.list().length,0);assert.equal(rpc.replies.length,4);
});
test('pending overflow declines instead of truncating approval data',()=>{
  const groups=[];
  for(let i=0;i<5;i++){
    const rpc=channel(),dialogs=new Interactions(rpc,()=>{});
    for(let n=0;n<17;n++)dialogs.open(questions[0]!,{command:'x'.repeat(31000)},n);
    assert.equal(dialogs.list().length,i<4?16:0);assert.ok(size(dialogs.list())<=524288);
    assert.ok(rpc.replies.every(r=>r.failed));groups.push(dialogs);
  }
  groups.forEach(v=>v.close());
});
test('version and storage gates and reader method denial before process launch',async()=>{
  assert.throws(()=>discover('relative'),/invalid_host_binary/);
  assert.throws(()=>versionOf('codex-cli 0.141.0'),/incompatible_kernel/);
  const version='0.179.0-alpha.5.1';
  assert.throws(()=>checkStore(['state_5.sqlite'],version));
  assert.throws(()=>checkStore(['state_6.sqlite'],version,version));
  checkStore(['state_5.sqlite'],version,version);
  for(const f of ['state_6.SQLITE','state_5.sqlite-wal','state_5.sqlite-SHM','x.DB-journal'])
    assert.throws(()=>checkStore([f],version,version),/incompatible_store/);
  checkStore(['state_5.sqlite','state_5.sqlite-wal'],version,version);
  for(const v of ['0.177.0','0.177.2','0.177.3-beta','0.179.0-alpha.5.2','00.180.0'])
    assert.throws(()=>versionOf('codex-cli '+v),/incompatible_kernel/);
  assert.equal(versionOf('codex-cli 0.177.3'),'0.177.3');
  assert.equal(versionOf('codex-cli '+version),version);
  checkStore(['state_5.sqlite','memories_v2_1.sqlite','.opencodex-native-main.claim.sqlite','.opencodex-native-main.owner.sqlite','.opencodex-native-profile.lock.sqlite'],version,version);
  assert.throws(()=>checkStore(['memories_v2_2.sqlite'],version,version));
  const reader=new Reader({exe:'',home:'',version,verify:()=>assert.fail()});
  for(const op of ['thread/resume','thread/start','turn/start','turn/interrupt','turn/steer','thread/settings/update','unknown'])
    await assert.rejects(reader.call(op),/grant_denied/);
});
test('correlation journal reserves before dispatch, conflicting intent never repeats',async()=>{
  const j=new Journal(':memory:');
  const request=exchange(fixtures[3].request);
  await assert.rejects(j.execute('peer',request,async()=>{throw new Error('lost')}));
  await assert.rejects(j.execute('peer',request,async()=>assert.fail()),/outcome_unknown/);
  await assert.rejects(j.execute('peer',{...request,body:{model_id:'m'}},async()=>assert.fail()),/conflict/);
});
test('provider lock and security scope do not silently expand',async()=>{
  const reader={call:async()=>({data:[{id:'provider'}]})};
  await assert.rejects(models(reader,{op:'model.select',body:{provider_id:'provider'}} as unknown as LocalExchange,'existing'),/provider_locked/);
  assert.throws(()=>select({sandbox:'danger-full-access'}));
  assert.equal(select({preset_id:'read-only'}).sandboxPolicy.type,'readOnly');
});
test('safe projection, no cold interrupted, change cursors use scalar boundaries',()=>{
  const rows=project({type:'agentMessage',text:'ok',id:'m',signature:'private'},'t');
  assert.doesNotMatch(JSON.stringify(rows),/private|interrupted/);
  const changes=new Changes();changes.capture('turn',[],'😀text');
  const x=exchange(fixtures.find((v:Native)=>v.request.op==='changes.summary').request);x.body.turn_id='turn';
  const summary=changes.read(x) as Native;
  const request={...x,op:'changes.diff',body:{turn_id:'turn',change_id:summary.change_id,max_bytes:5}};
  assert.equal((changes.read(request) as Native).diff,'😀t');
  assert.throws(()=>changes.read({...request,body:{...request.body,offset:'1'}}));
});

test('only a matching resume refusal establishes an external writer before dispatch', () => {
  const error = { code: -32600, message: 'thread a already has an active writer' };
  assert.equal(rpcFailure('thread/resume', {threadId:'a'}, error), 'external_locked');
  assert.equal(rpcFailure('thread/resume', {threadId:'b'}, error), 'outcome_unknown');
  assert.equal(rpcFailure('turn/start', {threadId:'a'}, error), 'outcome_unknown');
  assert.equal(rpcFailure('turn/start', {}, {message:'database locked'}), 'outcome_unknown');
});

test('queued follow-up protects a standalone writer without taking over desktop turns',()=>{
  for(const shared of [false,true]){
    const writer=new Writer('id',channel(),9000);
    writer.dispatch=0;writer.refresh();
    const feed=new Feed(writer,new Windows(),shared);
    feed.push('turn/started',{threadId:'id',turn:{id:'followup'}});
    assert.equal(writer.active,!shared);
    assert.equal(writer.turn,shared?'':'followup');
    assert.equal(writer.due===0,!shared);
    feed.push('turn/completed',{threadId:'id',turn:{id:'followup'}});
    assert.equal(writer.idle,true);
    writer.closed=true;writer.refresh();
  }
});

test('writer deadline retains ownership until the child close event',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const pool=new Pool();
  const rpc=channel();
  const drains:boolean[]=[];
  const writer=await pool.acquire('slow',()=>({...rpc,drain:(force=false)=>drains.push(force)}),
    async()=> 'slow',()=>{});
  const outcome=writer.release();
  t.mock.timers.tick(3000);
  await Promise.resolve();
  assert.deepEqual(drains,[false,true]);
  t.mock.timers.tick(2000);
  assert.equal(await outcome,false);
  assert.equal(pool.size,1);
  await assert.rejects(pool.acquire('slow',channel,async()=> 'slow',()=>{}),/release_pending/);
  rpc.drain();
  await rpc.exited;
  assert.equal(pool.size,0);
});

test('app-server exit drains buffered replies without waiting on an inherited stdout handle',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const signals:string[]=[];
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),exitCode:null,signalCode:null,
    kill(signal:string){signals.push(signal);return true}
  });
  const spawn=t.mock.method(cp,'spawn',()=>child);
  syncBuiltinESMExports();
  t.after(()=>{spawn.mock.restore();syncBuiltinESMExports()});
  const rpc=new Rpc({exe:'fake',home:'fake',version:'fake',verify:()=>{}},()=>{});
  const read=rpc.call('thread/read',{});
  const missing=assert.rejects(rpc.call('turn/start',{}),/outcome_unknown/);
  const close=rpc.close();
  child.stdout.write('{"id":1,"result":');
  child.emit('exit',0,null);
  assert.equal(child.stdout.destroyed,false);
  await assert.rejects(rpc.call('thread/list',{}),/outcome_unknown/);
  child.stdout.write('{"thread":"last"}}\n');
  assert.deepEqual(await read,{thread:'last'});
  t.mock.timers.tick(500);
  await missing;
  await close;
  assert.equal(child.stdout.destroyed,true);
  assert.equal(child.stdin.destroyed,true);
  child.emit('close');
  t.mock.timers.tick(5000);
  assert.deepEqual(signals,[]);
});

test('reader close is bounded even when initialize never replies',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const signals:string[]=[];
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),exitCode:null,signalCode:null,
    kill(signal:string){signals.push(signal);return true}
  });
  let attempts=0;
  const spawn=t.mock.method(cp,'spawn',()=>{
    if(!attempts++)throw new Error('temporary launch failure');
    return child;
  });
  syncBuiltinESMExports();
  t.after(()=>{spawn.mock.restore();syncBuiltinESMExports()});
  const reader=new Reader({exe:'fake',home:'fake',version:'fake',verify:()=>{}});
  await assert.rejects(reader.call('thread/list'),/temporary launch failure/);
  const stuck=assert.rejects(reader.call('thread/list'));
  const closed=assert.rejects(reader.close(),/release_pending/);
  const repeated=assert.rejects(reader.close(),/release_pending/);
  assert.ok(child.stdin.writableEnded);
  t.mock.timers.tick(3000);
  await Promise.resolve();
  t.mock.timers.tick(2000);
  await closed;
  await repeated;
  assert.deepEqual(signals,['SIGTERM','SIGKILL']);
  child.emit('close');
  await stuck;
  await reader.close();
  assert.equal(attempts,2);
});

test('forced drain escalates only a live owned child and never treats a signal as exit',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const signals:string[]=[];
  const child=()=>Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),exitCode:null,signalCode:null,
    kill(signal:string){signals.push(signal);return true}
  });
  let current=child();
  const spawn=t.mock.method(cp,'spawn',()=>current);
  syncBuiltinESMExports();
  t.after(()=>{spawn.mock.restore();syncBuiltinESMExports()});
  for(const mode of ['stuck','exited','shared']){
    signals.length=0;
    current=child();
    const rpc=new Rpc({exe:'fake',home:'fake',version:'fake',verify:()=>{},
      ...(mode==='shared'?{sharedEndpoint:'endpoint'}:{})},()=>{});
    const writer=new Writer('thread',rpc,9000);
    writer.dispatch=0;
    const release=writer.release();
    assert.ok(current.stdin.writableEnded);
    assert.deepEqual(signals,[]);
    t.mock.timers.tick(3000);
    await Promise.resolve();
    assert.deepEqual(signals,mode==='shared'?[]:['SIGTERM']);
    if(mode==='exited'){
      current.emit('close');
      assert.equal(await release,true);
      t.mock.timers.tick(2000);
      assert.deepEqual(signals,['SIGTERM']);
    }else{
      t.mock.timers.tick(2000);
      assert.equal(await release,false);
      assert.deepEqual(signals,mode==='shared'?[]:['SIGTERM','SIGKILL']);
      current.emit('close');
    }
    await rpc.exited;
  }
});

test('history deadlines are distinguishable from an unconfirmed mutation',async()=>{
  assert.equal(rpcFailure('thread/turns/list',{}, {timedOut:true}),'timeout');
  assert.equal(rpcFailure('thread/read',{}, {message:'EACCES private'}),'permission_denied');
  assert.equal(rpcFailure('turn/start',{}, {timedOut:true}),'outcome_unknown');
  const {history,importPage}=await import('../src/history.js');
  const items=await history({call:async()=>({data:[{id:'t',status:'failed',itemsView:'full',items:[],
    error:{message:'model_not_found private'}}]})},'thread');
  const result=importPage({method:'host_exchange',op:'sync.pull',revision:3,request_id:'00000000-0000-4000-8000-000000000001',target:{binding_id:'b',workspace_id:'w',session_id:'s'},route:{import:true},body:{}},items);
  assert.match(JSON.stringify(result),/model_unavailable.*turn.changed/);
  assert.doesNotMatch(JSON.stringify([items,result]),/private/);
});

test('Codex named permission profiles follow native constraints and are rechecked on selection',async()=>{
  const {profiles,namedProfile,policy}=await import('../src/permissions.js');
  const data=[{id:':workspace',description:'Workspace',allowed:true},{id:'custom',allowed:false}];
  const reader={call:async(method:string)=>{assert.equal(method,'permissionProfile/list');return {data}}};
  assert.deepEqual((await profiles(reader)).map(p=>p.selectable),[true,false]);
  assert.equal(policy({activePermissionProfile:{id:':workspace'}}).preset_id,':workspace');
  assert.deepEqual(await namedProfile(reader,{preset_id:':workspace'}),{permissions:':workspace'});
  data[0]!.allowed=false;
  await assert.rejects(namedProfile(reader,{preset_id:':workspace'}),/unsupported_semantics/);
  await assert.rejects(namedProfile(reader,{preset_id:'unknown'}),/unsupported_semantics/);
});

test('thread settings updates keep permission profile and sandbox snapshot consistent',()=>{
  const writer=new Writer('thread-a',channel(),9000);
  writer.dispatch=0;
  writer.info={activePermissionProfile:{id:':read-only'},sandbox:{type:'readOnly'},approvalPolicy:'on-request',approvalsReviewer:'user'};
  const feed=new Feed(writer,new Windows(),false);
  feed.push('thread/settings/updated',{threadId:'thread-other',threadSettings:{activePermissionProfile:{id:':wrong'},sandboxPolicy:{type:'dangerFullAccess'}}});
  assert.equal(policy(writer.info).preset_id,':read-only');
  feed.push('thread/settings/updated',{threadId:'thread-a',threadSettings:{activePermissionProfile:{id:':workspace',extends:null},sandboxPolicy:{type:'workspaceWrite',writableRoots:[],networkAccess:false},approvalPolicy:'on-request',approvalsReviewer:'user'}});
  const next=policy(writer.info);
  assert.equal(next.preset_id,':workspace');
  assert.equal(next.sandbox,'workspaceWrite');
  assert.equal(next.approval_policy,'on-request');
  assert.equal(next.approvals_reviewer,'user');
  assert.equal(next.live,true);
  feed.push('thread/settings/updated',{threadId:'thread-a',threadSettings:{
    model:'chosen',modelProvider:'local',effort:'high',activePermissionProfile:null}});
  assert.equal(policy(writer.info).preset_id,null);
  assert.equal(policy(writer.info).sandbox,'workspaceWrite');
  assert.equal(writer.info.model,'chosen');
  assert.equal(writer.info.modelProvider,'local');
  assert.equal(writer.info.reasoningEffort,'high');
  feed.push('thread/settings/updated',{threadId:'thread-a',threadSettings:{effort:null}});
  assert.equal(writer.info.reasoningEffort,null);
  writer.closed=true;
  feed.close();
});

test('the qualified Windows preview only admits its exact writer and known store generations',()=>{
  const version='0.180.0-alpha.5.1';
  assert.equal(versionOf('codex-cli '+version),version);
  const files=['state_5.sqlite','thread_history_1.sqlite','turn_metadata_1.sqlite','logs_2.sqlite',
    'goals_1.sqlite','memories_1.sqlite','queue_1.sqlite'];
  checkStore(files,version,version);
  assert.throws(()=>checkStore(files,version,'0.179.0'),/incompatible_store/);
  assert.throws(()=>checkStore([...files,'state_6.sqlite'],version,version),/incompatible_store/);
  assert.throws(()=>versionOf('codex-cli 0.180.0-alpha.5.2'),/incompatible_kernel/);
});
