import {createHash} from 'node:crypto';
import {basename} from 'node:path';
import {all,samePath,type ReadApi} from './catalog.js';
import type {Installation} from './process.js';
import {Rpc,type Native} from './rpc.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';

export async function discoverRoots(install:Installation){
  const rpc=new Rpc(install,()=>{});
  try{
    await rpc.initialize(true);
    const threads=await all(rpc,'thread/list',{archived:false,currentAccountOnly:true,modelProviders:[]});
    const projects=await all(rpc,'project/list',{});
    const paths=[...threads.map(t=>t.cwd),...projects.flatMap(p=>p.roots.map((r:Native)=>r.path))];
    return [...new Set(paths.filter(p=>typeof p==='string'&&p))];
  }finally{rpc.drain();await rpc.exited}
}

// Explicitly enabled by the installation. Never reparent an existing conversation.
export async function ensureProject(rpc:ReadApi,root:string){
  const matches=(await all(rpc,'project/list',{})).filter(p=>p.roots.some((r:Native)=>samePath(r.path,root)));
  if(matches.length>1)throw new Rejection('catalog_inconsistent');
  if(matches.length)return matches[0]!.id;
  const idempotencyKey=createHash('sha256').update('rovewire-project-v1\0'+root).digest('hex');
  const result=await rpc.call('project/create',{name:basename(root),roots:[{path:root}],idempotencyKey});
  if(!result.project?.id||!result.project.roots.some((r:Native)=>samePath(r.path,root)))
    throw new Rejection('catalog_inconsistent');
  return result.project.id;
}
