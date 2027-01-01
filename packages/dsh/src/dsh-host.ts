import {selectedPath,workspaceIdentity} from '@rovewire-labs/common/workspace';
import {manifest,lanes,reads,resources,summary} from '@rovewire-labs/common/manifest';
import {idle} from '@rovewire-labs/common/live-window';
import { directory } from './dsh-directory.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { readQueue, updateQueue, type PassiveState, type QueueController } from './dsh-queue.js';
import { DshInteractions } from './dsh-interactions.js';
import { control, controlState, observedTurn, type Services } from './dsh-controls.js';
import { recentDsh } from './dsh-window.js';
import { DshWindow } from './dsh-live.js';
import { countDsh, dshIdentity, projectDsh } from './dsh-exchange.js';
import { hostRpcBudgetMs } from '@rovewire-labs/common/gateway-wire';
import {
  isWrite, exchange, historyPage as readHistoryPage, toolDetailsAllowed, commandPage, respond as replyR3, receipt, entry, status, alias,
  Rejection, record, type Row, type LocalExchange,
} from '@rovewire-labs/common/session-exchange';
import { isRecord } from '@rovewire-labs/common/json';
import { DshSubmissionStateError, DshSubmitJournal } from './dsh-submit-journal.js';
import { DshFrames, RequestError, promptContent, type PromptPart } from './dsh-image-frame.js';

const PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_EVENTS = 128;
const FRAME_TIMEOUT_MS = 15_000;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_ID = /^[a-f0-9]{32}$/;

type Config = {
  port: number;
  hostRef?: string;
  version?: string;
  ready?: (port:number)=>void;
  track?: (id:string)=>void;
  grants?: {valid?:()=>boolean;workspace_id:string;path:string;read:string[];write:string[];create:string[]}[];
  registerDisable?: (disable: () => void) => void;
  tokenFile: string;
  /** Isolated profiles can expose a single provider on hosts without a controller catalog. */
  localCatalog?: Host['sessionController']['modelCatalog'];
};
type Workspace = { id: string; path?: string; defaultEnvironmentId?: string; title?: string; sessionIds: readonly string[] };
type Environments = {
  get(id: string): { id: string; resources: readonly { kind: string; path: string }[] } | undefined;
};
type Registry = {
  environments?: Environments;
  create(path: string): Promise<Workspace>;
  list(): Workspace[];
  get(id: string): Workspace | undefined;
};
type SessionSummary = {
  sessionId: string; cwd?: string; updatedAt: number; running?: boolean;
  projections?: { values?: Record<string, unknown> };
};
type Event = { seq: number; time?: number; type: string; data: unknown };
type Observation = { header: { cwd?: string; origin?: string }; events: Event[]; [Symbol.dispose](): void };
type Host = Context & {
  workspaceRegistry: Registry;
  sessionQuery: { observeSession(id: string, options?: { projectionMode: 'none'; signal: AbortSignal }): Promise<Observation> };
  sessionController: QueueController & {
    list(input: object, signal: AbortSignal): Promise<{ items: SessionSummary[] }>;
    rename?(input: { sessionId: string; title: string }): Promise<{ title: string; seq: number }>;
    fork?(input: { sessionId: string; atSeq: number; allowMigration: false }): Promise<{ sessionId: string }>;
    modelCatalog?(): Promise<{
      groups: { id: string; models: { id: string; name: string;
        reasoning?: { efforts: { id: string; name: string }[]; defaultEffort?: string } }[] }[];
      failures: { id: string }[]; routableProviders: string[];
    }>;
    create(input: { workspaceId: string; sessionId: string }): Promise<{ sessionId: string }>;
    wait?(input: { sessionId: string; timeoutMs: number; maxMessages: number }, signal: AbortSignal):
      Promise<{ state: PassiveState; reason: 'idle' | 'input-required' | 'timeout' }>;
    follow?(input: { address: { kind: 'session'; sessionId: string }; assistantStream: true }, signal: AbortSignal): AsyncIterable<unknown>;
    observeEvent(input: { address: { kind: 'session'; sessionId: string } }, signal: AbortSignal): AsyncIterable<unknown>;
    prompt(input: {
      sessionId: string; requestId: string; content: PromptPart[]; mode: 'queue' | 'steer'; clientTimeZone?: string;
    }, signal: AbortSignal): Promise<{ accepted: boolean }>;
  };
};

export const name = 'rovewire-dsh-host';
export const inject = ['workspaceRegistry', 'sessionQuery', 'sessionController'];

// A queue acknowledgement can arrive after a short turn has already
// ended. Only its first user RPC can prove which turn was admitted.
function admittedTurn(host: Host, session: string, binding: string, rpc: string) {
  try {
    const log = services(host).agents?.get(session)?.session;
    if (log?.id !== session) return;
    const from = Math.max(0, log.seq - 256);
    let start: Event | undefined;
    for (const event of log.snapshotEvents(from)) {
      if (event.type === 'turn/start') start = event;
      if (event.type === 'turn/end') start = undefined;
      if (!start || event.type !== 'user/message' || !isRecord(event.data) || !isRecord(event.data.source)) continue;
      const { kind, rpcId } = event.data.source;
      if (kind !== 'user' && kind !== 'retry') continue;
      if (kind === 'user' && rpcId === rpc) return observedTurn(binding, [start])?.id;
      start = undefined;
    }
  } catch {
    // An unavailable snapshot cannot change a successful admission.
  }
}

// The controller can return to idle before the next state read. Retain
// provenance for a short, fully observed turn without reviving its controls
// or treating it as an active target during shutdown.
function endedSource(origins: TurnOrigins, session: string, events: Event[]) {
  const recent = events.slice(-256);
  const index = recent.findLastIndex(e => e.type === 'turn/start' || e.type === 'turn/end');
  const end = recent[index];
  if (end?.type !== 'turn/end' || !isRecord(end.data) || !Number.isSafeInteger(end.data.turn)) return 'unknown';
  recent.length = index;
  const start = recent.findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
  if (start?.type !== 'turn/start' || !isRecord(start.data) || start.data.turn !== end.data.turn) return 'unknown';
  return origins.source(session, recent);
}

