import type {Journal} from './journal.js';
import {recentWindow} from '@rovewire-labs/common/session-exchange';
import {createHash} from 'node:crypto';
import {pages,type ReadApi} from './catalog.js';
import {alias,historyPage,providerFailure,record,Rejection,streamHistoryPage,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {project} from './projection.js';
import type {Native} from './rpc.js';

function terminal(turn:Native){
  if(turn.status==='failed'){
    const message=turn.error?.message;
    const code=providerFailure(message);
    const known=code!=='provider_unavailable'||/provider|model|upstream|\b50[023]\b/i.test(message??'');
    return {turn:turn.id,failure:known?code:'execution_failed'};
  }
  if(turn.status==='interrupted'||turn.status==='completed')return {turn:turn.id,terminal:turn.status};
}

async function* batches(reader:ReadApi,threadId:string,signal?:AbortSignal){
  const query={threadId,sortDirection:'asc',itemsView:'full'};
  for await(const turns of pages(reader,'thread/turns/list',query,signal)){
    let items:Native[]=[];
    for(const turn of turns){
      const wrap=(value:Native)=>({turn:turn.id,item:value.item??value});
      if(turn.itemsView==='full'&&Array.isArray(turn.items)){
        for(const item of turn.items)items.push(wrap(item));
      }else{
        if(items.length)yield items;
        items=[];
        const params={threadId,turnId:turn.id,sortDirection:'asc'};
        for await(const page of pages(reader,'thread/items/list',params,signal))yield page.map(wrap);
      }
      const end=terminal(turn);
      if(end)items.push(end);
    }
    if(items.length)yield items;
  }
}

// Match alias(items) byte for byte, including empty threads. Session
// binding and revision checks never need to retain earlier native pages.
export async function observeHead(reader:ReadApi,threadId:string,signal?:AbortSignal){
  const hash=createHash('sha256').update('[[');
  let length=0;
  for await(const items of batches(reader,threadId,signal)){
    for(const item of items){
      if(length)hash.update(',');
      length++;
      hash.update(JSON.stringify(item));
    }
  }
  return {length,head:hash.update(']]').digest('hex')};
}

export async function history(reader:ReadApi,threadId:string,signal?:AbortSignal){
  const items:Native[]=[];
  let bytes=0;
  for await(const batch of batches(reader,threadId,signal)){
    if((bytes+=Buffer.byteLength(JSON.stringify(batch)))>24*1024*1024)throw new Rejection('backpressure');
    for(const item of batch)items.push(item);
  }
  return items;
}
export const head=(items:Native[])=>alias(items);
function records(v:Native){
  if(v.terminal){
    const key=alias(v.turn,'end');
    return [record(key,'turn.changed',key,{turn_id:key,status:v.terminal})];
  }
  if(!v.failure)return project(v.item,v.turn);
  const key=alias(v.turn,'failed');
  const failure=record(key,'turn.changed',key,{turn_id:key,status:'failed'});
  if(v.failure==='execution_failed')return [failure];
  return [record(alias(key,'provider'),'gap.recorded',key,{code:v.failure,path:'/provider',
    disposition:'not_recorded',required:false,recoverable:true}),failure];
}
const count=(v:Native)=>v.failure&&v.failure!=='execution_failed'?2:1;
export async function readWindow(x:LocalExchange,reader:ReadApi,threadId:string,signal?:AbortSignal){
  try{
    // Even an unsupported item produces a gap. Every wrapped item has at
    // least one visible row, so only the end of a long batch can be the tail.
    return await streamHistoryPage(x,batches(reader,threadId,signal),records,count,signal,1);
  }catch(error){
    if(signal?.aborted&&error===signal.reason)throw new Rejection('timeout');
    throw error;
  }
}

// Turn cursors belong to the native reader. Request summaries first so a
// single long-running turn cannot force every item through one RPC.
function descending(reader:ReadApi,threadId:string,signal?:AbortSignal) {
  const checked=async(method:string,params:Native)=>{
    if(signal?.aborted)throw new Rejection('timeout');
    const result=await reader.call(method,{threadId,sortDirection:'desc',...params});
    if(signal?.aborted)throw new Rejection('timeout');
    if(!Array.isArray(result.data)||(result.nextCursor!=null &&
        (typeof result.nextCursor!=='string'||!result.nextCursor||result.nextCursor===params.cursor)))
      throw new Rejection('catalog_inconsistent');
    return result;
  };
  let cached:{cursor:string|null;page:Native}|undefined;
  return async(token?:string)=>{
    const [cursor,index,itemCursor,expect]=token?JSON.parse(token):[null,0,null,null];
    const page=cached?.cursor===cursor && cached?cached.page:
      await checked('thread/turns/list',{cursor:cursor??undefined,limit:8,itemsView:'summary'});
    cached={cursor,page};
    const turns=page.data as Native[];
    const items:Native[]=[];
    const nextPage=()=>page.nextCursor ? JSON.stringify([page.nextCursor,0]):undefined;
    if(!turns.length)return {items,next:nextPage()};
    const turn=turns[index];
    if(!turn || typeof turn.id!=='string' || (expect&&expect!==alias(turn.id)))throw new Rejection('stale_cursor');
    const wrap=(v:Native)=>({turn:turn.id,item:v.item??v});
    const end=terminal(turn);
    let next:string|undefined;
    if(turn.itemsView==='full' && Array.isArray(turn.items)){
      for(const item of turn.items)items.push(wrap(item));
    }else{
      const result=await checked('thread/items/list',{turnId:turn.id,cursor:itemCursor??undefined,limit:32});
      for(const item of result.data.toReversed())items.push(wrap(item));
      if(result.nextCursor)next=JSON.stringify([cursor,index,result.nextCursor,alias(turn.id)]);
    }
    if(!itemCursor && end)items.push(end);
    next??=index+1<turns.length ? JSON.stringify([cursor,index+1,null,alias(turns[index+1]!.id)]) : nextPage();
    // An index into the newest turn batch moves on append. Persist only
    // native page cursors with a stable older boundary.
    return {items,next,transient:cursor===null && next!==nextPage()};
  };
}

// Binding, state reads and optimistic preconditions use the same bounded
// revision. Only legacy forward import needs the old full-prefix digest.
export async function recentHead(reader:ReadApi,id:string,signal?:AbortSignal){
  const {items}=await descending(reader,id,signal)();
  return {length:items.length,head:head(items)};
}

export async function recentCodex(x:LocalExchange,reader:ReadApi,id:string,journal:Journal,
    check:()=>void,signal?:AbortSignal) {
  const backwards=descending(reader,id,signal);
  const key=['recent-codex',id,x.target.workspace_id,x.target.binding_id,String(x.route?.view_id)];
  return recentWindow(x,{
    scope:alias(...key),load:()=>journal.get(...key),save:value=>journal.put(value,...key),check,
    async read(cursor){
      const {items,next,transient}=await backwards(cursor);
      return {records:items.flatMap(records),...(next?{next}:{}),...(transient?{transient}:{})};
    },
  });
}

export async function importPage(x:LocalExchange,items:Native[],signal?:AbortSignal){
  const direct=x.route?.import===true && x.route.native_window===4;
  const prev=direct ? null : x.route?.checkpoint as Native|null;
  if(prev){
    const reason=prev.length>items.length?'history_reverted':prev.hash!==head(items.slice(0,prev.length))?'external_append':
      prev.view!==x.route?.view_id?'cursor_expired':null;
    if(reason)return {resync_required:true,reason,head:head(items)};
  }
  const result=await historyPage(direct ? x : {...x,route:{...x.route,checkpoint:prev?.cursor}},items,records,count,signal ? {signal} : {});
  if(direct)return result;
  return {...result,checkpoint:{view:x.route?.view_id,length:items.length,hash:head(items),cursor:result.checkpoint}};
}
