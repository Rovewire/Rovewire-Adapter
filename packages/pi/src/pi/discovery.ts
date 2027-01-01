import { open, realpath, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { localPath, selectedPath, workspaceIdentity } from '@rovewire-labs/common/workspace';
import { boundedText, oneLine, safeLabel } from '../canonical.js';
import { HostError } from '../errors.js';
import type { PiSessionEntry, PiSessionFile, PiSessionSummary } from '../types.js';

export interface SessionManagerInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  partial?: boolean;
  firstMessage?: string;
}

export interface SessionManagerLike {
  list(cwd: string, sessionDir?: string): Promise<SessionManagerInfo[]>;
  listAll(sessionDir?: string): Promise<SessionManagerInfo[]>;
  findById(cwd: string, id: string, sessionDir?: string): Promise<string>;
}

interface SessionManagerModule {
  SessionManager: SessionManagerLike;
}

let cached: { key: string; manager: SessionManagerLike } | undefined;

// Only an explicit package selection may initiate a Windows share lookup.
function installationPath(path: string, explicit: boolean) {
  if (process.platform === 'win32') {
    if (!explicit && !/^[a-z]:[\\/]/i.test(path)) return;
  } else if (/^\/mnt\/[a-z](?:\/|$)/i.test(path)) return;
  return selectedPath(path);
}

// Loading the entire interactive CLI on the first catalog call can consume
// the bridge deadline. Verify the package and its actual file layout.
export async function packageIdentity(entry:string,cli?:string) {
  try {
    const requested=installationPath(entry,true);
    const command=cli===undefined?undefined:installationPath(cli,true);
    if(!requested||cli!==undefined&&!command)throw Error();
    const source=installationPath(await realpath(requested),true);
    if(!source)throw Error();
    const dist=dirname(source);
    const root=join(dist,'..');
    if(!installationPath(root,true)||!samePath(join(dirname(requested),'..'),root)||!(await stat(source)).isFile()||
      !samePath(await realpath(join(root,'package.json')),join(root,'package.json')))throw Error();
    const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
    if(pkg.name==='@earendil-works/pi-coding-agent'&&typeof pkg.version==='string'&&pkg.version.length<=96&&pkg.version!=='0.0.0'&&
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pkg.version)&&
      basename(dist)==='dist'&&basename(source)==='index.js'&&pkg.bin?.pi==='dist/bundle/cli.js'){
      const binary=join(dist,'bundle/cli.js');
      if(command?.startsWith('\\\\')&&!samePath(command,binary))throw Error();
      if(samePath(await realpath(command??binary),binary) && (await stat(binary)).isFile()){
        const files=[source,binary,join(root,'package.json'),join(dist,'core/session-manager.js')];
        const stamps=await Promise.all(files.map(async file=>{
          if(!samePath(await realpath(file),file))throw Error();
          const st=await stat(file,{bigint:true});
          if(!st.isFile())throw Error();
          return [st.dev,st.ino,st.size,st.mtimeNs].join('/');
        }));
        return {source,version:String(pkg.version),identity:stamps.join(':')};
      }
    }
  } catch { /* Missing files and wrong package identities fail closed. */ }
  throw new HostError('invalid_host_binary','Select the matching Pi coding agent package and CLI.');
}
async function managerEntry(entry:string){
  const {source}=await packageIdentity(entry);
  const manager=join(dirname(source),'core','session-manager.js');
  if((await stat(manager)).isFile()&&await realpath(manager)===manager)return manager;
  throw new HostError('invalid_host_binary','Invalid Pi session manager');
}

