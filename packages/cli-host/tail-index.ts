import {createHash,randomUUID} from 'node:crypto';
import {closeSync,fstatSync,openSync,type BigIntStats} from 'node:fs';
import {alias,Rejection,type Row} from '@rovewire-labs/common/session-exchange';
import {bytesAt,lines,source,stamp,type ParseLine} from './transcript-index.js';

// Cursors are positions, never a claimed message count. Starting inside
// the safe integer range leaves space for contiguous pages in both directions.
const origin=2**48;
export const anchored=(n:number)=>n>=2**47 && n<2**49;
const chunk=64*1024;
const maxLine=16*1024*1024;
const maxGrowth=4*1024*1024;
const edge=4096;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const unavailable=():never=>{throw new Rejection('history_unavailable')};
const stale=():never=>{throw new Rejection('stale_cursor')};
type Message=NonNullable<ReturnType<ParseLine>>;
type Point={at:number;end:number};
type Mark={at:number;start:number;size:number;hash:string};
type Revision={count:number;digest:string};
type Legacy={prefix:Revision;tail?:Revision};
type Saved={
  legacy?:Legacy;
  scope:string; version:1; inode:string; stamp:string; end:number;
  first:string; last:string; newline:boolean; epoch:string; high:number;
  pin?:Point; resume?:Point; floor:number; marks:Mark[]; recent:number[];
};
export type Bookmarks={
  load:()=>unknown;
  save:(data:object)=>void;
  fixed:boolean;
  settled?:number;
  legacy?:Legacy;
};
const inode=(s:BigIntStats)=>s.dev+'/'+s.ino;
const validDigest=(d:unknown)=>typeof d==='string' && /^[a-f0-9]{64}$/.test(d);

function restore(raw:unknown,scope:string):Saved|undefined {
  if(!raw || typeof raw!=='object')return;
  const {state,checksum}=raw as {state?:Saved;checksum?:string};
  if(!state || state.version!==1 || state.scope!==scope || alias(state)!==checksum ||
     !Number.isSafeInteger(state.end) || state.end<edge || !Number.isSafeInteger(state.high) ||
     !(state.legacy ? state.high>0 && state.high<2**47 : anchored(state.high)) || !Number.isSafeInteger(state.floor) ||
     (state.legacy ? state.floor!==1 : state.floor!==0 && (!anchored(state.floor) || state.floor>state.high)) ||
     !Array.isArray(state.marks) || state.marks.length>192 || !Array.isArray(state.recent) ||
     state.recent.length>8 || typeof state.newline!=='boolean' ||
     !validDigest(state.first) || !validDigest(state.last) || !validDigest(state.epoch))return;
  for(const point of [state.pin,state.resume]) {
    if(point && (!Number.isSafeInteger(point.at) || !Number.isSafeInteger(point.end) ||
        point.at<state.floor || point.at>state.high || point.end<0 || point.end>state.end))return;
  }
  if(state.legacy) {
    if(!state.legacy.prefix)return;
    for(const rev of [state.legacy.prefix,state.legacy.tail]) {
      if(rev && (!Number.isSafeInteger(rev.count) || rev.count<0 || rev.count>state.high ||
        !validDigest(rev.digest)))return;
    }
  }
  let pos=0,end=0;
  for(const m of state.marks) {
    if(!m || !Number.isSafeInteger(m.at) || (!state.legacy && !anchored(m.at)) || m.at<state.floor || m.at<=pos || m.at>state.high ||
       !Number.isSafeInteger(m.start) || m.start<end || !Number.isSafeInteger(m.size) ||
       m.size<1 || m.size>maxLine || m.start+m.size>state.end || !validDigest(m.hash))return;
    pos=m.at;
    end=m.start+m.size+1;
  }
  if(pos===state.high && state.recent.every(at=>state.marks.some(m=>m.at===at)))return state;
}

