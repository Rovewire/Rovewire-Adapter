import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {environment} from './process.js';
import {Rpc} from './rpc.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';
import data from "./compatibility-matrix.json" with {type:"json"};
const matrix:Record<string,typeof data[keyof typeof data]>=data;
export const methods=['thread/list','thread/read','thread/turns/list','thread/items/list','modelProvider/list','model/list','permissionProfile/list'];
export const questions=['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','item/tool/requestUserInput','mcpServer/elicitation/request'];
export function checkStore(files:string[],version:string,writer?:string){
  if(files.length===0)return;
  const row=matrix[version];
  if(!row||!writer||row.writer!==writer||files.some(f=>/\.(sqlite|db)$/.test(f)&&!row.generations.includes(f)))
    throw new Rejection('incompatible_store',{detected_version:version,remedy:'Verify store generation and select its matching desktop kernel.'});
}
export function versionOf(output:string){
  const version=output.trim().match(/^codex-cli (\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/);
  if(!version||Number(version[1])===0&&Number(version[2])<177)
    throw new Rejection('incompatible_kernel',{detected_version:version?.[0].slice(10)??'unknown',required_version:'0.177.3',
      remedy:'Use the desktop kernel or upgrade the official CLI.'});
  return version[0].slice(10);
}
export async function qualify(exe:string,home:string,scratch:string,writer?:string){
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
  home=realpathSync(home);
  checkStore(readdirSync(home),version,writer);
  const initial=statSync(home);
  return {exe,version,home,verify:()=>{
    verify();
    const current=statSync(home);
    if(initial.ino!==current.ino||initial.dev!==current.dev)throw new Rejection('incompatible_store');
    checkStore(readdirSync(home),version,writer??version);
  }};
}
