import {execFileSync,spawn} from 'node:child_process';
import {join,win32} from 'node:path';
import {selectedPath} from '@rovewire-labs/common/workspace';
import {Rejection} from '@rovewire-labs/common/session-exchange';

const invalid=():never=>{throw new Rejection('incompatible_store')};
export function location(input:string){
  const path=selectedPath(input,true);
  const match=path?.match(/^\\\\wsl(?:\.localhost|\$)\\([a-z0-9][a-z0-9_.-]*)\\(.+)$/i);
  if(!match)return;
  return {distro:match[1]!,path:'/'+match[2]!.replaceAll('\\','/')};
}
export const wslPath=(input:string)=>process.platform==='win32'?location(input):undefined;
function command(distro:string){
  const root=process.env.SystemRoot;
  if(!root||!/^[a-z]:\\/i.test(root))throw new Rejection('invalid_host_binary');
  return {file:join(root,'System32','wsl.exe'),args:['--distribution',distro,'--cd','/','--exec']};
}

// Preserve the native Linux store and its single-writer file locks. The
// executable is selected locally, never from a workspace or a peer message.
export function backend(home:string){
  const source=wslPath(home);
  if(!source)return;
  const {distro}=source;
  const {file,args}=command(distro);
  const binary=process.env.ROVEWIRE_WSL_CODEX;
  if(!binary||!/^\/(?:[^/\x00-\x1f]+\/)+codex$/.test(binary)||
      /^\/mnt\//.test(binary)||binary.split('/').some(x=>x==='.'||x==='..'))
    throw new Rejection('wsl_codex_required');
  const run=(...tail:string[])=>execFileSync(file,[...args,...tail],
    {encoding:'utf8',timeout:15000,windowsHide:true,stdio:['ignore','pipe','ignore']}).trim();
  const native=run('/usr/bin/realpath','-e','--',binary);
  if(native!==binary)throw new Rejection('invalid_host_binary');
  const mode=run('/usr/bin/stat','-Lc','%f','--',binary);
  if(!/^[0-9a-f]+$/.test(mode)||(parseInt(mode,16)&0xf002)!==0x8000)
    throw new Rejection('invalid_host_binary');
  const unc='\\\\wsl.localhost\\'+distro;
  const toLinux=(input:string)=>{
    const from=location(input);
    if(from)return from.distro.toLowerCase()===distro.toLowerCase()?from.path:invalid();
    if(!selectedPath(input,true)||!/^[a-z]:\\/i.test(input))return invalid();
    const result=run('/usr/bin/wslpath','-a','-u',input);
    if(!result.startsWith('/')||/[\r\n]/.test(result))return invalid();
    return result;
  };
  const fromLinux=(path:string)=>{
    if(!path.startsWith('/')||path.includes('\\'))return invalid();
    const drive=path.match(/^\/mnt\/([a-z])\/(.+)$/);
    const candidate=drive?drive[1]+':\\'+drive[2]!.replaceAll('/','\\'):unc+path.replaceAll('/','\\');
    return selectedPath(candidate,true)??invalid();
  };
  const launch=(cwd:string,tail:string[])=>[...args,'/usr/bin/env','--chdir='+toLinux(cwd),'CODEX_HOME='+toLinux(cwd),binary,...tail];
  return {file,launch,toLinux,fromLinux,exe:win32.join(unc,binary.replaceAll('/','\\'))};
}
export type Wsl=NonNullable<ReturnType<typeof backend>>;

export function linuxLock(path:NonNullable<ReturnType<typeof location>>){
  const {file,args}=command(path.distro);
  // Pass the path as a separate argument. Opening descriptor 9 read-only
  // avoids creating a lock file, unlike flock's pathname form.
  return new Promise<'free'|'locked'|'unknown'>(resolve=>{
    const script='test -x "$2" || exit 1; if [ -d "$2/thread-writer-locks" ]; then test -x "$2/thread-writer-locks" || exit 1; fi; if [ ! -e "$1" ]; then exit 0; fi; exec /usr/bin/flock -n -x -E 42 9 9<"$1"';
    const child=spawn(file,[...args,'/bin/sh','-c',script,'probe',path.path,path.path.split('/').slice(0,-2).join('/')],
      {windowsHide:true,stdio:'ignore',timeout:8000});
    child.on('error',()=>resolve('unknown'));
    child.on('exit',code=>resolve(code===0?'free':code===42?'locked':'unknown'));
  });
}
