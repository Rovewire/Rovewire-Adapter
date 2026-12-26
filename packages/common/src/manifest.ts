import { createHash } from 'node:crypto';
import { registry, requests, responses } from './contract-data.js';
import type { Row } from './session-exchange.js';

export const hello = {capability:'host_session_v1_r3',method:'host_exchange',revision:3} as const;
const spec = responses.$defs.Manifest.properties.limits.properties;
export const limits = Object.fromEntries(Object.keys(spec).map(k=>[k,Number(spec[k].maximum)]));
type Shape = Record<string,any>;

// Only evaluate the closed vocabulary emitted by the Rust repository's schema compiler.
export function valid(schema:Shape, value:unknown, root:Shape, depth=0):boolean {
  if(depth>32||!schema)return false;
  if(schema.type==='null')return value===null;
  const test=(s:Shape,v:unknown=value)=>valid(s,v,root,depth+1);
  if(schema.$ref){
    const key=schema.$ref.slice(8);
    if(key==='I')return typeof value==='string' && value.length>0 && Buffer.byteLength(value)<=256 && !/[\x00-\x1f\x7f-\x9f]/u.test(value);
    if(key==='D')return typeof value==='string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value)<=9223372036854775807n;
    return test(root.$defs[key]);
  }
  if('const' in schema)return value===schema.const;
  if(schema.enum)return schema.enum.includes(value);
  if(schema.oneOf)return schema.oneOf.filter((s:Shape)=>test(s)).length===1;
  if(schema.anyOf)return schema.anyOf.some((s:Shape)=>test(s));
  switch(schema.type){
    case 'object':return !!value&&typeof value==='object'&&!Array.isArray(value)&&
      (schema.required??[]).every((key:string)=>Object.hasOwn(value,key))&&
      Object.entries(value).every(([key,v])=>(!schema.propertyNames||test(schema.propertyNames,key)) &&
        test(Object.hasOwn(schema.properties??{},key)?schema.properties[key]:schema.additionalProperties,v));
    case 'array':return Array.isArray(value)&&value.length>=(schema.minItems??0)&&value.length<=(schema.maxItems??Infinity)&&
      (!schema.uniqueItems||new Set(value).size===value.length)&&value.every(v=>test(schema.items,v));
    case 'boolean':return typeof value==='boolean';
    case 'string':return typeof value==='string'&&(!schema.pattern||new RegExp(schema.pattern).test(value));
    case 'integer':return typeof value==='number'&&Number.isSafeInteger(value)&&value>=(schema.minimum??-Infinity)&&value<=(schema.maximum??Infinity);
    case 'number':return typeof value==='number'&&Number.isFinite(value);
    default:return false;
  }
}
const forms = new Map<string,Shape>(requests.oneOf.map((r:Shape)=>[r.properties.op.const,r]));
export function validRequest(request:Row):boolean{
  const form=forms.get(String(request.op));
  return !!form&&valid(form,request,requests);
}
export function validReply(data:Row):boolean{return valid(responses.$defs.Data,data,responses);}
export type Installation = {
  host:string; version:string; adapter:string; enabled:string[]; content:string[];
  features?:Record<string,Row>; explicit?:boolean; release?:boolean; extensions?:Row[];
};
export const reads=['host.describe','catalog.list','catalog.search','session.bind','request.lookup',
  'sync.snapshot','sync.ack','sync.pull','history.page','state.read','live.baseline','live.pull'];
export const resources=['resource.begin','resource.write','resource.finish','resource.read'];
export function manifest(options:Installation){
  const operations:Record<string,Shape>=Object.create(null);
  for(const op of Object.keys(registry)){
    const rule=registry[op];
    const direction=op==='interaction.respond'?'respond':['live.pull','sync.pull','state.wait'].includes(op)?'subscribe':
      ['R','K'].includes(rule.kind)?'read':'write';
    const enabled=options.enabled.includes(op);
    // Do not change the wire vocabulary or epoch of legacy installations.
    if (rule.optional && !enabled) continue;
    operations[op]={version:1,enabled,directions:enabled?[direction]:[],modes:[],kinds:[],scopes:[],requires:[],
      preconditions:rule.match.filter((k:string)=>k!=='profile_epoch'),receipts:enabled?rule.receipts:[],placements:[],
      ...(['state.read','state.wait'].includes(op)?{kinds:['session.state','session.controls','session.model','session.queue',
        'session.interactions','session.permissions','session.pending_kinds']}:{}),
      ...(op==='resource.begin'?{kinds:options.content.filter(k=>k!=='text')}:{}),
      ...(enabled?options.features?.[op]:{reason:'unsupported_capability'})};
  }
  const base={host_ref:options.host,profile_id:options.host,adapter_version:options.adapter,native_version:options.version,
    operations,content:options.content,external_probe:'unknown',release_mode:options.release?'process_exit':'none',
    claim_mode:options.explicit?'explicit':'none',limits,extensions:options.extensions??[]};
  return {...base,profile_epoch:createHash('sha256').update(JSON.stringify(base)).digest('hex')};
}
export type Manifest=ReturnType<typeof manifest>;
export function narrow(m:Manifest, denied:string[]):Manifest{
  const result=structuredClone(m);
  for(const op of denied)if(result.operations[op])result.operations[op]!.enabled=false;
  result.profile_epoch=createHash('sha256').update(JSON.stringify(result.operations)).digest('hex');
  return result;
}
export function summary(pending:Row[]=[],claimable=false,unclaimed=false){
  return {count:pending.length,kinds:[...new Set(pending.map(p=>String(p.kind)))],
    blocking:pending.some(p=>p.is_blocking!==false),claimable,unclaimed};
}
export function lanes(...modes:string[]){
  return {modes:['start',...modes],placements:modes.map(mode=>({mode,
    placement:mode==='steer'?'next_step':mode==='queue'?'next_turn':'follow_up',
    persistence:'ephemeral',requires_turn:mode!=='queue',requires_queue_revision:mode==='queue'}))};
}
