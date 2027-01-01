export {recentWindow,type RecentPage,type RecentSource} from './recent-history.js';
import { registry } from './contract-data.js';
import { validRequest, summary, type Manifest } from './manifest.js';
import { createHash } from 'node:crypto';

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

/** Page the native order. Extensions can be added or withdrawn during a
 * lookup, so never join slices from different directories or bindings. */
export function commandPage<T>(x: LocalExchange, commands: readonly T[]) {
  const {page, limit = 64, query} = x.body;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 256)
    throw new Rejection('invalid_request');
  const revision = alias(x.target.binding_id, x.target.session_id, x.target.workspace_id, query, commands);
  const cursor = (index: number) => index + '.' + revision;
  const offset = page === undefined ? 0 : Number(String(page).split('.')[0]);
  if (page !== undefined && (!Number.isSafeInteger(offset) || offset <= 0 ||
      offset >= commands.length || page !== cursor(offset))) throw new Rejection('stale_cursor');
  const end = Math.min(offset + limit, commands.length);
  return {items:commands.slice(offset, end), has_more:end < commands.length,
    ...(end < commands.length && {next:cursor(end)})};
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

// Connector-private, never a peer cursor. An index addresses projected
// records, not native entries: entries may be hidden or expand to many rows.
interface Boundary { head: number; source: string }
type ReadRows = (start: number, end: number, reverse: boolean) => Iterable<Row>;

function requireWindow(route: Row | undefined, op: string): asserts route is Row {
  if (route?.import !== true || route.native_window !== 4 || typeof route.view_id !== 'string' ||
      !['history.page', 'sync.pull', 'sync.snapshot'].includes(op)) throw new Rejection('invalid_request');
}

function windowSource(route: Row, edge: Boundary) {
  return alias(route.view_id, route.session, edge.source);
}

function verifyBoundary(route: Row, edge: Boundary) {
  const prior = route.checkpoint;
  if (!row(prior) || prior.source !== windowSource(route, edge) || prior.head !== String(edge.head))
    throw new Rejection('stale_cursor');
}

export function nativeWindow(route: Row, op: string, body: Row, extent: number,
    boundary: (at: number) => Boundary, read: ReadRows) {
  const prior = route.checkpoint;
  requireWindow(route, op);
  const current = boundary(extent);
  if (prior != null) {
    if (!row(prior) || prior.window_revision !== 4) throw new Rejection('stale_cursor');
    const at = Number(prior.extent);
    if (!Number.isSafeInteger(at) || at < 0 || at > extent) throw new Rejection('stale_cursor');
    verifyBoundary(route, at === extent ? current : boundary(at));
  }
  const {reverse, limit, until, after, start, end} = windowRange(route, op, body, current.head);
  const records: Row[] = [];
  // The workbench retries an oversized message alone with a larger budget.
  const budget = limit === 1 && typeof body.max_bytes === 'number'
    ? Math.min(7 * 1024 * 1024, Math.max(1024 * 1024, body.max_bytes)) : 1024 * 1024;
  let bytes = 0;
  for (const record of read(start, end, reverse)) {
    bytes += Buffer.byteLength(JSON.stringify(record)) + 1;
    if (bytes > budget) {
      if (!records.length) throw new Rejection('payload_too_large');
      break;
    }
    records.push(record);
  }
  if (records.length > end - start || (records.length < end - start && bytes <= budget))
    throw new Rejection('adaptation_incomplete');
  if (reverse) records.reverse();
  const first = reverse ? end - records.length + 1 : start + 1;
  return { records, checkpoint: { window_revision: 4, first: String(first), head: String(current.head),
    extent: String(extent), source: windowSource(route, current) }, has_more: records.length < until - after };
}

export function windowRange(route: Row, op: string, body: Row, head: number) {
  const reverse = op === 'history.page';
  const limit = body.limit ?? (reverse ? 50 : 64);
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 256)
    throw new Rejection('invalid_request');
  let cut = Number(body.through ?? head);
  let after = Number(body.after ?? 0);
  if (body.page != null) {
    const parts = String(body.page).split('.');
    if (parts.length !== 3 || parts[0] !== route.view_id || !parts[1] || !parts[2])
      throw new Rejection('invalid_request');
    cut = Number(parts[1]);
    after = Number(parts[2]);
  }
  // A malformed request must not invalidate the underlying host view.
  const until = body.before == null ? cut : Number(body.before) - 1;
  if (![cut, after, until].every(Number.isSafeInteger) || after < 0 || after > until ||
      until > cut || cut > head) throw new Rejection('invalid_request');
  const start = reverse ? Math.max(after, until - limit) : after;
  const end = reverse ? until : Math.min(until, after + limit);
  return {reverse, limit, until, after, start, end};
}

