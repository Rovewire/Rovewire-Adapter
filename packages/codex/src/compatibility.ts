import {backend,wslPath} from './wsl.js';
import {execFileSync} from 'node:child_process';
import {lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,type BigIntStats} from 'node:fs';
import {privateTempDirectory} from '@rovewire-labs/common/workspace';
import {join,relative,sep,isAbsolute} from 'node:path';
import {inventory,evaluate,provenance} from './store.js';
import {environment} from './process.js';
import {Rpc,observeCreation} from './rpc.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';
import storage from './compatibility-matrix.json' with {type:'json'};
const {generations}=storage;
export const methods=['thread/list','thread/read','thread/turns/list','thread/items/list','modelProvider/list','model/list','permissionProfile/list'];
export const questions=['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','item/tool/requestUserInput','mcpServer/elicitation/request'];
// The version is a diagnostic label. Both release and preview binaries
// must demonstrate the required operations and pass the same storage probes.
export function checkStore(files:string[]){
  if(files.some(f=>{
    const base=f.replace(/-(wal|shm|journal)$/i,'');
    return /\.(sqlite|db)$/i.test(base)&&(!generations.includes(base)||!files.includes(base));
  }))throw new Rejection('incompatible_store');
}
export function versionOf(output:string){
  const match=output.trim().match(/^codex-cli\s+(\S{1,128})$/);
  if(!match||/[\p{Cc}\p{Cf}]/u.test(match[1]!))throw new Rejection('incompatible_kernel');
  return match[1]!;
}
export async function qualify(exe:string,home:string,scratch:string,writer?:string){
  if(writer!==undefined)throw new Rejection('incompatible_store');
  home=realpathSync(home);
  scratch=realpathSync(scratch);
  const delta=relative(home,scratch);
  if(!delta||!isAbsolute(delta)&&delta!=='..'&&!delta.startsWith('..'+sep))throw new Rejection('invalid_request');
  const initial=statSync(home,{bigint:true});
  if(!initial.isDirectory())throw new Rejection('incompatible_store');
  const dir=privateTempDirectory(join(scratch,'qualification-'));
  const created=lstatSync(dir,{bigint:true});
  try{
    return await qualifyInDirectory(exe,home,scratch,initial,dir);
  }finally{
    const current=lstatSync(dir,{bigint:true,throwIfNoEntry:false});
    if(current?.isDirectory()&&current.dev===created.dev&&current.ino===created.ino&&
      current.birthtimeNs===created.birthtimeNs)rmSync(dir,{recursive:true,force:true,maxRetries:6});
  }
}
async function qualifyInDirectory(exe:string,home:string,scratch:string,initial:BigIntStats,dir:string){
  const wsl=backend(home);
  if(wsl&&(!initial.ino||wslPath(scratch)))throw new Rejection('incompatible_store');
  const identity=()=>[exe,...(wsl?[wsl.exe]:[])].map(file=>{
    const s=statSync(file,{bigint:true});
    if(!s.isFile())throw new Rejection('invalid_host_binary');
    return [s.ino,s.size,s.mtimeNs,s.dev].join('/');
  }).join('|');
  const stamp=identity();
  const verify=()=>{if(stamp!==identity())throw new Rejection('incompatible_kernel')};
  const env=environment(dir);
  const run=(...args:string[])=>execFileSync(wsl?.file??exe,wsl?wsl.launch(dir,args):args,
    {cwd:dir,env,timeout:30000,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore']});
  const version=versionOf(run('--version'));
  for(const experimental of [false,true]){
    const out=join(dir,experimental?'experimental':'default');mkdirSync(out);
    run('app-server','generate-json-schema','--out',wsl?.toLinux(out)??out,...(experimental?['--experimental']:[]));
    for(const [key,list] of Object.entries({ClientRequest:[...methods,...(experimental?['thread/queue/list','thread/queue/add','thread/queue/delete','thread/queue/update','project/list','project/create']:[]),'thread/start','thread/resume','turn/start','turn/steer','turn/interrupt'],
      ServerRequest:questions,ServerNotification:['turn/started','turn/completed','item/started','item/completed','serverRequest/resolved','turn/diff/updated']})){
      const set=JSON.parse(readFileSync(join(out,key+'.json'),'utf8')).oneOf.map((s:any)=>s.properties.method.enum?.[0]??s.properties.method.const);
      const missing=list.filter(m=>!set.includes(m));
      if(missing.length)throw new Rejection('incompatible_kernel',{detected_version:version,missing});
    }
  }
  const initialize=async (location:string)=>{
    const probe=new Rpc({exe,home:location,version,verify,probeOnly:true,...(wsl&&{wsl})},()=>{});
    try{
      await probe.initialize();
    }finally{await probe.close()}
  };
  await initialize(dir);
  const source=provenance(scratch,[initial.dev,initial.ino,wslPath(home)?home:initial.birthtimeNs].join('/'));
  const inspect=(identityOnly=true)=>{
    verify();
    const current=statSync(home,{bigint:true});
    if(initial.ino!==current.ino||initial.dev!==current.dev||realpathSync(home)!==home)throw new Rejection('store_changed');
    return inventory(home,generations,identityOnly).ids;
  };
  let known=inspect(false);
  source.check(known);
  const existing=readdirSync(home).length>0;
  const confirm=existing?await evaluate(home,scratch,generations,dir,initialize):undefined;
  let admitted=false;
  const check=()=>{
    const now=inspect();
    if(now.size!==known.size||[...known].some(([name,id])=>now.get(name)!==id))throw new Rejection('store_changed');
    if(!admitted){
      if(!existing&&readdirSync(home).length)throw new Rejection('store_changed');
      confirm?.();
    }
  };
  const installation={exe,version,home,verify:check,...(wsl&&{wsl})};
  observeCreation(installation,event=>{
    if(!admitted&&event!=='initialized')throw new Rejection('incompatible_store');
    const now=inspect();
    for(const [name,id] of known)if(now.get(name)!==id)throw new Rejection('store_changed');
    if(admitted){
      for(const name of now.keys())if(!known.has(name)&&
        (event!=='turn'||!['thread_history_1.sqlite','turn_metadata_1.sqlite'].includes(name)))
          throw new Rejection('store_changed');
    }
    if(!admitted||known.size!==now.size)source.record(now);
    known=now;
    admitted=true;
  });
  if(existing){
    const controlled=new Rpc(installation,()=>{});
    try{await controlled.initialize()}finally{await controlled.close()}
  }
  return installation;
}
