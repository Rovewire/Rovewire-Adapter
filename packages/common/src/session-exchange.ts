import { registry } from './contract-data.js';
import { validRequest, summary, type Manifest } from './manifest.js';
import { createHash } from 'node:crypto';

export { hostRpcBudgetMs } from './gateway-deadlines.js';

export type Row = Record<string, unknown>;
export function row(v: unknown): v is Row {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function alias(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface LocalExchange {
  method: 'host_exchange';
  revision: 3;
  route?: Row;
  resources?: Row;
  request_id: string;
  op: string;
  target: { session_id: string; workspace_id: string; binding_id: string };
  if_match?: Row;
  body: Row;
}

export function exchange(value: unknown): LocalExchange {
  if (!row(value)) throw new Error('Malformed local exchange');
  const {route, resources, ...request} = value;
  if (!validRequest(request) || (route!==undefined&&!row(route)) || (resources!==undefined&&!row(resources)))
    throw new Error('Malformed local exchange');
  const x=structuredClone(value) as unknown as LocalExchange;
  if(row(route)){
    if(typeof route.session==='string') x.target.session_id=route.session;
    if(typeof route.workspace_id==='string') x.target.workspace_id=route.workspace_id;
  }
  return x;
}

export class Rejection extends Error {
  constructor(code:string, readonly extra:Row={}) {super(code)}
}

export function receipt(x:LocalExchange,state='completed',extra:Row={}){
  return {receipt_id:x.request_id,state,effect:state==='completed'?'applied':'admitted',...extra};
}
export function entry(native_handle:string,workspace_id:string,title:string,read_only=false,occupancy='external_unknown'){
  return {native_handle,workspace_id,title,read_only,occupancy,state:occupancy==='managed_active'?'busy':
    ['managed_cooling','detached_idle'].includes(occupancy)?'idle':'unknown',pending_interactions_summary:summary()};
}
export function status(capabilities:Manifest,head:string,occupancy:string,write:boolean,fields:Row={},controls:Row={}){
  const active=occupancy==='managed_active';
  const info={head,occupancy,capabilities,profile_epoch:capabilities.profile_epoch,
    state:active?'busy':['managed_cooling','detached_idle'].includes(occupancy)?'idle':'unknown',
    pending_interactions_summary:summary(),truncated:false,...fields,
    controls:{source:active?'panel':'unknown',can_submit:write&&!active&&occupancy!=='external_locked',
      can_cancel:false,can_steer:false,can_respond:false,can_release:false,...controls}};
  return {...info,revision:alias(info)};
}
// Route mode is an upper bound. Each host must also verify its own peer,
// native ownership and attempt before dispatching a mutation.
export function isWrite(op: string): boolean {
  return !['R', 'K'].includes(registry[op].kind);
}

export async function respond(x:LocalExchange,run:()=>object|Promise<object>){
  const header={revision:3,op:x.op,request_id:x.request_id};
  try {
    if (registry[x.op].target === 'B' && isWrite(x.op) && x.route?.mode !== 'continue') {
      throw new Rejection('grant_denied');
    }
    const result=await run();
    // A state.wait reply must carry a reason. Derive it from the observed
    // state after revision calculation so waits do not change the revision.
    if(x.op==='state.wait'&&row(result)&&!('reason' in result)){
      const pending=result.pending_interactions_summary;
      const reason=row(pending)&&pending.blocking?'input_required':
        result.revision!==x.body.after?'changed':result.state==='idle'?'idle':'timeout';
      return {...header,result:{...result,reason}};
    }
    return {...header,result};
  }
  catch(err){
    if(!(err instanceof Rejection))throw err;
    if(err.message==='stale_cursor'&&x.route?.import)return {...header,result:{resync_required:true,reason:'history_reverted',head:'unknown'}};
    const unknown=['outcome_unknown','release_pending'].includes(err.message);
    return {...header,error:{code:err.message,message:err.message,stage:unknown?'recovery':'validation',
      effect:unknown?'unknown':'none',retryable:err.message==='backpressure',...err.extra}};
  }
}

// Private connector checkpoint. The remote cursor belongs to the Core view.
// Fix a cut for each scan and check both boundaries on resume.
export function page<T>(x: LocalExchange, entries: readonly T[], project: (item: T) => Row[]): Row {
  const { after, limit } = x.route?.import?{after:x.route.checkpoint??'0',limit:256}:x.body;
  if (typeof after !== 'string' || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 256) {
    throw new Rejection('invalid_request');
  }
  const [start, sub, end, anchor, head] = after.split('.');
  let i = Number(start);
  let offset = Number(sub ?? '0');
  let cut = Number(end ?? entries.length);
  const digest = (at: number) => at ? alias(x.target.binding_id, entries[at - 1]) : 'empty';
  if (![i, offset, cut].every(n => Number.isSafeInteger(n) && n >= 0) || i > cut || cut > entries.length ||
      (after !== '0' && (digest(i) !== anchor || digest(cut) !== head))) throw new Rejection('stale_cursor');
  if (i === cut) cut = entries.length;
  const records: Row[] = [];
  let bytes = 0;
  const stop = Math.min(cut, i + 1024);
  outer: for (; i < stop; i++) {
    const rows = project(entries[i]!).map(durable);
    for (; offset < rows.length; offset++) {
      const entry = rows[offset]!;
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > 1024 * 1024 || records.length === limit) {
        if (!records.length) throw new Rejection('payload_too_large');
        break outer;
      }
      records.push(entry);
    }
    offset = 0;
  }
  return { records, checkpoint: [i, offset, cut, digest(i), digest(cut)].join('.'), has_more: i < cut };
}

export function usage(id: string, value: Row, fields: Record<string, string>, cache: string): Row {
  const tokens: Row = {};
  for (const [key, target] of Object.entries(fields)) {
    const n = value[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) tokens[target] = String(n);
  }
  return { usage_id: alias(id, 'usage'), scope: 'model_call', subject_id: id, aggregation: 'last',
    source: 'host', tokens, accounting: { input_cache: cache, output_reasoning: 'unknown', output_image: 'unknown' } };
}

export function record(key: string, kind: string, entity_id: string, payload: Row, time?: unknown): Row {
  return { key, kind, entity_id, payload,
    ...(typeof time === 'number' && Number.isSafeInteger(time) && time >= 0 ? { occurred_at: String(time) } : {}) };
}

export function gap(key: string, path: string, disposition = 'restricted'): Row {
  return record(key, 'gap.recorded', key, { code: 'adaptation_incomplete', path, disposition,
    required: false, reason: 'Content unavailable for this profile', recoverable: false });
}

export function state(x: LocalExchange, busy: boolean | undefined, watermark: string): Row {
  if (Object.keys(x.body).some(k => k !== 'keys') ||
      (Array.isArray(x.body.keys) && x.body.keys.some(k => k !== 'session.state'))) {
    throw new Rejection('unsupported_capability');
  }
  return { projections: [{ key: 'session.state', revision: watermark,
    value: busy === undefined ? 'unknown' : busy ? 'busy' : 'idle', freshness: busy === undefined ? 'unknown' : 'authoritative' }],
    pending: [], truncated: true };
}

// Only explicit presentation fields cross the connector. Never serialize
// provider metadata, signatures, arbitrary extension details or binary blobs.
function bounded(value: unknown, allowed: boolean) {
  if (value == null) return 'not_recorded';
  if (!allowed) return 'restricted';
  if(!fits(value,32768))return 'restricted';
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 32768 ||
      /(?:authorization|api[_-]?key|access[_-]?token|password|secret)[^a-z0-9]{0,5}[:=]|bearer\s+\S+|sk-[a-z0-9_-]{16,}/i.test(encoded)) return 'restricted';
  return 'available';
}

