// Real per-thread writer-lock probing for the Codex native store.
// A lock file can linger after its owner exits; only a live OS lock on the
// file means the thread is occupied. Probes open an existing file, try an
// exclusive non-blocking lock, release it and close without creating,
// deleting, writing or touching timestamps. Any probe failure is unknown.
import {linuxLock,wslPath} from './wsl.js';
import {spawn,type ChildProcess,type ChildProcessByStdio} from 'node:child_process';
import type {Readable,Writable} from 'node:stream';
import {closeSync,openSync} from 'node:fs';
import {join} from 'node:path';

export type LockProbe='free'|'locked'|'unknown';
export type Occupancy='managed_active'|'managed_cooling'|'external_locked'|'detached_idle'|'external_unknown';

const DIRECTORY='thread-writer-locks';
const THREAD=/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const PROBE_TIMEOUT=8000;
const STARTUP_TIMEOUT=30000;
const IDLE_TIMEOUT=30000;
const UNIX_CONCURRENCY=12;

export function lockFile(home:string,threadId:string):string|undefined{
  return THREAD.test(threadId)?join(home,DIRECTORY,threadId+'.lock'):undefined;
}
export function externalOccupancy(probe:LockProbe):Occupancy{
  return probe==='locked'?'external_locked':probe==='free'?'detached_idle':'external_unknown';
}
// Concurrent probes of one file would contend with each other on Unix, where
// every descriptor is a distinct open file description. Coalesce identical
// in-flight probes; the entry disappears as soon as the probe settles so the
// next observation always performs a fresh OS probe.
const inflight=new Map<string,Promise<LockProbe>>();
export function probeLock(home:string,threadId:string):Promise<LockProbe>{
  const path=lockFile(home,threadId);
  if(!path)return Promise.resolve('unknown');
  const prior=inflight.get(path);
  if(prior)return prior;
  let work:Promise<LockProbe>;
  const source=wslPath(path);
  work=(source?limitUnix(()=>linuxLock(source)):process.platform==='win32'?windowsProbe(path):unixProbe(path)).finally(()=>{if(inflight.get(path)===work)inflight.delete(path)});
  inflight.set(path,work);
  return work;
}

// A single long-lived Windows PowerShell process compiles the P/Invoke probe
// once and answers base64 path lines with free/locked/unknown. Every pending
// request has a deadline; any timeout, crash or spawn failure fails closed.
// A request that expires during startup leaves the helper starting, so a slow
// first compile is not repeated by every later probe. Otherwise the next probe
// starts a fresh helper. Only our own helper is closed.
const WINDOWS_SCRIPT=[
  "$ErrorActionPreference='Stop'",
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Threading;',
  'using Microsoft.Win32.SafeHandles;',
  'public static class RovewireWriterLockProbe {',
  '  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
  '  private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);',
  '  [DllImport("kernel32.dll", SetLastError=true)]',
  '  private static extern bool LockFileEx(SafeFileHandle handle, uint flags, uint reserved, uint low, uint high, ref NativeOverlapped overlapped);',
  '  [DllImport("kernel32.dll", SetLastError=true)]',
  '  private static extern bool UnlockFileEx(SafeFileHandle handle, uint reserved, uint low, uint high, ref NativeOverlapped overlapped);',
  '  public static string Probe(string path) {',
  '    const uint GENERIC_READ=0x80000000u, GENERIC_WRITE=0x40000000u, SHARE=7u, OPEN_EXISTING=3u, NORMAL=0x80u;',
  '    using (var handle=CreateFileW(path, GENERIC_READ|GENERIC_WRITE, SHARE, IntPtr.Zero, OPEN_EXISTING, NORMAL, IntPtr.Zero)) {',
  '      if (handle.IsInvalid) {',
  '        int error=Marshal.GetLastWin32Error();',
  '        if (error==2 || error==3) return "free";',
  '        if (error==32) return "locked";',
  '        return "unknown";',
  '      }',
  '      var overlapped=new NativeOverlapped();',
  '      if (LockFileEx(handle, 3u, 0u, 0xFFFFFFFFu, 0xFFFFFFFFu, ref overlapped)) {',
  '        UnlockFileEx(handle, 0u, 0xFFFFFFFFu, 0xFFFFFFFFu, ref overlapped);',
  '        return "free";',
  '      }',
  '      int lockError=Marshal.GetLastWin32Error();',
  '      return (lockError==33 || lockError==32) ? "locked" : "unknown";',
  '    }',
  '  }',
  '}',
  "'@",
  "[Console]::Out.WriteLine('ready')",
  '[Console]::Out.Flush()',
  'while($true){',
  '  $line=[Console]::In.ReadLine()',
  '  if($null -eq $line){break}',
  '  try{',
  '    $path=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))',
  '    $result=[RovewireWriterLockProbe]::Probe($path)',
  "  }catch{$result='unknown'}",
  '  [Console]::Out.WriteLine($result)',
  '  [Console]::Out.Flush()',
  '}',
].join('\n');

type Pending={resolve:(probe:LockProbe)=>void;timer:NodeJS.Timeout|undefined};
type Helper={child:ChildProcessByStdio<Writable,Readable,null>;queue:Pending[];buffer:string;ready:boolean;closing:boolean;startup:NodeJS.Timeout|undefined;idle:NodeJS.Timeout|undefined};
let helper:Helper|undefined;

