import {createHash,type Hash} from 'node:crypto';
import {closeSync,openSync,readSync,fstatSync,lstatSync,type BigIntStats} from 'node:fs';
import {setImmediate as yieldIO} from 'node:timers/promises';
import {Rejection} from '@rovewire-labs/common/session-exchange';

type Message={role:'assistant'|'user';text:string};
export type ParseLine=(line:string)=>Message|undefined;
const unavailable=():never=>{throw new Rejection('history_unavailable')};
const maxLine=16*1024*1024;
const stride=256;
const blockSize=256*1024;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest();
const sameFile=(a:BigIntStats,b:BigIntStats)=>a.ino===b.ino && a.dev===b.dev;
export const stamp=(s:BigIntStats)=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/');
export const source=(file:string)=>{
  const stat=lstatSync(file,{bigint:true});
  if(!stat.isFile() || !stat.ino || stat.size>BigInt(Number.MAX_SAFE_INTEGER))return unavailable();
  return stat;
};

export function bytesAt(fd:number,start:number,size:number,buffer?:Buffer) {
  const bytes=buffer?buffer.subarray(0,size):Buffer.allocUnsafe(size);
  for(let pos=0;pos<size;) {
    const n=readSync(fd,bytes,pos,size-pos,start+pos);
    if(!n)unavailable();
    pos+=n;
  }
  return bytes;
}

// Start exactly at the old end. Align subsequent reads so the caller
// can finish a partial hash using just the newly appended bytes.
export function* lines(fd:number,start:number,end:number,chunk:number,record?:(bytes:Buffer)=>void) {
  const parts:Buffer[]=[];
  const scratch=Buffer.allocUnsafe(Math.min(chunk,end-start));
  let bytes=0,lineStart=start;
  for(let p=start;p<end;p+=chunk-p%chunk) {
    const data=bytesAt(fd,p,Math.min(chunk-p%chunk,end-p),scratch);
    record?.(data);
    let i=0;
    while(i<data.length) {
      const lf=data.indexOf(10,i);
      const part=data.subarray(i,lf<0?data.length:lf);
      bytes+=part.length;
      if(bytes>maxLine)unavailable();
      if(lf<0 && p+data.length<end) {
        parts.push(Buffer.from(part));
        break;
      }
      const line=parts.length?Buffer.concat([...parts,part],bytes):part;
      yield {line,offset:lineStart,newline:lf>=0};
      parts.length=0;
      bytes=0;
      if(lf<0)break;
      i=lf+1;
      lineStart=p+i;
    }
  }
}

function readStable<T>(file:string,fn:(fd:number)=>T):T {
  try {
    const fd=openSync(file,'r');
    try {return fn(fd)} finally {closeSync(fd)}
  } catch {return unavailable()}
}

export function smallTranscript(file:string,limit:number,parse:ParseLine) {
  return readStable(file,fd=>{
    const stat=source(file);
    if(stat.size>limit || stamp(fstatSync(fd,{bigint:true}))!==stamp(stat))return unavailable();
    const messages:Message[]=[];
    for(const {line} of lines(fd,0,Number(stat.size),64*1024)) {
      const message=parse(line.toString('utf8'));
      if(message)messages.push(message);
    }
    if(stamp(source(file))!==stamp(stat))return unavailable();
    return messages;
  });
}

export function firstMessage(file:string,parse:ParseLine) {
  return readStable(file,fd=>{
    const stat=source(file);
    if(stamp(fstatSync(fd,{bigint:true}))!==stamp(stat))return unavailable();
    const end=Math.min(Number(stat.size),256*1024);
    for(const {line,newline} of lines(fd,0,end,16*1024)) {
      if(!newline && end<Number(stat.size))break;
      const message=parse(line.toString('utf8'));
      if(message)return message;
    }
  });
}

// Keep row positions in fixed pages so a tail update never copies the old
// table. A row can be wider than a block and a file can exceed 4 GiB.
class Positions {
  private pages:{offset:Float64Array;size:Uint32Array}[]=[];
  length=0;
  get bytes(){return this.pages.length*stride*12}
  start(i:number){return this.pages[Math.floor(i/stride)]!.offset[i%stride]!}
  size(i:number){return this.pages[Math.floor(i/stride)]!.size[i%stride]!}
  add(offset:number,size:number) {
    const slot=this.length%stride;
    if(!slot)this.pages.push({offset:new Float64Array(stride),size:new Uint32Array(stride)});
    const page=this.pages.at(-1)!;
    page.offset[slot]=offset;
    page.size[slot]=size;
    this.length++;
  }
  append(tail:Positions) {
    for(let i=0;i<tail.length;i++)this.add(tail.start(i),tail.size(i));
  }
}

