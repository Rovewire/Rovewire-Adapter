import {execFileSync} from 'node:child_process';
import {existsSync,realpathSync,statSync,readFileSync,openSync,closeSync,readSync} from 'node:fs';
import {basename,delimiter,dirname,isAbsolute,join,resolve,relative,sep,win32} from 'node:path';
import {Rejection} from '@rovewire-labs/common/session-exchange';
import {sameShare,selectedPath} from '@rovewire-labs/common/workspace';

const win=process.platform==='win32';
const binary=win?'codex.exe':'codex';
const invalid=()=>new Rejection('invalid_host_binary');
function desktop(){
  if(!win)return [process.platform==='darwin'?'/Applications/Codex.app/Contents/Resources':'/opt/Codex/resources'];
  const ps=join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const query="$ErrorActionPreference='Stop'; Get-AppxPackage OpenAI.Codex | Where-Object { $_.Name -eq 'OpenAI.Codex' -and $_.PublisherId -eq '2p2nqsd0c76g0' -and $_.Publisher -eq 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B' -and $_.Architecture -eq '"+process.arch+"' } | Select-Object -ExpandProperty InstallLocation";
  return execFileSync(ps,['-NoProfile','-NonInteractive','-Command',query],{encoding:'utf8',windowsHide:true,timeout:15000,
    stdio:['ignore','pipe','ignore']}).trim().split(/\r?\n/).filter(Boolean).map(path=>join(path,'app/resources'));
}
// App Paths and portable installations have no package identity. Require a
// trusted executable signature before treating one as an installation.
function standalone(add:(exe:string)=>void) {
  const ps=join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const query=[
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "foreach($hive in @('HKCU:','HKLM:')) {",
    "  $k=$hive+'\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\codex.exe'",
    "  if(Test-Path -LiteralPath $k){(Get-Item -LiteralPath $k).GetValue('')}",
    "}",
    "if($env:LOCALAPPDATA -notmatch '^[a-z]:[\\\\/]'){return}",
    "$base=Join-Path $env:LOCALAPPDATA 'Microsoft\\WinGet\\Packages'",
    "if(Test-Path -LiteralPath $base){",
    "  Get-ChildItem -LiteralPath $base -Directory -Filter 'OpenAI.Codex_*' | ForEach-Object {",
    "    Join-Path $_.FullName 'codex-"+(process.arch==='x64'?'x86_64':'aarch64')+"-pc-windows-msvc.exe'",
    "  }",
    "}"
  ].join('\n');
  try{
    for(const file of execFileSync(ps,['-NoProfile','-NonInteractive','-Command',query],
      {encoding:'utf8',windowsHide:true,timeout:15000,stdio:['ignore','pipe','ignore']}).split(/\r?\n/)){
      if(file)add(file.replace(/^"|"$/g,''));
    }
  }catch{/* Other discovery sources remain independent. */}
  if(process.env.LOCALAPPDATA)add(join(process.env.LOCALAPPDATA,'Programs/OpenAI/Codex/bin/codex.exe'));
  if(process.env.USERPROFILE)add(join(process.env.USERPROFILE,'.local/bin/codex.exe'));
}
function signed(exe:string){
  const ps=join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const query="$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:RW_BINARY; "+
    "if($s.Status -ne 'Valid' -or $s.SignerCertificate.GetNameInfo('SimpleName',$false) -ne 'OpenAI OpCo, LLC'){exit 1}";
  execFileSync(ps,['-NoProfile','-NonInteractive','-Command',query],
    {env:{...process.env,RW_BINARY:exe},windowsHide:true,stdio:'ignore',timeout:20000});
}
// A PATH, registry or package discovery result is never a network selection.
function automatic(path:string){
  return win?/^[a-z]:[\\/]/i.test(path):isAbsolute(path)&&!/^\/(?:\/|mnt\/[a-z](?:\/|$))/i.test(path);
}
function candidate(path:string,base?:string,explicit=false){
  const native=(p:string)=>{
    if(win&&explicit)return selectedPath(p,true);
    return automatic(p)?p:undefined;
  };
  const entry=native(path);
  if(!entry)throw invalid();
  const exe=native(realpathSync.native(entry));
  if(!exe||!sameShare(entry,exe,win))throw invalid();
  const info=statSync(exe,{bigint:true});
  const name=win?win32.basename(exe).toLowerCase():basename(exe);
  const portable=win&&name==='codex-'+(process.arch==='x64'?'x86_64':'aarch64')+'-pc-windows-msvc.exe';
  if(name!==binary&&!portable||!info.isFile()||(!win&&(info.mode&2n)))throw invalid();
  if(base){
    const rel=relative(realpathSync.native(base),exe);
    if(isAbsolute(rel)||rel.startsWith('..'+sep))throw invalid();
  }
  if(win){
    const fd=openSync(exe,'r');
    try{
      const bytes=Buffer.alloc(64);
      if(readSync(fd,bytes)!==64||bytes.readUInt16LE()!==0x5a4d)throw invalid();
      if(readSync(fd,bytes,0,6,bytes.readUInt32LE(60))!==6||bytes.readUInt32LE()!==17744||
          bytes.readUInt16LE(4)!==(process.arch==='x64'?0x8664:0xaa64))throw invalid();
    }finally{closeSync(fd)}
  }
  return {exe,identity:[info.dev,info.ino,info.size,info.mtimeNs].join('/')};
}
export function installations(dirs=(process.env.PATH??'').split(delimiter)){
  const found=new Map<string,ReturnType<typeof candidate>>();
  const add=(path:string,base?:string)=>{
    try{
      const item=candidate(path,base);
      if(found.has(item.identity))return;
      if(win&&!base){
        signed(item.exe);
        if(candidate(path).identity!==item.identity)return;
      }
      found.set(item.identity,item);
    }catch{/* skip invalid entries independently */}
  };
  let appxError=false;
  try{for(const base of desktop())add(join(base,binary),base)}catch{appxError=true}
  if(win)standalone(add);
  const roots=new Set<string>();
  if(win&&process.env.APPDATA&&automatic(process.env.APPDATA))roots.add(join(process.env.APPDATA,'npm/node_modules/@openai/codex'));
  for(const dir of dirs){
    if(!automatic(dir))continue;
    const target=join(dir,binary);
    add(target);
    roots.add(join(dir,'node_modules/@openai/codex'));
    if(!win&&existsSync(target))roots.add(resolve(dirname(realpathSync(target)),'..'));
  }
  const variant='codex-'+process.platform+'-'+process.arch;
  const triple=(process.arch==='x64'?'x86_64':'aarch64')+(win?'-pc-windows-msvc':process.platform==='darwin'?'-apple-darwin':'-unknown-linux-musl');
  const metadata=(root:string)=>JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
  for(const root of roots){
    try{
      const pkg=metadata(root);
      if(pkg.name!=='@openai/codex'||pkg.bin?.codex!=='bin/codex.js')continue;
    }catch{continue}
    for(const base of [join(root,'node_modules/@openai',variant),join(root,'..',variant),root]){
      if(base!==root){
        try{
          const pkg=metadata(base);
          if(!['@openai/'+variant,'@openai/codex'].includes(pkg.name)||
             !pkg.os?.includes(process.platform)||!pkg.cpu?.includes(process.arch))continue;
        }catch{continue}
      }
      for(const layout of ['bin','codex'])add(join(base,'vendor',triple,layout,binary),base);
    }
  }
  return {candidates:[...found.values()],appxError};
}
export function discover(override?:string){
  if(override!==undefined){
    try{
      const item=candidate(override,undefined,true);
      if(win&&item.exe.startsWith('\\\\')){
        // UNC files cannot inherit AppX or npm discovery provenance.
        signed(item.exe);
        const current=candidate(override,undefined,true);
        if(current.exe!==item.exe||current.identity!==item.identity)throw invalid();
      }
      return item.exe;
    }catch{throw invalid()}
  }
  const {candidates,appxError}=installations();
  if(candidates.length!==1)throw new Rejection(candidates.length?'installation_required':appxError?'appx_unavailable':'invalid_host_binary');
  return candidates[0]!.exe;
}
