import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {budgets,Windows,TurnWindow,tail} from '../src/live-window.js';
import {Feed} from '../src/live.js';
import {Pool,Writer} from '../src/writer-pool.js';
import {Interactions} from '../src/interactions.js';
import {Reader} from '../src/reader.js';
import {Journal} from '../src/journal.js';
import {validReply,validRequest,valid,manifest,reads} from '../src/manifest.js';
import {responses} from '../src/contract-data.js';
import {versionOf,checkStore,questions} from '../src/compatibility.js';
import {discover} from '../src/discovery.js';
import {exchange,respond,status,type LocalExchange} from '../src/session-exchange.js';
import {project} from '../src/projection.js';
import {Changes} from '../src/changes.js';
import {select} from '../src/permissions.js';
import {models} from '../src/models.js';
import {rpcFailure} from '../src/rpc.js';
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
test('closed paired request and response fixtures, including unknown field and revision rejection',()=>{
  assert.equal(fixtures.length,51);
  for(const {request,data}of fixtures){
    assert.ok(validRequest(request)&&validReply(data));
    assert.throws(()=>exchange({...request,revision:2}));
    assert.equal(validReply({...data,extra:true}),false);
    assert.equal(validRequest({...request,body:{...request.body,unexpected:true}}),false);
  }
  shape('Manifest',manifest({host:'generic',adapter:'3',version:'v',content:['text'],enabled:reads}));
});
test('UTF-8 and escaped tail, block, argument and output hard limits',()=>{
  for(const limit of [budgets.block,budgets.tool])for(const length of [limit-2,limit-1]){
    const s='a'.repeat(length);assert.equal(size(tail(s,limit)),limit);
    const text=tail('茶"😀\n'.repeat(60000),limit);
    assert.ok(size(text)<=limit&&!text.includes('�'));
  }
  const w=new TurnWindow('a','t');
  w.text('id','text','a'.repeat(65537));
  w.tool('call','shell','start','running',{arguments:'x'.repeat(32769),output:'u'.repeat(32769)});
  const b=w.baseline() as Native;
  shape('Baseline',b);
  assert.ok(size(b.blocks[0])<=65536&&size(b.blocks[0])>=65534);
  assert.equal(size(b.blocks[1].tool.arguments),32768);
  assert.equal(size(b.blocks[1].tool.output),32768);
  assert.ok(b.truncated&&b.gaps.length);
});
test('late readers, atomic baselines, byte/frame overflow, 8 producer slots and immediate cleanup',async()=>{
  const pool=new Windows();
  let retained=0;
  for(let i=0;i<8;i++){
    const w=pool.reserve(String(i),()=>new TurnWindow('a','t'));
    const old=w.baseline();
    for(let n=0;n<19;n++)w.text(String(n),'reasoning','😀'.repeat(18000));
    assert.equal(w.pull(old).reason,'ring_overflow');
    assert.ok(w.counts.ring<=1048576&&w.counts.baseline<=524288);
    for(let n=0;n<1025;n++)w.text('part','text','x');
    assert.equal(w.counts.frames,1024);
    for(let n=0;n<257;n++)w.text('b'+n,'text','');
    assert.equal(w.counts.blocks,256);
    const baseline=w.baseline();
    const first=w.wait({...baseline,wait_ms:10000});
    w.text('b256','text','end');
    const batch=await first;
    assert.deepEqual(batch,w.pull(baseline));shape('Live',batch);
    retained+=w.counts.ring+w.counts.baseline+budgets.pending+budgets.queue;
  }
  assert.ok(retained<=18*1024*1024);
  assert.throws(()=>pool.reserve('9',()=>new TurnWindow('x','x')),/backpressure/);
  const old=pool.current('0')!;
  pool.clear();old.text('late','text','ignored');
  assert.deepEqual(old.counts,{blocks:0,baseline:0,frames:0,ring:0});
});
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

test('read routes cannot dispatch binding writes, including claims and resource writes', async () => {
  for (const op of ['message.submit','session.release','attempt.cancel','interaction.claim',
    'interaction.respond','resource.write','model.select','session.resume']) {
    const fixture = fixtures.find((v:Native) => v.request.op === op);
    for (const mode of [undefined, 'read']) {
      const x = exchange({...fixture.request, route:{mode}});
      const reply = await respond(x, () => assert.fail('dispatched ' + op));
      assert.ok('error' in reply);
      assert.equal(reply.error.code, 'grant_denied', op);
      assert.equal(reply.error?.effect, 'none', op);
    }
  }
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

test('state.wait preserves a valid wire reply and never revises a snapshot for its reason',async()=>{
  const caps=manifest({host:'codex:local',version:'1',adapter:'1',enabled:[...reads,'state.wait'],content:['text']});
  for(const [occupancy,blocking,changed,reason] of [
    ['managed_active',false,false,'timeout'],['managed_active',false,true,'changed'],
    ['detached_idle',false,false,'idle'],['managed_active',true,false,'input_required']
  ] as const){
    const snapshot=status(caps,'head',occupancy,true,blocking?{
      pending_interactions_summary:{count:1,kinds:['approval'],blocking:true,claimable:false,unclaimed:false}
    }:{});
    const x=exchange({revision:3,method:'host_exchange',op:'state.wait',request_id:randomUUID(),
      target:{session_id:'s',binding_id:'b'},body:{after:changed?'old':snapshot.revision,timeout_ms:0}});
    const r:Native=await respond(x,()=>snapshot);
    assert.equal(r.result.reason,reason);
    assert.equal(r.result.revision,snapshot.revision);
    assert.ok(validReply(r),reason);
    assert.ok(!('reason' in snapshot));
  }
});
