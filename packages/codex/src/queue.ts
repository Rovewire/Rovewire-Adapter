import {all,type ReadApi} from './catalog.js';
import {alias,Rejection} from '@rovewire-labs/common/session-exchange';
import type {Native} from './rpc.js';
import {budgets} from '@rovewire-labs/common/live-window';

export const messageModes=['steer','queue'];

export async function readQueue(reader:ReadApi,threadId:string) {
  const entries=await all(reader,'thread/queue/list',{threadId});
  if(entries.length>256||Buffer.byteLength(JSON.stringify(entries))>budgets.queue)throw new Rejection('backpressure');
  const items=entries.map(item=>{
    const text=item.input.filter((v:Native)=>v.type==='text').map((v:Native)=>v.text).join('');
    return {queue_id:item.id,placement:'next_turn',truncated:item.input.some((v:Native)=>v.type!=='text'),
      ...(text?{content:[{id:'text',type:'text',text}]}:{})};
  });
  return {status:'current',queue_revision:alias(threadId,entries),items,persistence:'durable',expired_queue:[]};
}

export async function nativeTurn(reader:ReadApi,threadId:string){
  const response=await reader.call('thread/turns/list',{threadId,sortDirection:'desc',limit:1,itemsView:'full'});
  const turn=response.data?.[0];
  if(turn?.status!=='inProgress'||!turn.id)return;
  return {source:'native',active_attempt_id:alias('native',threadId,turn.id),turn_id:turn.id};
}
