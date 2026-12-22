// One owner, one generation. Stdio is a private, length-prefixed control channel.
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import {localPath,workspaceIdentity} from '@rovewire-labs/common/workspace';
import { validHostUpdateGrantsRequest, validLaunchContract } from '@rovewire-labs/common/launch-contract';

const fail = code => { throw new Error(code); };
const native = path => {
  const result = realpathSync.native(path);
  if (!localPath(result)) fail('invalid_request');
  return result;
};
const contains = (a,b) => {
  const r = relative(a,b);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..'+sep);
};
const separate = (a,b) => {
  if (contains(a,b) || contains(b,a)) fail('invalid_request');
};
const home = homedir();
const piDir = process.env.PI_CODING_AGENT_DIR || join(home,'.pi','agent');
const codexHome = process.env.CODEX_HOME || join(home,'.codex');
const dshHome = process.env.DSH_HOME || join(home,'.dsh');

function safeRoot(path){
  const system=[process.env.SystemRoot,process.env.ProgramFiles,process.env['ProgramFiles(x86)'],
    process.env.ProgramData,process.env.LOCALAPPDATA].filter(Boolean);
  const tail=path.replace(/^\\\\wsl\.localhost\\[^\\]+/i,'').replaceAll('\\','/');
  if(system.some(dir=>contains(dir,path))||/^[a-z]:\/$/i.test(tail)||
     /^\/(?:$|home(?:\/[^/]+)?$|(?:root|bin|boot|dev|etc|lib\d*|proc|run|sbin|sys|usr|var|System|Library)(?:\/|$))/i.test(tail)||
     /(?:^|\/)\.(?:codex|claude|dsh|pi|gemini|antigravity)(?:\/|$)/i.test(tail))fail('invalid_request');
}

function checkPaths(c, grants) {
  const pins = [];
  function pin(path, directory=true) {
    const root = native(path);
    const stamp = () => {
      const s = statSync(native(path),{bigint:true});
      if (directory ? !s.isDirectory() : !s.isFile()) fail('invalid_request');
      return [native(path),s.dev,s.ino,...(directory ? [] : [s.size,s.mtimeNs])].join('|');
    };
    const initial = stamp();
    pins.push(() => { if (initial !== stamp()) fail('invalid_request'); });
    return root;
  }
  const home = pin(homedir());
  const state = pin(c.state_dir);
  const token = pin(c.token_file,false);
  const binary = pin(c.installation.entry_path,false);
  if (process.platform==='win32') {
    const local=pin(join(process.env.LOCALAPPDATA,'Rovewire'));
    if(!contains(local,state)||state===local||!contains(local,token))fail('invalid_request');
  }
  if (contains(state,home) || contains(state,binary)) fail('invalid_request');
  const roots = [piDir,codexHome,dshHome,process.env.CLAUDE_CONFIG_DIR || join(home,'.claude'),
    join(home,'.gemini'),join(home,'.antigravity')].map(p=>existsSync(p)?pin(p):p);
  for (const root of roots) { separate(root,state); separate(root,token); }
  const seen = new Set();
  for (const g of grants) {
    if(!localPath(g.path))fail('invalid_request');
    const path = pin(g.path);
    safeRoot(path);
    if (contains(path,home) || seen.has(path)) fail('invalid_request');
    seen.add(path);
    separate(path,state);
    separate(path,token);
    for (const root of roots) separate(path,root);
    if (![...g.read,...g.write,...g.create].every(p=>/^[a-f0-9]{64}$/.test(p))) fail('invalid_request');
  }
  return () => { for (const check of pins) check(); };
}

const table = grants => Object.fromEntries(grants.map(({workspace_id,path,...access})=>
  [workspace_id,{root:native(path),...access}]));
const piGrants = grants => grants.map(g=>({id:g.workspace_id,title:g.workspace_id,path:native(g.path),
  read_peers:g.read,continue_peers:g.write,create_peers:g.create}));

