import childProcess from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { Rejection, row } from '@rovewire-labs/common/session-exchange';

type Workspace = { root: string; read: string[]; write: string[]; create: string[] };
export interface Installation {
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
  const path = realpathSync(value);
  if (!windows && /^\/mnt\/[a-z]\//i.test(path)) throw invalid();
  return path;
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
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    TEMP: home, TMP: home, TMPDIR: home,
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const keys = ['SystemRoot', 'SystemDrive', 'WINDIR', 'LANG', 'LC_ALL'];
  if (driver) keys.push('PATH', 'PATHEXT', 'COMSPEC', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY');
  if (driver === 'claude-code') {
    env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    keys.push('CLAUDE_CODE_GIT_BASH_PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL');
  }
  if (driver === 'antigravity') keys.push('GEMINI_API_KEY');
  for (const key of keys) if (process.env[key]) env[key] = process.env[key];
  return env;
}

function binary(value: unknown, name: string, state: string) {
  try {
    const file = name === 'claude-code' ? 'claude' : 'agy';
    const exe = nativePath(value);
    const info = statSync(exe);
    if (typeof value !== 'string' || basename(value) !== file + (windows ? '.exe' : '') ||
        !info.isFile() || (!windows && (info.mode & 0o002))) throw binaryError();

    // Reject script launchers even when renamed to the expected binary.
    const fd = openSync(exe, 'r');
    const magic = Buffer.alloc(4);
    try { readSync(fd, magic); } finally { closeSync(fd); }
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
    const scratch = mkdtempSync(join(state, 'qualification-'));
    let output: string;
    try {
      output = childProcess.execFileSync(exe, ['--version'], {
        cwd: scratch, env: environment(scratch), timeout: 15000, killSignal: 'SIGKILL',
        maxBuffer: 4096, encoding: 'utf8', windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const claude = name === 'claude-code';
    const version = (claude ? /^(\d+\.\d+\.\d+) \(Claude Code\)$/ : /^(\d+\.\d+\.\d+)$/).exec(output)?.[1];
    if (!version || version.split('.').some(part => !/^(0|[1-9]\d{0,5})$/.test(part))) throw binaryError();
    const [major, minor, patch] = version.split('.').map(Number);
    const minMinor = claude ? 1 : 6;
    if (major !== (claude ? 2 : 1) || minor! < minMinor || (minor === minMinor && patch! < (claude ? 220 : 1))) {
      throw new Rejection('incompatible_kernel', { required_version: claude ? '2.1.220' : '1.6.1' });
    }
    verify();
    return { verify, version };
  } catch (error) {
    if (error instanceof Rejection && error.message === 'incompatible_kernel') throw error;
    throw binaryError();
  }
}

export function qualify(config: unknown, name: string): Installation {
  try {
    if (!['claude-code', 'antigravity'].includes(name) || !row(config) || Object.keys(config).length !== 7 ||
        !identifier(config.host) || typeof config.port !== 'number' || !Number.isInteger(config.port) ||
        config.port < 1 || config.port > 65535 || !row(config.workspaces) || !Object.keys(config.workspaces).length) throw invalid();
    const home = directory(config.home);
    const state = directory(config.state);
    const token_file = nativePath(config.token_file);
    separate(home, state);
    separate(home, token_file);
    const workspaces: Record<string, Workspace> = Object.create(null);
    for (const [key, value] of Object.entries(config.workspaces)) {
      if (!identifier(key) || !row(value) || Object.keys(value).length !== 4) throw invalid();
      const root = directory(value.root);
      separate(root, home);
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
