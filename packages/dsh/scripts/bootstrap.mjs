import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFileSync, realpathSync, statSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const requiredServices = ['workspaceRegistry', 'sessionQuery', 'sessionController'];

// The packaged runtime and the kernel must be a qualified pair. The CLI's
// broader engines range alone cannot establish native PTY compatibility.
export function kernelProfile(pkg, runtime) {
  const separateModels = pkg.version === '0.3.0-rc.4' || pkg.version === '0.3.0-rc.5';
  const supported = separateModels
    ? runtime.versions.node === '24.24.0' && pkg.engines?.node === '^24.22.3 || >=26.13.1'
    : pkg.version === '0.2.2-rc.5' && ['24.17.0', '24.22.1', '24.24.0'].includes(runtime.versions.node);
  if (pkg.name !== '@deepseek-ai/dsh' || !supported || runtime.versions.modules !== '137' ||
      runtime.arch !== 'x64' || runtime.platform !== 'win32') throw Error('incompatible_kernel');
  return {
    inject: separateModels ? [...requiredServices, 'modelController'] : [...requiredServices],
    catalog: separateModels ? ctx => ctx.modelController.catalog() : ctx => ctx.sessionController.modelCatalog(),
  };
}

function check(entry) {
  const bin=realpathSync.native(entry);
  const root=dirname(dirname(bin));
  const anchor=join(root,'package.json');
  const pkg=JSON.parse(readFileSync(anchor,'utf8'));
  if(bin!==join(root,'lib','bin.js')) throw Error('incompatible_kernel');
  const kernel=kernelProfile(pkg,process);
  const require=createRequire(anchor);
  const pty=dirname(require.resolve('node-pty/package.json'));
  require(join(pty,'prebuilds/win32-x64/conpty.node'));
  return {root,anchor,require,version:pkg.version,kernel};
}

function workspaceSnapshot(grants) {
  return grants.map(g=>{
    const path=realpathSync.native(g.path);
    const identity=()=>{
      const real=realpathSync.native(g.path);
      const stat=statSync(real,{bigint:true});
      return [real,stat.dev,stat.ino].join('|');
    };
    const pinned=identity();
    return {...g,path,valid:()=>identity()===pinned};
  });
}

// The harness accepts an application-owned profile independently of DSH_HOME.
async function worker(c) {
  const {root,anchor,require,version,kernel}=check(c.installation.entry_path);
  const boot=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
  const {runProfile}=await import(pathToFileURL(join(root,'lib/profile-boot.js')).href);
  const base=mkdtempSync(join(c.state_dir,'profile-'));
  const name='rovewire';
  const folder=join(base,'profiles',name);
  const plugin=join(folder,'node_modules','rovewire-host');
  mkdirSync(plugin,{recursive:true});
  const write=(file,obj)=>writeFileSync(file,typeof obj==='string'?obj:JSON.stringify(obj),{flag:'wx'});
  write(join(folder,'package.json'),{name,private:true,dependencies:{'rovewire-host':'file:./node_modules/rovewire-host'},
    dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','rovewire-host']}}});
  write(join(plugin,'package.json'),{name:'rovewire-host',version:'0.0.1',private:true,type:'module',
    exports:{'.':'./host.mjs','./package.json':'./package.json'},dsh:{bundle:{patch:'./cordis.patch.yml'}}});
  write(join(plugin,'cordis.patch.yml'),'- insert:\n    - id: rovewire-host\n      name: rovewire-host\n');
  const source='export {apply} from '+JSON.stringify(import.meta.url)+';\n'+
    'export const inject='+JSON.stringify(kernel.inject)+';\n';
  const module=join(plugin,'host.mjs');
  write(module,source);
  if(realpathSync.native(module)!==module||readFileSync(module,'utf8')!==source)throw Error('invalid_request');
  const profile=boot.loadProfile('dsh',name,anchor,base);
  let resolve;
  const ready=new Promise(r=>{resolve=r});
  current={c,version,kernel,resolve,tracked:new Set()};
  // The parent can disappear during cold boot, before Cordis reports ready.
  const abortBoot=()=>process.exit(1);
  process.once('disconnect',abortBoot);
  const app=await runProfile({profile:name,patchFiles:[],args:['--host','127.0.0.1','--port','0','--no-open'],
    environment:boot.loadLayeredEnv('dsh'),resolvedProfile:{profile,installAnchor:anchor}});
  const port=await ready;
  process.on('message',async msg=>{
    if(msg.inventory){
      process.send({items:current.registry.list().map(w=>({path:w.path,count:w.sessionIds.length}))});
      return;
    }
    if(msg.busy){
      for(const sessionId of current.tracked){
        // A mounted native Agent may stay active while idle. Only settled
        // work, an empty queue and no pending interaction permit release.
        const {reason,state}=await current.controller.wait({sessionId,timeoutMs:5000,maxMessages:1},AbortSignal.timeout(7000));
        if(reason!=='idle'||state.running||state.queue?.length||state.pendingInput?.length){
          process.send({busy:true});
          return;
        }
        current.tracked.delete(sessionId);
      }
      process.send({busy:false});
      return;
    }
    if(msg.stop){await app.shutdown.shutdown(0);process.disconnect();return}
    current.config.grants=workspaceSnapshot(msg.grants);
    process.send({updated:true});
  });
  process.off('disconnect',abortBoot);
  process.once('disconnect',()=>app.shutdown.shutdown(0));
  process.send({version,port});
}
let current;
export async function apply(ctx){
  const {c,version,kernel,resolve}=current;
  const {apply:install}=await import('./dist/dsh-host.js');
  const localCatalog=()=>kernel.catalog(ctx);
  const catalog=await localCatalog();
  if(!catalog.routableProviders?.length){
    process.send({error:'credentials_required'});
    throw Error('credentials_required');
  }
  current.registry=ctx.workspaceRegistry;
  current.controller=ctx.sessionController;
  current.config={track:id=>current.tracked.add(id),hostRef:c.host_ref,version,localCatalog,tokenFile:c.token_file,port:c.listen.port,grants:workspaceSnapshot(c.workspaces),ready:resolve};
  await install(ctx,current.config);
}
if(process.argv[2]==='--worker'){
  process.once('message',c=>worker(c).catch(()=>{process.send?.({error:'bootstrap_failed'},()=>process.exit(1))}));
}
export async function bootstrap(c){
  check(c.installation.entry_path);
  const child=fork(fileURLToPath(import.meta.url),['--worker'],{execArgv:['--expose-internals'],cwd:c.state_dir,
    windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  const exit=once(child,'close');
  let stopping=false;
  child.once('close',()=>{if(!stopping)process.exit(1)});
  const rpc=async data=>{
    const message=once(child,'message');
    child.send(data);
    const [reply]=await Promise.race([message,exit]);
    if(!reply||reply.error)throw Error(reply?.error??'bootstrap_failed');
    return reply;
  };
  try{
    const ready=await rpc(c);
    return {...ready,inventory:async()=>(await rpc({inventory:true})).items,busy:async()=>(await rpc({busy:true})).busy,update:grants=>rpc({grants}),
      async stop(){stopping=true;child.send({stop:true});const [code]=await exit;if(code!==0)throw Error('release_pending')}};
  }catch(e){stopping=true;child.kill();await exit;throw e}
}