// Pack the 32-byte block digests in pages. A GiB costs 128 KiB of raw
// digests independent of how many messages it contains.
class BlockDigests {
  private pages:Buffer[]=[];
  length=0;
  get bytes(){return this.pages.length*stride*32}
  at(i:number){
    const from=(i%stride)*32;
    return this.pages[Math.floor(i/stride)]!.subarray(from,from+32);
  }
  add(hash:Buffer) {
    if(this.length%stride===0)this.pages.push(Buffer.allocUnsafe(stride*32));
    hash.copy(this.at(this.length++));
  }
  append(tail:BlockDigests) {
    for(let i=0;i<tail.length;i++)this.add(tail.at(i));
  }
}

const edgeSize=4096;
const recentBudget=32*1024;
const recentLimit=8;

// No timers. An append inherits immutable block proofs. The first read of
// an old row checks its blocks against those proofs for this file stamp.
export class TranscriptIndex {
  private positions=new Positions();
  private checkpoints=new Map<number,Hash>();
  private hash:Hash;
  private blocks=new BlockDigests();
  private partial?:Hash;
  private count=0;
  private revisions=new Map<number,string>();
  private recent=new Map<number,Buffer>();
  private inherited=0;
  private first!:Buffer;
  private last!:Buffer;
  private newline=false;
  private invalid=false;
  private verified=new Set<number>();
  private constructor(private file:string,private stat:BigIntStats,readonly key:string,private parse:ParseLine) {
    this.hash=createHash('sha256').update('['+JSON.stringify(key)+',[');
    this.checkpoints.set(0,this.hash.copy());
  }
  get length(){return this.count}
  prefixEnd(count:number) {
    if(count<0 || count>this.length)return unavailable();
    return count===this.length ? Number(this.stat.size) : this.positions.start(count);
  }
  // Soft cache weight includes allowances for native hash state, block
  // digests and object overhead. It isn't a process memory measurement.
  get weight(){
    return 32768+this.positions.bytes+this.checkpoints.size*768+this.blocks.bytes;
  }
  release(){this.invalid=true}
  matches(stat:BigIntStats){return !this.invalid && stamp(this.stat)===stamp(stat)}
  private check(fd:number) {
    if(!this.matches(fstatSync(fd,{bigint:true})) || !this.matches(source(this.file)))unavailable();
  }
  private conflict():never {
    this.invalid=true;
    return unavailable();
  }
  private verifyBlock(fd:number,i:number) {
    if(this.verified.has(i))return;
    const p=i*blockSize;
    const expected=p+blockSize<=Number(this.stat.size) ? this.blocks.at(i) : this.partial?.copy().digest();
    if(!expected || !digest(bytesAt(fd,p,Math.min(blockSize,Number(this.stat.size)-p))).equals(expected))
      this.conflict();
    this.verified.add(i);
  }
  canExtend(stat:BigIntStats) {
    if(this.invalid || !sameFile(stat,this.stat) || stat.size<=this.stat.size)return false;
    return readStable(this.file,fd=>{
      const end=Number(this.stat.size);
      if(stamp(fstatSync(fd,{bigint:true}))!==stamp(stat))return false;
      if(!this.newline && bytesAt(fd,end,1)[0]!==10)return false;
      const span=Math.min(end,edgeSize);
      return digest(bytesAt(fd,0,span)).equals(this.first)
        && (span===end || digest(bytesAt(fd,end-span,span)).equals(this.last));
    });
  }
  // Keep a bounded set of recently accessed rows for the next submission.
  // An oversized row still has its block proofs when explicitly requested.
  private remember(i:number,bytes:Buffer) {
    this.recent.delete(i);
    if(bytes.length+2>recentBudget)return;
    this.recent.set(i,digest(bytes));
    let size=0;
    for(const row of this.recent.keys())size+=this.positions.size(row)+2;
    while(this.recent.size>recentLimit || size>recentBudget) {
      const oldest=this.recent.keys().next().value!;
      size-=this.positions.size(oldest)+2;
      this.recent.delete(oldest);
    }
  }
  // A checkpoint can refer to the last external message. Re-reading
  // its entire 256 KiB block on every turn would defeat small deltas.
  // Check both line boundaries as well as the exact raw bytes.
  private readMarked(fd:number,i:number,expected:Buffer) {
    const start=this.positions.start(i),size=this.positions.size(i);
    const left=start>0?1:0,right=start+size<Number(this.stat.size)?1:0;
    const data=bytesAt(fd,start-left,left+size+right);
    const bytes=data.subarray(left,left+size);
    if((left && data[0]!==10) || (right && data.at(-1)!==10)
        || !digest(bytes).equals(expected))this.conflict();
    return bytes;
  }
  verifyRecent() {
    if(!this.inherited || !this.recent.size)return;
    readStable(this.file,fd=>{
      this.check(fd);
      for(const [i,expected] of this.recent) {
        const start=this.positions.start(i);
        if(start>=this.inherited)continue;
        this.readMarked(fd,i,expected);
      }
      this.check(fd);
    });
  }
  private read(fd:number,i:number,visible=false) {
    const size=this.positions.size(i),start=this.positions.start(i);
    const marker=start<this.inherited ? this.recent.get(i) : undefined;
    if(start<this.inherited && !marker) {
      for(let b=Math.floor(start/blockSize);b*blockSize<start+size;b++)this.verifyBlock(fd,b);
    }
    const bytes=marker ? this.readMarked(fd,i,marker) : bytesAt(fd,start,size);
    const message=this.parse(bytes.toString('utf8'))??unavailable();
    if(visible)this.remember(i,bytes);
    return message;
  }
  at(i:number) {
    if(i<0 || i>=this.length)return undefined;
    try {
      return readStable(this.file,fd=>{
        this.check(fd);
        const result=this.read(fd,i,true);
        this.check(fd);
        return result;
      });
    } catch(error) {
      if(this.invalid)throw new Rejection('stale_cursor');
      throw error;
    }
  }
  revision(count:number) {
    if(count<0 || count>this.length || this.invalid)return unavailable();
    const cached=this.revisions.get(count);
    if(cached) {
      this.revisions.delete(count);
      this.revisions.set(count,cached);
      return cached;
    }
    const hash=count===this.length?this.hash.copy():this.checkpoints.get(count-count%stride)!.copy();
    if(count!==this.length && count%stride) {
      readStable(this.file,fd=>{
        this.check(fd);
        for(let i=count-count%stride;i<count;i++) {
          if(i)hash.update(',');
          hash.update(JSON.stringify(this.read(fd,i)));
        }
        this.check(fd);
      });
    }
    const result=hash.update(']]').digest('hex');
    // Keep the frozen native prefix of a live session hot. A cold request
    // inside a checkpoint may otherwise reparse up to 255 rows per poll.
    this.revisions.set(count,result);
    if(this.revisions.size>16)this.revisions.delete(this.revisions.keys().next().value!);
    return result;
  }
  private extend(prior:TranscriptIndex) {
    this.count=prior.length;
    this.inherited=Number(prior.stat.size);
    this.hash=prior.hash.copy();
    this.revisions=prior.revisions;
    prior.revision(prior.length);
    this.recent=new Map(prior.recent);
    this.checkpoints.clear();
    return Number(prior.stat.size);
  }
  static async open(file:string,key:string,parse:ParseLine,stat:BigIntStats,
      cancelled:()=>boolean,prior?:TranscriptIndex) {
    const index=new TranscriptIndex(file,stat,key,parse);
    const fd=openSync(file,'r');
    try {
      const start=prior?index.extend(prior):0;
      let nextYield=start+2*1024*1024;
      if(prior && stamp(fstatSync(fd,{bigint:true}))!==stamp(stat))return unavailable();
      const end=Number(stat.size),span=Math.min(edgeSize,end);
      index.first=prior && start>=edgeSize ? prior.first : digest(bytesAt(fd,0,span));
      index.last=end===span ? index.first : digest(bytesAt(fd,end-span,span));
      let partial=prior?.partial?.copy();
      let offset=start;
      const record=(bytes:Buffer)=>{
        const hash=(partial??createHash('sha256')).update(bytes);
        offset+=bytes.length;
        if(offset%blockSize)partial=hash;
        else {
          index.blocks.add(hash.digest());
          partial=undefined;
        }
      };
      for(const {line,offset,newline} of lines(fd,start,Number(stat.size),blockSize,record)) {
        if(offset>=nextYield) {
          await yieldIO();
          if(cancelled())return unavailable();
          nextYield=offset+2*1024*1024;
        }
        index.newline=newline;
        const message=parse(line.toString('utf8'));
        if(!message)continue;
        if(index.length)index.hash.update(',');
        index.hash.update(JSON.stringify(message));
        index.positions.add(offset,line.length);
        index.count++;
        if(index.length%stride===0)index.checkpoints.set(index.length,index.hash.copy());
      }
      if(partial)index.partial=partial;
      const current=source(file);
      if(cancelled() || !sameFile(stat,current) || stamp(fstatSync(fd,{bigint:true}))!==stamp(current) ||
         (stamp(current)!==stamp(stat) && current.size<=stat.size))return unavailable();
      // Growth during a cold scan will be picked up on the next read.
      if(prior) {
        if(prior.invalid)return unavailable();
        // Publish only after successful parsing and stat checks. The
        // shared tables are append-only. Older readers retain their count.
        prior.positions.append(index.positions);
        for(const [at,hash] of index.checkpoints)prior.checkpoints.set(at,hash);
        prior.blocks.append(index.blocks);
        index.blocks=prior.blocks;
        index.positions=prior.positions;
        index.checkpoints=prior.checkpoints;
      }
      return index;
    } finally {closeSync(fd)}
  }
}
