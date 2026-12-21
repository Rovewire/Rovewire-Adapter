import {execFileSync} from 'node:child_process';
import {existsSync,realpathSync,statSync,readFileSync} from 'node:fs';
import {basename,delimiter,dirname,isAbsolute,join,resolve} from 'node:path';
import {Rejection} from '@rovewire-labs/common/session-exchange';

const win=process.platform==='win32';
const binary=win?'codex.exe':'codex';
function desktop(){
  if(win){
    const ps=join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const query="Get-AppxPackage OpenAI.Codex | Where-Object { $_.Publisher -eq 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B' -and $_.Architecture -eq '"+process.arch+"' } | Select-Object -First 1 -ExpandProperty InstallLocation";
    const path=execFileSync(ps,['-NoProfile','-NonInteractive','-Command',query],{encoding:'utf8',windowsHide:true,timeout:15000}).trim();
    if(path)return join(path,'app/resources',binary);
  }else return process.platform==='darwin'?'/Applications/Codex.app/Contents/Resources/codex':'/opt/Codex/resources/codex';
}
export function discover(override?:string){
  const candidate=(path:string)=>{
    if(!isAbsolute(path)||(!win&&/^\/mnt\/[a-z]\//i.test(path)))throw new Rejection('invalid_host_binary');
    const exe=realpathSync(path);
    if(basename(exe)!==binary||!statSync(exe).isFile()||(!win&&(statSync(exe).mode&2)))throw new Rejection('invalid_host_binary');
    return exe;
  };
  try{
    if(override!==undefined)return candidate(override);
    const app=desktop();
    if(app&&existsSync(app))return candidate(app);
    for(const dir of (process.env.PATH??'').split(delimiter)){
      if(!isAbsolute(dir))continue;
      const target=join(dir,binary);
      if(existsSync(target)&&!realpathSync(target).endsWith('.js'))return candidate(target);
      const root=win?join(dir,'node_modules/@openai/codex'):existsSync(target)?resolve(dirname(realpathSync(target)),'..'):'';
      if(!root||!existsSync(join(root,'package.json')))continue;
      const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
      if(pkg.name!=='@openai/codex'||pkg.bin?.codex!=='bin/codex.js')continue;
      const variant='codex-'+process.platform+'-'+process.arch;
      const triple=(process.arch==='x64'?'x86_64':'aarch64')+(win?'-pc-windows-msvc':process.platform==='darwin'?'-apple-darwin':'-unknown-linux-musl');
      for(const base of [join(root,'node_modules/@openai',variant),join(root,'..',variant),root]){
        const path=join(base,'vendor',triple,'codex',binary);
        if(existsSync(path))return candidate(path);
      }
    }
  }catch{/* Explicit failures never fall through to another installation. */}
  throw new Rejection('invalid_host_binary',{remedy:'Select the native Codex executable for this platform.'});
}