function refs(h:Helper,on:boolean){
  for(const value of [h.child,h.child.stdout,h.child.stdin] as Array<{ref?:()=>void;unref?:()=>void}>){
    try{if(on)value.ref?.();else value.unref?.()}catch{}
  }
}
function stopHelper(h:Helper){
  if(h.closing)return;
  h.closing=true;
  if(helper===h)helper=undefined;
  if(h.startup){clearTimeout(h.startup);h.startup=undefined}
  if(h.idle){clearTimeout(h.idle);h.idle=undefined}
  for(const item of h.queue.splice(0)){if(item.timer)clearTimeout(item.timer);item.resolve('unknown')}
  try{h.child.stdin.destroy()}catch{}
  try{if(h.child.exitCode===null&&!h.child.killed)h.child.kill()}catch{}
  refs(h,false);
}
// The expired request stays queued because the helper still answers its line.
function expire(h:Helper,item:Pending){
  if(h.ready){stopHelper(h);return}
  item.timer=undefined;
  item.resolve('unknown');
  if(!h.queue.some(x=>x.timer))refs(h,false);
}
function idleHelper(h:Helper){
  if(helper!==h||h.queue.length)return;
  refs(h,false);
  if(h.idle)clearTimeout(h.idle);
  h.idle=setTimeout(()=>{if(helper===h&&!h.queue.length)stopHelper(h)},IDLE_TIMEOUT);
  h.idle.unref?.();
}
function receive(h:Helper,line:string){
  if(line==='ready'){
    h.ready=true;
    if(h.startup){clearTimeout(h.startup);h.startup=undefined}
    return;
  }
  if(line!=='free'&&line!=='locked'&&line!=='unknown')return;
  const item=h.queue.shift();
  if(!item)return;
  if(item.timer)clearTimeout(item.timer);
  item.resolve(line);
  if(!h.queue.length)idleHelper(h);
}
function windowsProbe(path:string):Promise<LockProbe>{
  let h=helper;
  if(!h){
    try{
      const encoded=Buffer.from(WINDOWS_SCRIPT,'utf16le').toString('base64');
      const exe=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
      const child=spawn(exe,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],
        {windowsHide:true,stdio:['pipe','pipe','ignore']});
      h={child,queue:[],buffer:'',ready:false,closing:false,startup:undefined,idle:undefined};
      helper=h;
      h.startup=setTimeout(()=>stopHelper(h!),STARTUP_TIMEOUT);
      h.startup.unref?.();
      refs(h,false);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',(chunk:string)=>{
        h!.buffer+=chunk;
        for(;;){
          const end=h!.buffer.indexOf('\n');
          if(end<0)break;
          const line=h!.buffer.slice(0,end).replace(/\r$/,'').trim();
          h!.buffer=h!.buffer.slice(end+1);
          if(line)receive(h!,line);
        }
      });
      child.stdin.on('error',()=>stopHelper(h!));
      child.on('error',()=>stopHelper(h!));
      child.on('exit',()=>stopHelper(h!));
      child.on('close',()=>stopHelper(h!));
    }catch{if(h)stopHelper(h);return Promise.resolve('unknown')}
  }
  const current=h;
  return new Promise<LockProbe>(resolve=>{
    if(current.idle){clearTimeout(current.idle);current.idle=undefined}
    refs(current,true);
    const item:Pending={resolve,timer:undefined};
    current.queue.push(item);
    item.timer=setTimeout(()=>expire(current,item),PROBE_TIMEOUT);
    item.timer.unref?.();
    try{current.child.stdin.write(Buffer.from(path,'utf8').toString('base64')+'\n')}
    catch{stopHelper(current)}
  });
}

let activeUnix=0;
const waitingUnix:Array<()=>void>=[];
function drainUnix(){
  while(activeUnix<UNIX_CONCURRENCY&&waitingUnix.length){const next=waitingUnix.shift()!;next()}
}
function limitUnix<T>(run:()=>Promise<T>):Promise<T>{
  return new Promise<T>((resolve,reject)=>{
    const start=()=>{
      activeUnix++;
      let promise:Promise<T>;
      try{promise=run()}catch(error){activeUnix--;drainUnix();reject(error);return}
      promise.then(value=>{activeUnix--;drainUnix();resolve(value)},error=>{activeUnix--;drainUnix();reject(error)});
    };
    if(activeUnix<UNIX_CONCURRENCY)start();else waitingUnix.push(start);
  });
}
// On Unix the Node descriptor is opened first (never creating the file) and
// inherited by util-linux flock, which returns 0 when it acquired the lock and
// 42 on conflict. Missing flock (for example on macOS) is reported as unknown.
function unixProbe(path:string):Promise<LockProbe>{
  let fd:number;
  try{fd=openSync(path,'r')}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    return Promise.resolve(code==='ENOENT'||code==='ENOTDIR'?'free':'unknown');
  }
  return limitUnix(()=>new Promise<LockProbe>(resolve=>{
    const stdio:Array<'ignore'|number>=new Array(fd).fill('ignore');
    stdio.push(fd);
    let child:ChildProcess;
    let settled=false,timedOut=false;
    let timer:NodeJS.Timeout|undefined;
    const finish=(probe:LockProbe)=>{
      if(settled)return;
      settled=true;
      if(timer)clearTimeout(timer);
      if(timedOut)try{child.kill('SIGKILL')}catch{}
      resolve(probe);
    };
    try{child=spawn('flock',['-n','-x','-E','42',String(fd)],{stdio,windowsHide:true})}
    catch{finish('unknown');return}
    timer=setTimeout(()=>{timedOut=true;finish('unknown')},PROBE_TIMEOUT);
    timer.unref?.();
    child.once('error',()=>finish('unknown'));
    child.once('exit',code=>finish(code===0?'free':code===42?'locked':'unknown'));
  })).finally(()=>{try{closeSync(fd)}catch{}});
}

export function disposeLockProbes(){
  if(helper)stopHelper(helper);
}
