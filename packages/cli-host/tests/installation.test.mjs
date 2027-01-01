import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const load = file => import(pathToFileURL(resolve('dist', file)).href);
const { serve } = await load('server.js');
const { qualify, readToken } = await load('installation.js');
const { driverName } = await load('driver.js');
const claude = driverName === 'claude-code';
const version = claude ? '2.1.220' : '1.6.1';
const help = '--print --input-format --output-format --resume --conversation --include-partial-messages --strict-mcp-config --setting-sources';
const nativeVersion = claude ? version + ' (Claude Code)' : version;
const token = randomBytes(32).toString('hex');
const peer = randomBytes(32).toString('hex');
const fixtures = JSON.parse(readFileSync(resolve('../contract-fixtures.json'), 'utf8'));
const { request, data } = fixtures.find(x => x.request.op === 'request.lookup');

function installation(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cli-install-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = name => { const path = join(root, name); mkdirSync(path); return path; };
  const home = dir('home');
  const state = dir('state');
  const token_file = join(state, 'token');
  writeFileSync(token_file, token + '\n', { mode: 0o600 });
  const exe = join(root, (claude ? 'claude' : 'agy') + (process.platform === 'win32' ? '.exe' : ''));
  const fd = openSync(process.execPath, 'r');
  const magic = Buffer.alloc(process.platform === 'win32' ? 4096 : 4);
  try { readSync(fd, magic); } finally { closeSync(fd); }
  writeFileSync(exe, magic, { mode: 0o700 });
  const ws = { root: dir('workspace'), read: [peer], write: [], create: [] };
  return { exe, home, state, token_file, host: driverName + ':local', port: 9200, workspaces: { ws } };
}

test('qualification uses a private probe cwd and the real user environment without provider credentials', t => {
  const config = installation(t);
  const prior = process.env.ANTHROPIC_MODEL;
  process.env.ANTHROPIC_MODEL = 'local-test-model';
  t.after(() => {
    if (prior === undefined) delete process.env.ANTHROPIC_MODEL;
    else process.env.ANTHROPIC_MODEL = prior;
  });
  let probe;
  t.mock.method(childProcess, 'execFileSync', (exe, args, options) => {
    if (!claude && process.platform === 'win32' && options.env.RW_BINARY) {
      assert.equal(options.env.RW_BINARY, config.exe);
      assert.match(args.at(-1), /Get-AuthenticodeSignature/);
      return '';
    }
    assert.equal(exe, config.exe);
    if(args[0]==='--help')return help;
    assert.deepEqual(args, ['--version']);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.ok(options.maxBuffer && options.timeout);
    probe = options.cwd;
    assert.equal(options.env.HOME, process.env.HOME);
    assert.notEqual(probe, config.home);
    assert.ok(existsSync(probe));
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'GEMINI_API_KEY', 'NODE_OPTIONS', 'PATH']) assert.equal(options.env[key], undefined);
    return nativeVersion + '\n';
  });
  const result = qualify(config, driverName);
  assert.equal(result.name, driverName);
  assert.equal(result.version, version);
  assert.equal(result.exe, config.exe);
  assert.equal(result.env.HOME, process.env.HOME);
  assert.equal(result.env.NODE_OPTIONS, undefined);
  assert.equal(result.env.ANTHROPIC_MODEL, undefined);
  assert.deepEqual(result.workspaces.ws, config.workspaces.ws);
  assert.equal(readToken(result.token_file), token);
  assert.equal(existsSync(probe), false);
  assert.equal(qualify({...config,port:0,workspaces:{}},driverName).port,0);
  writeFileSync(config.exe, 'replaced after qualification');
  assert.throws(() => result.exe, /invalid_host_binary/);
});

test('check executable identity and required flags independently of release numbers', t => {
  const config = installation(t);
  const run = t.mock.method(childProcess, 'execFileSync', () => claude ? '2.1.219 (Claude Code)' : '1.6.0');
  for (const exe of ['agy', 'claude', process.execPath, config.exe + '.absent']) {
    assert.throws(() => qualify({ ...config, exe }, driverName), /invalid_host_binary/);
  }
  assert.equal(run.mock.callCount(), 0);
  assert.throws(() => qualify(config, driverName), /incompatible_kernel/);
  run.mock.mockImplementation((_,args)=>args[0]==='--help' ? help : claude ? '2.1.219 (Claude Code)' : '1.6.0');
  assert.equal(qualify(config,driverName).version,claude?'2.1.219':'1.6.0');
  run.mock.mockImplementation(() => claude ? '2.1.220' : '1.6.1 (IDE)');
  assert.throws(() => qualify(config, driverName), /invalid_host_binary/);
  run.mock.mockImplementation((_,args)=>args[0]==='--help' ? help : claude ? '3.0.0-alpha.1 (Claude Code)' : '2.0.0');
  assert.equal(qualify(config,driverName).version,claude?'3.0.0-alpha.1':'2.0.0');
  const count=run.mock.callCount();
  writeFileSync(config.exe, '#!script');
  assert.throws(() => qualify(config, driverName), /invalid_host_binary/);
  assert.equal(run.mock.callCount(), count);
});

