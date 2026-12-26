// One owner, one generation. Stdio is a private, length-prefixed control channel.
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import {localPath,pathStamp,sameShare,selectedPath,workspaceIdentity} from '@rovewire-labs/common/workspace';
import { sessionAgents, validHostUpdateGrantsRequest, validLaunchContract } from '@rovewire-labs/common/launch-contract';

const fail = code => { throw new Error(code); };
const native = path => {
  const selected = selectedPath(path);
  if (!selected) fail('invalid_request');
  const result = selectedPath(realpathSync.native(selected));
  if (!result || !sameShare(selected, result)) fail('invalid_request');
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
  const tail=path.replace(/^\\\\wsl(?:\.localhost|\$)\\[^\\]+/i,'').replaceAll('\\','/');
  if(system.some(dir=>contains(dir,path))||/^[a-z]:\/$/i.test(tail)||
     /^\/(?:$|home(?:\/[^/]+)?$|(?:root|bin|boot|dev|etc|lib\d*|proc|run|sbin|sys|usr|var|System|Library)(?:\/|$))/i.test(tail)||
     /(?:^|\/)\.(?:codex|claude|dsh|pi|gemini|antigravity|zcode|kimi-code|kimi|opencode|copilot|hermes|minimax(?:-[a-z0-9][a-z0-9._-]{0,63})?|cline|kilo|qoder|qoder-?cn|cursor)(?:\/|$)/i.test(tail))fail('invalid_request');
}

function checkPaths(c, grants) {
  const pins = [];
  function pin(path, directory=true, checks=pins) {
    const root = native(path);
    const stamp = (current, s) => {
      if (directory ? !s.isDirectory() : !s.isFile()) fail('invalid_request');
      return pathStamp(current,directory,s) ?? fail('invalid_request');
    };
    const initial = stamp(root,statSync(root,{bigint:true}));
    checks.push(observe => {
      const real = native(path);
      const stat = statSync(real,{bigint:true});
      if (initial !== stamp(real,stat)) fail('invalid_request');
      if (!directory && path === c.installation.entry_path && path === selectedPath(path))
        observe?.({path,real,stat});
    });
    return root;
  }
  const home = pin(homedir());
  const state = pin(c.state_dir);
  const token = pin(c.token_file,false);
  const binary = pin(c.installation.entry_path,false);
  if (!sessionAgents.includes(c.agent_id)) pin(process.execPath,false);
  if (process.platform==='win32') {
    const local=pin(join(process.env.LOCALAPPDATA,'Rovewire'));
    if(!contains(local,state)||state===local||!contains(local,token))fail('invalid_request');
  }
  if (contains(state,home) || contains(state,binary)) fail('invalid_request');
  const envPath = (key, ...parts) => isAbsolute(process.env[key] ?? '')
    ? join(process.env[key], ...parts) : undefined;
  const homes = {
    pi:[piDir], codex:[codexHome], dsh:[dshHome],
    'claude-code':[envPath('CLAUDE_CONFIG_DIR') || join(home,'.claude')],
    antigravity:[join(home,'.gemini'),join(home,'.antigravity')],
    zcode:[join(home,'.zcode'),envPath('ZCODE_STORAGE_DIR'),envPath('ZCODE_DATA_BASE_DIR','.zcode')],
    'kimi-code':[join(home,'.kimi-code'),join(home,'.kimi'),envPath('KIMI_CODE_HOME')],
    opencode:[join(home,'.opencode'),join(home,'.local/share/opencode'),join(home,'.config/opencode'),
      envPath('OPENCODE_CONFIG_DIR'),envPath('XDG_DATA_HOME','opencode'),envPath('XDG_CONFIG_HOME','opencode')],
    kilo:[join(home,'.kilo'),join(home,'.local/share/kilo'),join(home,'.config/kilo'),
      envPath('KILO_CONFIG_DIR'),envPath('XDG_DATA_HOME','kilo'),envPath('XDG_CONFIG_HOME','kilo')],
    copilot:[join(home,'.copilot'),envPath('COPILOT_HOME')],
    hermes:[join(home,'.hermes'),envPath('HERMES_HOME')],
    'minimax-code':[join(home,'.minimax'),envPath('MINIMAX_HOME'),envPath('MINIMAX_DATA_DIR')],
    cline:[join(home,'.cline'),envPath('CLINE_DIR'),envPath('CLINE_CONFIG_DIR')],
    qoder:[join(home,'.qoder'),join(home,'.qodercn'),join(home,'.qoder-cn'),envPath('QODER_CONFIG_DIR'),envPath('QODERCN_CONFIG_DIR')],
    cursor:[join(home,'.cursor'),envPath('CURSOR_CONFIG_DIR')],
  };
  // Exclude every native profile from project grants. Only the selected
  // installation depends on the continued identity of its own directories.
  const active = new Set(homes[c.agent_id]);
  const roots = [...new Set(Object.values(homes).flat().filter(Boolean))]
    .map(path => !existsSync(path) ? path : active.has(path) ? pin(path) : native(path));
  for (const root of roots) { separate(root,state); separate(root,token); }
  const projects = new Map();
  const seen = new Set();
  for (const g of grants) {
    if(!selectedPath(g.path))fail('invalid_request');
    const checks=[];
    const path = pin(g.path,true,checks);
    projects.set(g.workspace_id,{path,checks});
    safeRoot(path);
    if (contains(path,home) || seen.has(path)) fail('invalid_request');
    seen.add(path);
    separate(path,state);
    separate(path,token);
    for (const root of roots) separate(path,root);
    if (![...g.read,...g.write,...g.create].every(p=>/^[a-f0-9]{64}$/.test(p))) fail('invalid_request');
  }
  return (scope, observeEntry) => {
    for (const check of pins) check(observeEntry);
    // The Gateway describes the host before every exchange. An unrelated
    // volume going offline must not break that probe or another project.
    if (scope===false || scope?.op==='host.describe') return;
    // For an existing binding the Gateway carries the project on its
    // authenticated route. The public target contains only session IDs.
    const workspace = scope?.route?.workspace_id ?? scope?.target?.workspace_id;
    if (workspace && !projects.has(workspace)) fail('invalid_request');
    // Only the session host constructs this Set, after applying both the
    // peer's grants and the catalog filter. Recheck shared pins once.
    if (scope?.catalog instanceof Set) {
      const available = new Set();
      for (const id of scope.catalog) {
        const project = projects.get(id);
        if (!project) continue;
        try {
          for (const check of project.checks) check();
          available.add(id);
        } catch {
          // A missing or replaced project cannot contribute cached entries.
        }
      }
      return available;
    }
    for (const [id,{path,checks}] of projects) {
      if (workspace && workspace!==id) continue;
      if (scope?.project && scope.project!==path) continue;
      for (const check of checks) check();
    }
  };
}

