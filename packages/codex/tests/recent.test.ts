import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {LocalExchange} from '@rovewire-labs/common/session-exchange';
import {Journal} from '../src/journal.js';
import {recentCodex,recentHead} from '../src/history.js';
import type {Native} from '../src/rpc.js';

test('descending Codex history has a bounded cold page, restart, append and pinned walk',async t=>{
  const base=mkdtempSync(join(tmpdir(),'recent-codex-'));
  const file=join(base,'journal.sqlite');
  const open=()=>new Journal(file);
  let journal=open();
  const close=()=>(journal as unknown as {db:{close():void}}).db.close();
  t.after(()=>{close();rmSync(base,{recursive:true,force:true})});
  const total=Number(process.env.ROVEWIRE_HISTORY_TURNS??32768);
  let size=total,reads=0,bytes=0,changed=-1;
  const fill='private native message '.repeat(356);
  const reader={async call(method:string,p:Native){
    assert.equal(p.sortDirection,'desc');
    assert.ok(p.limit<=32);
    reads++;
    const response:Native={};
    if(method==='thread/turns/list'){
      assert.equal(p.itemsView,'summary');
      const start=Number(p.cursor??size);
      const take=Math.min(start,p.limit);
      response.data=Array.from({length:take},(_,i)=>({id:String(start-i),status:'completed',itemsView:'summary'}));
      if(start>take)response.nextCursor=String(start-take);
    }else{
      assert.equal(method,'thread/items/list');
      const n=Number(p.turnId);
      response.data=[{item:{type:'agentMessage',id:'a'+n,text:(changed===n?'changed':'reply')+fill}},
        {item:{type:'userMessage',id:'u'+n,content:[{type:'text',text:'question '+n}]}}];
    }
    bytes+=Buffer.byteLength(JSON.stringify(response));
    return response;
  }};
  const report:Native={total,virtualTextBytes:total*fill.length};
  const measure=async(name:string,f:()=>Promise<Native>)=>{
    const calls=reads,old=bytes;
    const value=await f();
    report[name]={rpc:reads-calls,bytes:bytes-old};
    assert.ok(reads-calls<=32);
    return value;
  };
  const request=(op:string,body:Native,checkpoint?:unknown)=>{
    const x:LocalExchange={method:'host_exchange',revision:3,op,request_id:'page',body,
      target:{binding_id:'binding',workspace_id:'space',session_id:'session'},
      route:{view_id:'view',native_window:4,import:true,checkpoint}};
    return recentCodex(x,reader,'fixture',journal,()=>{});
  };
  await measure('bind',()=>recentHead(reader,'fixture'));
  const latest=await measure('first',()=>request('history.page',{limit:50}));
  assert.equal(latest.records.length,50);
  assert.equal(latest.records.at(-2).entity_id,'a'+total);
  let page=latest;
  const cut=page.checkpoint.head;
  const older=()=>request('history.page',{limit:50,before:page.checkpoint.first,through:cut},page.checkpoint);
  for(let i=0;i<12;i++){
    const n=Number(page.checkpoint.first);
    page=await measure('older',older);
    assert.equal(Number(page.checkpoint.first),n-50);
    assert.equal(page.records.length,50);
  }
  close();
  assert.ok(!readFileSync(file).includes(fill));
  journal=open();
  const restarted=await measure('restart',()=>request('history.page',{limit:50},page.checkpoint));
  assert.deepEqual(restarted.records,latest.records);
  const pull=()=>request('sync.pull',{after:cut,limit:8},latest.checkpoint);
  assert.equal((await measure('idle',pull)).records.length,0);
  size++;
  const delta=await measure('append',pull);
  assert.equal(delta.records[0].entity_id,'u'+size);
  assert.equal(delta.records[1].entity_id,'a'+size);
  assert.equal(delta.records[2].kind,'turn.changed');
  const firstOlder=()=>request('history.page',{limit:50,before:latest.checkpoint.first,through:cut},delta.checkpoint);
  const cached=await measure('olderAfterAppend',firstOlder);
  assert.equal(cached.records.length,50);
  changed=total-23;
  size++;
  const more=await measure('appendWithOldEdit',()=>request('sync.pull',{after:delta.checkpoint.head,limit:8},delta.checkpoint));
  assert.equal(more.records.length,3);
  await assert.rejects(firstOlder,/stale_cursor/);
  const opened=await request('history.page',{limit:50});
  changed=size;
  await assert.rejects(()=>request('history.page',{limit:2},opened.checkpoint),/stale_cursor/);
  t.diagnostic(JSON.stringify(report));
});