async function start(c, instanceId, verify) {
  const agent = c.agent_id;
  const token = readFileSync(c.token_file,'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(token)) fail('invalid_request');
  if (agent === 'pi') {
    const { startServe } = await import('./dist/cli.js');
    const { packageIdentity,loadSessionManager } = await import('./dist/pi/discovery.js');
    const entry = c.installation.entry_path;
    const { source,version } = await packageIdentity(entry);
    if (version !== '1.8.0') fail('incompatible_kernel');
    const agentDir = native(piDir);
    const sessionDir = native(join(agentDir,'sessions'));
    const running = await startServe({instanceId,address:c.listen,tokenFile:c.token_file,dataDir:c.state_dir,
      agentDir,sessionDir,workspaces:piGrants(c.workspaces),piPackage:source,
      piCli:join(source,'..','bundle','cli.js'),tools:['read','ls','grep','find','write','edit','bash','powershell'],
      extensionPaths:[fileURLToPath(new URL('./dist/pi/approval.js',import.meta.url))],
      ...(process.env.ROVEWIRE_PI_API_KEY?{provider:'rovewire-runtime',model:process.env.ROVEWIRE_PI_MODEL}:{}),verify});
    if (running.host.hostRef !== c.host_ref) { await running.close(); fail('bad_ready'); }
    return {version,port:running.address.port,agent_dir:agentDir,session_dir:sessionDir,
      inventory:async()=>(await (await loadSessionManager(source)).listAll()).map(s=>({path:s.cwd,count:1})),
      health:()=>running.host.providerError,busy:()=>running.host.busy,update:g=>{running.host.config.workspaces=piGrants(g);},stop:()=>running.close()};
  }
  if (agent === 'dsh') {
    const { bootstrap } = await import('./dsh-bootstrap.mjs');
    return bootstrap(c);
  }
  const config={host:c.host_ref,state:c.state_dir,workspaces:table(c.workspaces)};
  if (agent === 'codex') {
    const { discover,qualify,Host,serve } = await import('./dist/index.js');
    const exe=discover(c.installation.entry_path);
    const {installations}=await import('./dist/discovery.js');
    if(process.platform==='win32' && !installations().candidates.some(x=>x.exe===exe))fail('invalid_host_binary');
    const {awaitDesktopExit}=await import('./dist/desktop.js');
    await awaitDesktopExit(native(codexHome),send);
    verify();
    const installation=await qualify(exe,native(codexHome),c.state_dir);
    const host = new Host(installation,config);
    const server = serve({exchange(...args){verify();return host.exchange(...args);}},token,c.listen.port);
    await once(server,'listening');
    return {version:installation.version,port:server.address().port,
      inventory:()=>host.inventory(),
      busy:()=>[...host.domain.pool.members.values()].some(w=>!w.idle),
      update:g=>{config.workspaces=table(g);},
      async stop(){
        await Promise.all([...host.domain.pool.members.values()].map(async w=>{
          if(!w.draining)await w.release();
          await w.rpc.exited;
        }));
        await host.domain.reader.close();
        await new Promise(resolve=>server.close(resolve));
      }};
  }
  const { qualify,checkLogin } = await import('./dist/installation.js');
  const { Host } = await import('./dist/host.js');
  const { serve } = await import('./dist/server.js');
  const { driverName,runTurn } = await import('./dist/driver.js');
  if (agent!==driverName) fail('invalid_request');
  const install=qualify({...config,exe:c.installation.entry_path,home,port:c.listen.port,token_file:c.token_file},agent);
  checkLogin(install);
  const {claudeHistory,antigravityHistory}=await import('./dist/native-history.js');
  const host=new Host(install,runTurn);
  await host.discoverHistory();
  const server=serve({exchange(...args){verify();return host.exchange(...args);},close:()=>host.close()},token,c.listen.port);
  await once(server,'listening');
  return {version:install.version,port:server.address().port,busy:()=>host.busy,
    async inventory(){
      const items=agent==='claude-code'?claudeHistory(home,undefined,install.env.CLAUDE_CONFIG_DIR):await antigravityHistory(install);
      return items.map(s=>({path:s.cwd,count:1}));
    },
    async update(g){install.workspaces=table(g);await host.discoverHistory();},stop:()=>server.shutdown()};
}

async function* frames() {
  let bytes=Buffer.alloc(0);
  for await (const data of process.stdin) {
    bytes=Buffer.concat([bytes,data]);
    while(bytes.length>=4){
      const n=bytes.readUInt32BE();
      if(n>1048576)fail('invalid_request');
      if(bytes.length<n+4)break;
      yield JSON.parse(bytes.subarray(4,n+4).toString());
      bytes=bytes.subarray(n+4);
    }
  }
}
function send(value) {
  const data=Buffer.from(JSON.stringify(value));
  const header=Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  process.stdout.write(Buffer.concat([header,data]));
}
// A workspace ID cannot acquire a different root while bindings may exist.
const knownRoots=new Map();
function remember(grants) {
  for (const g of grants) {
    const root=native(g.path);
    const s=statSync(root,{bigint:true});
    const identity=[root,s.dev,s.ino].join('|');
    if(knownRoots.has(g.workspace_id)&&knownRoots.get(g.workspace_id)!==identity)fail('invalid_request');
    knownRoots.set(g.workspace_id,identity);
  }
}
let config, runtime, verify, revision=0;
try {
  for await (const request of frames()) {
    if (!config) {
      const instance_id=process.argv[2];
      if(!validLaunchContract(request) || request.agent_id!==JSON.parse(readFileSync(new URL('adapter.json',import.meta.url))).agent_id ||
        !/^managed-[0-9]+-[a-z0-9]+$/.test(instance_id))fail('invalid_request');
      config=request;
      verify=checkPaths(config,config.workspaces);
      remember(config.workspaces);
      runtime=await start(config,instance_id,()=>verify());
      const {port,version,agent_dir,session_dir}=runtime;
      send({ready:true,...(runtime.health?{provider_health:true}:{}),instance_id,installation_id:config.installation_id,host_ref:config.host_ref,
        generation:config.generation,port,version,agent_dir,session_dir});
    } else if(request.op==='health' && runtime.health) {
      send({provider_error:runtime.health()??null});
    } else if(request.op==='host.inventory'&&request.host_ref===config.host_ref&&request.generation===config.generation){
      // Only the private owner pipe sees candidate paths. Never publish titles or handles.
      try{
        const roots=new Map();
        for(const {path:raw,count} of await runtime.inventory()){
          const path=localPath(raw);
          if(!path)continue;
          const id=workspaceIdentity(path);
          if(!id)continue;
          if(!roots.has(id)){
            try{
              const root=native(path);
              checkPaths(config,[{path:root,read:[],write:[],create:[]}]);
              roots.set(id,{path:root,count:0});
            }catch{continue}
          }
          roots.get(id).count+=count;
        }
        const result={roots:[...roots.values()]};
        if(Buffer.byteLength(JSON.stringify(result))>900000)fail('inventory_limit');
        send(result);
      }catch{send({error:'inventory_unavailable'})}
    } else if(request.op==='stop'&&await runtime.busy()) {
      send({error:'wait_confirmation'});
    } else if(request.op==='stop'){
      await runtime.stop();
      runtime=undefined;
      send({stopped:true});
      break;
    } else {
      if(!validHostUpdateGrantsRequest(request)||request.host_ref!==config.host_ref||
        request.generation!==config.generation||request.expected_grants_revision!==revision)fail('invalid_request');
      const additive=config.workspaces.every(g=>request.workspaces.some(n=>
        n.workspace_id===g.workspace_id&&n.path===g.path&&['read','write','create'].every(k=>
          g[k].length===n[k].length&&g[k].every(p=>n[k].includes(p)))));
      if((!additive||config.agent_id==='pi')&&await runtime.busy()){
        send({error:'wait_confirmation'});
        continue;
      }
      const next=checkPaths(config,request.workspaces);
      remember(request.workspaces);
      await runtime.update(request.workspaces);
      config.workspaces=request.workspaces;
      verify=next;
      send({op:request.op,host_ref:config.host_ref,generation:config.generation,grants_revision:++revision});
    }
  }
} catch(error) {
  const code=error.code || error.message;
  send({error:/^[a-z_]{1,48}$/.test(code)?code:'adapter_failed'});
  process.exitCode=1;
} finally {
  if(runtime)await runtime.stop().catch(()=>{process.exitCode=1;});
}
