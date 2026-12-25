import {alias} from '@rovewire-labs/common/session-exchange';
import {TurnWindow,Windows} from '@rovewire-labs/common/live-window';
import {Interactions} from './interactions.js';
import {Changes} from './changes.js';
import type {Writer} from './writer-pool.js';
import type {Native} from './rpc.js';
import {tool} from './projection.js';
import {toolArguments} from '@rovewire-labs/common/session-exchange';

export class Feed{
  readonly cards:Interactions;
  readonly changes=new Changes();
  private readonly wake=new Set<()=>void>();
  private readonly tools=new Map<string,string>();
  constructor(readonly writer:Writer,readonly windows:Windows,private readonly shared=false){
    this.cards=new Interactions(writer.rpc,n=>{writer.pending=n;writer.refresh();this.changed()});
  }
  private generation=0;
  get revision(){return this.generation}
  private changed(){this.generation++;for(const notify of this.wake)notify()}
  wait(timeout:number,signal?:AbortSignal){
    if(this.wake.size>=16||signal?.aborted)return Promise.resolve();
    return new Promise<void>(resolve=>{
      const end=()=>{clearTimeout(timer);signal?.removeEventListener('abort',end);this.wake.delete(end);resolve()};
      const timer=setTimeout(end,Math.min(timeout,25000));this.wake.add(end);
      signal?.addEventListener('abort',end,{once:true});
    });
  }
  close(){this.cards.close();this.windows.delete(this.writer.key);this.tools.clear();this.changed()}
  push(method:string,p:Native,id?:number|string){
    const w=this.writer;
    if(w.closed)return;
    if(p.threadId!==w.key){
      if(id!==undefined)w.rpc.reply(id,{code:-32602,message:'unbound thread'},true);
      return;
    }
    if(method==='serverRequest/resolved'){this.cards.resolved(p.requestId);return}
    // Native settings snapshots carry profile, sandbox, and approval policy together.
    if(method==='thread/settings/updated'&&id===undefined&&p.threadSettings&&typeof p.threadSettings==='object'){
      const s=p.threadSettings as Native;
      w.info={...w.info,
        ...(Object.hasOwn(s,'activePermissionProfile')?{activePermissionProfile:s.activePermissionProfile}:{}),
        ...(typeof s.model==='string'?{model:s.model}:{}),
        ...(typeof s.modelProvider==='string'?{modelProvider:s.modelProvider}:{}),
        ...(Object.hasOwn(s,'effort')?{reasoningEffort:s.effort}:{}),
        ...(s.sandboxPolicy?{sandbox:s.sandboxPolicy}:{}),
        ...(s.approvalPolicy?{approvalPolicy:s.approvalPolicy}:{}),
        ...(s.approvalsReviewer?{approvalsReviewer:s.approvalsReviewer}:{}),
      };
      this.changed();
      return;
    }
    if(id!==undefined){
      if(!w.active||p.turnId&&p.turnId!==w.turn)w.rpc.reply(id,{code:-32602,message:'stale turn'},true);
      else this.cards.open(method,p,id);
      return;
    }
    // A standalone server starts queued turns without a turn/start call.
    // Keep the writer alive for those turns. A shared desktop owns its own turns.
    if(method==='turn/started'&&!w.active&&!this.shared&&p.turn?.id){
      const attempt=alias('native',w.key,p.turn.id);
      this.windows.reserve(w.key,()=>new TurnWindow(attempt,p.turn.id));
      w.attempt=attempt;w.active=true;w.refresh();
    }
    const window=this.windows.current(w.key);
    if(method==='turn/started'&&window&&w.active){
      window.turn=w.turn=p.turn.id;this.changed();return;
    }
    if((p.turnId??p.turn?.id)!==w.turn||!window)return;
    if(method==='turn/completed'){
      w.active=false;w.turn='';this.close();w.refresh();return;
    }
    if(method==='thread/tokenUsage/updated'){
      const usage=p.tokenUsage;
      const last=usage.last;
      const tokens=Object.fromEntries([['input',last.inputTokens],['cache_read',last.cachedInputTokens],['output',last.outputTokens],
        ['reasoning',last.reasoningOutputTokens],['total',last.totalTokens]].filter(([,v])=>Number.isSafeInteger(v)&&v>=0)
        .map(([k,v])=>[k,String(v)]));
      window.event(w.turn,'usage.updated',{usage_id:w.turn,subject_id:w.turn,scope:'turn',aggregation:'last',
        revision:String(window.baseline().after),tokens,accounting:{input_cache:'included',output_reasoning:'included'},
        ...(Number.isSafeInteger(usage.modelContextWindow)?{model_context_window:String(usage.modelContextWindow)}:{})});
    }
    if(method==='turn/diff/updated')this.changes.capture(w.turn,undefined,p.diff);
    if(method==='item/fileChange/patchUpdated')this.changes.capture(w.turn,p.changes);
    if(method==='item/agentMessage/delta'||method==='item/plan/delta')window.text(p.itemId,'text',p.delta);
    if(method==='item/reasoning/summaryTextDelta'||method==='item/reasoning/textDelta')window.text(p.itemId,'reasoning',p.delta);
    if(method==='item/commandExecution/outputDelta'&&this.tools.has(p.itemId)){
      const output=toolArguments(p.delta,true);
      if(output.arguments_state==='available')window.tool(p.itemId,this.tools.get(p.itemId)!,'update','running',{output:p.delta});
    }
    if(method==='item/started'||method==='item/completed'){
      const v=p.item;
      const end=method==='item/completed';
      if(['agentMessage','plan'].includes(v.type))window.text(v.id,'text',v.text??'',false);
      else if(v.type==='reasoning')window.text(v.id,'reasoning',[...(v.summary??[]),...(v.content??[])].join('\n'),false);
      else if(v.type!=='userMessage'){
        if(v.type==='fileChange')this.changes.capture(w.turn,v.changes);
        const fields=tool(v,end);
        if(end)this.tools.delete(v.id);
        else if(this.tools.size<256)this.tools.set(v.id,fields.name);
        window.tool(v.id,fields.name,end?'end':'start',fields.status,fields);
      }
    }
    this.changed();
  }
}
