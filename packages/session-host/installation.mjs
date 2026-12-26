import { execFile } from 'node:child_process';
import {
  closeSync, existsSync, lstatSync, openSync, promises as fs, readSync, realpathSync, statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { privateTempDirectory, selectedPath } from '@rovewire-labs/common/workspace';
import { Rejection } from '@rovewire-labs/common/session-exchange';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const suffix = windows ? '.exe' : '';
const platform = windows ? 'windows' : process.platform;
const target = platform + '-' + process.arch;

// These are protocol entry points. The agent owns its tool and approval settings.
const agents = {
  zcode: { commands:['zcode', 'zcode-' + target], args:['app-server','--stdio'],
    keys:['ZCODE_HOME', 'ZCODE_DATA_BASE_DIR', 'ZCODE_STORAGE_DIR', 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE',
      'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE'] },
  'kimi-code': {
    commands:['kimi', 'kimi-code-' + process.platform + '-' + process.arch],
    keys:['KIMI_CODE_HOME', 'KIMI_CODE_WATCH', 'KIMI_CODE_TELEMETRY', 'KIMI_CODE_REGION_MARKER', 'KIMI_SHELL_PATH', 'KIMI_API_KEY', 'KIMI_BASE_URL'],
  },
  opencode: { commands:['opencode', 'opencode-cli'], keys:['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_API_KEY'] },
  copilot: {
    commands:['copilot'], args:['--acp', '--stdio'],
    keys:['COPILOT_HOME', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_PROVIDERS_CONFIG',
      'COPILOT_PROVIDER_TYPE', 'COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_API_KEY', 'COPILOT_MODEL',
      'COPILOT_PROVIDER_WIRE_API', 'COPILOT_AUTO_UPDATE'],
  },
  hermes: { commands:['hermes'], keys:['HERMES_HOME'] },
  'minimax-code': {
    commands:[], keys:['MINIMAX_HOME', 'MINIMAX_DATA_DIR', 'MINIMAX_PROFILE', 'MINIMAX_API_KEY', 'MINIMAX_BASE_URL',
      'MCODE_PROVIDER_API_KEY', 'MINIMAX_DISABLE_TELEMETRY'],
  },
  cline: { commands:['cline'], args:['--acp'], keys:['CLINE_DIR', 'CLINE_CONFIG_DIR', 'CLINE_API_KEY',
    'CLINE_PROVIDER', 'CLINE_MODEL', 'CLINE_SESSION_BACKEND_MODE', 'CLINE_NO_AUTO_UPDATE', 'CLINE_LOG_ENABLED'] },
  kilo: {
    commands:['kilo'], keys:['KILO_CONFIG', 'KILO_CONFIG_DIR', 'KILO_API_KEY', 'KILOCODE_TOKEN', 'KILO_TREE_SITTER_WASM_DIR'],
  },
  qoder: { commands:['qodercli', 'qoderclicn'], args:['--acp'] },
  cursor: { commands:['cursor-agent'], keys:['CURSOR_CONFIG_DIR', 'CURSOR_API_KEY'] },
};

const systemKeys = [
  'SystemRoot', 'SystemDrive', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'OS', 'LANG', 'LC_ALL', 'LC_CTYPE',
];
const runtimeKeys = [
  ...systemKeys, 'PATH', 'PATHEXT', 'COMSPEC', 'SHELL', 'USERNAME', 'USER', 'LOGNAME',
  'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
  'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];

function pick(env, keys) {
  const values = {};
  const names = windows && new Map(Object.keys(env).map(k => [k.toUpperCase(), k]));
  for (const key of keys) {
    const name = windows ? names.get(key.toUpperCase()) : key;
    if (name && typeof env[name] === 'string') values[name] = env[name];
  }
  return values;
}

function environment(agent, entry, home, env) {
  let keys = agents[agent].keys;
  if (agent === 'hermes') {
    const provider = Object.keys(env).filter(key => /^HERMES_CUSTOM_[A-Z0-9_]+_API_KEY$/.test(key));
    keys = [...keys, ...provider, 'HERMES_REAL_HOME','HERMES_DISABLE_LAZY_INSTALLS',
      'PYTHONNOUSERSITE','PYTHONUTF8','PYTHONDONTWRITEBYTECODE'];
  }
  if (agent === 'qoder') {
    const prefix = /^qoderclicn(?:[.-]|$)/i.test(basename(entry)) ? 'QODERCN_' : 'QODER_';
    keys = ['CONFIG_DIR', 'PERSONAL_ACCESS_TOKEN', 'SERVICE_ACCOUNT_KEY', 'PERMISSION_MODE', 'MODEL'].map(k => prefix + k);
  }
  if (agent === 'opencode' || agent === 'kilo') {
    const flags = ['MODELS_FETCH','AUTOUPDATE','DEFAULT_PLUGINS','LSP_DOWNLOAD','CLAUDE_CODE'];
    keys = [...keys, ...flags.map(flag => agent.toUpperCase() + '_DISABLE_' + flag)];
  }
  const runtime = { ...pick(env, [...runtimeKeys, ...keys]), HOME:home, USERPROFILE:home };
  if (agent === 'zcode' && entry.endsWith('.cjs') && !runtime.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
    const catalog = join(dirname(entry), '..', 'config', 'provider', 'zcode-builtin.json');
    if (existsSync(catalog)) runtime.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = catalog;
  }
  // The upstream Kilo launcher locates the parser assets next to its binary.
  if (agent === 'kilo' && !runtime.KILO_TREE_SITTER_WASM_DIR) {
    const dir = join(dirname(entry), 'tree-sitter');
    if (existsSync(join(dir, 'tree-sitter.wasm'))) runtime.KILO_TREE_SITTER_WASM_DIR = dir;
  }
  return runtime;
}

function requireValid(ok) {
  if (!ok) throw new Rejection('invalid_host_binary');
}

function local(path, allowShare = false) {
  requireValid(typeof path === 'string' && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path));
  if (windows) requireValid(selectedPath(path) && (allowShare || /^[a-z]:[\\/]/i.test(path)));
  else requireValid(!/^\/(?:mnt\/[a-z]\/|\/)/i.test(path) && !path.includes('\\'));
  requireValid(!path.split(/[\\/]/).some(part => part === '..' || part === '.'));
  return path;
}

function ordinary(path) {
  if (!windows) return path;
  return path.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
}

function share(path) {
  if (!windows) return '';
  const root = win32.parse(ordinary(path)).root;
  return root.startsWith('\\\\') ? root.toLowerCase() : '';
}

function canonical(path, resolved) {
  local(path, true);
  const real = local(ordinary(resolved ?? realpathSync.native(path)), true);
  requireValid(share(path) === share(real));
  return real;
}

function same(a, b) {
  return relative(a, b) === '';
}

function identity(file, info = statSync(file, { bigint:true })) {
  requireValid(info.isFile() && info.size > 0n && (windows || !(info.mode & 0o002n)));
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
}

// Remember both the selected path and its target. Package-manager junctions at
// a package boundary are fine, redirects inside a package are not.
function selection() {
  const files = new Map();
  function file(path, expected = path) {
    const real = canonical(path);
    requireValid(same(real, expected));
    files.set(path, { real, stamp:identity(real) });
    return real;
  }
  function owned(root, name) {
    return file(join(root, name), join(canonical(root), name));
  }
  function verify(entry) {
    try {
      for (const [path, { real, stamp }] of files) {
        const observed = entry?.path === path ? entry : undefined;
        requireValid(same(canonical(path, observed?.real), real));
        requireValid(identity(real, observed?.real === real ? observed.stat : undefined) === stamp);
      }
    } catch {
      throw new Rejection('invalid_host_binary');
    }
  }
  return { file, owned, verify };
}

function read(file, limit, offset = 0) {
  const fd = openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(limit);
    return bytes.subarray(0, readSync(fd, bytes, 0, limit, offset));
  } finally {
    closeSync(fd);
  }
}

