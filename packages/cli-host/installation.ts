import {localPath, sameShare, selectedPath} from '@rovewire-labs/common/workspace';
import { homedir } from 'node:os';
import childProcess from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { Rejection, row } from '@rovewire-labs/common/session-exchange';

type Workspace = { root: string; read: string[]; write: string[]; create: string[] };
export interface Installation {
  models?: string[];
  name: string;
  version: string;
  exe: string;
  home: string;
  state: string;
  host: string;
  port: number;
  token_file: string;
  workspaces: Record<string, Workspace>;
  env: NodeJS.ProcessEnv;
}

const windows = process.platform === 'win32';
const invalid = () => new Rejection('invalid_request');
const binaryError = () => new Rejection('invalid_host_binary');

function nativePath(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) ||
      (windows ? !/^[a-z]:[\\/]/i.test(value) : /^\/mnt\/[a-z]\//i.test(value))) throw invalid();
  const path = windows ? realpathSync.native(value) : realpathSync(value);
  if (windows && !/^[a-z]:[\\/]/i.test(path)) throw invalid();
  if (!windows && /^\/mnt\/[a-z]\//i.test(path)) throw invalid();
  return path;
}

// Only the selected binary and project grants can name network locations.
// Keep home, authentication and state directories on their original path rules.
function selectedNativePath(value: unknown) {
  const path = typeof value === 'string' && selectedPath(value, windows);
  if (!path) throw invalid();
  const real = localPath(realpathSync.native(path), windows, [path]);
  if (!real || !sameShare(path, real, windows)) throw invalid();
  return real;
}

function directory(path: unknown) {
  const root = nativePath(path);
  if (!statSync(root).isDirectory()) throw invalid();
  return root;
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function separate(a: string, b: string) {
  if (contains(a, b) || contains(b, a)) throw invalid();
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && Buffer.byteLength(value) <= 256 && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

function grants(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))) throw invalid();
  return [...new Set(value)];
}

export function readToken(path: string) {
  try {
    const info = statSync(path);
    if (info.isFile() && info.size >= 64 && info.size <= 66) {
      const text = readFileSync(path, 'utf8');
      if (/^[a-f0-9]{64}(\r?\n)?$/i.test(text)) return text.slice(0, 64);
    }
  } catch { /* Keep file paths and OS diagnostics local. */ }
  throw new Rejection('authentication');
}

