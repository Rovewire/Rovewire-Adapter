import {localPath,sameWorkspace} from '@rovewire-labs/common/workspace';
import {spawn} from 'node:child_process';
import {existsSync,readdirSync,realpathSync,statSync,readFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import type {Installation} from './installation.js';
import {Rejection,type Row} from '@rovewire-labs/common/session-exchange';

export type Transcript = {role:'assistant'|'user';text:string}[];
export type NativeThread = {id:string;cwd:string;title:string;read:()=>Promise<Transcript>};
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const limit=16*1024*1024;
const unavailable=()=>new Rejection('history_unavailable');

function transcript(path:string,id:string,allowed?:Set<string>){
  const messages:Transcript=[];
  let cwd='';
  if(statSync(path).size>limit)throw unavailable();
  for(const line of readFileSync(path,'utf8').split('\n')){
    if(!line.trim())continue;
    const item=JSON.parse(line);
    if(item.isSidechain||item.isMeta||!['user','assistant'].includes(item.type))continue;
    if(item.sessionId!==id||!isAbsolute(item.cwd))throw unavailable();
    const path=localPath(item.cwd);
    if(!path)throw unavailable();
    if(!cwd){
      cwd=realpathSync.native(path);
      if(allowed&&![...allowed].some(a=>sameWorkspace(a,cwd)))throw unavailable();
    }else if(cwd!==path&&!sameWorkspace(cwd,path))throw unavailable();
    const body=item.message?.content;
    const text=typeof body==='string'?body:Array.isArray(body)?body.filter(b=>b?.type==='text').map(b=>b.text).join(''):'';
    if(text)messages.push({role:item.type,text});
  }
  return {cwd,messages};
}

export function claudeHistory(home:string,allowed?:Set<string>,config?:string){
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
        const {cwd,messages}=transcript(path,id,allowed);
        if(cwd&&messages.length)found.push({id,cwd,title:messages[0]!.text.slice(0,128),
          read:async()=>transcript(path,id,new Set([cwd])).messages});
      }catch{ /* Ignore malformed, moved or out-of-scope sessions independently. */ }
    }
  }
  return found;
}

// Only list/load in an installation that explicitly enabled native discovery.
// No prompts, credentials negotiation, tool calls or approval decisions.
export async function antigravityHistory(install:Pick<Installation,'exe'|'home'|'env'>,allowed?:Set<string>){
  async function query(target?:{id:string;cwd:string}){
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
                if(!r.result.agentCapabilities?.sessionCapabilities?.list)return failed();
                if(target)send('session/load',{cwd:target.cwd,sessionId:target.id,mcpServers:[]});
                else send('session/list',{});
              }else if(target){
                if(r.result.sessionId!==target.id||!messages.length)return failed();
                return resolve({sessions,messages});
              }else{
                for(const s of r.result.sessions){
                  if(!uuid.test(s.sessionId)||!s.cwd||!isAbsolute(s.cwd))continue;
                  let cwd;
                  if(!localPath(s.cwd))continue;
                  try{cwd=realpathSync.native(localPath(s.cwd)!)}catch{continue}
                  if(allowed&&![...allowed].some(a=>sameWorkspace(a,cwd)))continue;
                  const id=s.sessionId;
                  sessions.push({id,cwd,title:String(s.title||'Conversation').slice(0,128),
                    read:async()=>(await query({id,cwd})).messages});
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
  return (await query()).sessions;
}
