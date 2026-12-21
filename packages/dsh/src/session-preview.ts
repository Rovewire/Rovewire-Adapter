import {isRecord} from '@rovewire-labs/common/json';
type Block={kind:string;text:string;order:number};
function invalid():never{throw new Error('Live baseline required')}
function seq(v:unknown){
  if(typeof v!=='string'||!/^(0|[1-9]\d*)$/.test(v))return invalid();
  return BigInt(v);
}
export class SessionPreview{
  private epoch='';
  private attempt='';
  private revision=0n;
  private blocks=new Map<string,Block>();
  private committed=new Set<string>();
  get position(){return {epoch:this.epoch,after:String(this.revision)}}
  get hasBaseline(){return !!this.epoch}
  pause(){this.epoch='';this.blocks.clear();this.revision=0n}
  commit(...ids:string[]){
    for(const id of ids)if(id){
      this.committed.add(id);this.blocks.delete(id);
      if(this.committed.size>1024)this.committed.delete(this.committed.values().next().value!);
    }
  }
  private update(map:Map<string,Block>,value:unknown,delta=false){
    if(!isRecord(value)||typeof value.block_id!=='string'||typeof value.kind!=='string')return invalid();
    if(this.committed.has(value.block_id))return;
    const old=map.get(value.block_id);
    if(delta&&(!old||old.kind!==value.kind))return invalid();
    const text=(delta?old!.text:'')+(typeof value.text==='string'?value.text:'');
    if(Buffer.byteLength(text)>65536)return invalid();
    map.set(value.block_id,{kind:value.kind,text,order:Number(seq(value.order))});
    if(map.size>256||Buffer.byteLength(JSON.stringify([...map]))>524288)return invalid();
  }
  baseline(input:Record<string,unknown>){
    if(input.active===false)return this.pause();
    if(typeof input.epoch!=='string'||!input.epoch||typeof input.attempt_id!=='string'||!Array.isArray(input.blocks))return invalid();
    const revision=seq(input.after);
    if(this.epoch===input.epoch&&revision<=this.revision)return;
    const next=new Map<string,Block>();
    for(const item of input.blocks)this.update(next,item);
    this.epoch=input.epoch;this.revision=revision;this.attempt=input.attempt_id;this.blocks=next;
  }
  apply(input:Record<string,unknown>){
    if(input.epoch!==this.epoch||!Array.isArray(input.frames)||!this.hasBaseline)return invalid();
    const next=new Map(this.blocks);
    let cursor=this.revision;
    const changes=[];
    for(const f of input.frames){
      if(!isRecord(f)||f.epoch!==this.epoch||f.attempt_id!==this.attempt)return invalid();
      const through=seq(f.through_index);
      if(through<=cursor)continue;
      if(seq(f.index)!==cursor+1n||through<seq(f.index))return invalid();
      if(typeof f.kind==='string'&&(f.kind.startsWith('content.')||f.kind.startsWith('tool.')))
        this.update(next,f.payload,f.kind==='content.delta');
      cursor=through;
      changes.push({chars:[...next.values()].reduce((n,b)=>n+Array.from(b.text).length,0)});
    }
    if(seq(input.next)>cursor)return invalid();
    this.blocks=next;this.revision=cursor;
    return changes;
  }
  drafts(){
    return [...this.blocks.values()].sort((a,b)=>a.order-b.order).filter(b=>b.text)
      .map(b=>({attemptId:this.attempt,kind:b.kind==='reasoning'?'reasoning':'agent',text:b.text}));
  }
}