export async function loadSessionManager(packageEntry?: string): Promise<SessionManagerLike> {
  const entry = packageEntry ?? resolvePiPackageEntry();
  const key = (await packageIdentity(entry)).identity;
  if (cached?.key === key) return cached.manager;
  if (cached) throw new HostError('gateway_unavailable','Restart Pi after a package change');
  const module = (await import(pathToFileURL(await managerEntry(entry)).href)) as unknown as SessionManagerModule;
  if (!module.SessionManager || typeof module.SessionManager.listAll!=='function' ||
      typeof module.SessionManager.list!=='function' || typeof module.SessionManager.findById!=='function') {
    throw new HostError('gateway_unavailable', 'Pi package does not provide the required session manager methods');
  }
  cached = { key, manager: module.SessionManager };
  return module.SessionManager;
}

export function resolvePiPackageEntry(): string {
  try {
    const entry = installationPath(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')), false);
    if (!entry) throw Error();
    return entry;
  } catch {
    throw new HostError(
      'gateway_unavailable',
      'Set piPackageEntry to the installed @earendil-works/pi-coding-agent dist/index.js'
    );
  }
}

export function inWorkspace(candidate: string, root: string): boolean {
  const key = workspaceIdentity(candidate, [root]);
  return key !== undefined && key === workspaceIdentity(root, [root]);
}

export async function canonicalWorkspace(path: string): Promise<string> {
  const root = selectedPath(path);
  if (!root) throw new HostError('invalid_request', 'workspace path must be absolute');
  // Pi compares resolved paths without resolving symlinks; use the same rule so
  // junctions and short paths match the session header.
  return resolve(root);
}

export function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// SessionManager.listAll derives exact counts by parsing every JSONL row.
// A managed catalogue needs a bounded title probe, never exact counts.
export async function managedSessions(root:string):Promise<SessionManagerInfo[]> {
  const result:SessionManagerInfo[]=[];
  if(!localPath(root))return result;
  async function visit(dir:string,children:boolean) {
    const files=await readdir(dir,{withFileTypes:true}).catch(error=>{
      if(error.code==='ENOENT')return [];
      throw error;
    });
    for(const entry of files) {
      const path=join(dir,entry.name);
      if(children && entry.isDirectory()) {await visit(path,false);continue}
      if(!entry.isFile() || !entry.name.endsWith('.jsonl'))continue;
      const file=await open(path,'r').catch(()=>undefined);
      if(!file)continue;
      try {
        const stat=await file.stat();
        const buf=Buffer.alloc(Math.min(stat.size,16*1024));
        let bytesRead=0;
        while(bytesRead<buf.length){
          const read=await file.read(buf,bytesRead,buf.length-bytesRead,bytesRead);
          if(!read.bytesRead)break;
          bytesRead+=read.bytesRead;
        }
        const lines=buf.toString('utf8',0,bytesRead).split('\n');
        lines.pop();
        const records=lines.filter(line=>line.trim());
        const header=JSON.parse(records.shift()??'');
        if(header?.type!=='session'||typeof header.id!=='string'||typeof header.cwd!=='string')continue;
        let firstMessage='',name='',messageCount=0;
        for(const line of records) {
          const item=JSON.parse(line);
          if(item.type==='session_info' && typeof item.name==='string')name=item.name;
          if(item.type!=='message')continue;
          messageCount++;
          if(firstMessage || item.message?.role!=='user')continue;
          const content=item.message.content;
          firstMessage=typeof content==='string'?content:Array.isArray(content)?
            content.find(v=>v?.type==='text' && typeof v.text==='string')?.text??'':'';
        }
        const created=new Date(header.timestamp);
        result.push({path,id:header.id,cwd:header.cwd,name,firstMessage,messageCount,
          created:isNaN(created.valueOf())?stat.birthtime:created,modified:stat.mtime,
          partial:bytesRead<stat.size});
      } catch { /* One malformed or concurrently replaced header cannot hide other sessions. */ }
      finally {await file.close()}
    }
  }
  await visit(root,true);
  return result.sort((a,b)=>b.modified.getTime()-a.modified.getTime());
}

export async function listSessions(
  workspace: string,
  sessionDir: string | undefined,
  packageEntry?: string
): Promise<SessionManagerInfo[]> {
  const manager = await loadSessionManager(packageEntry);
  const canonical = await canonicalWorkspace(workspace);
  const list = await manager.listAll(sessionDir);
  return list.filter((item) => inWorkspace(item.cwd, canonical));
}

export async function findSessionPath(
  nativeSessionId: string,
  workspace: string,
  sessionDir: string | undefined,
  packageEntry?: string,
  managedRoot?: string
): Promise<string> {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/.test(nativeSessionId)) {
    throw new HostError('invalid_request', 'invalid native session ID');
  }
  const canonical = await canonicalWorkspace(workspace);
  if(managedRoot){
    const matches=(await managedSessions(managedRoot)).filter(s=>s.id===nativeSessionId&&inWorkspace(s.cwd,canonical));
    if(matches.length===1 && localPath(matches[0]!.path))return matches[0]!.path;
    throw new HostError('not_found','no unambiguous session in the granted workspace');
  }
  const manager = await loadSessionManager(packageEntry);
  if(!sessionDir){
    const match=(await manager.listAll()).find(s=>s.id===nativeSessionId&&inWorkspace(s.cwd,canonical));
    // A granted cwd does not authorize an unrelated network transcript.
    const path=match&&localPath(match.path);
    if(path)return path;
    throw new HostError('not_found','session not found in this workspace');
  }
  try {
    const path = selectedPath(await manager.findById(canonical, nativeSessionId, sessionDir));
    if (path && (localPath(path) || samePath(dirname(path), sessionDir))) return path;
  } catch (error) {
    if (error instanceof HostError) throw error;
  }
  // Pi's findById returns undefined (or swallows readdir errors) instead of
  // throwing, so a header scan is the portable fallback.
  const fallback = await findByHeader(sessionDir, nativeSessionId, canonical);
  if (fallback) return fallback;
  throw new HostError('not_found', 'session not found in this workspace');
}