type Span<T> = {offset:number; size:number; item:T};
function* projectSpans<T>(spans: Span<T>[], project:(item:T)=>Row[],
    start:number, stop:number, backwards:boolean) {
  if (start === stop) return;
  let cursor = backwards ? stop : start;
  for (const span of backwards ? spans.reverse() : spans) {
    const lo = Math.max(start, span.offset), hi = Math.min(stop, span.offset + span.size);
    if ((backwards ? hi : lo) !== cursor) throw new Rejection('backpressure');
    const rows = project(span.item);
    if (rows.length !== span.size) throw new Rejection('adaptation_incomplete');
    const slice = rows.slice(lo - span.offset, hi - span.offset);
    if (backwards) slice.reverse();
    for (const item of slice) yield durable(item);
    cursor = backwards ? lo : hi;
  }
  if (cursor !== (backwards ? start : stop)) throw new Rejection('backpressure');
}

// A mutable source without a stable revision still needs a full prefix
// check. Discard RPC pages as they arrive, retaining only the requested
// native span. Use the same checkpoint and row budget as historyPage.
export async function streamHistoryPage<T>(x: LocalExchange, batches: AsyncIterable<readonly T[]>,
    project: (item:T)=>Row[], count: (item:T)=>number, signal?:AbortSignal, minimumRowsPerItem:0|1 = 0) {
  const route = x.route;
  requireWindow(route, x.op);
  const checkpoint = row(route.checkpoint) ? route.checkpoint : undefined;
  const prior = checkpoint ? Number(checkpoint.extent) : -1;
  const {reverse, start, after, end, limit} = windowRange(route, x.op, x.body, Number.MAX_SAFE_INTEGER);
  // A pinned cut already determines the exact start. An open tail can only
  // extend a valid checkpoint. Older items still participate in the digest.
  const tail = reverse && x.body.before == null && x.body.through == null && x.body.page == null;
  const previousHead = Number(checkpoint?.head ?? 0);
  const hash = createHash('sha256');
  const spans: (Span<T> & {bytes:number})[] = [];
  let first: T | undefined, last: T | undefined, prefix: Boundary | undefined;
  let head = 0, extent = 0, bytes = 0;
  const edge = () => ({head, source:alias(hash.copy().digest('hex'), extent,
    extent ? first : null, extent ? last : null)});
  let deadline = performance.now() + 8;
  signal?.throwIfAborted();
  if (prior === 0) {
    prefix = edge();
    verifyBoundary(route, prefix);
  }
  for await (const batch of batches) {
    signal?.throwIfAborted();
    const minimumHead = Math.max(previousHead, head + minimumRowsPerItem * batch.length);
    const skip = tail ? Math.max(after, minimumHead - limit) : start;
    for (const item of batch) {
      if (!extent) first = item;
      last = item;
      extent++;
      const offset = head;
      const size = count(item);
      if (size < minimumRowsPerItem) throw new Rejection('adaptation_incomplete');
      const encoded = JSON.stringify([size, item]);
      hash.update(encoded);
      head += size;
      // Do not fetch the suffix after detecting a rewritten prefix.
      if (extent === prior) {
        prefix = edge();
        verifyBoundary(route, prefix);
      }
      if (size && head > skip && offset < end) {
        const length = Buffer.byteLength(encoded);
        spans.push({offset, size, item, bytes:length});
        bytes += length;
        const earliest = tail ? Math.max(skip, head - limit) : start;
        while (spans.length && spans[0]!.offset + spans[0]!.size <= earliest) bytes -= spans.shift()!.bytes;
        // Preserve the nearest edge under pressure. If the byte budget
        // needs a discarded entry, fail the page instead of splicing a gap.
        while (bytes > 24 * 1024 * 1024) bytes -= (reverse ? spans.shift()! : spans.pop()!).bytes;
      }
    }
    if (performance.now() >= deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
      signal?.throwIfAborted();
      deadline = performance.now() + 8;
    }
  }
  signal?.throwIfAborted();
  return nativeWindow(route, x.op, x.body, extent, at => {
    if (at === prior && prefix) return prefix;
    if (at === extent) return edge();
    throw new Rejection('stale_cursor');
  }, (start, stop, backwards) => projectSpans(spans, project, start, stop, backwards));
}