// Keep prior rows immutable across sync pulls. Close only calls with no
// native result in this turn, immediately before its durable terminal.
function unanswered(events: readonly Event[], end: Event): string[] {
  if (end.type !== 'turn/end' || !isRecord(end.data)) return [];
  const calls = new Set<string>();
  const finished = new Set<string>();
  for (let i = end.seq - 1; i >= 0; i--) {
    const event = events[i];
    if (!event || event.type === 'turn/end') break;
    const data = event.data;
    if (!isRecord(data)) continue;
    if (event.type === 'turn/start') {
      if (data.turn !== end.data.turn) break;
      return [...calls].filter(id => !finished.has(id)).reverse();
    }
    if (event.type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string')
      calls.add(data.callId);
    if (event.type === 'tool/result' && isRecord(data.message) && typeof data.message.toolCallId === 'string')
      finished.add(data.message.toolCallId);
    if (typeof data.subCallId === 'string' && typeof data.rootCallId === 'string' && typeof data.parentCallId === 'string') {
      if (event.type === 'tool/ptc-dispatch-start') calls.add(data.subCallId);
      if (event.type === 'tool/ptc-dispatch') finished.add(data.subCallId);
    }
    if (event.type === 'assistant/message' && countDsh(event) && isRecord(data.message) && Array.isArray(data.message.content)) {
      for (const part of data.message.content)
        if (isRecord(part) && part.type === 'tool-call' && typeof part.id === 'string') calls.add(part.id);
    }
  }
  return [];
}

// The shared window reader checks counter identity as well as event identity.
// A fresh closure on each page would rebuild the entire immutable index.
// Capture only the source for terminal counts, never grants or record bodies.
const windowCounters = new WeakMap<readonly Event[], (event:Event) => number>();
function windowCounter(events: readonly Event[]) {
  let count = windowCounters.get(events);
  if (!count) {
    count = event => countDsh(event) +
      (event.type === 'turn/end' ? unanswered(events, event).length : 0);
    if (Object.isFrozen(events)) windowCounters.set(events, count);
  }
  return count;
}

// Cordis treats object keys in inject as required service names. Resolve optional services at use time.
function services(host: Host): Services {
  const ctx = host as unknown as Services & { get?(name: string): unknown };
  if (!ctx.get) return ctx;
  return {
    sessionController: ctx.sessionController,
    agents: ctx.get('agents'),
    subagents: ctx.get('subagents'),
    jobController: ctx.get('jobController'),
    workspaceController: ctx.get('workspaceController'),
  } as Services;
}
// A response or a steer does not transfer the running turn. Only its first
// native user input can establish ownership. Missing evidence never stops it.
export class TurnOrigins {
  private readonly prompts = new Map<string, Set<string>>();

  register(session: string, rpc: string) {
    const ids = this.prompts.get(session) ?? new Set<string>();
    ids.add(rpc);
    this.prompts.set(session, ids);
  }

  source(session: string, events: Event[]) {
    const start = events.findLastIndex(e => e.type === 'turn/start' || e.type === 'turn/end');
    if (events[start]?.type !== 'turn/start') return 'unknown';
    for (let i = start + 1; i < events.length; i++) {
      const e = events[i]!;
      if (e.type !== 'user/message' || !isRecord(e.data) || !isRecord(e.data.source)) continue;
      const { kind, rpcId } = e.data.source;
      if (kind !== 'user' && kind !== 'retry') continue;
      return typeof rpcId === 'string' && this.prompts.get(session)?.has(rpcId) ? 'panel' : 'native';
    }
    return 'unknown';
  }

  stopOwned(host: Services) {
    for (const sessionId of this.prompts.keys()) {
      const agent = host.agents?.get(sessionId);
      if (agent?.status !== 'running' || agent.session.id !== sessionId) continue;
      const events = agent.session.snapshotEvents(0);
      if (events.length === agent.session.seq && this.source(sessionId, events) === 'panel') {
        host.sessionController.cancel?.({ sessionId });
      }
    }
  }
}

type Controls = { config:Config; origins: TurnOrigins; localCatalog?: Config['localCatalog']; dialogs: DshInteractions; stop: AbortController };

// One frame per socket. Only a fully authenticated, validated R3 exchange
// replaces the admission deadline. Both deadlines run from socket accept.
function rpcDeadline(socket: Socket) {
  const acceptedAt = performance.now();
  const controller = new AbortController();
  let due = acceptedAt + FRAME_TIMEOUT_MS;
  let timer = setTimeout(expire, FRAME_TIMEOUT_MS);
  function stop() {
    clearTimeout(timer);
    controller.abort();
  }
  function expire() {
    // A pending native pre-check can resolve before the socket's close event.
    stop();
    socket.destroy();
  }
  socket.on('error', expire);
  socket.once('close', stop);
  function active(now = performance.now()) {
    // Timers may still be queued when an awaited operation resumes.
    if (socket.destroyed || now >= due) expire();
    return !controller.signal.aborted;
  }
  function check(now = performance.now()) {
    if (!active(now)) controller.signal.throwIfAborted();
  }
  function beginExchange(op: string) {
    const now = performance.now();
    check(now);
    due = acceptedAt + hostRpcBudgetMs(op);
    clearTimeout(timer);
    timer = setTimeout(expire, Math.ceil(due - now));
  }
  return { signal: controller.signal, check, active, beginExchange, expire };
}
type RpcDeadline = ReturnType<typeof rpcDeadline>;

/** Install into the executor's DSH profile. The local socket accepts only the Gateway's token. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const host = ctx as Host;
  const token = Buffer.from((await readFile(config.tokenFile, 'utf8')).trim());
  if (token.length !== 64 || !/^[a-f0-9]{64}$/i.test(token.toString())) throw new Error('Invalid DSH adapter token');
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('Invalid DSH adapter port');
  const journal = new DshSubmitJournal(resolve(config.tokenFile + '.submissions'));
  await journal.init();
  const windows = new Map<string, DshWindow>();
  const connections = new Set<() => void>();
  const frames = new DshFrames(token);
  const dialogs = new DshInteractions(id => services(host).agents?.get(id));
  const controls = { config,origins: new TurnOrigins(), dialogs, stop: new AbortController(), localCatalog: config.localCatalog };
  const events = ctx as unknown as { on?(event: string, listener: ReturnType<DshInteractions['listen']>, prepend?: boolean): () => void };
  const approval = events.on?.('approval/request', dialogs.listen('approval'), true);
  const question = events.on?.('user-questions/request', dialogs.listen('question'), true);
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const deadline = rpcDeadline(socket);
    connections.add(deadline.expire);
    socket.once('close', () => connections.delete(deadline.expire));
    void respond(socket, host, frames, journal, windows, controls, deadline);
  });
  server.maxConnections = 32;
  const disable = () => {
    if (controls.stop.signal.aborted) return;
    controls.origins.stopOwned(services(host));
    approval?.(); question?.(); dialogs.close(); controls.stop.abort();
    for (const window of windows.values()) window.close();
    for (const expire of connections) expire();
    server.close();
  };
  config.registerDisable?.(disable);
  ctx.fiber.effect(() => disable, 'rovewire:dsh-host');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const bound=server.address();
      if(bound && typeof bound!=='string')config.ready?.(bound.port);
      resolve();
    });
  });
}

async function respond(socket: Socket, host: Host, frames: DshFrames, journal: DshSubmitJournal, windows: Map<string, DshWindow>, controls: Controls, deadline: RpcDeadline): Promise<void> {
  let reply: unknown;
  try {
    const body = await frames.receive(socket, (peer, command) =>
      dispatch(host, peer, command, deadline, journal, windows, controls));
    reply = { status: 'ok', body };
  } catch (error) {
    // A rejected prefix can arrive while the Gateway is still writing the body.
    if (!socket.readableEnded && !socket.destroyed) socket.resume();
    const hostCode = isRecord(error) ? error.code : undefined;
    const typed = error instanceof RequestError || error instanceof DshSubmissionStateError;
    const code = typed ? error.code
      : hostCode === 'session/not-found' || hostCode === 'SESSION_QUERY_SESSION_NOT_FOUND' ? 'not_found'
      : hostCode === 'session/conflict' ? 'conflict' : 'execution_failed';
    if (!typed && !deadline.signal.aborted) {
      host.logger('rovewire').warn('DSH session operation failed', typeof hostCode === 'string' ? hostCode : error instanceof Error ? error.name : 'unknown');
    }
    reply = { status: 'error', body: { code, message: typed ? error.message : 'DSH could not complete the session operation' } };
  }
  if (socket.destroyed) return;
  let body = Buffer.from(JSON.stringify(reply));
  if (body.length > 8 * 1024 * 1024) {
    body = Buffer.from(JSON.stringify({ status: 'error', body: { code: 'payload_too_large', message: 'DSH session reply exceeds the Gateway limit' } }));
  }
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  if (deadline.active()) socket.end(Buffer.concat([size, body]));
}

function identifier(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new RequestError('invalid_request', 'Invalid DSH session identifier');
  return value;
}

function scopedId(peer: string, request: unknown): string {
  const digest = createHash('sha256').update(peer + identifier(request, REQUEST_ID)).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function capabilities(config?:Config){
  return manifest({host:config?.hostRef??'dsh:local',version:config?.version??'controller',adapter:'0.0.1',explicit:true,content:['text','image'],
    enabled:[...reads,...resources,'session.create','session.rename','session.archive','state.wait','message.submit',
      'attempt.retry','attempt.cancel','queue.update','interaction.claim','interaction.read','interaction.respond',
      'input.candidates','command.invoke','model.list','model.select','reasoning.select','permission.list','permission.select','changes.summary','changes.diff',
      'session.fork','session.clone','agent.list','agent.start','agent.send','agent.interrupt','job.list','job.cancel','plan.update'],
    features:{'message.submit':lanes('queue','steer'),'queue.update':{modes:['edit','remove','steer']},
      'model.select':{scopes:['session_and_host_default']},'reasoning.select':{scopes:['session_and_host_default']},
      'permission.select':{scopes:['session']},
      'input.candidates':{kinds:['file','command']}}});
}
async function follow(host: Host, id: string, windows: Map<string, DshWindow>, deadline: RpcDeadline) {
  deadline.check();
  const existing = windows.get(id);
  if (existing) return existing;
  if (!host.sessionController.follow) return;
  if (windows.size >= 8) throw new Rejection('backpressure');
  const live = new DshWindow(id);
  windows.set(id, live);
  live.controller.signal.addEventListener('abort', () => windows.delete(id), { once: true });
  // Startup belongs to this RPC. An established stream outlives the request
  // and must remain available to subsequent pulls on other sockets.
  const cancel = () => live.close();
  deadline.signal.addEventListener('abort', cancel, { once: true });
  let it: AsyncIterator<unknown> | undefined;
  try {
    it = host.sessionController.follow({
      address: { kind: 'session', sessionId: id }, assistantStream: true,
    }, live.controller.signal)[Symbol.asyncIterator]();
    const snapshot = await it.next();
    deadline.check();
    live.start(snapshot.value);
    void live.pump(it).catch(() => live.close());
    return live;
  } catch (error) {
    live.close();
    await it?.return?.();
    throw error;
  } finally {
    deadline.signal.removeEventListener('abort', cancel);
  }
}
function metadata(dir:ReturnType<typeof directory>){
  const v=dir.status();
  const m={provider_id:v.model?.provider??null,model_id:v.model?.model_id??null,thinking_level:null,
    reasoning_effort:v.thinking_level,source:v.model?.source??'unknown'};
  // DSH calls its interactive policy "ask". R3 names that policy "on-request".
  const approval=v.permissions?.approval==='ask'?'on-request':v.permissions?.approval;
  const p={preset_id:v.permissions?.current??null,sandbox:v.permissions?.sandbox??null,
    approval_policy:approval==='never'||approval==='on-request'||approval==='untrusted'?approval:null,
    approvals_reviewer:null,live:!!v.permissions?.live,source:v.permissions?.live?'effective':'cached'};
  return {model:{...m,revision:alias(m)},permissions:{...p,revision:alias(p)}};
}
function opened(config:Config,x:LocalExchange,id:string,title:string,mode:string,head:string){
  const session=entry(alias(x.target.workspace_id,id),x.target.workspace_id,title,mode==='read');
  return {receipt:receipt(x),session_id:id,binding_id:id,mode,session,manifest:capabilities(config),view_id:alias(id),head,persisted:true,
    ...(x.body.anchor?{anchor:x.body.anchor,parent_session_id:x.target.session_id}:{})};
}

// DSH 0.4 can give a session access to every resource in its environment.
// A single R3 directory grant cannot authorize a second execution root.
export function workspaceDirectory(registry: Registry, workspace: Workspace): string | undefined {
  const id = workspace.defaultEnvironmentId;
  if (id === undefined && !registry.environments) return workspace.path;
  if (typeof id !== 'string' || !id) return;
  const env = registry.environments?.get(id);
  if (env?.id !== id || !Array.isArray(env.resources) || env.resources.length !== 1) return;
  const resource = env.resources[0];
  return resource?.kind === 'dir' && typeof resource.path === 'string' ? resource.path : undefined;
}

function registeredDirectories(registry: Registry) {
  return registry.list().flatMap(workspace => {
    const path = workspaceDirectory(registry, workspace);
    return path ? [{ id: workspace.id, path }] : [];
  });
}

// Only current grants can authorize a network lookup. Registry paths and
// observed session directories both come from the native host.
export function grantedWorkspaces(grants: NonNullable<Config['grants']>, list: () => { id: string; path: string }[]) {
  const roots = grants.map(g => g.path);
  const identify = (path: string) => workspaceIdentity(path, roots);
  const visible = new Map<string, string>();
  if (!grants.length) return { visible, identify };
  const exact = new Map<string, string>();
  for (const g of grants) {
    if (!selectedPath(g.path) || (g.valid ? !g.valid() : realpathSync.native(g.path) !== g.path)) {
      throw new Rejection('grant_denied');
    }
    exact.set(g.path, g.workspace_id);
  }
  const native = list();
  const byIdentity = new Map<string, string>();
  if (native.some(w => !exact.has(w.path))) {
    for (const g of grants) {
      const key = identify(g.path);
      if (key) byIdentity.set(key, g.workspace_id);
    }
  }
  for (const w of native) {
    const id = exact.get(w.path) ?? byIdentity.get(identify(w.path) ?? '');
    if (id) visible.set(w.id, id);
  }
  return { visible, identify };
}

async function dispatch(host: Host, peer: string, request: Record<string, unknown>, deadline: RpcDeadline, journal: DshSubmitJournal, windows: Map<string, DshWindow>, controls: Controls): Promise<object> {
  const {signal, check} = deadline;
  check();
  const {config}=controls;
  if(config.grants&&request.op!=='host_exchange'&&request.op!=='hello')throw new RequestError('grant_denied','R3 required');
  switch (request.op) {
    case 'host_exchange': {
      let x: LocalExchange;
      try { x = exchange(request.exchange); }
      catch { throw new RequestError('invalid_request', 'Invalid DSH session exchange'); }
      deadline.beginExchange(x.op);
      return replyR3(x, async () => {
        if (x.op !== 'message.submit' && x.resources && Object.keys(x.resources).length) throw new Rejection('invalid_request');
        const caps=capabilities(config);
        if(x.op==='host.describe')return {hosts:[caps],failures:[]};
        if(config.hostRef&&'host_ref' in x.target&&x.target.host_ref!==config.hostRef)throw new Rejection('grant_denied');
        const access=config.grants?.filter(g=>g.read.includes(peer));
        // Polling a bound session should not resolve every other directory.
        const grants=access?.filter(g=>x.op.startsWith('catalog.')||g.workspace_id===x.target.workspace_id)??[];
        const registry = host.workspaceRegistry;
        const {visible,identify}=grantedWorkspaces(grants,()=>registeredDirectories(registry));
        const mapped=(id:string)=>access?visible.get(id):id;
        const grant=access?.find(g=>g.workspace_id===x.target.workspace_id);
        if(access&&!x.op.startsWith('catalog.')){
          const write=x.op==='session.bind'?x.body.mode==='continue':isWrite(x.op);
          if(!grant||write&&!grant.write.includes(peer)||x.op==='session.create'&&!grant.create.includes(peer))throw new Rejection('grant_denied');
        }
        const requireDirectory = (workspace: Workspace) => {
          const path = workspaceDirectory(registry, workspace);
          const key = path && identify(path);
          if (!grant || !key || key !== identify(grant.path) || !config.grants?.includes(grant) ||
              (grant.valid && !grant.valid())) throw new Rejection('grant_denied');
          return key;
        };
        if(x.if_match&&x.if_match.profile_epoch!==caps.profile_epoch)throw new Rejection('stale_revision');
        let bindingTitle = '';
        if(x.op.startsWith('catalog.')||x.op==='session.bind'){
          const c=await catalog(host,signal,mapped,identify);
          check();
          if (grants.some(g => !config.grants?.includes(g))) throw new Rejection('grant_denied');
          if(x.op==='session.bind'){
            const v=c.sessions.find(v=>v.workspace_id===x.target.workspace_id&&alias(v.workspace_id,v.id)===x.body.native_handle);
            if(!v)throw new Rejection('grant_denied');
            x.target.session_id=v.id;
            bindingTitle=v.title??'';
          }else{
            const sessions=c.sessions.filter(v=>v.workspace_id&&(!Array.isArray(x.body.workspace_ids)||x.body.workspace_ids.includes(v.workspace_id))
              &&(v.title??'').toLowerCase().includes(String(x.body.query??'').toLowerCase()));
            const start=Number(x.body.page??0),end=start+Math.min(64,Number(x.body.limit??50));
            if(!Number.isSafeInteger(start)||start<0||start>sessions.length)throw new Rejection('stale_cursor');
            const writable = access && new Set(grants.filter(g => g.write.includes(peer)).map(g => g.workspace_id));
            // A readable grant is a valid launch target even before native registration.
            return {workspaces:access?access.map(g=>({workspace_id:g.workspace_id,label:g.workspace_id})):c.workspaces.map(v=>({workspace_id:v.id,label:v.title??v.id})),
              sessions:sessions.slice(start,end).map(v=>entry(alias(v.workspace_id,v.id),v.workspace_id!,v.title??'',
                writable !== undefined && !writable.has(v.workspace_id!),
                v.running?'managed_active':'detached_idle')),has_more:end<sessions.length,...(end<sessions.length?{next:String(end)}:{})};
          }
        }
        if(x.op==='session.create'){
          let workspaceId=access?Array.from(visible).find(([,w])=>w===x.target.workspace_id)?.[0]:x.target.workspace_id;
          if(!workspaceId&&grant){
            check();
            const registered=await registry.create(grant.path);
            check();
            requireDirectory(registered);
            workspaceId=registered.id;
          }
          if(!workspaceId)throw new Rejection('grant_denied');
          const current = registry.get(workspaceId);
          if (!current) throw new Rejection('grant_denied');
          if (grant && registry.environments) requireDirectory(current);
          const sessionId='session-'+scopedId(peer,x.request_id.replaceAll('-',''));
          check();
          const created=await host.sessionController.create({workspaceId,sessionId});
          return opened(controls.config,x,created.sessionId,'','continue','0');
        }
        if(x.op==='request.lookup'){
          const original=String(x.body.original_request_id);
          const evidence=await journal.lookup(peer,original.replaceAll('-',''),x.target.session_id,String(x.route?.digest));
          if(!evidence.accepted)throw new Rejection('outcome_unknown');
          const r={receipt_id:original,state:'queued',effect:'admitted',client_message_id:x.route?.client_message_id};
          return {found:true,receipt:r,result:{receipt:r}};
        }
        const sessionId = identifier(x.target.session_id, SESSION_ID);
        // The exchange projects the event log itself. Rebuilding every native
        // projection on each 256-record page scales with the whole session.
        const observation = await host.sessionQuery.observeSession(sessionId, {projectionMode:'none', signal});
        try {
          check();
          if (observation.header.origin === 'subagent') throw new Rejection('grant_denied');
          const registered = registry.list();
          let workspace = registered.findLast(w => w.sessionIds.includes(sessionId));
          if (!workspace && observation.header.cwd) {
            const key = identify(observation.header.cwd);
            if (key) workspace = registered.findLast(w => {
              const path = workspaceDirectory(registry, w);
              return path && identify(path) === key;
            });
          }
          if (mapped(workspace?.id ?? '__unregistered') !== x.target.workspace_id) throw new Rejection('grant_denied');
          if (grant && registry.environments) {
            if (!workspace) throw new Rejection('grant_denied');
            const key = requireDirectory(workspace);
            const cwd = observation.header.cwd;
            const followed = observation.events.findLast(e => e.type === 'environment/change');
            if (!cwd || identify(cwd) !== key ||
                (followed && (!isRecord(followed.data) || followed.data.id !== workspace.defaultEnvironmentId))) {
              throw new Rejection('grant_denied');
            }
          }
          if (controls.stop.signal.aborted) throw new Rejection('grant_denied');
          check();
          const head=String(observation.events.length);
          if(x.op==='session.bind')return opened(controls.config,x,sessionId,bindingTitle,String(x.body.mode),head);
          if(x.if_match?.head!==undefined&&x.if_match.head!==head)throw new Rejection('stale_revision');
          if(x.op==='interaction.claim')return {receipt:receipt(x),...controls.dialogs.claim(peer,x)};
          if(x.op==='interaction.read')return {pending:controls.dialogs.read(peer,x)};
          if (x.op === 'command.invoke') {
            await follow(host,sessionId,windows,deadline);
            check();
            config.track?.(sessionId);
          }
          if(x.op==='changes.summary'||x.op==='changes.diff')return directory(host,sessionId,observation.events).changes(x);
          if (x.op === 'interaction.respond') return controls.dialogs.respond(peer, x);
          if (['agent.list','agent.start','agent.send','agent.interrupt','job.list','job.cancel',
            'attempt.cancel','attempt.retry','session.archive','session.clone','plan.update'].includes(x.op)) {
            const requestId = scopedId(peer, x.request_id.replaceAll('-', ''));
            const r=await control(services(host), x, observation.events, signal, controls.stop.signal,
              requestId, check, async () => {
                const existing = windows.has(sessionId);
                const live = await follow(host, sessionId, windows, deadline);
                config.track?.(sessionId);
                controls.origins.register(sessionId, requestId);
                return live && !existing ? () => live.close() : undefined;
              });
            if(r.native_session_id)return opened(controls.config,x,String(r.native_session_id),'','continue','0');
            if(x.op==='session.archive')return {receipt:receipt(x),archived:x.body.archived};
            if(x.op==='attempt.cancel'){
              const evidence=r.state==='cancelled'?{evidence:{kind:'aborted_by_user',attempt_id:r.attempt_id,
                turn_id:r.attempt_id,entity_id:r.attempt_id,revision:head}}:{};
              return {receipt:receipt(x,r.state==='cancelled'?'completed':'accepted',{attempt_id:r.attempt_id,turn_id:r.attempt_id,...evidence})};
            }
            if(isRecord(r.receipt))r.receipt.effect=r.receipt.state==='completed'?'applied':'admitted';
            for(const item of [r.agent,...(Array.isArray(r.agents)?r.agents:[]),...(Array.isArray(r.jobs)?r.jobs:[])])
              if(isRecord(item))item.revision=alias(item);
            delete r.truncated;
            return r;
          }
          if(x.op==='queue.update'){
            const r=await updateQueue(host.sessionController,{...x,if_match:{head:x.if_match?.queue_revision}},signal,check);
            return {receipt:receipt(x),queue_revision:r.queue_proof};
          }
          if (x.op === 'session.rename') {
            if (!host.sessionController.rename) throw new Rejection('unsupported_capability');
            const title = x.body.title;
            if (typeof title !== 'string' || !title.trim() || title.length > 256 || /[\u0000-\u001f]/.test(title)) {
              throw new Rejection('invalid_request');
            }
            const renamed = await host.sessionController.rename({ sessionId, title });
            if (!Number.isSafeInteger(renamed.seq) || typeof renamed.title !== 'string') throw new Rejection('outcome_unknown');
            return {receipt:receipt(x),title:renamed.title};
          }
          if (x.op === 'session.fork') {
            const a = x.body.anchor;
            if (!host.sessionController.fork || !isRecord(a) || a.kind !== 'message' || a.boundary !== 'through' ||
                x.body.allow_migration === true || x.body.title !== undefined) throw new Rejection('unsupported_capability');
            const anchors = observation.events.filter(event =>
              (event.type === 'user/message' || event.type === 'assistant/message') &&
              projectDsh(x.target.binding_id, event).some(r => r.kind === 'message.committed' && r.entity_id === a.ref &&
                isRecord(r.payload) && r.payload.revision === a.revision));
            if (anchors.length !== 1) throw new Rejection('stale_revision');
            check();
            const child = await host.sessionController.fork({ sessionId, atSeq: anchors[0]!.seq, allowMigration: false });
            if (child.sessionId === sessionId || !SESSION_ID.test(child.sessionId)) throw new Rejection('outcome_unknown');
            return opened(controls.config,x,child.sessionId,'','continue','0');
          }
          const catalogForSession = async () => {
            if (host.sessionController.modelCatalog) return host.sessionController.modelCatalog();
            if (controls.localCatalog) return controls.localCatalog();
            throw new Rejection('unsupported_capability');
          };
          if(['model.select','reasoning.select','permission.list','permission.select','input.candidates','command.invoke'].includes(x.op)){
            if (x.op === 'reasoning.select') {
              // DSH applies effort via selectModel. Never use it to change the underlying model.
              const { provider_id, model_id, reasoning_effort } = x.body;
              const catalog = await catalogForSession();
              check();
              const target = catalog.groups.find(g => g.id === provider_id)?.models.find(m => m.id === model_id);
              if (typeof provider_id !== 'string' || !catalog.routableProviders.includes(provider_id) ||
                  !target?.reasoning?.efforts.some(e => e.id === reasoning_effort)) throw new Rejection('unsupported_semantics');
            }
            const current=await host.sessionController.state({sessionId},signal);
            check();
            const dir=directory(host,sessionId,observation.events);
            const permission=x.op.startsWith('permission');
            const selected=()=>permission?metadata(dir).permissions:metadata(dir).model;
            if(x.op==='permission.list')return {items:dir.status().permissions?.items??[],has_more:false,current:selected()};
            if(x.op.endsWith('.select')&&selected().revision!==x.if_match?.entity_revision)throw new Rejection('stale_revision');
            if(permission){
              if(!isRecord(x.body.selection)||!x.body.selection.preset_id)throw new Rejection('unsupported_semantics');
              const id=String(x.body.selection.preset_id);
              await dir.selectPreset(id,current.running);
              // The original observation predates the sandbox and approval events written by set().
              const fresh=await host.sessionQuery.observeSession(sessionId, {projectionMode:'none', signal}).catch(() => {
                throw new Rejection('outcome_unknown');
              });
              try {
                const value=metadata(directory(host,sessionId,fresh.events)).permissions;
                if(value.preset_id!==id)throw new Rejection('outcome_unknown');
                return {receipt:receipt(x),current:value,revision:value.revision,scope_effect:x.body.scope};
              } finally { fresh[Symbol.dispose](); }
            }else{
              const body = x.op === 'model.select' || x.op === 'reasoning.select' ? {
                scope:x.body.scope, model:{provider:x.body.provider_id, model_id:x.body.model_id},
                ...(x.op === 'reasoning.select' && {reasoning_effort:x.body.reasoning_effort}),
              } : x.body;
              const r:Row=await dir.invoke({...x,body},signal,current.running);
              if(Array.isArray(r.candidates)){
                const items=r.candidates.map(({type,...v})=>v);
                return x.body.kind === 'command' ? commandPage(x, items) : {items,has_more:false};
              }
              if(x.op==='command.invoke'){
                if(r.state!=='completed')throw new Rejection('outcome_unknown');
                return {receipt:receipt(x),command_id:x.body.command_id};
              }
            }
            const value=metadata(directory(host,sessionId,observation.events)).model;
            return {receipt:receipt(x),current:value,revision:value.revision,scope_effect:x.body.scope};
          }
          if (x.op === 'model.list') {
            const page = x.body.page ?? '0';
            if (typeof page !== 'string' || !/^(0|[1-9][0-9]{0,6})$/.test(page)) throw new Rejection('stale_cursor');
            const start = Number(page);
            const catalog = await catalogForSession();
            const groups = catalog.groups.filter(g => x.body.provider_id === undefined || x.body.provider_id === g.id);
            const models = groups.flatMap(g => g.models.map(m => ({
              provider_id:g.id,model_id:m.id,label:m.name, available: catalog.routableProviders.includes(g.id),
              efforts:m.reasoning?.efforts.map(e=>e.id)??[],...(m.reasoning?.defaultEffort?{default_effort:m.reasoning.defaultEffort}:{})
            })));
            if (start > models.length) throw new Rejection('stale_cursor');
            const more = start + 64 < models.length;
            return {providers:catalog.groups.map(g=>({provider_id:g.id,label:g.id,configured:catalog.routableProviders.includes(g.id),is_default:false})),models: models.slice(start, start + 64), has_more: more, ...(more ? { next: String(start + 64) } : {}),
              failures: catalog.failures.map(f => ({ provider_id:f.id, code: 'unavailable' })) };
          }
          if (x.route?.import) {
            const details = toolDetailsAllowed(x, grant?.write.includes(peer) === true &&
              config.grants?.includes(grant) === true && (!grant.valid || grant.valid()));
            const scope = x.target.binding_id;
            const events = observation.events;
            const project = (event:Event) => {
              const rows = projectDsh(scope, event, details, events);
              if (event.type !== 'turn/end') return rows;
              const reason = isRecord(event.data) && event.data.reason;
              const status = isRecord(reason) && reason.kind === 'aborted' ? 'cancelled' : 'unknown';
              const closed = unanswered(events, event).map(id => {
                const key = alias(scope, 'unanswered', event.seq, id);
                return record(key, 'tool.result', key, {
                  result_id:key, call_id:alias(scope, 'call', id), status, availability:'not_recorded',
                }, event.time);
              });
              return closed.concat(rows);
            };
            const window = events.length >= 512 && x.route.native_window === 4
              ? await recentDsh(x, events, project, resolve(config.tokenFile + '.history'),
                  alias(peer, sessionId, details), () => {
                    check();
                    if (controls.stop.signal.aborted || (grant?.valid && !grant.valid()))
                      throw new Rejection('grant_denied');
                  })
              : await readHistoryPage(x, events, project, windowCounter(events), {identity:dshIdentity, signal});
            check();
            if (controls.stop.signal.aborted || (grant?.valid && !grant.valid())) throw new Rejection('grant_denied');
            return window;
          }
          if (x.op === 'live.pull' || x.op === 'live.baseline') {
            const turn = observedTurn(x.target.binding_id, observation.events);
            if (x.op === 'live.pull') {
              return windows.get(sessionId)?.waitFor(turn, x.body, signal, x.target.binding_id) ??
                { rebaseline_required: true, reason: 'turn_ended' };
            }
            const live=windows.get(sessionId)??((await host.sessionController.state({sessionId},signal)).running?
              await follow(host,sessionId,windows,deadline):undefined);
            return live?.baselineFor(turn, summary(controls.dialogs.peek(sessionId)), x.target.binding_id) ?? idle();
          }
          if (x.op === 'message.submit') {
            const mode=x.body.mode==='start'?'queue':x.body.mode;
            if ((mode !== 'queue' && mode !== 'steer') || !Array.isArray(x.body.content) || !x.body.content.length) throw new Rejection('unsupported_capability');
            const content = promptContent(x.body.content, x.resources, x.resources && host.get?.('attachments'));
            if(x.body.mode==='queue'){
              const q=readQueue(x.target.binding_id,await host.sessionController.state({sessionId},signal));
              if(!q.queue||q.queue_proof!==x.if_match?.queue_revision)throw new Rejection('stale_revision');
            }
            if(x.body.mode==='steer'){
              const controls=await controlState(services(host),{...x,body:{control_grants:['attempt.cancel']}},observation.events,signal);
              if(!controls.active_attempt_id||x.if_match?.attempt_id!==controls.active_attempt_id)throw new Rejection('stale_revision');
            }
            const clientTimeZone = x.body.client_time_zone;
            const zone = typeof clientTimeZone === 'string' ? { clientTimeZone } : {};
            const request = x.request_id.replaceAll('-', '');
            const promptId = scopedId(peer, request);
            const fingerprint=typeof x.route?.digest==='string'?x.route.digest:{mode,content,zone};
            check();
            const accepted = await journal.submit(peer, request, sessionId, fingerprint, async () => {
              const live=await follow(host,sessionId,windows,deadline);
              check();
              controls.stop.signal.throwIfAborted();
              controls.origins.register(sessionId, promptId);
              const result=await host.sessionController.prompt({ sessionId, requestId: promptId, content, mode, ...zone }, signal);
              if(!result.accepted)live?.close();
              return result;
            });
            if(accepted.accepted)config.track?.(sessionId);
            if (!accepted.accepted) throw new Rejection('unsupported_capability');
            const turn = mode === 'queue' && admittedTurn(host, sessionId, x.target.binding_id, promptId);
            return {receipt:receipt(x,'queued',{client_message_id:x.body.client_message_id,...(turn && {turn_id:turn})}),
              ...(x.body.mode==='start'?{}:{placement:mode==='steer'?'next_step':'next_turn',persistence:'ephemeral'})};
          }
          if(x.op==='state.read'||x.op==='state.wait'){
            const current=x.op==='state.wait'&&host.sessionController.wait?
              (await host.sessionController.wait({sessionId,timeoutMs:Math.min(Number(x.body.timeout_ms),10000),maxMessages:1},signal)).state:
              await host.sessionController.state({sessionId},signal);
            const pending=controls.dialogs.peek(sessionId);
            const kinds=current.pendingInput??[];
            const info=await controlState(services(host),{...x,body:{control_grants:['attempt.cancel','plan.update']}},observation.events,signal);
            const attempt=info.active_attempt_id;
            const q=readQueue(x.target.binding_id,current);
            const write=x.route?.mode==='continue';
            // A controller may pause its loop while waiting for input or
            // between queued turns. Neither interval admits a new start.
            const occupied = current.running || pending.length > 0 || kinds.length > 0 ||
              (Array.isArray(q.queue) && q.queue.length > 0);
            // A passive history has no live inbox. A new prompt can activate it.
            // Preserve uncertainty when a live or pending queue cannot be read.
            const inactive = current.active === false && current.running === false &&
              current.queue === null && !occupied && !attempt;
            return status(caps,head,occupied?'managed_active':'detached_idle',write,{
              ...metadata(directory(host,sessionId,observation.events)),...(info.plan?{plan:info.plan}:{}),
              pending_interactions_summary:pending.length?summary(pending):summary(kinds.map(kind=>({kind})),!kinds.length,!!kinds.length),
              queue:{status:q.queue?'current':inactive?'inactive':'unknown',
                queue_revision:q.queue_proof??(inactive?'0':'unknown'),persistence:'ephemeral',
                items:Array.isArray(q.queue)?q.queue.map(v=>({...v,truncated:false})):[],expired_queue:[]}},
              {can_cancel:write&&!!attempt,can_steer:write&&!!attempt,can_respond:write&&pending.length>0,
              ...(attempt ? {source:controls.origins.source(sessionId,observation.events),active_attempt_id:attempt,turn_id:attempt}
                : write && !current.running ? {source:endedSource(controls.origins,sessionId,observation.events)} : {})});
          }
          throw new Rejection('unsupported_capability');
        } finally { observation[Symbol.dispose](); }
      });
    }
    case 'catalog': return catalog(host, signal);
    case 'create': {
      const workspaceId = identifier(request.workspace_id, SESSION_ID);
      if (!host.workspaceRegistry.get(workspaceId)) throw new RequestError('not_found', 'Workspace is no longer registered on the PC');
      const sessionId = 'session-' + scopedId(peer, request.request_id);
      check();
      const created = await host.sessionController.create({ workspaceId, sessionId });
      return { session_id: created.sessionId };
    }
    case 'read': {
      const sessionId = identifier(request.session_id, SESSION_ID);
      const after = request.after ?? -1;
      if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < -1) throw new RequestError('invalid_request', 'Invalid DSH event cursor');
      return read(host, sessionId, after, signal);
    }
    case 'hello': return { capability: 'host_session_v1_r3', method:'host_exchange', revision: 3 };
    default: throw new RequestError('invalid_request', 'Unsupported DSH session operation');
  }
}

async function catalog(host: Host, signal: AbortSignal, mapped:(id:string)=>string|undefined=id=>id,
  identify:(path:string)=>string|undefined=workspaceIdentity) {
  const registered = host.workspaceRegistry.list();
  const workspaces = registered.flatMap(w=>{
    const id=mapped(w.id);
    const path = id && workspaceDirectory(host.workspaceRegistry, w);
    return id && path ? [{id,path,nativeId:w.id,sessionIds:w.sessionIds,title:w.title}] : [];
  });
  if(!workspaces.length)return {workspaces:[],sessions:[]};
  const sessions = await host.sessionController.list({}, signal);
  if (host.workspaceRegistry.environments) {
    // Listing the session store can outlive a change of environment resources.
    for (const workspace of workspaces) {
      const current = host.workspaceRegistry.get(workspace.nativeId);
      if (!current || workspaceDirectory(host.workspaceRegistry, current) !== workspace.path) {
        throw new Rejection('grant_denied');
      }
    }
  }
  const membership = new Map<string, string | undefined>();
  // Do not recover a hidden workspace through another workspace's matching cwd.
  for (const w of registered) for (const id of w.sessionIds) membership.set(id, undefined);
  const byPath = new Map<string, string>();
  const identities=new Map<string,string>();
  const lookup=(path:string)=>{
    if(byPath.has(path))return byPath.get(path);
    if(!identities.size)for(const w of workspaces){
      const id=identify(w.path);
      if(id)identities.set(id,w.id);
    }
    return identities.get(identify(path)??'');
  };
  for (const workspace of workspaces) {
    byPath.set(workspace.path, workspace.id);
    for (const id of workspace.sessionIds) membership.set(id, workspace.id);
  }
  return {
    workspaces: workspaces.map((workspace) => ({ id: workspace.id, path: workspace.path, title: workspace.title })),
    sessions: sessions.items.map((session) => {
      const directory = () => session.cwd ? lookup(session.cwd) : undefined;
      let workspace = membership.has(session.sessionId) ? membership.get(session.sessionId) : directory();
      if (workspace && host.workspaceRegistry.environments && workspace !== directory()) workspace = undefined;
      const projection = session.projections?.values?.title;
      const title = isRecord(projection) ? projection.title : projection;
      return {
        id: session.sessionId, workspace_id: workspace ?? null, path: session.cwd,
        title: typeof title === 'string' ? title : undefined,
        modified_at: Number.isFinite(session.updatedAt) ? new Date(session.updatedAt).toISOString() : undefined,
        running: session.running === true,
      };
    }),
  };
}

async function read(host: Host, sessionId: string, after: number, signal: AbortSignal): Promise<object> {
  const watch = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
  const address = { kind: 'session' as const, sessionId };
  const subscription = host.sessionController.observeEvent({ address }, watch)[Symbol.asyncIterator]();
  try {
    await subscription.next();
    let page = await historyPage(host, sessionId, after, signal);
    if (page.events.length === 0 && after >= 0 && !watch.aborted) {
      try { await subscription.next(); }
      catch (error) { if (!watch.aborted || signal.aborted) throw error; }
      page = await historyPage(host, sessionId, after, signal);
    }
    const state = await host.sessionController.state({ sessionId }, signal);
    return { events: page.events, cursor: page.cursor, more: page.more, running: state.running };
  } finally {
    await subscription.return?.();
  }
}

/**
 * DSH stores runtime-only events and arbitrary properties in its native log.
 * Only these presentation events are safe to send to a paired node. Retain
 * their native display shapes, but assign a separate contiguous wire sequence.
 */
function projectEvent(event: Event): Omit<Event, 'seq'> | undefined {
  if (!isRecord(event.data)) return undefined;
  const data = event.data;
  const turn = displayIndex(data.turn);
  const step = displayIndex(data.step);
  const boundary = { ...(turn === undefined ? {} : { turn }), ...(step === undefined ? {} : { step }) };
  let projected: unknown;
  switch (event.type) {
    case 'user/message': {
      // DSH also persists context injections as user/message with role=user.
      if (!hasSource(data, 'user')) return undefined;
      const message = displayMessage(data, 'user');
      if (!message) return undefined;
      projected = message;
      break;
    }
    case 'assistant/message': {
      if (!hasSource(data.message, 'model')) return undefined;
      const message = displayMessage(data.message, 'assistant');
      if (!message) return undefined;
      projected = { ...boundary, message, stream: [] };
      break;
    }
    case 'turn/start':
    case 'step/start':
    case 'step/end':
      if (turn === undefined || (event.type.startsWith('step/') && step === undefined)) return undefined;
      projected = boundary;
      break;
    case 'turn/end':
      if (turn === undefined) return undefined;
      projected = { turn, reason: {
        kind: isRecord(data.reason) && data.reason.kind === 'completed' ? 'completed' : 'interrupted',
      } };
      break;
    case 'tool/call': {
      const callId = displayId(data.callId);
      const name = toolName(data.name);
      if (!callId || !name) return undefined;
      projected = { ...boundary, callId, name, arguments: '{}' };
      break;
    }
    case 'tool/result': {
      const message = data.message;
      if (!isRecord(message)) return undefined;
      const id = displayId(message.id);
      const callId = displayId(message.toolCallId);
      if (!id || !callId) return undefined;
      const isError = message.isError === true;
      projected = { ...boundary, message: {
        id, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError,
        content: [{ type: 'text', text: isError ? 'Remote tool failed' : 'Remote tool completed' }],
      } };
      break;
    }
    default:
      return undefined;
  }
  return {
    type: event.type, data: projected,
    ...(typeof event.time === 'number' && Number.isFinite(event.time) ? { time: event.time } : {}),
  };
}

function hasSource(value: unknown, kind: 'user' | 'model'): boolean {
  return isRecord(value) && isRecord(value.source) && value.source.kind === kind;
}

function displayIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function displayId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

function toolName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
}

