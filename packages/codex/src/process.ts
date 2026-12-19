import {spawn} from 'node:child_process';
export type Installation={exe:string;home:string;version:string;verify:()=>void};
export function environment(home:string){
  const env:NodeJS.ProcessEnv={CODEX_HOME:home,HOME:home,USERPROFILE:home};
  for(const k of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','LANG','LC_ALL','SystemDrive'])
    if(process.env[k])env[k]=process.env[k];
  return env;
}
export function launch(i:Installation){
  i.verify();
  return spawn(i.exe,['app-server','--stdio'],{env:environment(i.home),windowsHide:true,
    cwd:i.home,detached:process.platform!=='win32',stdio:['pipe','pipe','ignore']});
}