async function findByHeader(
  sessionDir: string,
  nativeSessionId: string,
  workspace: string
): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(sessionDir);
  } catch {
    return undefined;
  }
  for (const name of names.sort().reverse()) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(sessionDir, name);
    try {
      const header = await readSessionHeader(path);
      if (header.id === nativeSessionId && inWorkspace(header.cwd, workspace)) return path;
    } catch {
      // Keep scanning; a damaged unrelated session is not a lookup failure.
    }
  }
  return undefined;
}

// Decode UTF-8 across chunk boundaries. Pi only commits newline-terminated
// records, so a partial final line is left for the next observation.
async function* sessionLines(path: string, headerOnly: boolean) {
  const file = await open(path, 'r');
  try {
    // A concurrent appender must not keep this scan open indefinitely.
    const { size } = await file.stat();
    if (!size) return;
    if(headerOnly) {
      const buffer=Buffer.allocUnsafe(Math.min(size,256*1024));
      for(let at=0;at<buffer.length;) {
        const {bytesRead}=await file.read(buffer,at,Math.min(16*1024,buffer.length-at),at);
        if(!bytesRead)break;
        at+=bytesRead;
        const lf=buffer.subarray(0,at).lastIndexOf(10);
        if(lf<0)continue;
        const line=buffer.toString('utf8',0,lf).split('\n').find(s=>s.trim());
        if(line){yield [line];return}
      }
      return;
    }
    const pending: string[] = [];
    const input = file.createReadStream({
      encoding: 'utf8', highWaterMark: 256 * 1024, end: size - 1
    });
    for await (const chunk of input) {
      const lines: string[] = chunk.split('\n');
      const tail = lines.pop()!;
      if (lines.length) {
        if (pending.length) {
          pending.push(lines[0]!);
          lines[0] = pending.join('');
          pending.length = 0;
        }
        yield lines;
      }
      if (tail) pending.push(tail);
    }
  } finally {
    await file.close();
  }
}

// Identity checks during lookup must not reparse the active branch. The
// managed history reader separately verifies the header on each page.
export async function readSessionHeader(path: string): Promise<PiSessionFile['header']> {
  const file = await scanSession(path, true);
  if (!file) throw new HostError('not_found', 'empty session file');
  return file.header;
}

