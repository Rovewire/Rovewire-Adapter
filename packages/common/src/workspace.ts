import {lstatSync, mkdtempSync, readlinkSync, realpathSync, statSync} from 'node:fs';
import {isAbsolute, resolve, win32} from 'node:path';

// Only for adapter-owned paths. Keep ordinary names for native CLIs when
// possible. On Windows mkdtemp can report a missing parent for long paths
// even though stat and mkdir succeed on that same directory.
export function privateTempDirectory(prefix:string):string {
  try { return mkdtempSync(prefix); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || !isAbsolute(prefix) ||
        (code !== 'ENOENT' && code !== 'ENAMETOOLONG')) throw error;
    return mkdtempSync(win32.toNamespacedPath(prefix));
  }
}

const unsafe = (part:string) => !part || part === '.' || part === '..' ||
  /[\x00-\x1f\x7f<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part);
const wsl = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\/i;

// WSL reports a mutable creation time for directories. Creating a file
// in a project must not invalidate its grant. Keep the canonical path,
// device and nonzero file ID. Regular files still include their full stamp.
export function pathStamp(path:string, directory:boolean,
  stat:{dev:bigint;ino:bigint;birthtimeNs:bigint;size:bigint;mtimeNs:bigint}) {
  const sharedDirectory = directory && wsl.test(path);
  if (sharedDirectory && !stat.ino) return;
  return [path,stat.dev,stat.ino,sharedDirectory ? '' : stat.birthtimeNs,
    ...(directory ? [] : [stat.size,stat.mtimeNs])].join('|');
}

// A share alone is not a project or a CLI entry. Only the explicit picker and
// grants accept network paths. Native histories cannot initiate SMB lookups.
export function sharePath(input:unknown):string|undefined {
  if (typeof input !== 'string' || !input.startsWith('\\\\')) return;
  const path = input.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\');
  const parts = path.slice(2).split('\\');
  const [server, share] = parts;
  if (parts.length < 3 || !server || !share || parts.some(unsafe) ||
      /^(?:ipc\$|pipe)$/i.test(share) || /[ @]/.test(server)) return;
  return path;
}

export function selectedPath(input:string, windows=process.platform==='win32') {
  if (typeof input !== 'string' || !input || /[\x00-\x1f\x7f]/.test(input)) return;
  if (!windows) return isAbsolute(input) && !input.startsWith('//') ? input : undefined;
  const path = input.replaceAll('/','\\')
    .replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'');
  if (path.startsWith('\\\\')) return sharePath(path);
  if (!/^[a-z]:\\/i.test(path)) return;
  if (path.length > 3 && path.slice(3).replace(/\\$/,'').split('\\').some(unsafe)) return;
  return path;
}

// A local junction cannot authorize a remote target. The two WSL provider
// names are aliases for the same distro.
export function sameShare(a:string,b:string,windows=process.platform==='win32') {
  if (!windows) return true;
  const share = (path:string) => path.match(wsl)?.[1]?.toLowerCase() ??
    (path.startsWith('\\\\') ? win32.parse(path).root.toLowerCase() : '');
  return share(a) === share(b);
}

// Use this for candidate paths supplied by an agent. Remote candidates must
// match an existing explicit grant *before* any realpath/stat operation.
export function localPath(input:string, windows=process.platform==='win32', grants:readonly string[]=[]) {
  // A native history may describe a Windows project by its Linux mount.
  // Never perform this translation on a selected installation or runtime.
  const value = windows && typeof input === 'string' ? input.replaceAll('/','\\')
    .replace(/^(?:\\\\wsl(?:\.localhost|\$)\\[^\\]+)?\\mnt\\([a-z])\\/i,'$1:\\') : input;
  const path = selectedPath(value, windows);
  if (!path || !windows || !path.startsWith('\\\\') || wsl.test(path)) return path;
  return grants.some(root => {
    const allowed = selectedPath(root, true);
    return allowed && win32.relative(allowed, path) === '';
  }) ? path : undefined;
}

// A history path on a drive can hide a junction to an unrelated server.
// Inspect each parent before resolving the next component or opening it.
// Explicit shares have already been checked against the workspace grants.
export function localHistoryTarget(input:string, readLink:(path:string)=>string|undefined) {
  let path = selectedPath(input,true);
  for (let hops=0; path && hops<=32; hops++) {
    if (path.startsWith('\\\\')) return;
    const parts = path.slice(3).split('\\');
    let current = path.slice(0,3);
    let target:string|undefined;
    for (const [i, part] of parts.entries()) {
      current = win32.join(current,part);
      target = readLink(current);
      if (target === undefined) continue;
      path = selectedPath(win32.resolve(win32.dirname(current),target,...parts.slice(i+1)),true);
      break;
    }
    if (target === undefined) return path;
  }
}

export function workspaceIdentity(input:string, grants:readonly string[]=[]) {
  const path = localPath(input, process.platform==='win32', grants);
  if (!path) return;
  try {
    const checked = process.platform==='win32' && !path.startsWith('\\\\')
      ? localHistoryTarget(path, p => lstatSync(p).isSymbolicLink() ? readlinkSync(p) : undefined)
      : path;
    if (!checked) return;
    const real = localPath(realpathSync.native(checked), process.platform==='win32', grants);
    if (!real || !sameShare(path,real)) return;
    const st = statSync(real,{bigint:true});
    if (!st.isDirectory()) return;
    const volume = real.match(wsl)?.[1]?.toLowerCase() ??
      (real.startsWith('\\\\') ? win32.parse(real).root.toLowerCase() : '');
    return st.ino ? JSON.stringify([volume,String(st.dev),String(st.ino)]) : resolve(real);
  } catch { return; }
}

export function sameWorkspace(a:string,b:string) {
  const key=workspaceIdentity(a);
  return key!==undefined && key===workspaceIdentity(b);
}
