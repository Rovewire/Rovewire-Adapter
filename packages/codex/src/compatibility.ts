import {execFileSync} from 'node:child_process';
import {mkdtempSync,lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {environment} from './process.js';
import {Rpc,observeCreation} from './rpc.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';
import data from "./compatibility-matrix.json" with {type:"json"};
const matrix:Record<string,typeof data[keyof typeof data]>=data;
export const methods=['thread/list','thread/read','thread/turns/list','thread/items/list','modelProvider/list','model/list','permissionProfile/list'];
export const questions=['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','item/tool/requestUserInput','mcpServer/elicitation/request'];
export function checkStore(files:string[],version:string,writer?:string){
  if(files.length===0)return;
  const row=matrix[version];
  if(!row||!writer||row.writer!==writer||files.some(f=>{
    const base=f.replace(/-(wal|shm|journal)$/i,'');
    return /\.(sqlite|db)$/i.test(base)&&(!row.generations.includes(base)||!files.includes(base));
  }))
    throw new Rejection('incompatible_store',{detected_version:version,remedy:'A verified desktop connection is required for this store.'});
}
export function versionOf(output:string){
  const version=output.trim().match(/^codex-cli (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/);
  if(!version||version.slice(1,4).some(n=>!Number.isSafeInteger(+n))||
    Number(version[1])===0&&(Number(version[2])<177||Number(version[2])===177&&Number(version[3])<3)||
    version[4]&&!Object.hasOwn(matrix,version[0].slice(10)))
    throw new Rejection('incompatible_kernel',{detected_version:version?.[0].slice(10)??'unknown',required_version:'0.177.3',
      remedy:'Use the desktop kernel or upgrade the official CLI.'});
  return version[0].slice(10);
}
export async function qualify(exe:string,home:string,scratch:string,writer?:string){
  if(writer!==undefined)throw new Rejection('incompatible_store');
  home=realpathSync(home);
  const initial=statSync(home,{bigint:true});
  if(!initial.isDirectory()||readdirSync(home).length)throw new Rejection('incompatible_store');
  const identity=()=>{const s=statSync(exe,{bigint:true});return [s.ino,s.size,s.mtimeNs,s.dev].join('/')};
  const stamp=identity();
  const verify=()=>{if(stamp!==identity())throw new Rejection('incompatible_kernel')};
  const dir=mkdtempSync(join(scratch,'qualification-'));
  const env=environment(dir);
  const run=(...args:string[])=>execFileSync(exe,args,{cwd:dir,env,timeout:30000,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore']});
  const version=versionOf(run('--version'));
  for(const experimental of [false,true]){
    const out=join(dir,experimental?'experimental':'default');mkdirSync(out);
    run('app-server','generate-json-schema','--out',out,...(experimental?['--experimental']:[]));
    for(const [key,list] of Object.entries({ClientRequest:[...methods,...(experimental?['thread/queue/list','thread/queue/add','thread/queue/delete','thread/queue/update','project/list','project/create']:[]),'thread/start','thread/resume','turn/start','turn/steer','turn/interrupt'],
      ServerRequest:questions,ServerNotification:['turn/started','turn/completed','item/started','item/completed','serverRequest/resolved','turn/diff/updated']})){
      const set=JSON.parse(readFileSync(join(out,key+'.json'),'utf8')).oneOf.map((s:any)=>s.properties.method.enum?.[0]??s.properties.method.const);
      if(list.some(m=>!set.includes(m)))throw new Rejection('incompatible_kernel',{detected_version:version});
    }
  }
  const probe=new Rpc({exe,home:dir,version,verify},()=>{});
  try{await probe.initialize()}finally{probe.drain();await probe.exited}
  // No external assertion establishes authorship. An empty store must still
  // be empty when the first controlled process is started.
  const verifyRoot=()=>{
    verify();
    const current=statSync(home,{bigint:true});
    if(initial.ino!==current.ino||initial.dev!==current.dev||realpathSync(home)!==home)throw new Rejection('incompatible_store');
  };
  // Keep this proof local to the installation that opened a fresh home.
  // Never accept a caller-supplied version or infer authorship on restart.
  let created:Map<string,string>|undefined;
  const inspect=()=>{
    verifyRoot();
    const files=readdirSync(home);
    if(!Object.hasOwn(matrix,version))throw new Rejection('incompatible_kernel');
    checkStore(files,version,version);
    const databases=new Map<string,string>();
    for(const file of files.filter(f=>/\.(sqlite|db)(-(wal|shm|journal))?$/i.test(f))){
      const path=join(home,file);
      const s=lstatSync(path,{bigint:true});
      if(!s.isFile()||s.dev!==initial.dev||s.nlink!==1n||realpathSync(path)!==path)
        throw new Rejection('incompatible_store');
      if(/\.(sqlite|db)$/i.test(file))databases.set(file,[s.dev,s.ino,s.birthtimeNs].join('/'));
    }
    return databases;
  };
  const check=()=>{
    if(!created){
      verifyRoot();
      if(readdirSync(home).length)throw new Rejection('incompatible_store');
      return;
    }
    const now=inspect();
    if(now.size!==created.size||[...created].some(([name,id])=>now.get(name)!==id))
      throw new Rejection('incompatible_store');
  };
  const installation={exe,version,home,verify:check};
  observeCreation(installation,event=>{
    if(!created){
      if(event!=='initialized')throw new Rejection('incompatible_store');
      created=inspect();
    }else if(event==='turn'){
      // This kernel creates two more databases lazily during its first turn.
      const now=inspect();
      for(const [name,id] of created)if(now.get(name)!==id)throw new Rejection('incompatible_store');
      for(const name of now.keys())if(!created.has(name)&&!['thread_history_1.sqlite','turn_metadata_1.sqlite'].includes(name))
        throw new Rejection('incompatible_store');
      created=now;
    }else check();
  });
  return installation;
}
