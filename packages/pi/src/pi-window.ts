import {open, type FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import {alias,recentWindow,Rejection,row,type LocalExchange,type Row} from '@rovewire-labs/common/session-exchange';
import {atomicWrite,readJson} from './store.js';
import type {PiSessionEntry} from './types.js';

const block=64*1024;
const maxBytes=16*1024*1024;
const fail=():never=>{throw new Rejection('history_unavailable')};

// The last newline is Pi's commit boundary. Reassemble raw bytes before
// decoding so a split UTF-8 code point cannot change a row or its proof.
async function* backwards(file:FileHandle,end:number) {
  const pieces:Buffer[]=[];
  let committed=false,bytes=0;
  for(let stop=end;stop>0;) {
    const start=Math.max(0,stop-block);
    const chunk=Buffer.allocUnsafe(stop-start);
    for(let i=0;i<chunk.length;) {
      const {bytesRead}=await file.read(chunk,i,chunk.length-i,start+i);
      if(!bytesRead)fail();
      i+=bytesRead;
    }
    let right=chunk.length;
    for(;;) {
      const lf=right===0?-1:chunk.lastIndexOf(10,right-1);
      const part=chunk.subarray(lf+1,right);
      if(committed && part.length) {
        bytes+=part.length;
        if(bytes>maxBytes)fail();
        pieces.push(part);
      }
      if(lf<0 && start)break;
      if(bytes) {
        const value=Buffer.concat(pieces.reverse(),bytes).toString('utf8');
        pieces.length=0;
        bytes=0;
        if(value.trim())yield {offset:start+lf+1,value};
      }
      if(lf<0)return;
      committed=true;
      right=lf;
    }
    stop=start;
    if(end-stop>=maxBytes && stop>0)fail();
  }
}

// Follow parent links instead of displaying adjacent entries on discarded
// branches. End a chunk at a user input, so unanswered tool calls and their
// terminal records are projected from the same turn.
async function branch(file:FileHandle,bytes:number,cursor?:string,baseline?:string|null) {
  const [end,parent]=cursor ? JSON.parse(cursor) : [bytes,null];
  if(!Number.isSafeInteger(end)||end<0||end>bytes||parent && typeof parent!=='string')return fail();
  let wanted=parent;
  const entries:PiSessionEntry[]=[];
  const seen=new Set<string>();
  for await(const {offset,value} of backwards(file,end)) {
    let item;
    try {item=JSON.parse(value)} catch {return fail()}
    if(!row(item)||typeof item.id!=='string'||typeof item.type!=='string')return fail();
    if(item.type==='session')break;
    if(wanted && alias(item.id)!==wanted)continue;
    if(seen.has(item.id))return fail();
    seen.add(item.id);
    if(item.parentId!=null && typeof item.parentId!=='string')return fail();
    const entry=item as unknown as PiSessionEntry;
    entries.push(entry);
    if(entry.id===baseline)baseline=undefined;
    if(!entry.parentId) {
      if(baseline!=null)throw new Rejection('stale_cursor');
      return {entries:entries.reverse()};
    }
    wanted=alias(entry.parentId);
    if(baseline===undefined && entries.length>=16 && entry.message?.role==='user')
      return {entries:entries.reverse(),next:JSON.stringify([offset,wanted])};
    if(entries.length>4096)throw new Rejection('backpressure');
  }
  if(wanted)throw new Rejection('stale_cursor');
  return {entries:entries.reverse()};
}

export async function piWindow(x:LocalExchange,stateDir:string,path:string,identity:string,
    render:(entries:PiSessionEntry[])=>Promise<Row[]>,check:()=>Promise<void>,baseline?:string|null) {
  const file=await open(path,'r');
  try {
    const info=await file.stat({bigint:true});
    if(!info.isFile()||!info.ino||info.size>BigInt(Number.MAX_SAFE_INTEGER))return fail();
    const scope=alias(identity,info.dev.toString(),info.ino.toString());
    const mark=join(stateDir,'history-windows',alias(identity,x.target,x.route!.view_id)+'.json');
    const size=Number(info.size),stamp=String(info.ctimeNs)+'/'+info.mtimeNs;
    return await recentWindow(x,{
      scope,check,
      async load(){
        const saved=await readJson<Row>(mark).catch(error=>{
          if(!(error instanceof SyntaxError))throw error;
        });
        if(saved && typeof saved.size==='number' && (saved.size<size || saved.size===size && saved.stamp===stamp))
          return saved;
      },
      save:data=>atomicWrite(mark,JSON.stringify({...data,stamp,size})),
      async read(cursor){
        const page=await branch(file,size,cursor,cursor?undefined:baseline);
        const records=await render(page.entries);
        return {records,...(page.next?{next:page.next}:{})};
      }
    });
  } finally {await file.close()}
}