function displayMessage(value: unknown, role: 'user' | 'assistant'): object | undefined {
  if (!isRecord(value) || value.role !== role || !Array.isArray(value.content)) return undefined;
  const id = displayId(value.id);
  if (!id) return undefined;
  const content: object[] = [];
  for (const part of value.content) {
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      content.push({ type: 'text', text: part.text });
    } else if (role === 'assistant' && part.type === 'tool-call') {
      const callId = displayId(part.id);
      const name = toolName(part.name);
      if (callId && name) content.push({ type: 'tool-call', id: callId, name, arguments: '{}' });
    }
  }
  if (content.length === 0) return undefined;
  return { id, role, source: role === 'user' ? { kind: 'user' }
    : { kind: 'model', provider: 'rovewire', model: 'remote' }, content };
}

function pagePresentation(events: Event[], after: number): { events: Event[]; cursor: number; more: boolean } {
  const page: Event[] = [];
  let sequence = -1;
  let bytes = 0;
  let more = false;
  for (const event of events) {
    const projected = projectEvent(event);
    if (!projected) continue;
    sequence++;
    if (sequence <= after) continue;
    const presentation = { seq: sequence, ...projected };
    const size = Buffer.byteLength(JSON.stringify(presentation));
    if (page.length >= PAGE_EVENTS || bytes + size > PAGE_BYTES) {
      if (page.length === 0) throw new RequestError('payload_too_large', 'DSH session event exceeds the page limit');
      more = true;
      break;
    }
    bytes += size;
    page.push(presentation);
  }
  if (after > sequence) throw new RequestError('stale_cursor', 'DSH session event cursor is stale');
  return { events: page, cursor: page.at(-1)?.seq ?? after, more };
}

async function historyPage(host: Host, sessionId: string, after: number, signal: AbortSignal): Promise<{ events: Event[]; cursor: number; more: boolean }> {
  const observation = await host.sessionQuery.observeSession(sessionId, {projectionMode:'none', signal});
  try {
    if (observation.header.origin === 'subagent') throw new RequestError('not_found', 'Ordinary DSH session not found');
    return pagePresentation(observation.events, after);
  } finally { observation[Symbol.dispose](); }
}