test('invalid grants, nested data directories and untrusted config keys fail before launch', t => {
  const config = installation(t);
  const run = t.mock.method(childProcess, 'execFileSync', () => nativeVersion);
  const { ws } = config.workspaces;
  const workspace = patch => ({ workspaces: { ws: { ...ws, ...patch } } });
  for (const patch of [
    { state: config.home }, { home: config.state }, { port: -1 }, { port: 65536 },
    { workspaces: null }, { env: {} }, { token_file: config.home }, { host: '' },
    workspace({ read: ['*'] }), workspace({ write: [123] }), workspace({ create: undefined }),
    workspace({ root: config.state }), workspace({ root: config.home }), workspace({ root: join(config.home, '..') }),
  ]) assert.throws(() => qualify({ ...config, ...patch }, driverName), /invalid_request/, JSON.stringify(patch));
  for (const value of ['', 'x'.repeat(64), token + ' ', ' ' + token, token + '\n\n']) {
    writeFileSync(config.token_file, value);
    assert.throws(() => qualify(config, driverName), /authentication/);
  }
  assert.equal(run.mock.callCount(), 0);
});

test('CLI configuration errors never print a path, token or native diagnostic', t => {
  const config = installation(t);
  const file = join(config.state, 'private.json');
  writeFileSync(file, JSON.stringify({ ...config, port: -1, private: token }));
  const run = childProcess.spawnSync(process.execPath, ['--no-warnings', resolve('dist/cli.js'), file],
    { windowsHide: true, shell: false, timeout: 15000, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.deepEqual(JSON.parse(run.stderr), { code: 'invalid_request' });
});

async function start(t, exchange = async () => data) {
  const host = { exchange: t.mock.fn(exchange), close: t.mock.fn(async () => {}) };
  const server = serve(host, token, 0);
  t.after(() => server.shutdown());
  await once(server, 'listening');
  const { port, address } = server.address();
  assert.equal(address, '127.0.0.1');
  assert.equal(server.maxConnections, 32);
  return { server, host, port };
}

function input(exchange = request) {
  return { revision: 3, token, peer, command: { op: 'host_exchange', exchange } };
}

function packet(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  return Buffer.concat([length, payload]);
}

async function send(port, bytes) {
  const socket = connect({ host: '127.0.0.1', port });
  socket.write(bytes.subarray(0, 2));
  socket.end(bytes.subarray(2));
  const chunks = [];
  try {
    for await (const chunk of socket) chunks.push(chunk);
  } catch (error) {
    if (error.code !== 'ECONNRESET') throw error;
  }
  if (!chunks.length) return undefined;
  const response = Buffer.concat(chunks);
  assert.equal(response.readUInt32BE(), response.length - 4);
  return JSON.parse(response.subarray(4).toString('utf8'));
}

test('authenticated R3 handshake and exchange preserve peer and request identity', async t => {
  const { host, port } = await start(t);
  const handshake = await send(port, packet({ ...input(), command: { op: 'hello' } }));
  assert.deepEqual(handshake, { status: 'ok', body: { revision: 3, method: 'host_exchange', capability: 'host_session_v1_r3' } });
  assert.deepEqual(await send(port, packet(input())), { status: 'ok', body: data });
  assert.equal(host.exchange.mock.callCount(), 1);
  const [identity, value, signal] = host.exchange.mock.calls[0].arguments;
  assert.equal(identity, peer);
  assert.deepEqual(value, request);
  assert.ok(signal instanceof AbortSignal);
});

test('bad credentials, malformed frames and invalid R3 requests never dispatch', async t => {
  const { host, port } = await start(t);
  assert.throws(() => serve(host, 'short', 0), /token/);
  const frame = packet(input());
  const invalid = [
    { ...input(), token: 'x' }, { ...input(), token: randomBytes(32).toString('hex') },
    { ...input(), peer: '*' }, { ...input(), revision: 2 }, { ...input(), extra: true },
    input({ ...request, revision: 2 }), input({ ...request, extra: 1 }),
    input({ ...request, requires: Array.from({ length: 350 }, (_, i) => 'x'.repeat(190) + i) }),
    input({ ...request, resources: [] }),
    input({ ...request, route: 'route' }), input({ ...request, route: { import: true } }),
    input({ ...request, route: { text: 'x'.repeat(131072) } }),
  ];
  for (const bytes of [...invalid.map(packet), frame.subarray(0, -1), Buffer.concat([frame, Buffer.of(0)]), Buffer.of(1)]) {
    assert.equal(await send(port, bytes), undefined);
  }
  assert.equal(host.exchange.mock.callCount(), 0);
});

test('native import checkpoints are private to history and sync routes', async t => {
  const result = { records: [], checkpoint: { cursor: '0' }, has_more: false };
  const { port } = await start(t, async (_, x) => ({ revision: 3, request_id: x.request_id, op: x.op, result }));
  for (const op of ['history.page', 'sync.snapshot', 'sync.pull']) {
    const { request } = fixtures.find(x => x.request.op === op);
    const value = await send(port, packet(input({ ...request, route: { import: true } })));
    assert.deepEqual(value.body.result, result);
    assert.equal(await send(port, packet(input(request))), undefined);
  }
});

test('invalid or mismatched replies never reach the Gateway', async t => {
  const replies = [{ ...data, request_id: peer }, { ...data, result: { extra: token } }];
  const { port } = await start(t, async () => replies.shift());
  for (let n = 0; n < 2; n++) assert.equal(await send(port, packet(input())), undefined);
});

test('an oversized import or unexpected local field cannot escape the reply boundary', async t => {
  const { request, data } = fixtures.find(x => x.request.op === 'sync.pull');
  const inputBytes = packet(input({ ...request, route: { import: true } }));
  const bad = [
    { records: [], has_more: false, checkpoint: '0', extra: 'private' },
    { records: [{ text: 'x'.repeat(8 * 1024 * 1024) }], has_more: false, checkpoint: '0' },
  ];
  const { port } = await start(t, async () => ({ ...data, result: bad.shift() }));
  assert.equal(await send(port, inputBytes), undefined);
  assert.equal(await send(port, inputBytes), undefined);
});

test('shutdown aborts outstanding exchanges and closes the host once', async t => {
  const entered = Promise.withResolvers();
  const { server, host, port } = await start(t, async (_, __, signal) => {
    entered.resolve(signal);
    await once(signal, 'abort');
    return data;
  });
  const response = send(port, packet(input()));
  const signal = await entered.promise;
  await Promise.all([server.shutdown(), server.shutdown()]);
  assert.equal(signal.aborted, true);
  assert.equal(await response, undefined);
  assert.equal(host.close.mock.callCount(), 1);
});

test('login requires a positive result and distinguishes malformed, denied and expired access', async t => {
  const { checkLogin }=await load('installation.js');
  const install={exe:'unused',state:process.cwd(),name:driverName,env:{}};
  const probe=t.mock.method(childProcess,'spawnSync',()=>({status:0,
    stdout:claude?'{"loggedIn":true}':'Signed in as local',stderr:''}));
  checkLogin(install);
  assert.deepEqual(probe.mock.calls[0].arguments[1],claude?['auth','status']:['login','--status']);
  for(const [result,code] of [
    [{status:2,stderr:'unexpected argument'},'auth_unavailable'],
    [{status:0,stdout:'garbage'},'auth_unavailable'],
    [{status:1,stdout:claude?'{"loggedIn":false,"authMethod":"none"}':'',stderr:claude?'':"Error: not signed in; run 'agy login' to sign in"},'authentication_required'],
    [{status:1,stderr:'HTTP 401'},'unauthorized'],
    [{status:1,stderr:'HTTP 403'},'provider_denied'],
    [{error:{code:'ETIMEDOUT'}},'auth_timeout']
  ]){
    probe.mock.mockImplementation(()=>result);
    assert.throws(()=>checkLogin(install),{message:code});
  }
});

test('model discovery keeps only native choices and drops account metadata and diagnostics',async t=>{
  const {discoverModels}=await load('installation.js');
  const install={name:driverName,state:process.cwd(),env:{},exe:'unused'};
  const stdout=claude ? JSON.stringify({type:'control_response',response:{request_id:'models',
    response:{account:{name:'private'},models:[{value:'default'},{value:'opus'},{value:'--invalid'}]}}})
    : 'Fetching available models...\ngemini-4-carbon-high\tGemini 4 Carbon (High)\n';
  const probe=t.mock.method(childProcess,'spawnSync',()=>({status:0,stdout}));
  assert.deepEqual(discoverModels(install),[claude?'opus':'gemini-4-carbon-high']);
  probe.mock.mockImplementation(()=>({status:1,stdout}));
  assert.deepEqual(discoverModels(install),[]);
});