const stride = 256;
interface Index extends Boundary {
  offsets: number[]; count: unknown; identity: unknown;
  prefix?: Boundary & { extent: number };
}
const snapshots = new WeakMap<object, Index>();
type Identity<T> = (item:T) => unknown;

// Reuse only immutable observations, never journal bodies or projected rows.
// Sources with mutable entries require a full prefix check. An append-only
// log can supply its immutable event identity instead of re-encoding bodies.
async function historyIndex<T>(entries: readonly T[], count: (item:T) => number,
    identity: Identity<T> | undefined, prior: unknown, signal?: AbortSignal) {
  const previous = row(prior) ? Number(prior.extent) : -1;
  const frozen = Object.isFrozen(entries);
  const saved = frozen ? snapshots.get(entries) : undefined;
  const cached = saved?.count === count && saved.identity === identity ? saved : undefined;
  let prefix: Boundary | undefined;
  // An older reader can keep the same cut across several requests. Retain
  // only its last checked edge alongside this immutable observation.
  if (cached && (previous === entries.length || previous < 0 || cached.prefix?.extent === previous))
    return {index:cached, prefix:cached.prefix};
  const offsets: number[] = [];
  const hash = createHash('sha256');
  let head = 0;
  const edge = (at:number) => ({
    head, source:alias(hash.copy().digest('hex'), at, at ? entries[0] : null, at ? entries[at - 1] : null),
  });
  // Flush only complete records. The same prefix hashes identically before
  // and after an append, including a checkpoint in the middle of a block.
  const batch: unknown[] = [];
  function flush() {
    if (!batch.length) return;
    hash.update(JSON.stringify(batch).slice(1, -1)).update(',');
    batch.length = 0;
  }
  let deadline = performance.now() + 8;
  for (let i = 0; i < entries.length; i++) {
    if (i === previous) {
      flush();
      prefix = edge(i);
      if (cached) {
        cached.prefix = {...prefix, extent:i};
        return {index:cached, prefix};
      }
    }
    if (i % stride === 0) {
      offsets.push(head);
      flush();
      if (performance.now() >= deadline) {
        await new Promise<void>(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
        deadline = performance.now() + 8;
      }
    }
    const item = entries[i]!;
    const size = count(item);
    head += size;
    if (identity) {
      batch.push(size, identity(item));
    } else {
      hash.update(JSON.stringify([size,item]));
    }
  }
  flush();
  const index = {...edge(entries.length), offsets, count, identity};
  if (frozen) snapshots.set(entries, prefix ? {...index, prefix:{...prefix, extent:previous}} : index);
  return {index, prefix};
}

export async function historyPage<T>(x: LocalExchange, entries: readonly T[], project:(item:T)=>Row[],
    count:(item:T)=>number, options: {identity?:Identity<T>; signal?:AbortSignal} = {}): Promise<Row> {
  const {signal, identity} = options;
  signal?.throwIfAborted();
  if (x.route?.import !== true || x.route.native_window !== 4) return page(x, entries, project);
  const { index, prefix } = await historyIndex(entries, count, identity, x.route.checkpoint, signal);
  signal?.throwIfAborted();
  const boundary = (at:number) => {
    if (at === entries.length) return index;
    if (!prefix) throw new Rejection('stale_cursor');
    return prefix;
  };
  // Use the rightmost eligible block even across long runs of hidden entries.
  function *read(start:number, end:number, reverse:boolean) {
    if (start === end) return;
    let lo = 0, hi = index.offsets.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (index.offsets[mid]! <= start) lo = mid;
      else hi = mid;
    }
    const spans: Span<T>[] = [];
    let offset = index.offsets[lo]!;
    for (let i = lo * stride; i < entries.length && offset < end; i++) {
      const size = count(entries[i]!);
      if (size && offset + size > start) spans.push({item:entries[i]!, offset, size});
      offset += size;
    }
    yield* projectSpans(spans, project, start, end, reverse);
  }
  return nativeWindow(x.route!, x.op, x.body, entries.length, boundary, read);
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
export function sensitiveToolText(text: string) {
  return /(?:authorization|api[_-]?key|access[_-]?token|password|secret)[^a-z0-9]{0,5}[:=]|bearer\s+\S+|sk-[a-z0-9_-]{16,}/i.test(text);
}

function bounded(value: unknown, allowed: boolean) {
  if (value == null) return 'not_recorded';
  if (!allowed) return 'restricted';
  if(!fits(value,32768))return 'restricted';
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 32768 ||
      sensitiveToolText(encoded)) return 'restricted';
  return 'available';
}