// Walk complete lines backwards. Neither a half line at a chunk boundary
// nor the terminating newline represents an extra record.
function backwards(fd:number,end:number,limit:number,parse:ParseLine,emit:(start:number,line:Buffer,message:Message)=>void,required=1,scanLimit=maxLine+2*1024*1024) {
  let remaining=limit,bytes=0,visible=0;
  const parts:Buffer[]=[];
  for(let stop=end;stop>0;) {
    const start=Math.max(0,stop-chunk);
    const data=bytesAt(fd,start,stop-start);
    let right=data.length;
    while(right>0 || start===0) {
      const lf=right ? data.lastIndexOf(10,right-1) : -1;
      const part=data.subarray(lf+1,right);
      bytes+=part.length;
      if(bytes>maxLine)unavailable();
      if(lf<0 && start>0) {
        if(part.length)parts.push(Buffer.from(part));
        break;
      }
      if(bytes) {
        const line=parts.length?Buffer.concat([part,...parts.reverse()],bytes):part;
        const message=parse(line.toString('utf8'));
        if(message) {
          if(limit-remaining>=required-1)visible+=Buffer.byteLength(message.text);
          emit(start+lf+1,line,message);
          remaining--;
        }
      }
      parts.length=0;
      bytes=0;
      if(lf<0)return true;
      // The ordinary transport budget cannot include the overshooting row.
      if(!remaining || visible>1024*1024)return false;
      right=lf;
    }
    stop=start;
    if(end-stop>=scanLimit && stop>0)unavailable();
  }
  return true;
}

// A long metadata preamble may hide the title from the bounded header probe.
export function lastMessage(file:string,parse:ParseLine) {
  const stat=source(file);
  const fd=openSync(file,'r');
  try {
    if(stamp(fstatSync(fd,{bigint:true}))!==stamp(stat))return unavailable();
    let last:Message|undefined;
    backwards(fd,Number(stat.size),1,parse,(_start,_line,message)=>{last=message},1,2*1024*1024);
    if(stamp(source(file))!==stamp(stat))return unavailable();
    return last;
  } finally {closeSync(fd)}
}