export async function readSessionFile(path: string): Promise<PiSessionFile> {
  const file = await scanSession(path);
  if (!file) throw new HostError('not_found', 'empty session file');
  return file;
}

async function scanSession(path: string, headerOnly = false) {
  let header: PiSessionFile['header'] | undefined;
  const entries: PiSessionEntry[] = [];
  let lineNumber = 0;
  for await (const lines of sessionLines(path, headerOnly)) for (const line of lines) {
    lineNumber++;
    if (!line || !line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new HostError('adaptation_gap', `session file has malformed JSON at line ${lineNumber}`);
    }
    if (!value || typeof value !== 'object') {
      throw new HostError('adaptation_gap', `session file has a non-object entry at line ${lineNumber}`);
    }
    const record = value as Record<string, unknown>;
    if (!header) {
      if (record.type !== 'session' || typeof record.id !== 'string' || typeof record.cwd !== 'string') {
        throw new HostError('adaptation_gap', 'session file has no valid session header');
      }
      header = {
        type: 'session',
        version: typeof record.version === 'number' ? record.version : 0,
        id: record.id,
        timestamp: typeof record.timestamp === 'string' ? record.timestamp : new Date(0).toISOString(),
        cwd: record.cwd,
        ...(typeof record.parentSession === 'string' ? { parentSession: record.parentSession } : {})
      };
      if (headerOnly) return { header, entries };
      continue;
    }
    if (typeof record.id !== 'string' || typeof record.type !== 'string') {
      throw new HostError('adaptation_gap', `session entry ${lineNumber} lacks a stable id or type`);
    }
    entries.push(record as PiSessionEntry);
  }
  return header && { header, entries };
}

export function toSummary(
  info: SessionManagerInfo,
  workspaceId: string,
  busy = false
): PiSessionSummary {
  return {
    native_session_id: info.id,
    workspace_id: workspaceId,
    title: sanitizeTitle(info.name || info.firstMessage || info.id),
    busy,
    created_at: info.created.toISOString(),
    modified_at: info.modified.toISOString(),
    ...(!info.partial && {message_count:info.messageCount})
  };
}

export function sanitizeTitle(value: string): string {
  const cleaned = value
    .replace(
      /(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|(?<![:/])\\\\[^\s\\/"'`]+[\\/]|(?<![:/])\/(?:home|Users|root|etc|var|opt|usr|tmp|srv|mnt|data|workspace)\b|(?<![:/])\/(?:[^\s\/"'`]+\/)+|(?<![:/])~\/)[^\s"'`]*/g,
      '<path>'
    )
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
  return boundedText(oneLine(cleaned, 160), 160);
}

export function entryKey(entry: PiSessionEntry): string {
  return `${safeLabel(entry.id)}:${safeLabel(entry.type)}`;
}

export async function isSessionFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Read-only enumeration. A version directory is never proof of package identity. */
export async function discoverPi(roots=(process.env.PATH??'').split(delimiter),
  releases=join(homedir(),'.pi','agent','install','releases')){
  const candidates=roots.filter(path=>installationPath(path,false)).map(base=>join(base,'node_modules'));
  if(process.env.APPDATA&&installationPath(process.env.APPDATA,false))candidates.push(join(process.env.APPDATA,'npm/node_modules'));
  if(installationPath(releases,false)){
    for(const dir of await readdir(releases,{withFileTypes:true}).catch(()=>[])){
      if(dir.isDirectory())candidates.push(join(releases,dir.name,'node_modules'));
    }
  }
  const found=new Map<string,Awaited<ReturnType<typeof packageIdentity>>>();
  for(const base of candidates){
    const entry=join(base,'@earendil-works/pi-coding-agent/dist/index.js');
    try{
      const p=await packageIdentity(entry);
      found.set(p.identity,p);
    }catch{/* An unrelated npm installation does not shadow other roots. */}
  }
  return [...found.values()];
}
