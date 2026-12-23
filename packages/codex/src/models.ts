import {alias,Rejection,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {all,slice,type ReadApi} from './catalog.js';
import type {Native} from './rpc.js';
export function model(t:Native){
  const current={provider_id:t.modelProvider??null,model_id:t.model??null,thinking_level:null,
    reasoning_effort:t.reasoningEffort??null,source:t.model?'effective':'unknown'};
  return {...current,revision:alias(current)};
}
export async function models(reader:ReadApi,x:LocalExchange,provider:string){
  const list=await reader.call('modelProvider/list',{});
  const providers=list.data.map((p:Native)=>({provider_id:p.id,label:p.name??p.id,configured:true,is_default:p.id===list.defaultProviderId}));
  const provider_id=String(x.body.provider_id??provider);
  if(!providers.some((p:Native)=>p.provider_id===provider_id))throw new Rejection('provider_unavailable');
  const items=(await all(reader,'model/list',{modelProvider:provider_id})).map(v=>({
    provider_id,model_id:v.model??v.id,label:v.displayName??v.id,available:!v.hidden,
    efforts:(v.supportedReasoningEfforts??[]).map((e:Native)=>e.reasoningEffort),
    ...(v.defaultReasoningEffort?{default_effort:v.defaultReasoningEffort}:{})}));
  if(x.op==='model.list')return {...slice(x,items,'models'),providers,failures:[]};
  if(provider!==provider_id)throw new Rejection('provider_locked',{current_provider_id:provider,provider_id});
  const selected=items.find(v=>v.model_id===x.body.model_id&&v.available);
  if(!selected)throw new Rejection('model_unavailable');
  if(x.op==='reasoning.select'&&!selected.efforts.includes(x.body.reasoning_effort))throw new Rejection('unsupported_semantics');
  return {model:selected.model_id,...(x.body.reasoning_effort?{effort:x.body.reasoning_effort}:{})};
}