function environment(home: string, driver?: string) {
  const env: NodeJS.ProcessEnv = {
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const keys = ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','TMPDIR','XDG_CONFIG_HOME','XDG_CACHE_HOME','SystemRoot', 'SystemDrive', 'WINDIR', 'LANG', 'LC_ALL'];
  if (driver) keys.push('PATH', 'PATHEXT', 'COMSPEC', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY');
  if (driver === 'claude-code') {
    env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    keys.push('CLAUDE_CODE_GIT_BASH_PATH');
    if(process.env.ROVEWIRE_CLAUDE_API_KEY_MODE==='1') keys.push('ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL','ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_OPUS_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL');
  }
  if (driver === 'antigravity') keys.push('GEMINI_API_KEY');
  for (const key of keys) if (process.env[key]) env[key] = process.env[key];
  return env;
}

function binary(value: unknown, name: string, state: string) {
  try {
    const file = name === 'claude-code' ? 'claude' : 'agy';
    const exe = windows ? selectedNativePath(value) : nativePath(value);
    const info = statSync(exe);
    if (typeof value !== 'string' || (windows ? [value,exe].some(v=>basename(v).toLowerCase()!==file+'.exe') : basename(value)!==file) ||
        !info.isFile() || (!windows && (info.mode & 0o002))) throw binaryError();

    // Reject script launchers even when renamed to the expected binary.
    const fd = openSync(exe, 'r');
    const magic = Buffer.alloc(windows ? 64 : 4);
    try {
      if (readSync(fd, magic) !== magic.length) throw binaryError();
      if (windows) {
        const header = Buffer.alloc(6);
        const offset = magic.readUInt32LE(60);
        const machine = process.arch === 'x64' ? 0x8664 : process.arch === 'arm64' ? 0xaa64 : 0;
        if (!machine || offset < 64 || readSync(fd, header, 0, 6, offset) !== 6 ||
            header.readUInt32LE() !== 0x4550 || header.readUInt16LE(4) !== machine) throw binaryError();
      }
    } finally { closeSync(fd); }
    const native = windows ? magic.readUInt16BE() === 0x4d5a : process.platform === 'darwin'
      ? [0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(magic.readUInt32BE())
      : magic.readUInt32BE() === 0x7f454c46;
    if (!native) throw binaryError();

    const identity = () => {
      const stat = statSync(exe, { bigint: true });
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join('/');
    };
    const original = identity();
    const verify = () => {
      try { if (identity() === original) return exe; }
      catch { /* A removed binary needs fresh qualification too. */ }
      throw binaryError();
    };
    if (windows && name==='antigravity') {
      const ps=join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
      const expected=process.arch==='x64'?0x8664:process.arch==='arm64'?0xaa64:0;
      const check = [
        "$ErrorActionPreference='Stop'",
        "$s=Get-AuthenticodeSignature -LiteralPath $env:RW_BINARY",
        "if ($s.Status -ne 'Valid' -or $s.SignerCertificate.GetNameInfo('SimpleName',$false) -ne 'Google LLC') { exit 1 }",
        "$r=[IO.BinaryReader]::new([IO.File]::OpenRead($env:RW_BINARY))",
        "$r.BaseStream.Position=60", "$r.BaseStream.Position=$r.ReadInt32()",
        "if ($r.ReadUInt32() -ne 17744 -or $r.ReadUInt16() -ne "+expected+") { exit 1 }"
      ].join(';');
      childProcess.execFileSync(ps,['-NoProfile','-NonInteractive','-Command',check],
        { windowsHide:true,timeout:45000,stdio:'ignore',env:{...environment(state),RW_BINARY:exe} });
      verify();
    }
    const scratch = mkdtempSync(join(state, 'qualification-'));
    const claude = name === 'claude-code';
    const probe = (flag:string,maxBuffer:number) => {
      verify();
      return childProcess.execFileSync(exe,[flag],{
        cwd:scratch,env:environment(scratch),timeout:15000,killSignal:'SIGKILL',
        maxBuffer,encoding:'utf8',windowsHide:true,shell:false,stdio:['ignore','pipe','ignore'],
      }).trim();
    };
    try {
      const output=probe('--version',4096);
      const match=/^(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?)( \(Claude Code\))?$/.exec(output);
      if(!match || Boolean(match[2])!==claude || match[1]!.length>96)throw binaryError();
      const version=match[1]!;
      const required=['--input-format','--output-format',...(claude
        ? ['--print','--resume','--include-partial-messages','--strict-mcp-config','--setting-sources']
        : ['--conversation'])];
      const flags=new Set(probe('--help',512*1024).match(/--[a-z][a-z0-9-]*/g));
      const missing=required.filter(key=>!flags.has(key));
      if(missing.length)throw new Rejection('incompatible_kernel',{missing});
      verify();
      return {verify,version};
    } finally {
      rmSync(scratch,{recursive:true,force:true});
    }
  } catch (error) {
    if (error instanceof Rejection && error.message === 'incompatible_kernel') throw error;
    throw binaryError();
  }
}

export function qualify(config: unknown, name: string): Installation {
  try {
    if (!['claude-code', 'antigravity'].includes(name) || !row(config) || Object.keys(config).length !== 7 ||
        !identifier(config.host) || typeof config.port !== 'number' || !Number.isInteger(config.port) ||
        config.port < 0 || config.port > 65535 || !row(config.workspaces)) throw invalid();
    const home = directory(config.home);
    const state = directory(config.state);
    const token_file = nativePath(config.token_file);
    const credential = name==='claude-code' ? process.env.CLAUDE_CONFIG_DIR || join(home,'.claude') : join(home,'.gemini');
    const protectedRoot = (()=>{try{return directory(credential)}catch{return credential}})();
    if(contains(state,home)||contains(token_file,home)) throw invalid();
    separate(protectedRoot,state);
    separate(protectedRoot,token_file);
    const workspaces: Record<string, Workspace> = Object.create(null);
    for (const [key, value] of Object.entries(config.workspaces)) {
      if (!identifier(key) || !row(value) || Object.keys(value).length !== 4) throw invalid();
      const root = selectedNativePath(value.root);
      if(!statSync(root).isDirectory())throw invalid();
      if(contains(root,home))throw invalid();
      separate(root,protectedRoot);
      separate(root, state);
      separate(root, token_file);
      workspaces[key] = { root, read: grants(value.read), write: grants(value.write), create: grants(value.create) };
    }
    readToken(token_file);
    const { verify, version } = binary(config.exe, name, state);
    // Resolve the qualified binary again when a new native writer is about to start.
    return { name, version, get exe() { return verify(); }, home, state, host: config.host, port: config.port,
      token_file, workspaces, env: environment(home, name) };
  } catch (error) {
    if (error instanceof Rejection) throw error;
    throw invalid();
  }
}

// Called only after explicit selection and binary qualification.
export function checkLogin(install: Installation) {
  const claude=install.name==='claude-code';
  if(claude && install.env.ANTHROPIC_API_KEY)return;
  const probe=childProcess.spawnSync(install.exe,claude?['auth','status']:['login','--status'],{
    env:install.env,cwd:install.state,encoding:'utf8',timeout:15000,maxBuffer:65536,windowsHide:true,
    killSignal:'SIGKILL',stdio:['ignore','pipe','pipe']
  });
  if((probe.error as NodeJS.ErrnoException)?.code==='ETIMEDOUT')throw new Rejection('auth_timeout');
  const text=(probe.stdout??'')+'\n'+(probe.stderr??'');
  if(/\b401\b/.test(text))throw new Rejection('unauthorized');
  if(/\b403\b/.test(text))throw new Rejection('provider_denied');
  if(claude){
    let status;
    try{status=JSON.parse(probe.stdout)}catch{throw new Rejection('auth_unavailable')}
    if(probe.status===0&&status?.loggedIn===true)return;
    if([0,1].includes(probe.status??-1)&&status?.loggedIn===false&&status.authMethod==='none')throw new Rejection('authentication_required');
  }else{
    if(probe.status===0&&/^(?:signed|logged) in as\s+\S/im.test(text))return;
    if(probe.status===1&&/^Error: not signed in; run 'agy login' to sign in$/.test(text.trim()))throw new Rejection('authentication_required');
  }
  throw new Rejection('auth_unavailable');
}

// Request the CLI's own directory without creating a user turn. Never forward
// the rest of the initialization frame (account, plugins or profile data).
export function discoverModels(install: Installation) {
  const claude = install.name === 'claude-code';
  const args = claude ? [
    '--print','--verbose','--input-format','stream-json','--output-format','stream-json',
    '--strict-mcp-config','--disable-slash-commands','--setting-sources','',
  ] : ['models'];
  const input = claude ? JSON.stringify({
    type:'control_request', request_id:'models', request:{subtype:'initialize'},
  }) + '\n' : '';
  const probe = childProcess.spawnSync(install.exe, args, {
    cwd: install.state, env: install.env, timeout: 6000, windowsHide: true,
    maxBuffer: 512 * 1024, encoding: 'utf8', stdio: ['pipe','pipe','ignore'], input,
  });
  const ids = new Set<string>();
  function add(value: unknown) {
    if (typeof value === 'string' && /^[\w][\w.:-]{0,127}$/.test(value) && ids.size < 64) ids.add(value);
  }
  if (claude) add(install.env.ANTHROPIC_MODEL);
  if (probe.status !== 0) return [...ids];
  for (const line of probe.stdout.split('\n')) {
    if (!claude) {
      add(line.match(/^\s*(?:[-*•]\s+)?([a-z][\w.]*-[\w.-]+)(?:\s|$)/i)?.[1]);
      continue;
    }
    try {
      const frame = JSON.parse(line);
      if (frame?.type !== 'control_response' || frame.response?.request_id !== 'models') continue;
      const models = frame.response.response?.models;
      if (Array.isArray(models)) for (const model of models) {
        if (model?.value !== 'default') add(model?.value);
      }
    } catch { /* Ignore non-protocol output. */ }
  }
  return [...ids];
}