export class TailIndex {
  private marks=new Map<number,Mark>();
  private recent=new Map<number,Mark>();
  private pageRows=new Map<number,Message>();
  private dirty=false;
  private invalid=false;
  private blocked=false;
  private saved='';
  private constructor(private file:string,readonly key:string,private state:Saved,
      private parse:ParseLine,private store:Bookmarks) {
    for(const m of state.marks)this.marks.set(m.at,m);
    for(const i of state.recent) {
      const m=this.marks.get(i);
      if(m)this.touch(m);
    }
  }
  get length(){return this.state.high}
  get floor(){return this.state.floor}
  get weight(){return 32*1024+this.marks.size*192}
  matches(stat:BigIntStats){return !this.invalid && stamp(stat)===this.state.stamp}
  release(){this.invalid=true}
  private conflict():never {
    this.invalid=true;
    // A later open must not restore a checkpoint already known to be stale.
    this.store.save({invalid:true});
    return stale();
  }
  private checked<T>(read:(fd:number)=>T) {
    if(this.invalid)return stale();
    if(this.blocked)return unavailable();
    const fd=openSync(this.file,'r');
    try {
      if(!this.matches(fstatSync(fd,{bigint:true})))return unavailable();
      const result=read(fd);
      if(!this.matches(source(this.file)) || !this.matches(fstatSync(fd,{bigint:true})))return unavailable();
      return result;
    } catch(error) {
      if(error instanceof SyntaxError || (error instanceof Rejection && error.message==='history_unavailable')) {
        this.blocked=true;
        return unavailable();
      }
      throw error;
    } finally {closeSync(fd)}
  }
  private touch(mark:Mark) {
    this.recent.delete(mark.at);
    if(mark.size+2>32768)return;
    this.recent.set(mark.at,mark);
    let bytes=0;
    for(const m of this.recent.values())bytes+=m.size+2;
    while(bytes>32768 || this.recent.size>8) {
      const oldest=this.recent.values().next().value!;
      this.recent.delete(oldest.at);
      bytes-=oldest.size+2;
    }
  }
  private add(at:number,start:number,line:Buffer) {
    const m={at,start,size:line.length,hash:digest(line)};
    const old=this.marks.get(at);
    if(old && (old.start!==start || old.hash!==m.hash))return this.conflict();
    this.marks.set(at,m);
    this.dirty=true;
  }
  private raw(fd:number,m:Mark) {
    const left=m.start?1:0,right=m.start+m.size<this.state.end?1:0;
    const data=bytesAt(fd,m.start-left,left+m.size+right);
    const line=data.subarray(left,left+m.size);
    if((left && data[0]!==10) || (right && data.at(-1)!==10) || digest(line)!==m.hash)
      return this.conflict();
    return line;
  }
  verifyRecent() {
    try {this.checked(fd=>{for(const m of this.recent.values())this.raw(fd,m)})}
    catch {return unavailable()}
  }
  private position(n:number){return this.state.legacy ? n>=1 : anchored(n)}
  revision(count:number) {
    if(this.invalid || count>this.length)return stale();
    const old=this.state.legacy;
    if(old?.prefix.count===count)return old.prefix.digest;
    if(old?.tail?.count===count)return old.tail.digest;
    if(!this.position(count))return stale();
    return alias(this.key,'tail-index-v1',this.state.epoch,count);
  }
  // Fill only missing positions. Include a lookahead row so a page ending
  // exactly at the physical beginning does not advertise a phantom page.
  prepare(last:number,limit:number,prefetch=false) {
    if(!this.position(last) || last>this.length || !Number.isSafeInteger(limit) || limit<1 || limit>256)return stale();
    const goal=last-limit;
    let missing=last;
    while(missing>=goal && this.marks.has(missing))missing--;
    if(missing<goal || (this.floor && missing<this.floor))return;
    let anchor=this.length+1,end=this.state.end;
    const pin=this.state.pin;
    if(pin && missing<=pin.at){anchor=pin.at+1;end=pin.end}
    for(const m of this.marks.values()) {
      if(m.at>missing && m.at<anchor){anchor=m.at;end=m.start}
    }
    const need=anchor-Math.max(goal,this.floor);
    if(need>1024)return stale();
    this.checked(fd=>{
      let at=anchor;
      const complete=backwards(fd,end,need,this.parse,(start,line,message)=>{
        this.add(--at,start,line);
        if(prefetch && at<=last && at>goal)this.pageRows.set(at,message);
      },Math.max(1,anchor-last));
      if(complete) {
        if(this.floor && this.floor!==at)return this.conflict();
        this.state.floor=at;
        this.dirty=true;
      }
    });
  }
  finishPage(){this.pageRows.clear()}
  at(i:number) {
    const at=i+1;
    if(at>this.length || !this.position(at))return;
    if(!this.marks.has(at))this.prepare(at,1);
    const mark=this.marks.get(at);
    if(!mark)return stale();
    return this.checked(fd=>{
      const message=this.pageRows.get(at) ?? this.parse(this.raw(fd,mark).toString('utf8')) ?? unavailable();
      this.touch(mark);
      this.dirty=true;
      this.marks.delete(at);
      this.marks.set(at,mark);
      return message;
    });
  }
  // A long offline append after an admitted turn needs stable event IDs.
  // Stream just the unjournaled range when its first marker was evicted.
  appendRoles(after:number,visit:(at:number,role:Message['role'])=>void) {
    const resume=this.state.resume;
    if(resume && resume.at===after && !this.marks.has(after+1)) {
      this.checked(fd=>{
        let at=after;
        for(const {line} of lines(fd,resume.end,this.state.end,chunk)) {
          const message=this.parse(line.toString('utf8'));
          if(message)visit(++at,message.role);
        }
        if(at!==this.length)return this.conflict();
      });
    } else {
      for(let at=after+1;at<=this.length;at++)visit(at,this.at(at-1)!.role);
    }
  }
  // The legacy import protocol starts at the first message. Its private
  // checkpoint can advance by byte offset without counting the suffix.
  legacy(route:Row,prefix:number,sequence:number,make:(offset:number,m:NonNullable<ReturnType<ParseLine>>)=>Row) {
    const prior=route.checkpoint as Row|undefined;
    if(!prefix || (prior && prior.seek===undefined))return;
    const start=prior ? Number(prior.seek) : 0;
    const seal=(pos:number)=>alias(route.view_id,this.state.epoch,this.key,pos);
    if(!Number.isSafeInteger(start)||start<0 || (prior && prior.seal!==seal(start)))return stale();
    const end=prefix===this.length ? this.state.end : this.state.pin?.at===prefix?this.state.pin.end:undefined;
    if(end===undefined || start>end)return stale();
    return this.checked(fd=>{
      let bytes=0,seek=start;
      const records:Row[]=[];
      for(const {line,offset,newline} of lines(fd,start,end,chunk)) {
        const message=this.parse(line.toString('utf8'));
        if(message) {
          const record=make(offset,message);
          bytes+=Buffer.byteLength(JSON.stringify(record))+1;
          if(bytes>1024*1024) {
            if(!records.length)throw new Rejection('payload_too_large');
            break;
          }
          records.push(record);
        }
        seek=offset+line.length+Number(newline);
        if(records.length===256 || seek-start>=2*1024*1024)break;
      }
      if(seek<end)return {records,checkpoint:{seek,seal:seal(seek)},has_more:true};
      const anchor=alias(alias(this.key,route.view_id,prefix,sequence),this.revision(prefix));
      return {records,checkpoint:{after:prefix,cut:sequence,anchor},has_more:prefix<sequence};
    });
  }
  pin(count:number) {
    if(count===this.length && this.state.pin?.at!==count) {
      this.state.pin={at:count,end:this.state.end};
      this.dirty=true;
    }
  }
  private snapshot() {
    // Protect the tail and the last requested page independently. A long
    // walk through old pages must not evict the native continuation point.
    const kept=new Map<number,Mark>();
    for(const [at,m] of this.marks)if(at>this.length-64)kept.set(at,m);
    for(const [at,m] of this.recent)kept.set(at,m);
    const all=[...this.marks.values()];
    for(let i=all.length-1;i>=0 && kept.size<192;i--)kept.set(all[i]!.at,all[i]!);
    return {...this.state,marks:[...kept.values()].sort((a,b)=>a.at-b.at),recent:[...this.recent.keys()]};
  }
  commit() {
    if(this.invalid || !this.dirty)return;
    const state=this.snapshot();
    const checksum=alias(state);
    if(this.saved!==checksum)this.store.save({state,checksum});
    this.saved=checksum;
    this.dirty=false;
    if(this.marks.size>768)this.marks=new Map(state.marks.map(m=>[m.at,m]));
  }
  static open(file:string,key:string,parse:ParseLine,stat:BigIntStats,store:Bookmarks,prior?:TailIndex,migration?:{count:number;end:number;resume?:Point}) {
    if(prior && (prior.key!==key || prior.file!==file))prior=undefined;
    if(prior?.matches(stat)) {
      if(prior.blocked)return unavailable();
      return prior;
    }
    const scope=alias(key,file);
    const saved=prior && !prior.invalid ? prior.snapshot() : restore(store.load(),scope);
    const end=Number(stat.size);
    const fd=openSync(file,'r');
    try {
      if(stamp(fstatSync(fd,{bigint:true}))!==stamp(stat))return unavailable();
      const first=digest(bytesAt(fd,0,edge));
      const tail=bytesAt(fd,end-edge,edge);
      const last=digest(tail);
      const base={scope,version:1 as const,stamp:stamp(stat),inode:inode(stat),end,first,last,newline:tail.at(-1)===10};
      const valid=saved && saved.inode===base.inode && saved.first===first &&
        ((saved.end===end && saved.stamp===base.stamp && saved.last===last) ||
        (saved.end<end && (store.fixed || end-saved.end<=maxGrowth) &&
         digest(bytesAt(fd,saved.end-edge,edge))===saved.last &&
         (saved.newline || bytesAt(fd,saved.end,1)[0]===10)));
      let index:TailIndex;
      if(saved && valid) {
        index=new TailIndex(file,key,{...saved,...base},parse,store);
        index.saved=alias(saved);
        if(end>saved.end) {
          if(store.settled===saved.high)index.state.resume={at:saved.high,end:saved.end};
          for(const {line,offset} of lines(fd,saved.end,end,chunk)) {
            if(parse(line.toString('utf8'))) {
              index.add(++index.state.high,offset,line);
              if(index.marks.size>768)index.marks=new Map(index.snapshot().marks.map(m=>[m.at,m]));
            }
          }
          index.dirty=true;
        }
      } else {
        // Never reassign a new origin under journaled local event IDs.
        if(store.fixed && !migration)return unavailable();
        const legacy=migration && store.legacy;
        const pin=legacy && migration && legacy.prefix.count>0 ?
          {at:legacy.prefix.count,end:migration.end}:undefined;
        index=new TailIndex(file,key,{...base,epoch:alias(randomUUID(),scope),high:migration?.count??origin,
          ...(legacy && {legacy}),...(pin && {pin}),...(migration?.resume && {resume:migration.resume}),
          floor:legacy ? 1:0,marks:[],recent:[]},parse,store);
        let at=index.length;
        // Bind only the newest visible row. Page depth is chosen by the reader.
        const complete=backwards(fd,end,1,parse,(start,line)=>index.add(at--,start,line));
        if(!index.marks.size)return unavailable();
        if(complete)index.state.floor=at+1;
        index.dirty=true;
      }
      if(!index.matches(source(file)) || !index.matches(fstatSync(fd,{bigint:true})))return unavailable();
      index.commit();
      return index;
    } finally {closeSync(fd)}
  }
}
