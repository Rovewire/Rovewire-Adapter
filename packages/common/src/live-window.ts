import { randomUUID } from 'node:crypto';
import { Rejection,type Row } from './session-exchange.js';
import { summary } from './manifest.js';

const enc=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
const detached=(s:string)=>Buffer.from(s).toString();
const KiB=1024;
export const budgets={block:64*KiB,tool:32*KiB,baseline:512*KiB,count:256,ring:1024*KiB,frames:1024,
  pending:512*KiB,queue:256*KiB,slots:8,total:18*1024*KiB};
export function tail(text:string,limit:number):string{
  if(limit<2)return '';
  let start=Math.max(0,text.length-limit);
  if(start&&/[\udc00-\udfff]/.test(text[start]!))start++;
  if(enc(text.slice(start))<=limit)return detached(text.slice(start));
  let end=text.length;
  while(start<end){
    const mid=Math.floor((start+end)/2);
    if(enc(text.slice(mid))<=limit)end=mid;
    else start=mid+1;
  }
  if(/[\udc00-\udfff]/.test(text[start]??''))start++;
  return detached(text.slice(start));
}
export const idle=()=>({active:false,epoch:null,after:'0',blocks:[],pending_interactions_summary:summary(),pending_ids:[],truncated:false,gaps:[]});
export class TurnWindow {
  readonly epoch:string=randomUUID();
  private sequence=0;
  private order=0;
  private readonly blocks=new Map<string,Row>();
  private readonly frames:{frame:Row;size:number}[]=[];
  private ringBytes=0;
  private blockBytes=0;
  private lost=false;
  private ended=false;
  private readonly listeners=new Set<()=>void>();
  constructor(public attempt:string,public turn:string){}
  get counts(){return {blocks:this.blocks.size,frames:this.frames.length,ring:this.ringBytes,baseline:this.ended?0:enc(this.baseline())}}
  baseline(pending=summary(),ids:string[]=[]):Row{
    if(this.ended)return idle();
    return {active:true,epoch:this.epoch,attempt_id:this.attempt,turn_id:this.turn,after:String(this.sequence),
      blocks:[...this.blocks.values()].map(b=>structuredClone(b)),pending_interactions_summary:pending,pending_ids:ids,
      truncated:this.lost,gaps:this.lost?[{code:'window_limit',path:'/blocks',disposition:'truncated',recoverable:false,required:false}]:[]};
  }
  text(id:string,kind:'text'|'reasoning',value:string,append=true,hidden=false){
    if(this.ended)return;
    const prev=this.blocks.get(id);
    const b:Row={block_id:id,kind,order:prev?.order??String(this.order++),revision:String(this.sequence+1),
      availability:hidden?'restricted':'available',truncated:false};
    if(!hidden){
      const part=tail(value,budgets.block);
      const full=(append?String(prev?.text??''):'')+part;
      b.text=tail(full,budgets.block-enc({...b,text:''})+2);
      b.truncated=part!==value||b.text!==full||(append&&prev?.truncated===true);
    }
    const delta=append&&prev&&!hidden&&!b.truncated;
    this.set(id,b,delta?'content.delta':prev?'content.completed':'content.started',
      delta?{block_id:id,kind,order:b.order,text:value}:b);
  }
  tool(id:string,name:string,phase:'start'|'update'|'end',status:string,fields:Row={}){
    if(this.ended)return;
    const old=this.blocks.get(id);
    const tool:Row={arguments_state:'not_recorded',...old?.tool as Row,call_id:id,name:tail(name||'restricted',256),phase,status};
    let truncated=phase!=='start'&&!old;
    for(const field of ['arguments','output']){
      const value=fields[field];
      if(field==='arguments' && fields.arguments_state==='restricted'){
        delete tool.arguments;
        tool.arguments_state='restricted';
        continue;
      }
      if(typeof value!=='string')continue;
      tool[field]=tail(value,budgets.tool);
      truncated ||= tool[field]!==value;
      if(field==='arguments')tool.arguments_state='available';
    }
    if(fields.duration_ms!==undefined)tool.duration_ms=String(fields.duration_ms);
    if(Number.isSafeInteger(fields.exit_code))tool.exit_code=fields.exit_code;
    this.set(id,{block_id:id,kind:'tool_execution',order:old?.order??String(this.order++),tool,
      revision:String(this.sequence+1),availability:'available',truncated},'tool.execution');
  }
  private set(id:string,b:Row,kind:string,payload:Row=b){
    if(!id||Buffer.byteLength(id)>256){this.lost=true;return}
    if(b.truncated)this.lost=true;
    const old=this.blocks.get(id);
    if(old)this.blockBytes-=enc(old)+1;
    this.blocks.set(id,b);
    this.blockBytes+=enc(b)+1;
    while(this.blocks.size>256||this.blockBytes>448*KiB){
      const victim=[...this.blocks.values()].find(v=>(v.tool as Row)?.phase==='end'&&v!==b)
        ??[...this.blocks.values()].find(v=>!v.tool&&v!==b)??this.blocks.values().next().value!;
      this.blocks.delete(String(victim.block_id));
      this.blockBytes-=enc(victim)+1;
      this.lost=true;
    }
    this.event(id,kind,payload);
  }
  event(id:string,kind:string,payload:Row){
    if(this.ended)return;
    if(enc(payload)>128*KiB){this.lost=true;return}
    const index=String(++this.sequence);
    const frame={epoch:this.epoch,attempt_id:this.attempt,turn_id:this.turn,index,through_index:index,revision:index,
      through_revision:index,kind,entity_id:id,payload,truncated:this.lost};
    const size=enc(frame)+1;
    while(this.frames.length>=1024||this.ringBytes+size+2>budgets.ring){
      this.ringBytes-=this.frames.shift()!.size;
      this.lost=true;
    }
    this.frames.push({frame,size});
    this.ringBytes+=size;
    for(const notify of this.listeners)notify();
  }
  pull(body:Row):Row{
    const after=Number(body.after);
    const gap=(reason:string)=>({rebaseline_required:true,reason});
    if(this.ended)return gap('turn_ended');
    if(body.epoch!==this.epoch)return gap('epoch_changed');
    const from=this.sequence-this.frames.length;
    if(!Number.isSafeInteger(after)||after<from||after>this.sequence)return gap('ring_overflow');
    const frames:Row[]=[];
    let bytes=128;
    for(let i=after-from;i<this.frames.length&&frames.length<Math.min(Number(body.limit??64),256);i++){
      const f=this.frames[i]!;
      if((bytes+=f.size)>Math.min(Number(body.max_bytes??262144),262144)){
        if(!frames.length)return gap('ring_overflow');
        break;
      }
      frames.push(structuredClone(f.frame));
    }
    return {epoch:this.epoch,frames,next:String(after+frames.length),has_more:after+frames.length<this.sequence};
  }
  async wait(body:Row,signal?:AbortSignal){
    if(!this.ended&&body.epoch===this.epoch&&Number(body.after)===this.sequence&&Number(body.wait_ms)>0&&!signal?.aborted){
      if(this.listeners.size>=16)throw new Error('backpressure');
      await new Promise<void>(resolve=>{
        const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);this.listeners.delete(done);resolve()};
        const timer=setTimeout(done,Math.min(Number(body.wait_ms),25000));
        this.listeners.add(done);signal?.addEventListener('abort',done,{once:true});
      });
    }
    return this.pull(body);
  }
  close(){
    this.ended=true;this.frames.length=0;this.blocks.clear();this.ringBytes=this.blockBytes=0;
    for(const notify of this.listeners)notify();
    this.listeners.clear();
  }
}
export class Windows<T extends TurnWindow=TurnWindow>{
  private readonly slots=new Map<string,T>();
  get size(){return this.slots.size}
  reserve(session:string,create:()=>T){
    const old=this.slots.get(session);
    if(old)return old;
    if(this.slots.size>=budgets.slots)throw new Rejection('backpressure');
    const window=create();this.slots.set(session,window);return window;
  }
  current(session:string){return this.slots.get(session)}
  delete(session:string){this.current(session)?.close();this.slots.delete(session)}
  clear(){for(const key of this.slots.keys())this.delete(key)}
}
