import assert from 'node:assert/strict';
import {test} from 'node:test';
import {recentWindow, record, type LocalExchange, type RecentSource, type Row} from '@rovewire-labs/common/session-exchange';

function fixture(id:string,initial:number) {
  const state={size:initial,reads:0,writes:0,access:true,edited:-1,saved:undefined as unknown};
  const source:RecentSource={
    scope:id,
    check:()=>{if(!state.access)throw new Error('revoked')},
    load:()=>structuredClone(state.saved),
    save:data=>{state.saved=structuredClone(data);state.writes++},
    async read(cursor) {
      const end=Number(cursor??state.size), start=Math.max(0,end-16);
      state.reads+=end-start;
      const records=Array.from({length:end-start},(_,i)=>{
        const n=start+i+1;
        return record(String(n),'message.committed',String(n),{
          role:'user',text:n===state.edited?'different':'private '+n,
        });
      });
      return {records,...(start?{next:String(start)}:{})};
    },
  };
  const read=(op:string,body:Row,checkpoint?:unknown,view='v')=>{
    const x:LocalExchange={method:'host_exchange',revision:3,request_id:'test',op,body,
      target:{session_id:id,binding_id:'binding',workspace_id:'project'},
      route:{view_id:view,session:id,import:true,native_window:4,checkpoint}};
    return recentWindow(x,source) as Promise<{records:Row[];checkpoint:Row;has_more:boolean}>;
  };
  return {read,source,state};
}

test('simultaneous cold readers share an epoch, pin through append, and find the real oldest row',async()=>{
  const {read,state}=fixture('walk',259);
  const [a,b]=await Promise.all([read('history.page',{limit:50}),read('history.page',{limit:24})]);
  assert.equal(a.checkpoint.source,b.checkpoint.source);
  state.size+=2;
  const through=a.checkpoint.head;
  const ids=a.records.map(r=>r.key);
  let page=a;
  while(page.has_more) {
    page=await read('history.page',{limit:50,through,before:page.checkpoint.first},page.checkpoint);
    ids.unshift(...page.records.map(r=>r.key));
  }
  assert.deepEqual(ids,Array.from({length:259},(_,i)=>String(i+1)));
  assert.equal(page.checkpoint.floor,page.checkpoint.first);
  const snapshot=await read('sync.snapshot',{page:'v.'+through+'.'+(Number(through)-3)},page.checkpoint);
  assert.deepEqual(snapshot.records.map(r=>r.key),['257','258','259']);
  const delta=await read('sync.pull',{after:through},a.checkpoint);
  assert.deepEqual(delta.records.map(r=>r.key),['260','261']);
});

test('corrupt bookmarks, foreign views, lost authorization and rewritten tips cannot continue',async()=>{
  const {read,source,state}=fixture('fails',131072);
  const page=()=>read('history.page',{limit:40});
  const {checkpoint}=await page();
  assert.ok(!JSON.stringify(state.saved).includes('private'));
  await assert.rejects(()=>read('history.page',{},checkpoint,'other'),/stale_cursor/);
  state.saved={digest:'wrong',state:{}};
  await assert.rejects(()=>read('history.page',{},checkpoint),/stale_cursor/);
  const restored=await page();
  assert.notEqual(restored.checkpoint.source,checkpoint.source);
  state.edited=state.size;
  state.reads=0;
  await assert.rejects(()=>read('history.page',{},restored.checkpoint),/stale_cursor/);
  assert.equal(state.reads,16);
  const prior=source.read;
  const writes=state.writes;
  source.read=async cursor=>{state.access=false;return prior(cursor)};
  await assert.rejects(page,/revoked/);
  assert.equal(state.writes,writes);
});

test('one hundred advancing views read only the newest native batch per pull',async t=>{
  let reads=0;
  const views=Array.from({length:100},(_,i)=>fixture('pressure-'+i,131072));
  await Promise.all(views.map(async ({state,read})=>{
    let {checkpoint}=await read('history.page',{limit:50});
    assert.equal(state.reads,64);
    state.reads=0;
    const initial=state.writes;
    for(let i=0;i<6;i++) {
      const pull=()=>read('sync.pull',{after:checkpoint.head,limit:8},checkpoint);
      assert.deepEqual((await pull()).records,[]);
      assert.equal(state.writes,initial+i);
      state.size+=2;
      const delta=await pull();
      assert.equal(delta.records.length,2);
      checkpoint=delta.checkpoint;
    }
    assert.equal(state.reads,6*2*16);
    reads+=state.reads;
  }));
  t.diagnostic(JSON.stringify({sessions:views.length,rounds:6,reads}));
});
