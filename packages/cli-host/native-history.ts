import {localPath,sameShare,workspaceIdentity} from '@rovewire-labs/common/workspace';
import {spawn} from 'node:child_process';
import {existsSync,readdirSync,realpathSync,statSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Installation} from './installation.js';
import {Rejection,type Row} from '@rovewire-labs/common/session-exchange';

export type Transcript = {role:'assistant'|'user';text:string}[];
export type NativeThread = {id:string;cwd:string;title:string;read:()=>Promise<Transcript>};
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

function transcript(path:string,id:string,roots:readonly string[],restricted:boolean){
  const messages:Transcript=[];
  let cwd='';
  if(statSync(path).size>limit)throw unavailable();
  for(const line of readFileSync(path,'utf8').split('\n')){
    if(!line.trim())continue;
    const item=JSON.parse(line);
    if(item.isSidechain||item.isMeta||!['user','assistant'].includes(item.type))continue;
    if(item.sessionId!==id)throw unavailable();
    const path=localPath(item.cwd,process.platform==='win32',roots);
    if(!path)throw unavailable();
    if(!cwd)cwd=historyRoot(path,roots,restricted);
    else if(cwd!==path&&!inWorkspace(path,cwd))throw unavailable();
    const body=item.message?.content;
    const text=typeof body==='string'?body:Array.isArray(body)?body.filter(b=>b?.type==='text').map(b=>b.text).join(''):'';
    if(text)messages.push({role:item.type,text});
  }
  return {cwd,messages};
}

// The owner inventory may suggest local projects outside the current grants.
// Network records always need a known root, even for that inventory.
export function claudeHistory(home:string,allowed?:Set<string>,config?:string,known:readonly string[]=[]){
  const roots=allowed?[...allowed]:known;
  const base=join(config??join(home,'.claude'),'projects');
  const found:NativeThread[]=[];
  if(!existsSync(base))return found;
  for(const dir of readdirSync(base,{withFileTypes:true})){
    if(!dir.isDirectory())continue;
    const folder=join(base,dir.name);
    for(const entry of readdirSync(folder,{withFileTypes:true})){
      const id=entry.name.slice(0,-6);
      if(!entry.isFile()||!entry.name.endsWith('.jsonl')||!uuid.test(id))continue;
      const path=join(folder,entry.name);
      try{
        const {cwd,messages}=transcript(path,id,roots,allowed!==undefined);
        if(cwd&&messages.length)found.push({id,cwd,title:messages[0]!.text.slice(0,128),
          read:async()=>transcript(path,id,[cwd],true).messages});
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