export function toolArguments(value: unknown, allowed: boolean) {
  const arguments_state = bounded(value, allowed);
  return { arguments_state, ...(arguments_state === 'available' ? { arguments: value } : {}) };
}

export function toolOutput(parts: unknown, details: unknown, failure: unknown, allowed: boolean) {
  const content = (Array.isArray(parts) ? parts : []).flatMap(p =>
    row(p) && p.type === 'text' && typeof p.text === 'string' ? [{ type: 'text', text: p.text }] : []);
  const data = row(details) ? Object.fromEntries(Object.entries(details)
    .filter(([k]) => ['diff', 'patch', 'firstChangedLine', 'truncation', 'imageUnsupportedByModel', 'matchLimitReached', 'linesTruncated',
      'resultLimitReached', 'entryLimitReached'].includes(k))) : {};
  const error = row(failure) ? Object.fromEntries(Object.entries(failure)
    .filter(([k,v]) => ['name','code','reason'].includes(k) && ['string','number'].includes(typeof v))) : {};
  const result = { content, ...(Object.keys(data).length ? { details: data } : {}),
    ...(Object.keys(error).length ? { error } : {}) };
  const availability = !content.length && !result.details && !result.error
    ? (Array.isArray(parts) && parts.length || details != null ? 'restricted' : 'not_recorded')
    : bounded(result, allowed);
  return { availability, ...(availability === 'available' ? result : { content: [] }) };
}