// R3 imports use the Gateway's resolved binding, never an opt-in field in
// the client request. Hosts must independently check the current workspace.
export function toolDetailsAllowed(x: LocalExchange, writer: boolean): boolean {
  return writer && x.route?.import === true && x.route.mode === 'continue';
}

// Preserve opaque execution identity even when the current reader cannot see
// arguments or output. Invalid self-links cannot turn a call into its own child.
function toolLinks(tool: Row) {
  const {call_id, parent_call_id, root_call_id} = tool;
  return typeof parent_call_id === 'string' && parent_call_id && parent_call_id !== call_id &&
    typeof root_call_id === 'string' && root_call_id && root_call_id !== call_id
    ? {parent_call_id, root_call_id} : {};
}

// Project detached frames or journal pages, never the shared writer's copy.
// Traverse only protocol containers. Tool internals are an allow-list.
export function toolView<T extends object>(result: T, allowed: boolean): T {
  if (allowed) return result;
  const view = structuredClone(result);
  function restrict(block: unknown) {
    if (!row(block)) return;
    if (row(block.tool)) {
      const {call_id, name, phase, status, duration_ms} = block.tool;
      block.tool = {call_id, ...toolLinks(block.tool), name, phase, status, arguments_state:'restricted',
        ...(duration_ms !== undefined && {duration_ms})};
      block.availability = 'restricted';
    }
    if (row(block.payload)) restrict(block.payload);
    for (const key of ['records','events','frames','blocks']) {
      const list = block[key];
      if (Array.isArray(list)) list.forEach(restrict);
    }
  }
  restrict(view);
  return view;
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
      if(kind==='tool_call')return {...block,availability:'not_recorded',tool:{
        name:v.name??'tool',phase:'start',call_id:v.call_id,status:'proposed',arguments_state:'not_recorded'}};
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
    const args = p.arguments_state === 'available' && p.arguments != null ? 'available'
      : p.arguments_state === 'not_recorded' || end && p.arguments_state == null ? 'not_recorded' : 'restricted';
    const availability = p.availability === 'restricted' || Array.isArray(p.availability) ? 'restricted'
      : p.availability === 'not_recorded' ? 'not_recorded' : 'available';
    const lines = Array.isArray(p.content) ? p.content.filter(row).map(v => v.text).filter(v => typeof v === 'string') : [];
    if (row(p.error)) {
      // These fields have already passed the same size and sensitivity checks as tool text.
      const error = [p.error.name, p.error.code, p.error.reason].filter(v => v != null).join(' · ');
      if (error && !lines.includes(error)) lines.push(error);
    }
    const output = availability === 'available' ? lines.join('\n') : '';
    return {...r,payload:{block_id:r.entity_id,order:'0',revision,truncated:false,kind:end?'tool_result':'tool_call',
      availability,tool:{call_id:p.call_id,...toolLinks(p),name:p.name??'tool',
        phase:end?'end':'start',status:p.status??'unknown',arguments_state:args,
        ...(Number.isSafeInteger(p.duration_ms) && Number(p.duration_ms)>=0 ? {duration_ms:String(p.duration_ms)} : {}),
        ...(args==='available'?{arguments:JSON.stringify(p.arguments)}:{}),...(output?{output}:{})}}};
  }
  if(r.kind==='projection.changed'&&p.key==='native_turn'&&row(p.value))
    return {...r,kind:'turn.changed',payload:{turn_id:r.entity_id,
      status:p.value.phase==='started'?'running':p.value.status??'unknown'}};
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
