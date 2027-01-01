import {localPath,sameShare,workspaceIdentity} from '@rovewire-labs/common/workspace';
import {lastMessage,TailIndex,type Bookmarks} from './tail-index.js';
import {TranscriptIndex,source,firstMessage,smallTranscript} from './transcript-index.js';
import {spawn} from 'node:child_process';
import {existsSync,readdirSync,realpathSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import type {Installation} from './installation.js';
import {Rejection,type Row} from '@rovewire-labs/common/session-exchange';

export type Transcript = {role:'assistant'|'user';text:string}[];
export type TranscriptView=Transcript|TranscriptIndex|TailIndex;
export type NativeThread = {id:string;cwd:string;title:string;releaseIndex?:()=>void;
  read:(key?:string,store?:Bookmarks)=>Promise<TranscriptView>};
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const limit=16*1024*1024;
const unavailable=()=>new Rejection('history_unavailable');

export function inWorkspace(candidate:string,root:string){
  const key=workspaceIdentity(candidate,[root]);
  return key!==undefined&&key===workspaceIdentity(root,[root]);
}

function historyRoot(path:string,roots:readonly string[],restricted:boolean){
  const cwd=localPath(realpathSync.native(path),process.platform==='win32',roots);
  if(!cwd||!sameShare(path,cwd)||restricted&&!roots.some(root=>inWorkspace(cwd,root)))throw unavailable();
  return cwd;
}

function parser(id:string,roots:readonly string[],restricted:boolean,expected=''){
  let cwd=expected;
  return {
    get cwd(){return cwd},
    parse(line:string):Transcript[number]|undefined {
      if(!line.trim())return;
      const item=JSON.parse(line);
      if(item.isSidechain||item.isMeta||!['user','assistant'].includes(item.type))return;
      if(item.sessionId!==id)throw unavailable();
      if(!cwd || item.cwd!==cwd) {
        const path=localPath(item.cwd,process.platform==='win32',roots);
        if(!path)throw unavailable();
        if(!cwd)cwd=historyRoot(path,roots,restricted);
        else if(cwd!==path&&!inWorkspace(path,cwd))throw unavailable();
      }
      const body=item.message?.content;
      const text=typeof body==='string'?body:Array.isArray(body)?body.filter(b=>b?.type==='text').map(b=>b.text).join(''):'';
      if(text)return {role:item.type,text};
    },
  };
}

const smallFile=1024*1024;
function thread(path:string,id:string,roots:readonly string[],restricted:boolean):NativeThread|undefined {
  const preview=parser(id,roots,restricted);
  const first=firstMessage(path,preview.parse) ?? lastMessage(path,preview.parse);
  const cwd=preview.cwd;
  if(!first||!cwd)return;
  let window:TailIndex|undefined;
  let previous:TranscriptIndex|undefined;
  let pending:Promise<TranscriptIndex>|undefined;
  let rejected:ReturnType<typeof source>|undefined;
  let generation=0;
  const releaseIndex=()=>{
    generation++;
    previous?.release();
    window?.release();
    window=undefined;
    previous=pending=rejected=undefined;
  };
  async function read(key?:string,store?:Bookmarks):Promise<TranscriptView> {
    const stat=source(path);
    const {parse}=parser(id,[cwd],true,cwd);
    // Direct readers of small fixtures expect an array. Preserve the
    // positions of an already open numbered view as its file grows.
    if(key===undefined && stat.size<=smallFile)return smallTranscript(path,smallFile,parse);
    key??=id;
    if(store && stat.size>=256*1024 && (!previous || store.legacy)) {
      if(pending)releaseIndex();
      // An older journal has message numbers but no byte offsets. Verify
      // those references once before persisting a seekable continuation.
      let migration;
      if(!window && store.legacy && store.load()===undefined) {
        const current=generation;
        const prior=previous?.key===key && previous.canExtend(stat)?previous:undefined;
        const dense=previous?.key===key && previous.matches(stat) ? previous :
          await TranscriptIndex.open(path,key,parse,stat,()=>current!==generation,prior);
        const {prefix,tail:priorTail}=store.legacy;
        if(dense.revision(prefix.count)!==prefix.digest ||
            (priorTail && dense.revision(priorTail.count)!==priorTail.digest))throw unavailable();
        migration={count:dense.length,end:dense.prefixEnd(prefix.count),
          ...(priorTail && {resume:{at:priorTail.count,end:dense.prefixEnd(priorTail.count)}})};
      }
      window=TailIndex.open(path,key,parse,stat,store,window,migration);
      previous=undefined;
      return window;
    }
    if(window)releaseIndex();
    if(rejected && rejected.ino===stat.ino && rejected.dev===stat.dev && rejected.size===stat.size &&
        rejected.mtimeNs===stat.mtimeNs && rejected.ctimeNs===stat.ctimeNs)throw unavailable();
    if(previous?.key===key && previous.matches(stat))return previous;
    if(!pending) {
      const prior=previous?.key===key && previous.canExtend(stat)?previous:undefined;
      if(!prior) {
        previous?.release();
        previous=undefined;
      }
      const current=++generation;
      const cancelled=()=>current!==generation;
      pending=(async()=>{
        const index=await TranscriptIndex.open(path,key,parse,stat,cancelled,prior);
        if(cancelled()) {
          index.release();
          throw unavailable();
        }
        previous=index;
        return index;
      })().finally(()=>{if(!cancelled())pending=undefined});
      void pending.catch(()=>{if(!cancelled() && !prior)rejected=stat});
    }
    const index=await pending;
    if(index.key!==key)throw unavailable();
    if(!index.matches(source(path)))return read(key,store);
    return index;
  }
  return {id,cwd,title:first.text.slice(0,128),read,releaseIndex};
}

// The owner inventory may suggest local projects outside the current grants.
// Network records always need a known root, even for that inventory.
export function claudeHistory(home:string,allowed?:Set<string>,config?:string,known:readonly string[]=[],target?:string){
  const roots=allowed?[...allowed]:known;
  const base=join(config??join(home,'.claude'),'projects');
  const found:NativeThread[]=[];
  if(!existsSync(base))return found;
  for(const dir of readdirSync(base,{withFileTypes:true})){
    if(!dir.isDirectory())continue;
    const folder=join(base,dir.name);
    for(const entry of readdirSync(folder,{withFileTypes:true})){
      const id=entry.name.slice(0,-6);
      if(target && id!==target)continue;
      if(!entry.isFile()||!entry.name.endsWith('.jsonl')||!uuid.test(id))continue;
      const path=join(folder,entry.name);
      try{
        const item=thread(path,id,roots,allowed!==undefined);
        if(item)found.push(item);
      }catch{ /* Ignore malformed, moved or out-of-scope sessions independently. */ }
    }
  }
  return found;
}

// Only list/load in an installation that explicitly enabled native discovery.
// No prompts, credentials negotiation, tool calls or approval decisions.
type AgLaunch = Pick<Installation,'exe'|'home'|'env'>;
type AgTarget = Pick<NativeThread,'id'|'cwd'>;
async function queryAntigravity(install:AgLaunch,roots:readonly string[],restricted:boolean,target?:AgTarget){
  const child=spawn(install.exe,['acp'],{env:install.env,cwd:install.home,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const sessions:NativeThread[]=[],messages:Transcript=[];
  const cursors=new Set<string>();
  let bytes=0,seq=0,remainder='';
  try{
    return await new Promise<{sessions:NativeThread[];messages:Transcript}>((resolve,reject)=>{
      const failed=()=>reject(unavailable());
      const timer=setTimeout(failed,20000);
      child.once('close',()=>{clearTimeout(timer);failed()});
      child.once('error',failed);child.stdin.once('error',failed);child.stdout.once('error',failed);
      const send=(method:string,params:Row)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++seq,method,params})+'\n');
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',(chunk:string)=>{
        try{
          if((bytes+=Buffer.byteLength(chunk))>limit)return failed();
          const lines=(remainder+chunk).split('\n');
          remainder=lines.pop()!;
          for(const line of lines){
            if(!line.trim())continue;
            const r=JSON.parse(line);
            if(r.method){
              if(r.id!=null)return failed();
              if(!target||r.method!=='session/update'||r.params.sessionId!==target.id)continue;
              const u=r.params.update;
              if(u?.content?.type!=='text'||typeof u.content.text!=='string')continue;
              if(u.sessionUpdate==='user_message_chunk'||u.sessionUpdate==='agent_message_chunk')
                messages.push({role:u.sessionUpdate==='user_message_chunk'?'user':'assistant',text:u.content.text});
              continue;
            }
            if(r.id!==seq||!r.result)return failed();
            if(seq===1){
              const caps=r.result.agentCapabilities;
              if(target){
                if(caps?.loadSession!==true)return failed();
                send('session/load',{cwd:target.cwd,sessionId:target.id,mcpServers:[]});
              }else{
                if(!caps?.sessionCapabilities?.list)return failed();
                send('session/list',{});
              }
            }else if(target){
              if(r.result.sessionId!==target.id||!messages.length)return failed();
              return resolve({sessions,messages});
            }else{
              for(const s of r.result.sessions){
                if(!uuid.test(s.sessionId))continue;
                const path=localPath(s.cwd,process.platform==='win32',roots);
                if(!path)continue;
                let cwd;
                try{cwd=historyRoot(path,roots,restricted)}catch{continue}
                const id=s.sessionId;
                sessions.push({id,cwd,title:String(s.title||'Conversation').slice(0,128),
                  read:()=>readAntigravityThread(install,{id,cwd},[cwd])});
              }
              const cursor=r.result.nextCursor;
              if(!cursor)return resolve({sessions,messages});
              if(cursors.has(cursor)||cursors.size>=255)return failed();
              cursors.add(cursor);send('session/list',{cursor});
            }
          }
        }catch{failed()}
      });
      send('initialize',{protocolVersion:1,clientCapabilities:{}});
    });
  }finally{child.stdin.end();child.kill()}
}

export async function antigravityHistory(install:AgLaunch,allowed?:Set<string>,known:readonly string[]=[]){
  const roots=allowed?[...allowed]:known;
  return (await queryAntigravity(install,roots,allowed!==undefined)).sessions;
}

// agy 1.6.4 excludes unresumed headless sessions from its ACP list. Only a
// native ID already bound to this installation and project can be replayed.
// Never accept caller-supplied IDs on the public session protocol.
export async function readAntigravityThread(install:AgLaunch,target:AgTarget,roots:readonly string[]){
  const path=localPath(target.cwd,process.platform==='win32',roots);
  if(!path||!uuid.test(target.id)||!roots.some(root=>inWorkspace(path,root)))throw unavailable();
  const cwd=historyRoot(path,roots,true);
  return (await queryAntigravity(install,roots,true,{id:target.id,cwd})).messages;
}
