import {realpathSync,statSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';

// Reject remote shares before touching the filesystem. Drive mounts inside
// WSL and Windows extended-length paths can name the same local directory.
export function localPath(input:string,windows=process.platform==='win32'){
  if(typeof input!=='string'||!input || /[\x00-\x1f]/.test(input))return;
  if(!windows)return isAbsolute(input)&&!input.startsWith('//')?input:undefined;
  const path=input.replaceAll('/','\\')
    .replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'')
    .replace(/^(?:\\\\wsl\.localhost\\[^\\]+)?\\mnt\\([a-z])\\/i,'$1:\\');
  if(!/^(?:[a-z]:\\|\\\\wsl\.localhost\\[^\\]+\\)/i.test(path))return;
  if(path.slice(3).split('\\').some(p=>p==='..'||p==='.'||/[<>:"|?*]|[. ]$/.test(p)))return;
  return path;
}

export function workspaceIdentity(input:string){
  const path=localPath(input);
  if(!path)return;
  try{
    const real=localPath(realpathSync.native(path));
    if(!real)return;
    const st=statSync(real,{bigint:true});
    if(!st.isDirectory())return;
    const volume=real.match(/^\\\\wsl\.localhost\\([^\\]+)/i)?.[1]?.toLowerCase()??'';
    return st.ino ? JSON.stringify([volume,String(st.dev),String(st.ino)]) : resolve(real);
  }catch{return}
}

export function sameWorkspace(a:string,b:string){
  const key=workspaceIdentity(a);
  return key!==undefined&&key===workspaceIdentity(b);
}
