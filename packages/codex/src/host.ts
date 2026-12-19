import {Changes} from './changes.js';
import {join,relative,isAbsolute} from 'node:path';
import {realpathSync} from 'node:fs';
import {registry} from './contract-data.js';
import {manifest,lanes,reads,resources,summary} from './manifest.js';
import {TurnWindow,Windows,idle} from './live-window.js';
import {alias,entry,exchange,receipt,Rejection,respond,status,type LocalExchange} from './session-exchange.js';
import {head,history,importPage} from './history.js';
import {model,models} from './models.js';
import {select,policy,presets} from './permissions.js';
import {active} from './controls.js';
import {messageModes} from './queue.js';
import {all,handle,samePath,slice} from './catalog.js';
import {Reader} from './reader.js';
import {Pool,type Writer} from './writer-pool.js';
import {occupancy} from './occupancy.js';
import {Rpc,type Native} from './rpc.js';
import {Journal} from './journal.js';
import {Feed} from './live.js';
import type {Installation} from './process.js';
type Workspace={root:string;read:string[];write:string[];create:string[]};
export interface Config{host:string;state:string;workspaces:Record<string,Workspace>;known?:string[]}
const domains=new Map<string,{reader:Reader;pool:Pool;feeds:Map<Writer,Feed>}>();
const windows=new Windows();
export class Host{
  readonly capabilities;
  readonly journal;
  readonly domain;
  private inconsistent=false;
  constructor(readonly install:Installation,readonly config:Config){
    const state=realpathSync(config.state);
    const rel=relative(install.home,state);
    if(!rel||(!rel.startsWith('..')&&!isAbsolute(rel)))throw new Rejection('invalid_request');
    const key=process.platform==='win32'?install.home.toLowerCase():install.home;
    if(!domains.has(key))domains.set(key,{reader:new Reader(install),pool:new Pool(),feeds:new Map()});
    this.domain=domains.get(key)!;
    this.journal=new Journal(join(state,alias(config.host,key)+'.sqlite'));
    const settings={scopes:['session']};
    this.capabilities=manifest({host:config.host,version:install.version,adapter:'0.0.1',release:true,
      enabled:[...reads,...resources,'state.wait','session.create','session.release','message.submit','attempt.cancel',
        'interaction.read','interaction.respond','model.list','model.select','reasoning.select','permission.list',
        'permission.select','changes.summary','changes.diff'],content:['text','image'],
      features:{'message.submit':lanes(...messageModes),'model.select':settings,'reasoning.select':settings,'permission.select':settings}});
  }
  async exchange(peer:string,input:unknown){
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
      const write=!['R','K'].includes(registry[op].kind);
      if(this.inconsistent&&write)throw new Rejection('catalog_inconsistent');
      const run=()=>this.run(peer,x,write);
      return write?this.journal.execute(peer,x,run):run();
    });
  }
  private async catalog(peer:string){
    const threads=await all(this.domain.reader,'thread/list',{archived:false,modelProviders:[]});
    this.inconsistent=this.config.known?.some(id=>!threads.some(t=>t.id===id))??false;
    if(this.inconsistent)throw new Rejection('catalog_inconsistent');
    const sessions=[];
    for(const [workspace,w] of Object.entries(this.config.workspaces)){
      if(!w.read.includes(peer))continue;
      for(const thread of threads){
        if(!samePath(thread.cwd,w.root))continue;
        const key=handle(this.config.host,workspace,thread.id);
        sessions.push({thread,session:entry(key,workspace,thread.name??thread.preview??'',!w.write.includes(peer),
          occupancy(this.domain.pool.members.get(thread.id)))});
      }
    }
    return sessions;
  }
  private async open(peer:string,key:string,root:string,x:LocalExchange,prior?:Native){
    const {pool,feeds}=this.domain;
    let feed:Feed;
    const w=await pool.acquire(key,()=>new Rpc(this.install,(method,p,id)=>feed.push(method,p,id)),async w=>{
      feed=new Feed(w,windows);feeds.set(w,feed);w.owner=peer;
      await (w.rpc as Rpc).initialize();
      const info=w.info=prior?await w.rpc.call('thread/resume',{threadId:key}):
        await w.rpc.call('thread/start',{cwd:root,threadSource:'user',ephemeral:false,
          ...(x.body.provider_id?{modelProvider:x.body.provider_id}:{}),...(x.body.model_id?{model:x.body.model_id}:{})});
      if(!samePath(info.thread.cwd,root)||prior&&(info.thread.id!==key||info.modelProvider!==prior.modelProvider)||
        !prior&&x.body.provider_id&&info.modelProvider!==x.body.provider_id)throw new Rejection('stale_binding');
      return info.thread.id;
    },w=>{feeds.get(w)?.close();feeds.delete(w)});
    if(w.owner!==peer)throw new Rejection('session_busy');
    return w;
  }
  private async run(peer:string,x:LocalExchange,write:boolean):Promise<Native>{
    const {op,body,target}=x;
    const {reader,pool,feeds}=this.domain;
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
    if(op==='session.create'||op==='session.bind'){
      const create=op==='session.create',mode=create?'continue':body.mode;
      if(mode==='continue'&&!space.write.includes(peer)||create&&!space.create.includes(peer))throw new Rejection('grant_denied');
      const thread=create?(await this.open(peer,alias(peer,x.request_id),space.root,x)).info.thread:
        (await this.catalog(peer)).find(v=>v.session.native_handle===body.native_handle&&v.session.workspace_id===ws)?.thread;
      if(!thread)throw new Rejection('not_found');
      const id=thread.id, native=handle(this.config.host,ws,id);
      const binding_id=alias(peer,native,mode);
      this.journal.put({id,ws,mode,provider:thread.modelProvider},'binding',peer,binding_id);
      return {receipt:receipt(x),session_id:id,binding_id,mode,session:entry(native,ws,thread.name??thread.preview??'',
        mode==='read',occupancy(pool.members.get(id))),manifest:this.capabilities,view_id:alias(native,peer),persisted:!create,
        head:head(create?[]:await history(reader,id))};
    }
    const binding=this.journal.get('binding',peer,target.session_id);
    const writable=space.write.includes(peer)&&binding?.mode==='continue'&&x.route?.mode==='continue';
    if(!binding||ws!==binding.ws||write&&!writable)throw new Rejection('grant_denied');
    const id=binding.id;
    const w=pool.members.get(id);
    const owner=w?.owner===peer;
    const feed=w&&feeds.get(w);
    const pending=feed?.cards.list()??[];
    const key=['settings',id];
    if(op==='session.release'){
      if(!w)throw new Rejection('release_pending');
      if(!owner)throw new Rejection('grant_denied');
      const done=await w.release();
      this.journal.put({},...key);
      return {occupancy:'external_unknown',receipt:done?receipt(x,'completed',{evidence:{kind:'process_exit',entity_id:target.session_id,
        revision:x.request_id}}):receipt(x,'accepted')};
    }
    if(op==='interaction.read'){
      if(!writable||w&&!owner)throw new Rejection('grant_denied');
      const cards=pending.filter(v=>!body.interaction_id||v.interaction_id===body.interaction_id);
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
    if(op==='live.baseline')return windows.current(id)?.baseline(summary(pending),owner&&writable?pending.map(v=>v.interaction_id):[])??idle();
    if(op==='live.pull')return windows.current(id)?.wait(body)??{rebaseline_required:true,reason:'turn_ended'};
    if(op.startsWith('changes.'))return (feed?.changes??new Changes()).read(x);
    if(op==='state.wait'&&feed)await feed.wait(Number(body.timeout_ms));
    const fresh=w&&!this.journal.get('persisted',id)&&!w.info.thread?.turns?.length&&!w.attempt;
    const t=fresh?w.info.thread:(await reader.call('thread/read',{threadId:id,includeTurns:false})).thread;
    if(t.id!==id||!samePath(space.root,t.cwd)||binding.provider!==t.modelProvider)throw new Rejection('stale_binding');
    const items=fresh?[]:await history(reader,id);
    if(items.length)this.journal.put({saved:true},'persisted',id);
    if(x.route?.import)return importPage(x,items);
    const current=head(items);
    if(x.if_match?.head&&current!==x.if_match.head)throw new Rejection('stale_revision');
    const settings=this.journal.get(...key);
    if(settings?.peer&&(settings.peer!==peer||settings.head!==current||settings.epoch!==this.capabilities.profile_epoch)){
      this.journal.put({},...key);if(write)throw new Rejection('stale_revision');
    }
    const observed=model({...w?.info,...t});
    const permissions=policy(w?.info??{});
    if(op==='state.read'||op==='state.wait'){
      const control=!!owner&&writable&&!!w?.active;
      return status(this.capabilities,current,occupancy(w),writable&&(!w||owner),
        {model:observed,permissions,pending_interactions_summary:summary(pending)},
        {can_steer:control,can_cancel:control,can_release:!!w?.idle&&owner&&writable,can_respond:control&&!!pending.length,
          ...(control?{active_attempt_id:w.attempt,turn_id:w.turn}:{})});
    }
    if(op==='model.list')return models(reader,x,t.modelProvider);
    if(op==='permission.list'){
      await reader.call('permissionProfile/list',{});
      return {has_more:false,items:presets,current:permissions};
    }
    if(op.endsWith('.select')){
      if(w&&!owner||w?.active)throw new Rejection('session_busy');
      const value=op==='permission.select'?permissions:observed;
      if(value.revision!==x.if_match?.entity_revision)throw new Rejection('stale_revision');
      if(body.scope!=='session'||op==='reasoning.select'&&body.model_id!==observed.model_id)throw new Rejection('unsupported_semantics');
      const params=op==='permission.select'?select(body.selection as Native):await models(reader,x,t.modelProvider);
      this.journal.put({peer,head:current,epoch:this.capabilities.profile_epoch,params:{...settings?.params,...params}},...key);
      return {receipt:receipt(x,'accepted'),scope_effect:'session',current:value,revision:value.revision};
    }
    if(op!=='message.submit')throw new Rejection('unsupported_capability');
    const input=(body.content as Native[]).map(part=>{
      if(part.type==='text')return {type:'text',text:part.text,text_elements:[]};
      const media=x.resources?.[part.id] as Native;
      if(part.type!=='image'||!media)throw new Rejection('unsupported_semantics');
      return {type:'image',url:'data:'+media.media_type+';base64,'+media.data};
    });
    if(body.mode==='steer'){
      const writer=active(w,peer,x);
      const turn=writer.turn;
      await writer.write(()=>writer.rpc.call('turn/steer',{threadId:id,expectedTurnId:turn,input}));
      return {receipt:receipt(x,'accepted',{client_message_id:body.client_message_id,attempt_id:writer.attempt,turn_id:turn}),
        placement:'next_step',persistence:'ephemeral'};
    }
    if(body.mode!=='start'||w?.active)throw new Rejection('session_busy');
    const writer=await this.open(peer,id,space.root,x,t);
    return writer.write(async()=>{
      if(writer.active||!fresh&&head(await history(reader,id))!==current)throw new Rejection('stale_revision');
      const window=windows.reserve(id,()=>new TurnWindow(x.request_id,x.request_id));
      writer.attempt=x.request_id;writer.active=true;
      try{
        const {turn}=await writer.rpc.call('turn/start',{threadId:id,input,...settings?.params});
        if(writer.active)writer.turn=window.turn=turn.id;
        this.journal.put({},...key);
        return {receipt:receipt(x,'accepted',{client_message_id:body.client_message_id,attempt_id:x.request_id,turn_id:turn.id})};
      }catch(e){
        windows.delete(id);writer.unknown=true;throw e;
      }
    });
  }
}
