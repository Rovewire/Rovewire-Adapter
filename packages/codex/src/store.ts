import {createHash,randomUUID} from 'node:crypto';
import {closeSync,copyFileSync,existsSync,lstatSync,openSync,readFileSync,readSync,readdirSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {privateTempDirectory} from '@rovewire-labs/common/workspace';
import {join} from 'node:path';
import {wslPath} from './wsl.js';
import {DatabaseSync} from 'node:sqlite';
import {sqlitePath} from '@rovewire-labs/common/journal';
import {Rejection} from '@rovewire-labs/common/session-exchange';

const family=/\.(?:sqlite|db)(?:-(?:wal|shm|journal))?$/i;
const primary=/\.(?:sqlite|db)$/i;
function digest(path:string){
  const hash=createHash('sha256'),buffer=Buffer.alloc(1024*1024);
  const file=openSync(path,'r');
  try{
    for(let n;(n=readSync(file,buffer))>0;)hash.update(buffer.subarray(0,n));
    return hash.digest('hex');
  }finally{closeSync(file)}
}

export function inventory(home:string,allowed:readonly string[],identityOnly=false){
  const ids=new Map<string,string>(),files:string[]=[];
  const root=lstatSync(home,{bigint:true});
  for(const name of readdirSync(home).sort()){
    if(!family.test(name))continue;
    // Third-party databases do not participate in busy checks, copying or provenance.
    // Unknown generations of Codex databases must still fail closed.
    if(!/^(?:state_|thread_history_|logs_|goals_|memories_|queue_|turn_metadata_|\.codex-)/i.test(name))continue;
    const base=name.replace(/-(wal|shm|journal)$/i,'');
    if(name!==name.toLowerCase()||!allowed.includes(base)||!existsSync(join(home,base)))throw new Rejection('incompatible_store');
    // A native writer may be committing a turn when it emits the
    // completion event. Identity tracking reads only primary file metadata.
    // A cold consistency check still requires every sidecar and a stable cut.
    if(identityOnly && !primary.test(name))continue;
    const path=join(home,name);
    const s=lstatSync(path,{bigint:true});
    if(!s.isFile()||s.dev!==root.dev||s.nlink!==1n||realpathSync(path)!==path)throw new Rejection('store_changed');
    if(name.endsWith('-journal')&&s.size>0n)throw new Rejection('store_busy');
    if(primary.test(name)){
      // The Windows WSL file provider reports mtime as birthtime. Reads
      // must bind to the nonzero inode inside this exact distro instead.
      const source=wslPath(path);
      if(source&&!s.ino)throw new Rejection('store_changed');
      ids.set(name,[s.dev,s.ino,source?source.distro+source.path:s.birthtimeNs].join('/'));
    }
    if(!name.endsWith('-shm'))files.push(name);
  }
  return {ids,files};
}

function schema(path:string){
  try{
    const db=new DatabaseSync(sqlitePath(path),{readOnly:true});
    try{
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
      const checks=db.prepare('PRAGMA quick_check').all();
      if(checks.length!==1||checks[0]?.quick_check!=='ok')throw new Rejection('store_corrupt');
      const rows=db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all();
      if(!rows.length)throw new Rejection('store_corrupt');
      const migrations=rows.some(row=>row.name==='_sqlx_migrations')?
        db.prepare('SELECT version,success,hex(checksum) FROM _sqlx_migrations ORDER BY version').all():[];
      if(migrations.some(row=>row.success!==1))throw new Rejection('store_schema_mismatch');
      return JSON.stringify([rows,migrations]);
    }finally{db.close()}
  }catch(e){if(e instanceof Rejection)throw e;throw new Rejection('store_corrupt')}
}

// SQLite is opened only on the copy. Keep the WAL, rebuild its shared index,
// and reject a changing cut before native initialization or source admission.
export async function evaluate(home:string,scratch:string,allowed:readonly string[],reference:string,
  initialize:(copy:string)=>Promise<void>){
  const copy=privateTempDirectory(join(scratch,'store-check-'));
  try{
    const before=inventory(home,allowed);
    const hashes=new Map<string,string>();
    for(const name of before.files){
      const dst=join(copy,name);
      copyFileSync(join(home,name),dst);
      hashes.set(name,digest(dst));
    }
    const verify=()=>{
      const now=inventory(home,allowed);
      if(JSON.stringify([...now.ids])!==JSON.stringify([...before.ids])||now.files.length!==hashes.size||
        now.files.some(name=>hashes.get(name)!==digest(join(home,name))))throw new Rejection('store_changed');
    };
    verify();
    const shapes=new Map<string,string>();
    for(const name of before.ids.keys()){
      const shape=schema(join(copy,name));
      if(existsSync(join(reference,name))&&shape!==schema(join(reference,name)))throw new Rejection('store_schema_mismatch');
      shapes.set(name,shape);
    }
    await initialize(copy);
    for(const [name,shape] of shapes)if(shape!==schema(join(copy,name)))throw new Rejection('store_schema_mismatch');
    verify();
    return verify;
  }catch(e){if(e instanceof Rejection)throw e;throw new Rejection('store_copy_failed')}
  finally{rmSync(copy,{recursive:true,force:true,maxRetries:6})}
}

export function provenance(scratch:string,root:string){
  const path=join(scratch,'codex-source.json');
  const encode=(ids:Map<string,string>)=>JSON.stringify({format:2,root,files:[...ids]});
  return {
    check(ids:Map<string,string>){
      if(!existsSync(path))return;
      const s=lstatSync(path);
      if(!s.isFile()||s.nlink!==1||s.size>16384)throw new Rejection('source_mismatch');
      // Legacy records also pinned the executable and its release. A new
      // process has already passed a fresh capability probe. Retain the
      // binding to the native directory and files across binary upgrades.
      try{
        const saved=JSON.parse(readFileSync(path,'utf8'));
        if((saved.format===1||saved.format===2)&&saved.root===root&&
          JSON.stringify(saved.files)===JSON.stringify([...ids]))return;
      }catch{ /* A malformed record cannot establish store identity. */ }
      throw new Rejection('source_mismatch');
    },
    record(ids:Map<string,string>){
      const tmp=path+'.'+randomUUID();
      writeFileSync(tmp,encode(ids),{flag:'wx',mode:0o600});
      renameSync(tmp,path);
    }
  };
}
