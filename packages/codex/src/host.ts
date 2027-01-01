import {workspaceIdentity} from '@rovewire-labs/common/workspace';
import {ensureProject} from './projects.js';
import {Changes} from './changes.js';
import {join,relative,isAbsolute} from 'node:path';
import {realpathSync} from 'node:fs';
import {manifest,lanes,reads,resources,summary} from '@rovewire-labs/common/manifest';
import {TurnWindow,Windows,idle} from '@rovewire-labs/common/live-window';
import {isWrite,alias,entry,exchange,receipt,Rejection,respond,status,toolView,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {head,history,importPage,recentHead,recentCodex} from './history.js';
import {model,models} from './models.js';
import {namedProfile,policy,profiles} from './permissions.js';
import {active} from './controls.js';
import {messageModes,nativeTurn,readQueue} from './queue.js';
import {all,handle,samePath,slice,type ReadApi} from './catalog.js';
import {Reader} from './reader.js';
import {Pool,type Writer} from './writer-pool.js';
import {occupancy} from './occupancy.js';
import {externalOccupancy,probeLock} from './lock-observer.js';
import {Rpc,type Native} from './rpc.js';
import {Journal} from './journal.js';
import {Feed} from './live.js';
import type {Installation} from './process.js';
type Workspace={root:string;read:string[];write:string[];create:string[]};
export interface Config{host:string;state:string;workspaces:Record<string,Workspace>;known?:string[];register_projects?:boolean}
const domains=new Map<string,{reader:Reader;pool:Pool;feeds:Map<Writer,Feed>}>();
const windows=new Windows();
const DEFAULT_FORK_TITLE='未命名会话';
// Allow for Writer.release's 3s graceful and 2s forced drain.
const DRAIN_WAIT=6000;
// Cover the 8s lock probe without waiting for a full history RPC deadline.
const RELEASE_OBSERVATION_WAIT=10000;
// Only check before dispatch. After a native mutation was sent its journal
// outcome must be preserved even when the requesting connection has gone.
function checkDeadline(signal?:AbortSignal){
  if(signal?.aborted)throw new Rejection('timeout');
}
// Check each page and any follow-up RPC (including project/create) without
// attaching a request's deadline to a pooled reader or writer.
function preflight(api:ReadApi,signal?:AbortSignal):ReadApi{
  if(!signal)return api;
  return {call(method,params){
    checkDeadline(signal);
    return api.call(method,params);
  }};
}
function observeWithin<T>(work:Promise<T>,ms:number,fallback:T){
  return new Promise<T>(resolve=>{
    const timer=setTimeout(()=>resolve(fallback),ms);
    const finish=(value:T)=>{clearTimeout(timer);resolve(value)};
    void work.then(finish,()=>finish(fallback));
  });
}
function exitWithin(exited:Promise<void>){
  return observeWithin(exited.then(()=>true),DRAIN_WAIT,false);
}
function sourceTitle(thread:Native|undefined){
  const name=typeof thread?.name==='string'?thread.name:'';
  if(name.trim())return name;
  const preview=typeof thread?.preview==='string'?thread.preview:'';
  return preview.trim()?preview:'';
}
export class Host{
  readonly capabilities;
  readonly journal;
  readonly domain;
  private inconsistent=false;
  constructor(readonly install:Installation,readonly config:Config){
    const state=realpathSync(config.state);
    const rel=relative(install.home,state);
    if(!rel||(!rel.startsWith('..')&&!isAbsolute(rel)))throw new Rejection('invalid_request');
    const home=process.platform==='win32'?install.home.toLowerCase():install.home;
    const key=install.sharedEndpoint?JSON.stringify([home,install.sharedEndpoint]):home;
    if(!domains.has(key))domains.set(key,{reader:new Reader(install),pool:new Pool(),feeds:new Map()});
    this.domain=domains.get(key)!;
    this.journal=new Journal(join(state,alias(config.host,home)+'.sqlite'));
    const settings={scopes:['session']};
    const submit=lanes(...messageModes);
    for(const lane of submit.placements)if(lane.mode==='queue'){
      lane.persistence='durable';
      lane.requires_turn=true;
    }
    this.capabilities=manifest({host:config.host,version:install.version,adapter:'0.0.1',release:true,
      enabled:[...reads,...resources,'state.wait','session.create','session.fork_latest','session.release','message.submit','queue.update','attempt.cancel',
        'interaction.read','interaction.respond','model.list','model.select','reasoning.select','permission.list',
        'permission.select','changes.summary','changes.diff'],content:['text','image'],
      features:{'message.submit':submit,'queue.update':{modes:['edit','remove']},'model.select':settings,'reasoning.select':settings,'permission.select':settings}});
  }
  async close(){
    // The shared app-server belongs to its desktop. Only retire our own
    // idle writers and relays, including one already in its cooldown drain.
    const writers=[...this.domain.pool.members.values()].filter(w=>w.idle||w.draining);
    await Promise.all([this.domain.reader.close(),...writers.map(async w=>{
      const exited=w.draining?await exitWithin(w.rpc.exited):await w.release();
      if(!exited)throw new Rejection('release_pending');
    })]);
  }
  async exchange(peer:string,input:unknown,signal?:AbortSignal){
    const x=exchange(input);
    return respond(x,async()=>{
      const {op,body}=x;
      if(op==='host.describe')return {hosts:[this.capabilities],failures:[]};
      if(op==='request.lookup'){
        const prior=this.journal.get('result',peer,String(body.original_request_id));
        if(!prior)return {found:false};
        if(x.route?.digest!==prior.digest)throw new Rejection('conflict');
        if(!prior.result)throw new Rejection(prior.code??'outcome_unknown');
        return {found:true,receipt:prior.result.receipt,result:prior.result};
      }
      if(!this.capabilities.operations[op]?.enabled)throw new Rejection('unsupported_capability');
      if(x.if_match&&x.if_match.profile_epoch!==this.capabilities.profile_epoch)throw new Rejection('stale_revision');
      const write=isWrite(op);
      if(this.inconsistent&&write)throw new Rejection('catalog_inconsistent');
      const run=()=>this.run(peer,x,write,signal);
      return write?this.journal.execute(peer,x,run):run();
    });
  }
  private async presence(thread:Native,w?:Writer){
    // A relay in cooldown holds no exclusive lease on the shared server.
    // Only report idle when the server confirms it and the relay is quiet.
    if(this.install.sharedEndpoint&&(!w||w.idle&&!w.draining)){
      if(thread.status?.type==='idle')return 'detached_idle';
      if(thread.status?.type==='active')return 'managed_active';
    }
    return occupancy(this.install.home,String(thread.id),w);
  }
  // The native lineage field is authoritative. A journal entry written when
  // this adapter creates a fork supplies the source title without another RPC,
  // and the catalog snapshot resolves parent titles when it already contains them.
  private async forkedFrom(thread:Native,known?:Map<string,Native>):Promise<Native|undefined>{
    const id=String(thread.id??'');
    const saved=this.journal.get('fork-origin',id);
    const nativeParent=typeof thread.forkedFromId==='string'?thread.forkedFromId:'';
    const parentId=nativeParent||(typeof saved?.native_id==='string'?saved.native_id:'');
    if(!nativeParent&&!saved)return undefined;
    let title='';
    if(nativeParent&&!saved?.title){
      const parent=known?.get(nativeParent);
      if(parent)title=sourceTitle(parent);
      else try{title=sourceTitle((await this.domain.reader.call('thread/read',{threadId:nativeParent,includeTurns:false})).thread)}catch{}
    }
    if(!title&&typeof saved?.title==='string')title=saved.title;
    title=title.trim()||DEFAULT_FORK_TITLE;
    return {title,...(parentId?{native_id:parentId}:{})};
  }
  private async releasedOccupancy(id:string):Promise<string>{
    if(this.install.sharedEndpoint){
      try{
        const {thread}=await this.domain.reader.call('thread/read',{threadId:id,includeTurns:false});
        if(thread.status?.type==='idle')return 'detached_idle';
        if(thread.status?.type==='active')return 'managed_active';
      }catch{}
    }
    return externalOccupancy(await probeLock(this.install.home,id));
  }
  async inventory(){
    const reader=this.domain.reader;
    const threads=await all(reader,'thread/list',{archived:false,currentAccountOnly:true,modelProviders:[]});
    const projects=await all(reader,'project/list',{});
    return [...threads.map(t=>({path:t.cwd,count:1})),
      ...projects.flatMap(p=>p.roots.map((r:Native)=>({path:r.path,count:0})))];
  }
  private async catalog(peer:string,reader:ReadApi=this.domain.reader){
    if(!Object.values(this.config.workspaces).some(w=>w.read.includes(peer)))return [];
    const threads=await all(reader,'thread/list',{
      archived:false,currentAccountOnly:true,modelProviders:[]
    });
    this.inconsistent=this.config.known?.some(id=>!threads.some(t=>t.id===id))??false;
    if(this.inconsistent)throw new Rejection('catalog_inconsistent');
    const roots=Object.values(this.config.workspaces).filter(w=>w.read.includes(peer)).map(w=>w.root);
    const identities=new Map<string,string|undefined>();
    const keyFor=(path:string)=>{
      if(!identities.has(path))identities.set(path,workspaceIdentity(path,roots));
      return identities.get(path);
    };
    const byId=new Map<string,Native>(threads.map(t=>[String(t.id),t]));
    const visible=new Set<string>();
    for(const [,w] of Object.entries(this.config.workspaces)){
      if(!w.read.includes(peer))continue;
      const identity=keyFor(w.root);
      if(!identity)continue;
      for(const thread of threads)if(keyFor(thread.cwd)===identity)visible.add(String(thread.id));
    }
    // Probe each visible thread once and in parallel before assembling entries.
    const presence=new Map<string,string>();
    const origins=new Map<string,Native|undefined>();
    await Promise.all([...visible].map(async id=>{
      const thread=byId.get(id)!;
      const [where,from]=await Promise.all([this.presence(thread,this.domain.pool.members.get(id)),this.forkedFrom(thread,byId)]);
      presence.set(id,where);origins.set(id,from);
    }));
    const sessions=[];
    for(const [workspace,w] of Object.entries(this.config.workspaces)){
      if(!w.read.includes(peer))continue;
      const identity=keyFor(w.root);
      if(!identity)continue;
      for(const thread of threads){
        if(keyFor(thread.cwd)!==identity)continue;
        const key=handle(this.config.host,workspace,thread.id);
        const from=origins.get(String(thread.id));
        sessions.push({thread,session:{...entry(key,workspace,thread.name??thread.preview??'',!w.write.includes(peer),
          presence.get(String(thread.id))??'external_unknown'),...(from?{forked_from:from}:{})}});
      }
    }
    return sessions;
  }
  private async open(peer:string,key:string,root:string,x:LocalExchange,signal?:AbortSignal,prior?:Native){
    const {pool,feeds}=this.domain;
    let feed:Feed;
    const create=()=>{
      // Pool acquisition may first have waited for another writer to exit.
      checkDeadline(signal);
      return new Rpc(this.install,(method,p,id)=>{
        // The desktop can be subscribed to the same thread. Never answer its approvals.
        if(this.install.sharedEndpoint&&id!==undefined&&(!feed.writer.active||
            p.threadId!==feed.writer.key||!p.turnId||p.turnId!==feed.writer.turn))return;
        feed.push(method,p,id);
      });
    };
    const start=async(w:Writer)=>{
      feed=new Feed(w,windows,!!this.install.sharedEndpoint);feeds.set(w,feed);w.owner=peer;
      const register=!prior&&this.config.register_projects===true;
      await (w.rpc as Rpc).initialize(true);
      checkDeadline(signal);
      const projectId=register?await ensureProject(preflight(w.rpc,signal),root):undefined;
      if(register)checkDeadline(signal);
      const info=w.info=prior?await w.rpc.call('thread/resume',{threadId:key}):
        await w.rpc.call('thread/start',{cwd:root,threadSource:'user',ephemeral:false,...(projectId?{projectId}:{}),
          ...(x.body.provider_id?{modelProvider:x.body.provider_id}:{}),...(x.body.model_id?{model:x.body.model_id}:{})});
      if(!samePath(info.thread.cwd,root)||prior&&(info.thread.id!==key||info.modelProvider!==prior.modelProvider)||
        !prior&&x.body.provider_id&&info.modelProvider!==x.body.provider_id)throw new Rejection('stale_binding');
      return info.thread.id;
    };
    const cleanup=(w:Writer)=>{feeds.get(w)?.close();feeds.delete(w)};
    let w:Writer|undefined;
    for(let attempt=0;!w;attempt++){
      checkDeadline(signal);
      try{w=await pool.acquire(key,create,start,cleanup)}
      catch(error){
        if(attempt>0||!(error instanceof Rejection)||error.message!=='release_pending')throw error;
        const pending=pool.members.get(key);
        // A normal idle-cooldown release is already on its way out. Wait for
        // that child to close, then acquire its replacement; writing into the
        // gap must not surface release_pending (an unknown-effect error).
        // Unknown writers and a drain that misses its deadline keep the
        // original error because a second writer could not safely start yet.
        if(pending?.unknown)throw error;
        if(pending?.draining&&!await exitWithin(pending.rpc.exited))throw error;
      }
    }
    if(w.owner!==peer)throw new Rejection('session_busy');
    return w;
  }
  private async run(peer:string,x:LocalExchange,write:boolean,signal?:AbortSignal):Promise<Native>{
    checkDeadline(signal);
    const {op,body,target}=x;
    const {pool,feeds}=this.domain;
    const reader=write?preflight(this.domain.reader,signal):this.domain.reader;
    if(op.startsWith('catalog.')){
      const selected=(id:string)=>!Array.isArray(body.workspace_ids)||body.workspace_ids.includes(id);
      const entries=(await this.catalog(peer)).map(v=>v.session).filter(v=>selected(v.workspace_id)&&
        v.title.toLowerCase().includes(String(body.query??'').toLowerCase()));
      return {...slice(x,entries,'sessions'),workspaces:Object.entries(this.config.workspaces)
        .filter(([id,w])=>w.read.includes(peer)&&selected(id)).map(([id])=>({workspace_id:id,label:id}))};
    }
    const ws=target.workspace_id;
    const space=this.config.workspaces[ws];
    if(!space?.read.includes(peer))throw new Rejection('grant_denied');
    // An RPC can outlive the workspace configuration that authorized it.
    // Never continue a scan with a newly installed grant, even for the same ID.
    const checkRead=()=>{
      checkDeadline(signal);
      if(this.config.workspaces[ws]!==space||!space.read.includes(peer))throw new Rejection('grant_denied');
    };
    const scopedReader:ReadApi={call(method,params){
      checkRead();
      return reader.call(method,params);
    }};
    if(op==='session.create'||op==='session.bind'){
      const create=op==='session.create',mode=create?'continue':body.mode;
      if(mode==='continue'&&!space.write.includes(peer)||create&&!space.create.includes(peer))throw new Rejection('grant_denied');
      const thread=create?(await this.open(peer,alias(peer,x.request_id),space.root,x,signal)).info.thread:
        (await this.catalog(peer,reader)).find(v=>v.session.native_handle===body.native_handle&&v.session.workspace_id===ws)?.thread;
      if(!thread)throw new Rejection('not_found');
      const id=thread.id, native=handle(this.config.host,ws,id);
      const binding_id=alias(peer,native,mode);
      const current=create?head([]):(await recentHead(scopedReader,id,signal)).head;
      if(!create)checkRead();
      this.journal.put({id,ws,mode,provider:thread.modelProvider},'binding',peer,binding_id);
      const [where,from]=await Promise.all([this.presence(thread,pool.members.get(id)),this.forkedFrom(thread)]);
      return {receipt:receipt(x),session_id:id,binding_id,mode,session:{...entry(native,ws,thread.name??thread.preview??'',
        mode==='read',where),...(from?{forked_from:from}:{})},manifest:this.capabilities,view_id:alias(native,peer),persisted:!create,
        head:current};
    }
    const binding=this.journal.get('binding',peer,target.session_id);
    const writable=space.write.includes(peer)&&binding?.mode==='continue'&&x.route?.mode==='continue';
    if(!binding||ws!==binding.ws||write&&!writable)throw new Rejection('grant_denied');
    const id=binding.id;
    // A start against an externally locked thread fails before any native
    // process is spawned. Free or unknown probes still attempt a normal
    // resume, whose refusal maps to external_locked as well.
    if(op==='message.submit'&&body.mode==='start'&&!pool.members.get(id)&&!this.install.sharedEndpoint&&
      await probeLock(this.install.home,id)==='locked')throw new Rejection('external_locked');
    if(op==='session.fork_latest'){
      if(!space.create.includes(peer))throw new Rejection('grant_denied');
      const sourceId=id;
      // Only read the source through the Reader: never acquire its writer,
      // resume it or interrupt any turn it may be running elsewhere.
      let turns:Native[];
      try{turns=await all(reader,'thread/turns/list',{threadId:sourceId,sortDirection:'asc',itemsView:'summary'})}
      catch(error){
        checkDeadline(signal);
        // A thread created moments ago has no persisted history the Reader can
        // enumerate; it cannot have a completed turn either. Reject before
        // opening a writer. Other read failures keep their original code.
        const owned=pool.members.get(sourceId);
        const cached=owned?.info.thread?.turns;
        if(owned&&(!Array.isArray(cached)||!cached.some((t:Native)=>t?.status==='completed')))
          throw new Rejection('unsupported_semantics');
        throw error;
      }
      checkDeadline(signal);
      let anchor:Native|undefined;
      for(let i=turns.length-1;i>=0;i--){
        const turn=turns[i];
        if(turn?.status==='completed'&&typeof turn.id==='string'&&turn.id){anchor=turn;break}
      }
      if(!anchor)throw new Rejection('unsupported_semantics');
      let source:Native|undefined;
      try{source=(await reader.call('thread/read',{threadId:sourceId,includeTurns:false})).thread}catch{}
      const inherited=sourceTitle(source);
      let forkFeed:Feed;
      checkDeadline(signal);
      const writer=await pool.acquire(alias('fork',peer,x.request_id),()=>{
        checkDeadline(signal);
        return new Rpc(this.install,(method,p,id)=>{
          if(this.install.sharedEndpoint&&id!==undefined&&(!forkFeed.writer.active||
              p.threadId!==forkFeed.writer.key||!p.turnId||p.turnId!==forkFeed.writer.turn))return;
          forkFeed.push(method,p,id);
        });
      },async w=>{
        forkFeed=new Feed(w,windows,!!this.install.sharedEndpoint);feeds.set(w,forkFeed);w.owner=peer;
        await (w.rpc as Rpc).initialize(true);
        checkDeadline(signal);
        const info=w.info=await (w.rpc as Rpc).call('thread/fork',{threadId:sourceId,lastTurnId:anchor.id,ephemeral:false,excludeTurns:true});
        if(typeof info?.thread?.id!=='string'||!info.thread.id||info.thread.id===sourceId||!samePath(info.thread.cwd,space.root))
          throw new Rejection('outcome_unknown');
        return info.thread.id;
      },w=>{feeds.get(w)?.close();feeds.delete(w)});
      // Native creation succeeded. A failed observation cannot prove that
      // nothing happened, and a disconnected requester may still look it up.
      try{
        const newId=writer.key;
        const info=writer.info;
        const fresh=info.thread as Native;
        const native=handle(this.config.host,ws,newId);
        const newBinding=alias(peer,native,'continue');
        const provider=info.modelProvider??fresh.modelProvider??binding.provider;
        this.journal.put({id:newId,ws,mode:'continue',provider},'binding',peer,newBinding);
        this.journal.put({title:inherited||DEFAULT_FORK_TITLE,native_id:sourceId},'fork-origin',newId);
        // A fork already owns durable history; never treat it as a fresh empty thread.
        this.journal.put({saved:true},'persisted',newId);
        const from=await this.forkedFrom(fresh);
        const where=await this.presence(fresh,writer);
        const current=await recentHead(this.domain.reader,newId);
        return {receipt:receipt(x),session_id:newId,binding_id:newBinding,mode:'continue',
          session:{...entry(native,ws,sourceTitle(fresh)||inherited||DEFAULT_FORK_TITLE,false,where),
            ...(from?{forked_from:from}:{})},
          manifest:this.capabilities,view_id:alias(native,peer),persisted:true,head:current.head,parent_session_id:sourceId};
      }catch{throw new Rejection('outcome_unknown')}
    }
    if(op==='state.wait'){
      const read=()=>this.run(peer,{...x,op:'state.read'},false,signal);
      const deadline=performance.now()+Math.min(Number(body.timeout_ms),25000);
      const prior=pool.members.get(id);
      const events=prior&&feeds.get(prior);
      const revision=events?.revision;
      const state=await read();
      // The relay may have retired or received an event while reading history.
      // Never subscribe to an obsolete feed or miss an already visible change.
      if(prior!==pool.members.get(id))return read();
      if(!events||prior?.draining||state.revision!==body.after||state.state!=='busy'||
          state.pending_interactions_summary.blocking)return state;
      const remaining=deadline-performance.now();
      if(remaining<=0)return state;
      if(events.revision===revision)await events.wait(remaining,signal);
      return read();
    }
    const w=pool.members.get(id);
    const owner=w?.owner===peer;
    const feed=w&&feeds.get(w);
    const key=['settings',id];
    if(op==='session.release'){
      if(!w)throw new Rejection('release_pending');
      if(!owner)throw new Rejection('grant_denied');
      // The pool retains a draining writer until close. A signal or a drain
      // deadline is not process-exit evidence.
      if(!await w.release())throw new Rejection('release_pending');
      this.journal.put({},...key);
      const where=await observeWithin(this.releasedOccupancy(id),RELEASE_OBSERVATION_WAIT,'external_unknown');
      return {occupancy:where,receipt:receipt(x,'completed',{evidence:{kind:'process_exit',entity_id:target.session_id,
        revision:x.request_id}})};
    }
    if(op==='interaction.read'){
      if(!writable||w&&!owner)throw new Rejection('grant_denied');
      const cards=(feed?.cards.list()??[]).filter(v=>!body.interaction_id||v.interaction_id===body.interaction_id);
      if(body.interaction_id&&!cards.length)throw new Rejection('interaction_expired');
      return {pending:cards};
    }
    if(op==='interaction.respond'){
      if(!owner||!feed)throw new Rejection('interaction_expired');
      feed.cards.respond(x);return {receipt:receipt(x,'accepted')};
    }
    if(op==='attempt.cancel'){
      const writer=active(w,peer,x);
      const {attempt,turn}=writer;
      await writer.write(()=>writer.rpc.call('turn/interrupt',{threadId:id,turnId:turn}));
      return {receipt:receipt(x,'accepted',{attempt_id:attempt,turn_id:turn})};
    }
    if(op==='live.baseline'){
      const pending=feed?.cards.list()??[];
      return toolView(windows.current(id)?.baseline(summary(pending),owner&&writable?pending.map(v=>v.interaction_id):[])??idle(),writable);
    }
    if(op==='live.pull'){
      const result=await windows.current(id)?.wait(body,signal)??{rebaseline_required:true,reason:'turn_ended'};
      checkRead();
      return toolView(result,writable&&space.write.includes(peer));
    }
    if(op.startsWith('changes.'))return (feed?.changes??new Changes()).read(x);
    const persisted=this.journal.get('persisted',id);
    const fresh=w&&!persisted&&!w.info.thread?.turns?.length&&!w.attempt;
    const t=fresh?w.info.thread:(await reader.call('thread/read',{threadId:id,includeTurns:false})).thread;
    if(t.id!==id||!samePath(t.cwd,space.root)||binding.provider!==t.modelProvider)throw new Rejection('stale_binding');
    if(x.route?.import){
      const result:Native=!fresh&&x.route.native_window===4
        ?await recentCodex(x,scopedReader,id,this.journal,checkRead,signal)
        :await importPage(x,fresh?[]:await history(scopedReader,id,signal),signal);
      checkRead();
      if(!persisted&&(result.records?.length||Number(result.checkpoint?.extent)>0))this.journal.put({saved:true},'persisted',id);
      return toolView(result,writable&&space.write.includes(peer));
    }
    const revision=async()=>{
      if(fresh)return head([]);
      const observed=await recentHead(scopedReader,id,signal);
      checkRead();
      if(!persisted&&observed.length)this.journal.put({saved:true},'persisted',id);
      return observed.head;
    };
    // Listing options depends on the bound provider, not on every turn.
    // Respect an explicit head precondition if one was supplied.
    if(op==='model.list'||op==='permission.list'){
      if(x.if_match?.head&&x.if_match.head!==await revision())throw new Rejection('stale_revision');
      const result=op==='model.list'?await models(scopedReader,x,t.modelProvider):
        {has_more:false,items:await profiles(scopedReader),current:policy(w?.info??{})};
      checkRead();
      return result;
    }
    const current=await revision();
    const shared=this.install.sharedEndpoint&&!w?.active&&t.status?.type==='active'
      ?await nativeTurn(reader,id):undefined;
    const duringTurn=op==='message.submit'&&(body.mode==='steer'||body.mode==='queue');
    // A stream can advance between keystrokes. Pin both operations to the
    // active attempt. Starting a new turn still requires the current native tail.
    if(!duringTurn&&x.if_match?.head&&current!==x.if_match.head)throw new Rejection('stale_revision');
    checkDeadline(signal);
    const settings=this.journal.get(...key);
    // A read from another binding cannot discard the writer's pending choices.
    if(write&&settings?.peer&&(settings.peer!==peer||settings.head!==current||settings.epoch!==this.capabilities.profile_epoch)){
      this.journal.put({},...key);throw new Rejection('stale_revision');
    }
    if(op==='state.read'){
      const queue=writable&&(w&&!w.draining||this.install.sharedEndpoint&&t.status?.type!=='notLoaded')&&!fresh?
        await readQueue(this.install.sharedEndpoint?reader:w?.rpc??reader,id):undefined;
      const from=await this.forkedFrom(t);
      const where=shared?'managed_active':await this.presence(t,this.install.sharedEndpoint&&w?.draining?undefined:w);
      const lineage=from?{forked_from:from}:{};
      // Finish every native read before taking a synchronous control snapshot:
      // turn/completed can clear the current turn at any await.
      checkRead();
      const pending=feed?.cards.list()??[];
      const observed=model({...w?.info,...t});
      const permissions=policy(w?.info??{});
      const control=!!owner&&writable&&!!w?.active&&!!w.turn;
      if(shared)return status(this.capabilities,current,'managed_active',false,
        {model:observed,permissions,...(queue?{queue}:{}),...lineage},{...shared,can_steer:writable&&(!w||owner)});
      return status(this.capabilities,current,where,writable&&(!w||owner),
        {model:observed,permissions,...(queue?{queue}:{}),pending_interactions_summary:summary(pending),...lineage},
        {can_steer:control,can_cancel:control,can_release:!this.install.sharedEndpoint&&!!w?.idle&&!w.draining&&owner&&writable,can_respond:control&&!!pending.length,
          ...(control?{active_attempt_id:w.attempt,turn_id:w.turn}:{})});
    }
    const observed=model({...w?.info,...t});
    const permissions=policy(w?.info??{});
    if(op.endsWith('.select')){
      if(shared||w&&!owner||w?.active)throw new Rejection('session_busy');
      const value=op==='permission.select'?permissions:observed;
      if(value.revision!==x.if_match?.entity_revision)throw new Rejection('stale_revision');
      // Codex applies these together on turn/start. Effort belongs to the
      // pending model even while state.read still reports the active model.
      const intended=settings?.params?.model??observed.model_id;
      if(body.scope!=='session'||op==='reasoning.select'&&body.model_id!==intended)throw new Rejection('unsupported_semantics');
      const selected=op==='permission.select'?await namedProfile(reader,body.selection as Native):await models(reader,x,t.modelProvider);
      checkDeadline(signal);
      const params:Native={...settings?.params,...selected};
      if(op==='model.select'&&params.model!==intended)delete params.effort;
      this.journal.put({peer,head:current,epoch:this.capabilities.profile_epoch,params},...key);
      return {receipt:receipt(x,'accepted'),scope_effect:'session',current:value,revision:value.revision};
    }
    if(op==='queue.update'){
      const queue=await readQueue(w?preflight(w.rpc,signal):reader,id);
      checkDeadline(signal);
      const queued=queue.items.find(i=>i.queue_id===body.item_id);
      if(queue.queue_revision!==x.if_match?.queue_revision||!queued)throw new Rejection('stale_revision');
      if(body.action==='edit'&&queued.truncated)throw new Rejection('unsupported_semantics');
      if(body.action!=='remove'&&body.action!=='edit')throw new Rejection('unsupported_semantics');
      const input=(body.content as Native[]|undefined)?.map(part=>{
        if(part.type!=='text')throw new Rejection('unsupported_semantics');
        return {type:'text',text:part.text,text_elements:[]};
      });
      const writer=await this.open(peer,id,space.root,x,signal,t);
      return writer.write(async()=>{
        const latest=await readQueue(preflight(writer.rpc,signal),id);
        checkDeadline(signal);
        if(latest.queue_revision!==queue.queue_revision)throw new Rejection('stale_revision');
        const result=await writer.rpc.call(body.action==='remove'?'thread/queue/delete':'thread/queue/update',
          {threadId:id,queuedSubmissionId:body.item_id,...(input?{input}:{})});
        if(body.action==='remove'&&!result.deleted)throw new Rejection('stale_revision');
        try{return {receipt:receipt(x),queue_revision:(await readQueue(writer.rpc,id)).queue_revision}}
        catch{throw new Rejection('outcome_unknown')}
      });
    }
    if(op!=='message.submit')throw new Rejection('unsupported_capability');
    const input=(body.content as Native[]).map(part=>{
      if(part.type==='text')return {type:'text',text:part.text,text_elements:[]};
      const media=x.resources?.[part.id] as Native;
      if(part.type!=='image'||!media)throw new Rejection('unsupported_semantics');
      return {type:'image',url:'data:'+media.media_type+';base64,'+media.data};
    });
    if(duringTurn&&shared&&(shared.turn_id!==x.if_match?.turn_id||shared.active_attempt_id!==x.if_match?.attempt_id))
      throw new Rejection('stale_revision');
    if(body.mode==='steer'){
      const writer=shared?await this.open(peer,id,space.root,x,signal,t):active(w,peer,x);
      const turn=shared?.turn_id??writer.turn;
      const attempt=shared?.active_attempt_id??writer.attempt;
      checkDeadline(signal);
      await writer.write(()=>writer.rpc.call('turn/steer',{threadId:id,expectedTurnId:turn,
        clientUserMessageId:body.client_message_id,input}));
      return {receipt:receipt(x,'accepted',{client_message_id:body.client_message_id,attempt_id:attempt,turn_id:turn}),
        placement:'next_step',persistence:'ephemeral'};
    }
    if(body.mode==='queue'){
      const writer=shared?await this.open(peer,id,space.root,x,signal,t):active(w,peer,x);
      return writer.write(async()=>{
        const queue=await readQueue(w?preflight(w.rpc,signal):reader,id);
        if(queue.queue_revision!==x.if_match?.queue_revision)throw new Rejection('stale_revision');
        const now=await nativeTurn(preflight(writer.rpc,signal),id);
        if(!now||now.turn_id!==x.if_match?.turn_id)throw new Rejection('stale_revision');
        checkDeadline(signal);
        const result=await writer.rpc.call('thread/queue/add',{threadId:id,input,clientUserMessageId:body.client_message_id});
        return {receipt:receipt(x,'queued',{client_message_id:body.client_message_id}),
          queue_id:result.queuedSubmission.id,placement:'next_turn',persistence:'durable'};
      });
    }
    if(body.mode!=='start'||w?.active)throw new Rejection('session_busy');
    if(this.install.sharedEndpoint&&t.status?.type==='active'&&!w?.active)throw new Rejection('external_locked');
    const writer=await this.open(peer,id,space.root,x,signal,t);
    return writer.write(async()=>{
      if(writer.active||!fresh&&(await recentHead(reader,id,signal)).head!==current)throw new Rejection('stale_revision');
      if(!fresh){
        const queue=await readQueue(preflight(writer.rpc,signal),id);
        if(queue.items.length&&body.acknowledged_queue_revision!==queue.queue_revision)
          throw new Rejection('stale_revision');
      }
      if(this.install.sharedEndpoint&&!fresh){
        const {thread}=await reader.call('thread/read',{threadId:id,includeTurns:false});
        if(thread.status?.type==='active')throw new Rejection('external_locked');
      }
      checkDeadline(signal);
      const window=windows.reserve(id,()=>new TurnWindow(x.request_id,x.request_id));
      const previousAttempt=writer.attempt;
      writer.attempt=x.request_id;writer.active=true;
      let replied=false;
      try{
        const {turn}=await writer.rpc.call('turn/start',{threadId:id,input,clientUserMessageId:body.client_message_id,...settings?.params});
        replied=true;
        if(writer.active)writer.turn=window.turn=turn.id;
        this.journal.put({},...key);
        return {receipt:receipt(x,'accepted',{client_message_id:body.client_message_id,attempt_id:x.request_id,turn_id:turn.id})};
      }catch(e){
        // Only a native invalid-params refusal (-32602) before any observed start is safe to roll back.
        if(!replied&&e instanceof Rejection&&e.message==='invalid_request'&&
            writer.active&&!writer.turn&&windows.current(id)===window){
          writer.active=false;writer.attempt=previousAttempt;
        }else writer.unknown=true;
        windows.delete(id);throw e;
      }
    });
  }
}
