import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {record,type LocalExchange,type Row} from '@rovewire-labs/common/session-exchange';
import {recentDsh} from '../src/dsh-window.js';

test('DSH selects a bounded suffix from a fresh observation and resumes without storing content',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dsh-recent-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let n=131072, changed=-1, allowed=true;
  const text='q'.repeat(8192);
  const counts:number[]=[];
  async function page(op:string,body:Row,checkpoint?:unknown) {
    const x:LocalExchange={method:'host_exchange',revision:3,op,request_id:'test',body,
      target:{binding_id:'b',workspace_id:'w',session_id:'s'},
      route:{view_id:'v',native_window:4,import:true,checkpoint}};
    let reads=0;
    const events=new Proxy(new Array<number>(n),{
      has:(a,k)=>typeof k==='string' && /^\d+$/.test(k) ? Number(k)<n : Reflect.has(a,k),
      get:(a,k)=>{
        if(typeof k!=='string'||!/^\d+$/.test(k))return Reflect.get(a,k);
        assert.ok(++reads<=96);
        return Number(k);
      },
    });
    const value=await recentDsh(x,events,i=>[record(String(i),'message.committed',String(i),
      {message_id:String(i),role:'user',blocks:[{text:changed===i?'edited':text}]})],dir,'peer',()=>{
        if(!allowed)throw new Error('revoked');
      });
    counts.push(reads);
    return value as {records:Row[];checkpoint:Row};
  }
  const first=await page('history.page',{limit:50});
  assert.equal(first.records.at(-1)!.entity_id,String(n-1));
  assert.deepEqual((await page('history.page',{limit:50},first.checkpoint)).records,first.records);
  const pull=()=>page('sync.pull',{after:first.checkpoint.head,limit:8},first.checkpoint);
  assert.deepEqual((await pull()).records,[]);
  n+=2;
  const appended=await pull();
  assert.equal(appended.records.length,2);
  const files=await readdir(dir);
  assert.equal(files.length,1);
  assert.ok(!(await readFile(join(dir,files[0]!),'utf8')).includes(text));
  allowed=false;
  await assert.rejects(pull,/revoked/);
  allowed=true;
  changed=n-3;
  await assert.rejects(()=>page('history.page',{limit:5},appended.checkpoint),/stale_cursor/);
  t.diagnostic(JSON.stringify({events:n,counts}));
});
