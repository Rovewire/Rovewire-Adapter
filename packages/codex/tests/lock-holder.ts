// Test-only real OS lock holders for the per-thread Codex writer lock.
// Linux: util-linux flock holds the lock on an existing file while cat waits.
// Windows: a PowerShell process calls LockFileEx with the same whole-file
// exclusive range and fail-immediately flags the Codex kernel uses.
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {join} from 'node:path';

export type LockHolder={child:ChildProcessWithoutNullStreams;release:()=>Promise<void>};

const WINDOWS_HOLDER=[
  "$ErrorActionPreference='Stop'",
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Threading;',
  'using Microsoft.Win32.SafeHandles;',
  'public static class RovewireTestLockHolder {',
  '  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
  '  private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);',
  '  [DllImport("kernel32.dll", SetLastError=true)]',
  '  private static extern bool LockFileEx(SafeFileHandle handle, uint flags, uint reserved, uint low, uint high, ref NativeOverlapped overlapped);',
  '  [DllImport("kernel32.dll", SetLastError=true)]',
  '  private static extern bool UnlockFileEx(SafeFileHandle handle, uint reserved, uint low, uint high, ref NativeOverlapped overlapped);',
  '  public static void Hold(string path) {',
  '    using (var handle=CreateFileW(path, 0xC0000000u, 7u, IntPtr.Zero, 3u, 0x80u, IntPtr.Zero)) {',
  '      if (handle.IsInvalid) throw new Exception("open " + Marshal.GetLastWin32Error());',
  '      var overlapped=new NativeOverlapped();',
  '      if (!LockFileEx(handle, 3u, 0u, 0xFFFFFFFFu, 0xFFFFFFFFu, ref overlapped)) throw new Exception("lock " + Marshal.GetLastWin32Error());',
  '      Console.Out.WriteLine("ready"); Console.Out.Flush();',
  '      Console.In.ReadLine();',
  '      UnlockFileEx(handle, 0u, 0xFFFFFFFFu, 0xFFFFFFFFu, ref overlapped);',
  '    }',
  '  }',
  '}',
  "'@",
  '[RovewireTestLockHolder]::Hold($env:RW_LOCK_PATH)',
].join('\n');

export async function holdLock(file:string):Promise<LockHolder>{
  let child:ChildProcessWithoutNullStreams;
  if(process.platform==='win32'){
    const exe=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const encoded=Buffer.from(WINDOWS_HOLDER,'utf16le').toString('base64');
    child=spawn(exe,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],
      {windowsHide:true,env:{...process.env,RW_LOCK_PATH:file}});
  }else child=spawn('flock',['-x',file,'sh','-c','echo ready; cat'],{windowsHide:true});
  child.stderr.resume();
  await new Promise<void>((resolve,reject)=>{
    let data='';
    const cleanup=()=>{child.stdout.off('data',onData);child.off('exit',onExit);child.off('error',onError)};
    const onData=(chunk:Buffer)=>{data+=chunk.toString('utf8');if(data.includes('ready')){cleanup();resolve()}};
    const onExit=(code:number|null)=>{cleanup();reject(new Error('lock holder exited before ready: '+code+' '+data))};
    const onError=(error:Error)=>{cleanup();reject(error)};
    child.stdout.on('data',onData);child.once('exit',onExit);child.once('error',onError);
  });
  return {child,release:async()=>{
    if(child.exitCode!==null)return;
    child.stdin.end();
    await new Promise<void>(resolve=>child.once('exit',()=>resolve()));
  }};
}