function metadata(file) {
  const bytes = read(file, 256 * 1024 + 1);
  requireValid(bytes.length <= 256 * 1024);
  return new TextDecoder('utf-8', { fatal:true }).decode(bytes);
}

function executable(file, subsystem = 3) {
  const header = read(file, 64);
  requireValid(header.length === 64);
  if (windows) {
    const offset = header.readUInt32LE(60);
    requireValid(header.readUInt16LE() === 0x5a4d && offset >= 64 && offset <= 1024 * 1024);
    const pe = read(file, 94, offset);
    const machine = { x64:0x8664, arm64:0xaa64 }[process.arch];
    requireValid(pe.length === 94 && pe.readUInt32LE() === 0x4550 && pe.readUInt16LE(4) === machine &&
      pe.readUInt16LE(20) >= 70 && (pe.readUInt16LE(22) & 0x2002) === 2 &&
      pe.readUInt16LE(24) === 0x20b && pe.readUInt16LE(92) === subsystem);
  } else {
    requireValid(statSync(file).mode & 0o111);
    if (process.platform === 'darwin') {
      requireValid([0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(header.readUInt32BE()));
    } else {
      const machine = { x64:62, arm64:183 }[process.arch];
      requireValid(header.readUInt32BE() === 0x7f454c46 && header[4] === 2 && header[5] === 1 &&
        [2, 3].includes(header.readUInt16LE(16)) && header.readUInt16LE(18) === machine);
    }
  }
}

function version(value) {
  requireValid(typeof value === 'string' && value.length < 80 &&
    /^\d+\.\d+\.\d+(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.test(value));
  return value;
}

const scripts = {
  '@moonshot-ai/kimi-code': ['kimi-code', 'kimi', 'dist/main.mjs'],
  '@minimax-ai/code': ['minimax-code', 'mcode', 'cli.js'],
  '@qoder-ai/qodercli': ['qoder', 'qodercli', 'bundle/qodercli.js'],
  '@qodercn-ai/qoderclicn': ['qoder', 'qoderclicn', 'bundle/qoderclicn.js'],
};
const wrappers = {
  'opencode-ai': ['opencode', ['bin/opencode.exe', 'bin/opencode'], 'opencode-'],
  '@opencode/cli': ['opencode', ['bin/opencode.exe', 'bin/opencode.cjs'], '@opencode/cli-'],
  '@github/copilot': ['copilot', ['npm-loader.js'], '@github/copilot-'],
  'cline': ['cline', ['bin/cline'], '@cline/cli-'],
  '@kilocode/cli': ['kilo', ['bin/kilo'], '@kilocode/cli-'],
};

function manifest(files, root, platformPackage = false) {
  const pkg = JSON.parse(metadata(files.owned(root, 'package.json')));
  version(pkg.version);
  requireValid(typeof pkg.name === 'string');
  for (const [key, host] of [['os', process.platform], ['cpu', process.arch]]) {
    if (platformPackage || Object.hasOwn(pkg, key)) {
      requireValid(Array.isArray(pkg[key]) && pkg[key].includes(host));
    }
  }
  return pkg;
}

function platformNames(agent, prefix) {
  const name = prefix + (agent === 'copilot' ? process.platform + '-' + process.arch : target);
  const names = [name];
  if (agent === 'opencode' || agent === 'kilo') {
    if (process.arch === 'x64') names.push(name + '-baseline');
    if (platform === 'linux') names.push(...names.map(n => n + '-musl'));
  } else if (agent === 'copilot' && platform === 'linux') {
    names.push(prefix + 'linuxmusl-' + process.arch);
  }
  return names;
}

// Discovery sends the outer npm package as package_root and the selected
// native file as entry_path. Never run npm-loader.js or a CLI's bin shim.
function platformEntry(files, agent, root, entry, pkg, prefix) {
  const modules = pkg.name.startsWith('@') ? dirname(dirname(root)) : dirname(root);
  const locations = [join(root, 'node_modules')];
  if (same(root, join(modules, pkg.name)) && basename(modules) === 'node_modules') locations.push(modules);
  const bin = (agent === 'copilot' ? '' : 'bin/') + agent + suffix;
  for (const name of platformNames(agent, prefix)) {
    for (const dir of locations) {
      const owner = join(dir, name);
      if (!same(entry, join(owner, bin))) continue;
      const dep = manifest(files, owner, true);
      requireValid(dep.name === name && dep.version === pkg.optionalDependencies?.[name]);
      const file = files.owned(owner, bin);
      executable(file);
      return { file, version:dep.version };
    }
  }
  throw new Rejection('invalid_host_binary');
}

function release(files, root, kind, packageVersion) {
  const dir = join(root, '../../..');
  const releases = dirname(dir);
  if (kind === 'npm' && basename(releases).toLowerCase() !== 'releases') return;
  requireValid(basename(releases).toLowerCase() === 'releases' && same(root, join(dir, 'node_modules/@minimax-ai/code')));
  const current = metadata(files.owned(dirname(releases), 'current')).trim();
  requireValid(/^\d[\w.-]{0,127}$/.test(current) && !current.endsWith('.') && current === basename(dir));
  // A repair changes the release directory, but keeps the original package version.
  requireValid(packageVersion === current.split('-repair-', 1)[0]);
}

// MCode's verify-native-install.mjs can download and replace bindings. Only
// reproduce its in-memory query, with the Node that will actually start ACP.
function sqliteDependency(files, entry, declared) {
  const root = dirname(entry);
  const modules = dirname(dirname(root));
  const locations = [join(root, 'node_modules/better-sqlite3')];
  if (basename(modules) === 'node_modules' && same(root, join(modules, '@minimax-ai/code'))) {
    locations.push(join(modules, 'better-sqlite3'));
  }
  const owner = locations.find(dir => lstatSync(dir, { throwIfNoEntry:false }));
  requireValid(owner);
  const descriptor = files.owned(owner, 'package.json');
  const dependency = JSON.parse(metadata(descriptor));
  requireValid(dependency.name === 'better-sqlite3' && typeof declared === 'string' && declared);
  version(dependency.version);
  if (/^\d+\.\d+\.\d+$/.test(declared)) requireValid(dependency.version === declared);
  const load = createRequire(entry);
  requireValid(same(load.resolve('better-sqlite3/package.json'), descriptor));
  const main = relative(dirname(descriptor), load.resolve('better-sqlite3'));
  requireValid(main && !isAbsolute(main) && main.split(sep)[0] !== '..');
  const loader = files.owned(owner, main);
  const binding = 'build/Release/better_sqlite3.node';
  if (lstatSync(join(owner, binding), { throwIfNoEntry:false })) files.owned(owner, binding);
  return loader;
}

const sqliteCheck = [
  "const load = require('node:module').createRequire(process.argv[1]);",
  "if (require('node:path').relative(load.resolve('better-sqlite3'), process.argv[2])) process.exit(1);",
  "const driver = load('better-sqlite3');",
  "const db = new (driver.default ?? driver)(':memory:');",
  "try { if (db.prepare('SELECT 1 AS value').get()?.value !== 1) process.exitCode = 1; }",
  "finally { db.close(); }",
  "if (!process.exitCode) process.stdout.write('ok');",
].join('\n');

function packageEntry(files, agent, kind, root, entry) {
  const pkg = manifest(files, root);
  const bin = key => pkg.bin?.[key]?.replace(/^\.\//, '');
  if (Object.hasOwn(scripts, pkg.name)) {
    const [owner, key, script] = scripts[pkg.name];
    requireValid(agent === owner && bin(key) === script && same(entry, join(root, script)));
    const file = files.owned(root, script);
    const selected = { file, js:true, version:pkg.version };
    if (agent === 'minimax-code') {
      release(files, root, kind, pkg.version);
      const sqlite = pkg.optionalDependencies?.['better-sqlite3'] ?? pkg.dependencies?.['better-sqlite3'];
      if (sqlite !== undefined) selected.sqlite = sqliteDependency(files, file, sqlite);
    }
    return selected;
  }
  requireValid(kind === 'npm' && Object.hasOwn(wrappers, pkg.name));
  const [owner, allowed, prefix] = wrappers[pkg.name];
  const declared = bin(agent);
  requireValid(agent === owner && allowed.includes(declared));
  if (agent === 'opencode' && declared === 'bin/opencode.exe' && same(entry, join(root, declared))) {
    const file = files.owned(root, declared);
    executable(file);
    return { file, version:pkg.version };
  }
  // Only older releases explicitly ship an in-package JS implementation.
  if (agent === 'copilot' && same(entry, join(root, 'index.js'))) {
    requireValid(Array.isArray(pkg.files) && pkg.files.includes('index.js'));
    files.owned(root, declared);
    return { file:files.owned(root, 'index.js'), js:true, version:pkg.version };
  }
  return platformEntry(files, agent, root, entry, pkg, prefix);
}

function managedEntry(files, agent, root, entry) {
  if (agent === 'zcode') {
    const script = 'resources/glm/zcode.cjs';
    requireValid(same(entry, join(root, script)));
    if (windows) executable(files.owned(root, 'ZCode.exe'), 2);
    const meta = JSON.parse(metadata(files.owned(root, 'resources/glm/.node-bundle-meta.json')));
    requireValid(meta.entry === 'zcode.cjs' && meta.runtime === 'electron-node' &&
      meta.platform === process.platform + '-' + process.arch &&
      meta.source === 'apps/zcode-cli/packages/cli/dist/zcode.cjs');
    return { file:files.owned(root, script), js:true };
  }
  if (agent === 'cursor') {
    const tag = basename(root);
    requireValid(same(entry, join(root, 'index.js')) && basename(dirname(root)) === 'versions' &&
      basename(dirname(dirname(root))).toLowerCase() === 'cursor-agent' &&
      /^\d{4}\.\d{2}\.\d{2}-[0-9a-f]{6,40}$/i.test(tag));
    // The bundled node marks a complete Cursor release. Never execute it.
    executable(files.owned(root, 'node' + suffix));
    return { file:files.owned(root, 'index.js'), js:true, version:tag };
  }
  requireValid(agent === 'minimax-code');
  return packageEntry(files, agent, 'managed_package', root, entry);
}

// Hermes --version may run a network update check. The Windows installer
// publishes both a per-home convenience and a checkout-local launcher.
function hermesVersion(files, file) {
  const bin = dirname(file);
  const parent = dirname(bin);
  requireValid(/^(?:bin|Scripts)$/i.test(basename(bin)));
  let repo = join(parent, 'hermes-agent');
  if (/^venv$/i.test(basename(parent))) repo = dirname(parent);
  else if (/^hermes-agent$/i.test(basename(parent))) repo = parent;
  else if (/^bin$/i.test(basename(bin)) && /^\.hermes$/i.test(basename(parent))) {
    const checkout = dirname(parent);
    if (!lstatSync(repo, { throwIfNoEntry:false })) repo = checkout;
    else requireValid(!existsSync(join(checkout, 'hermes_cli/main.py')));
  }
  files.owned(repo, 'hermes_cli/main.py');
  const text = metadata(files.owned(repo, 'pyproject.toml'));
  const project = text.split(/^\[project\][ \t]*\r?$/m)[1]?.split(/^\[/m, 1)[0];
  const commands = text.split(/^\[project\.scripts\][ \t]*\r?$/m)[1]?.split(/^\[/m, 1)[0];
  requireValid(/^name\s*=\s*["']hermes-agent["']/m.test(project) &&
    /^hermes\s*=\s*["']hermes_cli\.main:main["']/m.test(commands));
  // Some Hermes builds keep a 0.0.0 placeholder in pyproject.toml. Follow
  // the same release stamp as the CLI without consulting Git or the network.
  if (existsSync(join(repo, 'install-stamp.json'))) {
    const stamp = JSON.parse(metadata(files.owned(repo, 'install-stamp.json')));
    if (/^[a-f0-9]{40}$/i.test(stamp.commit) && !/^0+$/.test(stamp.commit)) {
      for (const value of [stamp.displayVersion, stamp.baseVersion]) {
        if (typeof value === 'string' && /^\d+\.\d+\.\d+(?:[+-][a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.test(value))
          return version(value);
      }
    }
  }
  return version(project.match(/^version\s*=\s*["']([^"']+)["']/m)?.[1]);
}

// The Windows updater activates a release with a same-directory link or
// copy. Only the matching edition's stable name may alias a numbered file.
export function qoderWindowsRelease(entry, file) {
  const name = win32.basename(file).toLowerCase();
  const picked = win32.basename(entry).toLowerCase();
  const match = /^(qodercli|qoderclicn)(?:-(\d+\.\d+\.\d+))?\.exe$/.exec(name);
  requireValid(match);
  const [, command, release] = match;
  const dir = win32.dirname(file);
  const from = win32.dirname(entry);
  requireValid(picked === name || picked === command + '.exe');
  const managed = path => /^\.qoder(?:-cn)?$/i.test(win32.basename(win32.dirname(win32.dirname(path)))) &&
    /^bin$/i.test(win32.basename(win32.dirname(path)));
  if (release || managed(from) || managed(dir)) {
    requireValid(win32.relative(from, dir) === '');
    const edition = command === 'qoderclicn' ? '.qoder-cn' : '.qoder';
    requireValid(win32.relative(dir, win32.join(dir, '../../..', edition, 'bin', command)) === '');
  }
  return release;
}

function nativeEntry(files, agent, entry) {
  const file = canonical(entry);
  const name = windows ? basename(file).toLowerCase() : basename(file);
  const shim = /(?:^|[\\/])(?:node_modules|_npx|shims|WindowsApps|(?:\.?volta|chocolatey)[\\/]bin)[\\/]/i;
  requireValid(!shim.test(entry) && !shim.test(file));
  let expected;
  if (windows && agent === 'qoder') {
    expected = qoderWindowsRelease(entry, file);
  } else {
    requireValid(same(entry, join(dirname(entry), basename(file))));
    if (!agents[agent].commands.some(command => name === command + suffix)) {
      const match = /^kimi-(\d+\.\d+\.\d+)\.exe$/.exec(name);
      requireValid(windows && agent === 'kimi-code' && match);
      const dir = dirname(file);
      requireValid(/^\.kimi-code$/i.test(basename(dirname(dir))) && /^(bin|versions)$/i.test(basename(dir)));
      expected = match[1];
    }
  }
  files.file(entry, file);
  if (agent === 'hermes' && !windows && read(file, 2).toString() === '#!') {
    // Only accept a direct venv console entry owned by this checkout. A
    // shell wrapper or a PATH-selected interpreter is not a stable entry.
    const bin = dirname(file);
    const root = dirname(bin);
    const script = metadata(file);
    const python = script.slice(2).split('\n', 1)[0];
    requireValid(basename(root) === 'venv' && basename(bin) === 'bin' &&
      !!(statSync(file).mode & 0o111) && /^python(?:3(?:\.\d+)?)?$/.test(basename(python)) &&
      dirname(python) === bin && /^from hermes_cli\.main import main$/m.test(script));
    files.owned(root, 'pyvenv.cfg');
    executable(files.file(python, canonical(python)));
  } else executable(file);
  if (windows && agent === 'kimi-code') requireValid(!read(file, 256 * 1024).includes('kimi_cli'));
  return { file, expected, version:agent === 'hermes' ? hermesVersion(files, file) : undefined };
}

function parseVersion(agent, stdout) {
  const output = stdout.trim();
  if (agent === 'copilot') {
    return version(output.match(/^GitHub Copilot CLI (?:version )?v?([^\s]+?)(?: \(Commit: [\da-f]+\))?\.?$/im)?.[1]);
  }
  if (agent === 'qoder') return version(output.replace(/^Qoder(?: CLI)?(?: CN)? (?:version )?v?/i, ''));
  if (agent === 'cline') return version(output.replace(/^Cline(?: CLI)? (?:version )?v?/i, ''));
  if (agent === 'cursor') requireValid(/^\d{4}\.\d{2}\.\d{2}-[0-9a-f]{6,40}$/i.test(output));
  return version(output);
}

// Windows can retain a handle to the working directory after the CLI exits.
// A sharing violation during cleanup must not invalidate a completed listing
// or a version check. Retry only the directory we actually created, without
// holding the adapter open or scanning other generations' state.
const cleanupDelays = [100, 500, 2_000, 10_000, 60_000];
export function probeDirectory(prefix) {
  const path = privateTempDirectory(prefix);
  const initial = lstatSync(path, {bigint:true});
  let attempt = 0;
  async function dispose() {
    try {
      const current = lstatSync(path, {bigint:true, throwIfNoEntry:false});
      if (!current?.isDirectory() || current.dev !== initial.dev || current.ino !== initial.ino ||
          current.birthtimeNs !== initial.birthtimeNs) return;
      await fs.rm(path, {recursive:true, force:true});
    } catch (error) {
      if (!['EBUSY','EPERM','EACCES','ENOTEMPTY'].includes(error.code)) throw error;
      const delay = cleanupDelays[attempt++];
      if (delay && initial.ino) setTimeout(() => dispose().catch(() => {}), delay).unref();
    }
  }
  return {path, dispose};
}

// Allow a cold CLI to initialize while leaving room in the 60 s owner
// registration deadline for the rest of startup, including a second probe.
const probeLimitMs = 20_000;

async function isolatedRun(command, args, state, env, timeout) {
  requireValid(Number.isInteger(timeout) && timeout > 0 && timeout <= probeLimitMs);
  const {path:scratch, dispose} = probeDirectory(join(canonical(state), 'qualification-'));
  try {
    // No workspace, account, inherited JS hooks, agent endpoints, or tools
    // from PATH are needed for version checks or the SQLite smoke query.
    const isolated = {
      ...pick(env, systemKeys), PATH:scratch, HOME:scratch, USERPROFILE:scratch,
      TEMP:scratch, TMP:scratch, TMPDIR:scratch, LOCALAPPDATA:scratch, APPDATA:scratch,
      XDG_CONFIG_HOME:scratch, XDG_CACHE_HOME:scratch, XDG_DATA_HOME:scratch, XDG_STATE_HOME:scratch,
      CI:'1', NO_COLOR:'1', DO_NOT_TRACK:'1', DISABLE_TELEMETRY:'1', DISABLE_AUTOUPDATER:'1',
      COPILOT_AUTO_UPDATE:'false', OPENCODE_DISABLE_AUTOUPDATE:'1', OPENCODE_DISABLE_MODELS_FETCH:'1',
      KILO_DISABLE_AUTOUPDATE:'1', KILO_DISABLE_MODELS_FETCH:'1',
    };
    const { stdout } = await run(command, args, {
      cwd:scratch, env:isolated, encoding:'utf8', windowsHide:true, shell:false,
      timeout, killSignal:'SIGKILL', maxBuffer:8192,
    });
    return stdout;
  } finally {
    await dispose();
  }
}

/** Revalidate the exact installation selected by the desktop, without PATH search. */
export async function qualify({ agent, installation, home, state, env = process.env, probeTimeoutMs = probeLimitMs }) {
  try {
    requireValid(typeof agent === 'string' && Object.hasOwn(agents, agent));
    const { kind, entry_path:entry, package_root:root } = installation;
    local(entry, true);
    local(home);
    local(state);
    const files = selection();
    let selected;
    if (kind === 'native') {
      requireValid(root === undefined);
      selected = nativeEntry(files, agent, entry);
    } else {
      requireValid(kind === 'npm' || kind === 'managed_package');
      local(root, true);
      requireValid(share(root) === share(entry));
      selected = kind === 'npm' ? packageEntry(files, agent, kind, root, entry) : managedEntry(files, agent, root, entry);
    }
    // Revalidate the bundled runtime as well as the JS entry on every spawn.
    if (selected.js) files.file(process.execPath, canonical(process.execPath));
    const command = selected.js ? process.execPath : selected.file;
    const prefix = selected.js ? [selected.file] : [];
    const probe = args => isolatedRun(command, args, state, env, probeTimeoutMs);
    if (selected.sqlite || !selected.version) files.verify();
    if (selected.sqlite) {
      const args = ['--input-type=commonjs', '--eval', sqliteCheck, '--', selected.file, selected.sqlite];
      requireValid(await probe(args) === 'ok');
    }
    const found = selected.version ??
      parseVersion(agent, await probe([...prefix, '--version']));
    if (selected.expected) requireValid(selected.expected === found);
    files.verify();
    return {
      agent, version:found, command, args:[...prefix, ...(agents[agent].args ?? ['acp'])],
      env:environment(agent, selected.file, home, env), verify:files.verify,
    };
  } catch (error) {
    // execFile kills a child on timeout. Excessive output is a failed
    // qualification even on platforms that also report the process as killed.
    if (error?.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Rejection('timeout');
    // Paths, package text and the diagnostic streams are local-only.
    throw new Rejection('invalid_host_binary');
  }
}
