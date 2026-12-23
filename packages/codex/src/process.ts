import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
export type Installation={sharedEndpoint?:string;exe:string;home:string;version:string;verify:()=>void};
export function environment(home:string){
  const env:NodeJS.ProcessEnv={CODEX_HOME:home};
  for(const k of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','LANG','LC_ALL','SystemDrive'])
    if(process.env[k])env[k]=process.env[k];
  return env;
}
export function launch(i:Installation){
  i.verify();
  const args=i.sharedEndpoint?[fileURLToPath(new URL('./desktop-bridge.js',import.meta.url)),'attach',i.sharedEndpoint,i.exe]:['app-server','--stdio'];
  return spawn(i.sharedEndpoint?process.execPath:i.exe,args,{env:environment(i.home),windowsHide:true,
    cwd:i.home,detached:process.platform!=='win32',stdio:['pipe','pipe','ignore']});
}
