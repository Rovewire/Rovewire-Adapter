import {execFile,execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {Rejection} from '@rovewire-labs/common/session-exchange';

const shell=()=>join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
const args=(script:string)=>['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop';"+script];

// A stdio-only AppX process cannot authenticate an independent transport.
// Never connect to the browser, MCP, sandbox or application-tools pipes.
function occupants(home:string) {
  if(process.platform!=='win32')return [];
  const selected=process.env.CODEX_HOME||resolve(homedir(),'.codex');
  if(resolve(home).toLowerCase()!==resolve(selected).toLowerCase() &&
     resolve(home).toLowerCase()!==resolve(homedir(),'.codex').toLowerCase())return [];
  try{
    const script=[
      "Get-CimInstance Win32_Process -Filter \"Name='codex.exe' OR Name='ChatGPT.exe'\" |",
      "Where-Object { ($_.Name -eq 'codex.exe' -and $_.ParentProcessId -ne "+process.pid+") -or",
      "($_.Name -eq 'ChatGPT.exe' -and $_.ExecutablePath -like '*WindowsApps*OpenAI.Codex_*' -and $_.CommandLine -notlike '*--type=*') } |",
      "Select-Object -ExpandProperty ProcessId"
    ].join(' ');
    const out=execFileSync(shell(),args(script),{windowsHide:true,encoding:'utf8',timeout:30000,stdio:['ignore','pipe','ignore']});
    const ids=out.trim().split(/\s+/).filter(Boolean).map(Number);
    if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw Error();
    return ids;
  }catch{throw new Rejection('occupancy_unknown')}
}
export function assertIdle(home:string) {
  if(occupants(home).length)throw new Rejection('external_locked');
}
export async function awaitDesktopExit(home:string,notify:(frame:object)=>void) {
  let ids=occupants(home);
  if(!ids.length)return;
  notify({waiting:'desktop_exit'});
  while(ids.length){
    // Stop the observer too if the owner cancels registration.
    const script=[
      "$owner=[Diagnostics.Process]::GetProcessById("+process.pid+")",
      "$other=Get-Process -Id "+ids[0]+" -ErrorAction SilentlyContinue",
      "if($other){$handles=@($owner,$other) | ForEach-Object { $h=[Threading.ManualResetEvent]::new($false); $h.SafeWaitHandle=[Microsoft.Win32.SafeHandles.SafeWaitHandle]::new($_.Handle,$false); $h }; [void][Threading.WaitHandle]::WaitAny($handles)}"
    ].join(';');
    try{await promisify(execFile)(shell(),args(script),{windowsHide:true})}
    catch{throw new Rejection('occupancy_unknown')}
    ids=occupants(home);
  }
  notify({resuming:true});
}
