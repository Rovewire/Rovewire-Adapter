import type {Wsl} from './wsl.js';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
export type Installation={wsl?:Wsl;probeOnly?:boolean;sharedEndpoint?:string;exe:string;home:string;version:string;verify:()=>void};
export function environment(home:string){
  const env:NodeJS.ProcessEnv={CODEX_HOME:home};
  for(const k of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','LANG','LC_ALL','SystemDrive'])
    if(process.env[k])env[k]=process.env[k];
  return env;
}
export function launch(i:Installation){
  i.verify();
  const args=i.sharedEndpoint?[fileURLToPath(new URL('./desktop-bridge.js',import.meta.url)),'attach',i.sharedEndpoint,i.exe]:['app-server','--stdio'];
  // An isolated schema check needs no marketplace checkout. A child
  // git process can otherwise keep the temporary profile locked on Windows.
  if(i.probeOnly && !i.sharedEndpoint)args.push('-c','features.plugins=false','-c','features.apps=false');
  if(i.wsl){
    if(i.sharedEndpoint)throw Error('invalid_request');
    return spawn(i.wsl.file,i.wsl.launch(i.home,args),{env:environment(i.home),windowsHide:true,
      cwd:process.env.SystemRoot!,stdio:['pipe','pipe','ignore']});
  }
  return spawn(i.sharedEndpoint?process.execPath:i.exe,args,{env:environment(i.home),windowsHide:true,
    cwd:i.home,detached:process.platform!=='win32',stdio:['pipe','pipe','ignore']});
}
