import {randomUUID} from 'node:crypto';
import {alias,nativeWindow,windowRange,Rejection,row,type Row,type LocalExchange} from './session-exchange.js';

// Pages arrive newest first, with records in chronological order inside
// each page. A private continuation identifies the next older native page.
// Never put native handles, offsets or continuation tokens on the wire.
export interface RecentPage { records:Row[]; next?:string; transient?:boolean }
export interface RecentSource {
  scope:string;
  read:(cursor?:string)=>Promise<RecentPage>;
  load:()=>unknown|Promise<unknown>;
  save:(value:Row)=>void|Promise<void>;
  check:()=>void|Promise<void>;
}
const origin=2**48;
const anchored=(at:number)=>at>=2**47 && at<2**49;
const stale=():never=>{throw new Rejection('stale_cursor')};
type Point={end:number;cursor:string};
type Mark={at:number;hash:string};
type State={scope:string;epoch:string;tip?:string;high:number;floor:number;marks:Mark[];points:Point[]};
function restore(raw:unknown,scope:string) {
  if(!row(raw)||!row(raw.state)||raw.digest!==alias(raw.state))return;
  const s=raw.state as unknown as State;
  if(s.scope!==scope || typeof s.epoch!=='string' || !Number.isSafeInteger(s.high) ||
     s.high<0 || s.high>=2**49 || !Number.isSafeInteger(s.floor) ||
     (anchored(s.high) ? s.floor!==0 && (!anchored(s.floor)||s.floor>s.high) : s.floor!==1) ||
     !Array.isArray(s.marks)||s.marks.length>192||!Array.isArray(s.points)||s.points.length>24)return;
  const position=(n:number)=>Number.isSafeInteger(n)&&n>0&&n<=s.high;
  if(s.marks.some(m=>!m||!position(m.at)||typeof m.hash!=='string') ||
     (s.high && !s.marks.some(m=>m.at===s.high)) ||
     s.points.some(p=>!p||!position(p.end)||typeof p.cursor!=='string'||p.cursor.length>2048))return;
  return s;
}

// Concurrent callers for the same view must see the previous committed
// epoch. Different sessions and peers never wait on each other's I/O.
const active=new Map<string,Promise<void>>();
export async function recentWindow(x:LocalExchange,source:RecentSource):Promise<Row> {
  const scope=alias('recent-v1',source.scope,x.route?.view_id,x.target);
  const previous=active.get(scope);
  let release!:()=>void;
  const ready=new Promise<void>(resolve=>{release=resolve});
  active.set(scope,ready);
  try {
    await previous;
    await source.check();
    return await readRecent(x,source,scope);
  } finally {
    if(active.get(scope)===ready)active.delete(scope);
    release();
  }
}