const table = grants => Object.fromEntries(grants.map(({workspace_id,path,...access})=>
  [workspace_id,{root:native(path),...access}]));
const piGrants = grants => grants.map(g=>({id:g.workspace_id,title:g.workspace_id,path:native(g.path),
  read_peers:g.read,continue_peers:g.write,create_peers:g.create}));

async function start(c, instanceId, verify) {
  const agent = c.agent_id;
  const token = readFileSync(c.token_file,'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(token)) fail('invalid_request');
  if (sessionAgents.includes(agent)) {
    const { startSessionHost } = await import('./session-host/index.mjs');
    const metadata = JSON.parse(readFileSync(new URL('adapter.json', import.meta.url), 'utf8'));
    return startSessionHost(c, {home, token, table, verify, adapterVersion:metadata.version});
  }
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
    // discover(entry) separately verifies the signature and stable file
    // identity of an explicitly selected share. Discovery never scans SMB.
    if(process.platform==='win32' && !exe.startsWith('\\\\') &&
       !installations().candidates.some(x=>x.exe===exe))fail('invalid_host_binary');
    verify();
    const installation=await qualify(exe,native(codexHome),c.state_dir);
    const host = new Host(installation,config);
    const server = serve({exchange(...args){verify(args[1]);return host.exchange(...args);},close:()=>host.close()},token,c.listen.port);
    await once(server,'listening');
    return {version:installation.version,port:server.address().port,
      inventory:()=>host.inventory(),
      busy:()=>[...host.domain.pool.members.values()].some(w=>!w.idle),
      update:g=>{config.workspaces=table(g);},
      stop:()=>server.shutdown()};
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
  const server=serve({exchange(...args){verify(args[1]);return host.exchange(...args);},close:()=>host.close()},token,c.listen.port);
  await once(server,'listening');
  return {version:install.version,port:server.address().port,busy:()=>host.busy,
    async inventory(){
      const roots=Object.values(install.workspaces).map(w=>w.root);
      const items=agent==='claude-code'
        ? claudeHistory(home,undefined,install.env.CLAUDE_CONFIG_DIR,roots)
        : await antigravityHistory(install,undefined,roots);
      return items.map(s=>({path:s.cwd,count:1}));
    },
    async update(g){install.workspaces=table(g);await host.discoverHistory();},stop:()=>server.shutdown()};
}

const maxFrame = 1048576;
function ownerPipe(input) {
  let bytes = Buffer.alloc(0);
  let overflow = false;

  async function* frames() {
    for await (const data of input) {
      bytes = Buffer.concat([bytes, data]);
      while (bytes.length >= 4) {
        const n = bytes.readUInt32BE();
        if (n > maxFrame) fail('invalid_request');
        if (bytes.length < n + 4) break;
        const request = JSON.parse(bytes.subarray(4, n + 4).toString());
        bytes = bytes.subarray(n + 4);
        yield request;
        if (overflow) fail('invalid_request');
      }
    }
  }

  async function inventory(runtime) {
    if (!runtime.abortInventory) return runtime.inventory();
    if (input.readableEnded || input.destroyed) fail('inventory_unavailable');

    // The iterator is suspended at yield. A final stop frame can keep Node
    // from emitting end until we consume it. Read ahead one frame's worth
    // of bytes, leaving all parsing, dispatch and replies on the owner loop.
    if (bytes.length > maxFrame + 4) {
      overflow = true;
      fail('invalid_request');
    }
    const pending = [bytes];
    let size = bytes.length;
    let cancelled = false;
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      runtime.abortInventory();
    };
    const read = () => {
      const data = input.read();
      if (!data) return;
      size += data.length;
      if (size > maxFrame + 4) {
        overflow = true;
        input.off('readable', read);
        cancel();
      } else pending.push(data);
    };
    input.on('readable', read);
    input.once('end', cancel);
    input.once('close', cancel);
    input.once('error', cancel);
    try {
      const scan = runtime.inventory();
      read();
      return await scan;
    } finally {
      input.off('readable', read);
      input.off('end', cancel);
      input.off('close', cancel);
      input.off('error', cancel);
      if (!overflow && pending.length > 1) bytes = Buffer.concat(pending, size);
    }
  }

  return {frames, inventory};
}
function send(value) {
  if (process.stdout.destroyed) return;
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
async function openAdapter(config, instance_id) {
  if (!validLaunchContract(config) || config.agent_id !== JSON.parse(readFileSync(new URL('adapter.json',import.meta.url))).agent_id ||
      !/^managed-[0-9]+-[a-z0-9]+$/.test(instance_id)) fail('invalid_request');
  let verify = checkPaths(config, config.workspaces);
  remember(config.workspaces);
  const runtime = await start(config, instance_id, (scope, observeEntry) => verify(scope, observeEntry));
  async function update(workspaces) {
    // An unplugged share must be revocable without touching it. Keep the
    // original launcher, profile, token and state identities pinned.
    verify(false);
    const next = checkPaths(config, workspaces);
    remember(workspaces);
    await runtime.update(workspaces);
    config.workspaces = workspaces;
    verify = next;
  }
  return {runtime, update};
}

export async function runOwner(input, send, open = openAdapter) {
  const pipe = ownerPipe(input);
  let config, runtime, update, revision = 0, status = 0;
  try {
    for await (const request of pipe.frames()) {
      if (!config) {
        const instance_id = process.argv[2];
        config = request;
        ({runtime, update} = await open(config, instance_id));
        const {port,version,agent_dir,session_dir}=runtime;
        send({ready:true,...(runtime.health?{provider_health:true}:{}),instance_id,installation_id:config.installation_id,host_ref:config.host_ref,
          generation:config.generation,port,version,agent_dir,session_dir});
      } else if(request.op==='health' && runtime.health) {
        send({provider_error:runtime.health()??null});
      } else if(request.op==='host.inventory'&&request.host_ref===config.host_ref&&request.generation===config.generation){
        // Only the private owner pipe sees candidate paths. Never publish titles or handles.
        try{
          const roots=new Map();
          const identities=new Map();
          const grants=config.workspaces.map(g=>g.path);
          for(const {path:raw,count} of await pipe.inventory(runtime)){
            const path=localPath(raw, process.platform==='win32', grants);
            if(!path)continue;
            if(!identities.has(path))identities.set(path,workspaceIdentity(path,grants));
            const id=identities.get(path);
            if(!id)continue;
            if(!roots.has(id)){
              try{
                const root=native(path);
                checkPaths(config,[{path:root,read:[],write:[],create:[]}]);
                roots.set(id,{path:root,count:0});
              }catch{identities.set(path,undefined);continue}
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
        const closing=runtime;
        runtime=undefined;
        await closing.stop();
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
        await update(request.workspaces);
        send({op:request.op,host_ref:config.host_ref,generation:config.generation,grants_revision:++revision});
      }
    }
  } catch(error) {
    const code=error.code || error.message;
    send({error:/^[a-z_]{1,48}$/.test(code)?code:'adapter_failed'});
    status=1;
  } finally {
    if (runtime) {
      try { await runtime.stop(); }
      catch { status=1; }
    }
  }
  return status;
}

if (import.meta.main) {
  // A departing owner can close both ends before the final reply is written.
  process.stdout.on('error', () => {
    process.exitCode = 1;
    process.stdin.destroy();
  });
  if (await runOwner(process.stdin, send)) process.exitCode=1;
}