export function fits(value:unknown,bytes:number):boolean{
  function visit(v:unknown,depth:number):boolean{
    if(depth>32||--bytes<0)return false;
    if(typeof v==='string')return (bytes-=Buffer.byteLength(v))>=0;
    if(v&&typeof v==='object')for(const k in v){
      if(!Object.hasOwn(v,k)||!visit(k,depth+1)||!visit((v as Row)[k],depth+1))return false;
    }
    return true;
  }
  return visit(value,0);
}
function durable(r:Row):Row{
  const p=r.payload as Row;
  const revision=String(p.revision??'1');
  if(r.kind==='gap.recorded' && p.path==='/provider')
    return {...r,payload:{code:p.code,path:p.path,disposition:'not_recorded',required:false,recoverable:true}};
  if(r.kind==='message.committed'&&Array.isArray(p.content)){
    const blocks=p.content.filter(row).map((v,i)=>{
      const kind=['text','reasoning','tool_call'].includes(String(v.type))?v.type:'text';
      const block={block_id:v.id,kind,order:String(i),revision,truncated:false};
      if(kind==='tool_call')return {...block,availability:'restricted',tool:{
        name:v.name??'tool',phase:'start',call_id:v.call_id,status:'proposed',arguments_state:'restricted'}};
      return {...block,...(typeof v.text==='string'?{text:v.text,availability:'available'}:{availability:'restricted'})};
    });
    return {...r,payload:{message_id:p.message_id,role:p.role,blocks}};
  }
  if(r.kind==='usage.reported'){
    const {usage_id,subject_id,scope,aggregation}=p;
    const {cache_write_1h,...tokens}=p.tokens as Row;
    return {...r,kind:'usage.updated',payload:{usage_id,subject_id,scope,aggregation,revision,tokens,
      accounting:{input_cache:(p.accounting as Row).input_cache,output_reasoning:'unknown'}}};
  }
  if(['tool.changed','tool.result'].includes(String(r.kind))&&p.call_id){
    const end=r.kind==='tool.result';
    const output=Array.isArray(p.content)?p.content.filter(row).map(v=>v.text).join(''):'';
    return {...r,payload:{block_id:r.entity_id,order:'0',revision,truncated:false,kind:end?'tool_result':'tool_call',
      availability:p.availability==='restricted'?'restricted':'available',tool:{call_id:p.call_id,name:p.name??'tool',
        phase:end?'end':'start',status:p.status??'unknown',arguments_state:p.arguments_state==='available'?'available':'restricted',
        ...(p.arguments_state==='available'?{arguments:JSON.stringify(p.arguments)}:{}),...(output?{output}:{})}}};
  }
  if(r.kind==='projection.changed'&&p.key==='native_turn'&&row(p.value))
    return {...r,kind:'turn.changed',payload:{turn_id:r.entity_id,status:p.value.phase==='started'?'running':'completed'}};
  if(!['turn.changed','message.committed','usage.updated','changes.updated','tool.execution','interaction.closed'].includes(String(r.kind)))
    return {...r,kind:'gap.recorded',payload:{path:p.path??'/'+String(p.key??r.kind),code:'adaptation_incomplete',
      disposition:'restricted',required:false,recoverable:false}};
  return r;
}

// Only bounded categories cross the host boundary. Native errors may contain credentials.
export function providerFailure(error: unknown) {
  const text = typeof error === 'string' ? error : '';
  if (/\b401\b|unauthorized|invalid (?:api[ _-]?key|credential)|no api key/i.test(text)) return 'authentication_required';
  if (/\b403\b|forbidden/i.test(text)) return 'provider_denied';
  if (/\b429\b|rate.limit|too many requests/i.test(text)) return 'rate_limited';
  if (/\b(408|504)\b|timed?\s*out|deadline/i.test(text)) return 'provider_timeout';
  if (/\bmodel[_ -](?:not[_ -]found|unavailable|not[_ -]supported)|(?:unknown|unsupported|invalid) model|model .* (?:does not exist|not available)/i.test(text)) return 'model_unavailable';
  if (/\bcontext_length_exceeded|context (?:window|length).*exceed|prompt is too long/i.test(text)) return 'context_length_exceeded';
  return 'provider_unavailable';
}
