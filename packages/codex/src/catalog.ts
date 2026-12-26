import {workspaceIdentity} from '@rovewire-labs/common/workspace';
import {alias,Rejection,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import type {Native} from './rpc.js';
export interface ReadApi{call(method:string,p:Native):Promise<Native>}
export async function all(reader:ReadApi,method:string,params:Native){
  const seen=new Set<string>();
  const data:Native[]=[];
  let cursor:string|undefined;
  let size=0;
  do{
    const result=await reader.call(method,{...params,cursor,limit:100});
    if(!Array.isArray(result.data)||seen.has(result.nextCursor)||seen.size>=256)throw new Rejection('catalog_inconsistent');
    if((size+=Buffer.byteLength(JSON.stringify(result.data)))>24*1024*1024)throw new Rejection('backpressure');
    data.push(...result.data);cursor=result.nextCursor;
    if(cursor)seen.add(cursor);
  }while(cursor);
  return data;
}
export function samePath(candidate:string,root:string){
  const key=workspaceIdentity(candidate,[root]);
  return key!==undefined&&key===workspaceIdentity(root,[root]);
}
export function slice(x:LocalExchange,data:Native[],key:string){
  const start=Number(x.body.page??0),limit=Math.min(64,Number(x.body.limit??50));
  if(!Number.isSafeInteger(start)||start<0||start>data.length)throw new Rejection('stale_cursor');
  const has_more=start+limit<data.length;
  return {[key]:data.slice(start,start+limit),has_more,...(has_more?{next:String(start+limit)}:{})};
}
export function handle(host:string,workspace:string,id:string){return alias(host,workspace,id)}