// Keep offsets for a few recently visited pages. On append, locate the
// previous newest record and check its neighbours before assigning IDs.
// A gap beyond this budget resets the view instead of walking to the origin.
async function readRecent(x:LocalExchange,source:RecentSource,scope:string):Promise<Row> {
  const route=x.route!;
  const reverse=x.op==='history.page';
  const limit=Number(x.body.limit??(reverse?50:64));
  if(!Number.isInteger(limit)||limit<1||limit>256)throw new Rejection('invalid_request');
  const raw=await source.load();
  const saved=restore(raw,scope);
  const seen=new Set<string>();
  let calls=0,bytes=0;
  async function read(cursor?:string) {
    if(++calls>Math.max(128,limit+32) || (cursor && seen.has(cursor)))throw new Rejection('catalog_inconsistent');
    if(cursor)seen.add(cursor);
    await source.check();
    const page=await source.read(cursor);
    await source.check();
    if(page.next!==undefined && (!page.next || page.next===cursor || page.next.length>2048))
      throw new Rejection('catalog_inconsistent');
    for(const item of page.records) {
      bytes+=Buffer.byteLength(JSON.stringify(item));
      if(bytes>24*1024*1024)throw new Rejection('backpressure');
    }
    return page;
  }
  // The newest eight rows and a bounded set of accessed rows are proofs,
  // not journal entries. Keep the anchor independent of page size.
  const prior=new Map(saved?.marks.map(m=>[m.at,m.hash]));
  const fresh:Row[]=[];
  const pending:{offset:number;cursor:string}[]=[];
  let next:string|undefined,matched=-1;
  const proof=saved && saved.high ? prior.get(saved.high) : undefined;
  let required=0,changed=false;
  if(saved)while(required<8 && prior.has(saved.high-required))required++;
  do {
    const batch=await read(next);
    for(let i=batch.records.length-1;i>=0;i--) {
      const record=batch.records[i]!;
      if(proof && matched<0) {
        if(alias(record)===proof)matched=fresh.length;
        else if(saved?.tip && typeof record.key==='string' && alias(record.key)===saved.tip)changed=true;
      }
      fresh.push(record);
    }
    next=batch.next;
    if(next && !batch.transient)pending.push({offset:fresh.length,cursor:next});
    if(changed || (!proof && fresh.length>=8) || (proof && matched>=0 && fresh.length>=matched+required))break;
  } while(next && fresh.length<1024);
  let state=saved;
  if(state && (state.high===0 && next || state.high>0 &&
      (changed || matched<0 || fresh.length<matched+required ||
       Array.from({length:required},(_,i)=>alias(fresh[matched+i])===prior.get(state!.high-i)).includes(false)))) {
    state=undefined;
  }
  if(!state && route.checkpoint) {
    if(saved)await source.save({});
    return stale();
  }
  const high=state ? state.high+(state.high?matched:fresh.length) : next ? origin : fresh.length;
  if(!Number.isSafeInteger(high)||high<0||high>=2**49)return stale();
  let floor=state?.floor??(next?0:1);
  const epoch=state?.epoch??randomUUID();
  const marks=new Map(state?.marks.map(m=>[m.at,m.hash]));
  const points=new Map(state?.points.map(p=>[p.end,p.cursor]));
  const rows=new Map<number,Row>();
  async function conflict():Promise<never>{
    await source.save({});
    return stale();
  }
  function consume(end:number,records:Row[]) {
    for(let i=0;i<records.length;i++) {
      const at=end-i;
      const record=records[i]!;
      const hash=alias(record);
      if(at<1 || (marks.has(at)&&marks.get(at)!==hash))return false;
      marks.delete(at);
      marks.set(at,hash);
      rows.set(at,record);
    }
    return true;
  }
  if(!consume(high,fresh))return conflict();
  for(const p of pending)points.set(high-p.offset,p.cursor);
  const {until:last,after}=windowRange(route,x.op,x.body,high);
  if(!reverse && anchored(high) && !anchored(after+1))return stale();
  const goal=reverse?Math.max(last-limit,1):after+1;
  let end=high-fresh.length;
  // Skip the untouched space between the tail and a remembered page.
  // An earlier page token must still agree with a retained row at its edge.
  if(next && end>=goal && last<=end) {
    for(const [at,cursor] of points) {
      if(at>=last && at<end && marks.has(at) && !seen.has(cursor)) {
        end=at;next=cursor;
      }
    }
  }
  let walked=0;
  while(next && end>=goal && (!floor || end>=floor)) {
    if(walked>=1024)return stale();
    const batch=await read(next);
    if(!consume(end,batch.records.reverse()))return conflict();
    end-=batch.records.length;
    walked+=batch.records.length;
    next=batch.next;
    if(next && !batch.transient)points.set(end,next);
  }
  if(!next) {
    if(floor && end+1!==floor)return conflict();
    floor=end+1;
  }
  if(floor && last<floor && high)return stale();
  const body=reverse && floor ? {...x.body,after:String(Math.max(after,floor-1))}:x.body;
  const result=nativeWindow(route,x.op,body,high,at=>({head:at,source:alias(epoch,scope,at)}),
    function*(start,stop,backwards){
      for(let n=0;n<stop-start;n++)yield rows.get(backwards?stop-n:start+n+1)??stale();
    });
  if(reverse && anchored(floor) && !result.has_more)Object.assign(result.checkpoint,{floor:String(floor)});
  // A poll that found no new rows must not rewrite cursor metadata
  // merely because it revisited the most recent proof batch.
  if(!reverse && state && high===state.high && after===high) {
    await source.check();
    return result;
  }
  const kept=new Map<number,string>();
  for(let i=0;i<8 && marks.has(high-i);i++)kept.set(high-i,marks.get(high-i)!);
  for(const [at,hash] of [...marks].reverse()) {
    if(kept.size>=192)break;
    kept.set(at,hash);
  }
  const data:State={scope,epoch,high,floor,
    ...(typeof fresh[0]?.key==='string'?{tip:alias(fresh[0].key)}:{}),
    marks:[...kept].reverse().map(([at,hash])=>({at,hash})),
    points:[...points].filter(([end])=>end>0).slice(-24).map(([end,cursor])=>({end,cursor}))};
  const digest=alias(data);
  await source.check();
  if(!row(raw)||raw.digest!==digest) {
    await source.save({state:data,digest});
    await source.check();
  }
  return result;
}
