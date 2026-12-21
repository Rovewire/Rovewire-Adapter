import {all,type ReadApi} from './catalog.js';
import {alias,page,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {project} from './projection.js';
import type {Native} from './rpc.js';
export async function history(reader:ReadApi,threadId:string){
  const turns=await all(reader,'thread/turns/list',{threadId,sortDirection:'asc',itemsView:'full'});
  const items:Native[]=[];
  for(const turn of turns){
    const values=turn.itemsView==='full'&&Array.isArray(turn.items)?turn.items:
      await all(reader,'thread/items/list',{threadId,turnId:turn.id,sortDirection:'asc'});
    for(const value of values)items.push({turn:turn.id,item:value.item??value});
  }
  return items;
}
export const head=(items:Native[])=>alias(items);
export function importPage(x:LocalExchange,items:Native[]){
  const prev=x.route?.checkpoint as Native|null;
  if(prev){
    const reason=prev.length>items.length?'history_reverted':prev.hash!==head(items.slice(0,prev.length))?'external_append':
      prev.view!==x.route?.view_id?'cursor_expired':null;
    if(reason)return {resync_required:true,reason,head:head(items)};
  }
  const result=page({...x,route:{...x.route,checkpoint:prev?.cursor}},items,v=>project(v.item,v.turn));
  return {...result,checkpoint:{view:x.route?.view_id,length:items.length,hash:head(items),cursor:result.checkpoint}};
}
