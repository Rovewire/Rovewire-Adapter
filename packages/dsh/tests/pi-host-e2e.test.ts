/**
 * Real-stack dsh2pi acceptance test.
 *
 * This drives the *actual* chain end to end:
 *
 *   DSH GatewayTransport -> real Rust Gateway (owned fixture)
 *     -> real pi-rovewire adapter (this Node build) -> real Pi 1.8.0
 *
 * It is gated so the ordinary `npm test` never needs the Rust binaries, the
 * adapter, or a Pi install. Run it inside WSL with:
 *
 *   ROVEWIRE_R3_E2E=1 ROVEWIRE_PI_HOST_STRICT_ARTIFACT=1 node --test .test-dist/dsh/tests/pi-host-e2e.test.js
 *
 * Use a native Linux checkout. Each case runs a fresh, unmodified copy of
 * the built adapter and Gateway with the installed Pi and a local model.
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, realpathSync, writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import test from 'node:test';

import { ExchangePanel } from '../src/exchange-client.js';
import { detailId } from '../src/conversation-view.js';
import { GatewayTransport } from '@rovewire-labs/common/gateway-transport';
import { resolveConfig } from '../src/index.js';
import { RemoteUiSettingsController } from '../src/remote-ui.js';
import { MemoryRemoteUiSettingsStore } from '../src/remote-ui-settings.js';
import { repositoryRoot } from './support/paths.js';

const RUN = process.env.ROVEWIRE_RUN_PI_HOST_E2E === '1';
const PROVIDER = 'dsh2pi-e2e';
const MODEL = 'dsh2pi-e2e-model';
const WS = 'ws';
const NATIVE = 'native-e2e';
const STRICT = process.env.ROVEWIRE_PI_HOST_STRICT_ARTIFACT === '1';
const TEMP_ROOT = process.env.ROVEWIRE_PI_HOST_TEMP_ROOT ?? process.env.ROVEWIRE_PI_HOST_SCRATCH ?? process.env.TMPDIR ?? '/tmp';

const target = process.env.ROVEWIRE_PI_HOST_GATEWAY_TARGET ?? join(repositoryRoot(), '.test-dist', 'rust-gateway-target', 'debug');
const bridge = join(target, 'rovewire-gateway-bridge');
const fixture = join(target, 'rovewire-gateway-fixture');

interface Record_ { [key: string]: any }

function adapterSource(): string | undefined {
  const candidate = process.env.PI_ROVEWIRE_DIR
    ? process.env.PI_ROVEWIRE_DIR
    : join(repositoryRoot(), '..', 'pi');
  const cli = join(candidate, 'dist', 'cli.js');
  const piCli = join(candidate, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  const piPkg = join(candidate, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
  return existsSync(cli) && existsSync(piCli) && existsSync(piPkg) ? candidate : undefined;
}

const source = adapterSource();
const skip = !RUN && !STRICT && 'set ROVEWIRE_RUN_PI_HOST_E2E=1 (Linux/WSL) to run the real Pi host stack';

function stageArtifacts(from: string, agent: string, t: { diagnostic(message: string): void; after(fn: () => void): void }) {
  // Include the executed adapter build, requester build, and Gateway binaries
  // in the identity. Strict runs always copy fresh, even for identical inputs.
  const digest = createHash('sha256');
  function hash(path: string) {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        digest.update(name + '\0');
        hash(join(path, name));
      }
    } else {
      digest.update(createHash('sha256').update(readFileSync(path)).digest());
    }
  }
  const common = join(from, 'node_modules', '@rovewire-labs', 'common');
  // Point to the installed runtime itself. A test-only directory symlink
  // changes the selected package root and fails Pi's installation check.
  const runtime = realpathSync(agent);
  for (const artifact of [join(common, 'dist'), join(common, 'package.json'), bridge, fixture,
    join(repositoryRoot(), '.test-dist', 'dsh', 'src'), join(from, 'dist'),
    join(from, 'package.json'), join(from, 'package-lock.json'), join(runtime, '..', 'package.json'), runtime]) {
    hash(artifact);
  }
  const artifactDigest = digest.digest('hex');
  const directory = mkdtempSync(join(TEMP_ROOT, 'dsh2pi-strict-' + artifactDigest + '-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(bridge, join(directory, 'rovewire-gateway-bridge'));
  cpSync(fixture, join(directory, 'rovewire-gateway-fixture'));
  t.diagnostic('strict artifact sha256=' + artifactDigest + ' directory=' + directory);
  const adapter = join(directory, 'adapter');
  mkdirSync(adapter);
  cpSync(join(from, 'dist'), join(adapter, 'dist'), { recursive: true });
  cpSync(join(from, 'package.json'), join(adapter, 'package.json'));
  const shared = join(adapter, 'node_modules', '@rovewire-labs', 'common');
  mkdirSync(shared, { recursive: true });
  cpSync(join(common, 'dist'), join(shared, 'dist'), { recursive: true });
  cpSync(join(common, 'package.json'), join(shared, 'package.json'));
  return {
    directory,
    bridge: join(directory, 'rovewire-gateway-bridge'),
    fixture: join(directory, 'rovewire-gateway-fixture'),
    adapterCli: join(directory, 'adapter', 'dist', 'cli.js'),
    piCli: join(runtime, 'bundle', 'cli.js'),
    piPackage: join(runtime, 'index.js'),
  };
}

/** A local OpenAI-compatible server that streams a slow text draft then a bash tool call. */
async function startMock(): Promise<{ baseUrl: string; requests: () => number; lastUser: () => string; release: () => void; close: () => Promise<void> }> {
  const requests: Record_[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sse = (payload: unknown): string => 'data: ' + JSON.stringify(payload) + '\n\n';
  const chunk = (delta: Record_, finish: string | null = null): Record_ => ({
    id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
    model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const textOf = (content: unknown): string =>
    typeof content === 'string' ? content
      : Array.isArray(content) ? content.map((p: Record_) => (p && typeof p.text === 'string' ? p.text : '')).join('')
        : '';
  const lastUser = (body: Record_): string => {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') return textOf(messages[i].content);
    }
    return '';
  };
  const hasTool = (body: Record_): boolean =>
    Array.isArray(body.messages) && body.messages.some((m: Record_) => m?.role === 'tool');

  const sockets = new Set<any>();
  const server: Server = createServer(async (req, res) => {
    const path = req.url ?? '/';
    if (req.method === 'GET' && path.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] }));
      return;
    }
    let body = '';
    await new Promise<void>((resolve) => { req.on('data', (c) => { body += c; }); req.on('end', () => resolve()); });
    const parsed = body ? JSON.parse(body) : {};
    requests.push(parsed);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.flushHeaders?.();
    const text = lastUser(parsed);
    const finish = (): void => {
      res.write(sse(chunk({}, 'stop')));
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (text === 'R3_ABORT') {
      await new Promise<void>(resolve => res.once('close', resolve));
      return;
    }
    if (text === 'R3_HOLD') await held;
    if (text.includes('E2E_TOOL') && !hasTool(parsed)) {
      res.write(sse(chunk({ role: 'assistant', reasoning_content: 'Planning the inspection.' })));
      res.write(sse(chunk({ content: 'Draft: reading ' })));
      res.write(sse(chunk({ content: 'the workspace. ' })));
      res.write(sse(chunk({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_e2e_bash', type: 'function', function: { name: 'bash', arguments: '{"command":"echo e2e-tool-ok"}' } }],
      })));
      res.write(sse(chunk({}, 'tool_calls')));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (text.includes('E2E_TOOL') && hasTool(parsed)) {
      res.write(sse(chunk({ role: 'assistant', content: 'Final answer: inspected e2e-tool-ok.' })));
      finish();
      return;
    }
    res.write(sse(chunk({ role: 'assistant', content: 'ok' })));
    finish();
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock did not bind');
  return {
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    release, requests: () => requests.length,
    lastUser: () => lastUser(requests.at(-1) ?? {}),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function freePortAsync(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (address === null || typeof address === 'string') { srv.close(); reject(new Error('no port')); return; }
      const port = address.port;
      srv.close(() => resolve(port));
    });
  });
}

// A failed adapter must end the test immediately. Back off while the
// process is starting and keep at most one socket and one retry outstanding.
function waitTcp(address: string, child: ChildProcess, timeoutMs: number): Promise<void> {
  const [host, port] = address.split(':');
  return new Promise((resolve, reject) => {
    let socket: ReturnType<typeof connect> | undefined;
    let retry: NodeJS.Timeout | undefined;
    let finished = false;
    let delay = 8;
    const deadline = setTimeout(() => done(new Error('adapter startup timed out')), timeoutMs);
    const ended = () => done(new Error('adapter exited before listening'));
    function done(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      child.off('exit', ended);
      child.off('error', done);
      socket?.destroy();
      if (error) reject(error);
      else resolve();
    }
    function probe() {
      socket = connect({host:host!, port:Number(port)});
      socket.once('connect', () => done());
      socket.once('error', () => {
        if (finished) return;
        socket?.destroy();
        retry = setTimeout(probe, delay);
        delay = Math.min(delay * 2, 250);
      });
    }
    child.once('error', done);
    child.once('exit', ended);
    if (child.exitCode !== null || child.signalCode !== null) ended();
    else probe();
  });
}

test('a failed Pi process ends the startup probe before the native startup deadline', {timeout:10000}, async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(1)'], {stdio:'ignore'});
  try {
    await assert.rejects(waitTcp('127.0.0.1:0', child, 120000), /exited before listening/);
    assert.equal(child.exitCode, 1);
  } finally {
    await stopChild(child);
  }
});

/** One length-prefixed JSON request to the adapter's local loopback server. */
async function adapterRequest(
  address: string, token: string, peer: string, request: Record_, timeoutMs = 20000,
): Promise<Record_> {
  return await new Promise<Record_>((resolve, reject) => {
    const [host, portText] = address.split(':');
    const socket = connect({ host: host!, port: Number(portText) });
    const chunks: Buffer[] = [];
    let expected: number | undefined;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('adapter request timed out')); }, timeoutMs);
    socket.on('data', (data: Buffer) => {
      chunks.push(data);
      const buffer = Buffer.concat(chunks);
      if (expected === undefined && buffer.length >= 4) expected = buffer.readUInt32BE(0);
      if (expected !== undefined && buffer.length >= 4 + expected) {
        clearTimeout(timer);
        socket.destroy();
        resolve(JSON.parse(buffer.subarray(4, 4 + expected).toString('utf8')));
      }
    });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
    const body = Buffer.from(JSON.stringify({ token, peer, request }), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    socket.write(Buffer.concat([header, body]));
  });
}

function seedSession(sessionDir: string, workspace: string, id: string, marker: string): void {
  const header = { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: workspace };
  const user = {
    type: 'message', id: 'entry-user', parentId: null, timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: marker, timestamp: Date.parse('2026-01-01T00:00:01.000Z') },
  };
  const assistant = {
    type: 'message', id: 'entry-assistant', parentId: 'entry-user', timestamp: '2026-01-01T00:00:02.000Z',
    message: {
      role: 'assistant', content: [{ type: 'text', text: 'prior answer' }], stopReason: 'stop',
      api: 'openai-completions', provider: PROVIDER, model: MODEL,
      timestamp: Date.parse('2026-01-01T00:00:02.000Z'),
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  };
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, id + '.jsonl'), JSON.stringify(header) + '\n' + JSON.stringify(user) + '\n' + JSON.stringify(assistant) + '\n');
}

function writeModels(agentDir: string, baseUrl: string): void {
  const models = {
    providers: {
      [PROVIDER]: {
        baseUrl, api: 'openai-completions', apiKey: 'dsh2pi-e2e-key',
        models: [{
          id: MODEL, name: 'DSH2PI E2E Mock', reasoning: false, input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
        }],
      },
    },
  };
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify(models));
}

function isolatedEnv(state: string): Record_ {
  const at = (name: string): string => join(state, name);
  return {
    PI_CODING_AGENT_DIR: at('agent'),
    PI_CODING_AGENT_SESSION_DIR: at('sessions'),
    HOME: at('home'),
    USERPROFILE: at('home'),
    XDG_CONFIG_HOME: at('home/.config'),
    XDG_DATA_HOME: at('home/.local/share'),
    XDG_STATE_HOME: at('home/.local/state'),
    XDG_CACHE_HOME: at('home/.cache'),
  };
}

interface Stack {
  state: string;
  workspace: string;
  identity: string;
  adapterAddress: string;
  token: string;
  gatewayJson: string;
  requesterJson: string;
  piHostFile: string;
  grants: 'enabled' | 'continue-only' | 'disabled';
  transport: GatewayTransport;
  adapter?: ChildProcess;
  hostRef?: string;
  gatewayPids: string[];
}

async function createStackOptions(
  ctx: { mockBaseUrl: string; cache: ReturnType<typeof stageArtifacts>; marker: string },
  grants: 'enabled' | 'continue-only' | 'disabled',
  r3 = false,
): Promise<Stack> {
  const state = mkdtempSync(join(TEMP_ROOT, 'dsh2pi-stack-'));
  const workspace = join(state, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const sessionDir = join(state, 'sessions');
  const agentDir = join(state, 'agent');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(join(state, 'pdata'), { recursive: true });
  const token = 'a'.repeat(64);
  writeFileSync(join(state, 'token'), token);
  const identity = execFileSync(ctx.cache.bridge, ['prepare', state, WS], { encoding: 'utf8' }).trim();
  seedSession(sessionDir, workspace, NATIVE, ctx.marker);
  writeModels(agentDir, ctx.mockBaseUrl);
  if (r3) writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
  if (grants === 'enabled') {
    mkdirSync(join(agentDir, 'extensions'), { recursive: true });
    writeFileSync(join(agentDir, 'extensions', 'remote-check.ts'), [
      "import { appendFileSync } from 'node:fs';",
      'export default function(pi) {',
      '  pi.registerCommand("ask-live", { handler: async (_args, ctx) => {',
      '    const yes = await ctx.ui.confirm("R3 confirmation", "Continue?", {timeout: 12000});',
      '    const selected = await ctx.ui.select("Pick", ["Red","Green"], {timeout: 12000});',
      '    const text = await ctx.ui.input("Name", "placeholder", {timeout: 12000});',
      '    const edited = await ctx.ui.editor("Review", "draft");',
      '    appendFileSync(' + JSON.stringify(join(state, 'answers.log')) + ', JSON.stringify([yes,selected,text,edited]));',
      '  }});',
      '  pi.registerCommand("remote-check", { description: "Verify remote slash arguments",',
      '    handler: async (args, ctx) => {',
      '      appendFileSync(' + JSON.stringify(join(state, 'command.log')) + ', JSON.stringify(args) + "\\n");',
      '      ctx.ui.notify("PI-COMMAND-OUTPUT " + args, "info"); } });',
      '}',
    ].join('\n'));
  }

  let adapter: ChildProcess | undefined;
  let adapterAddress = '127.0.0.1:1';
  if (grants !== 'disabled') {
    const port = await freePortAsync();
    adapterAddress = '127.0.0.1:' + port;
    const workspaces = [{
      id: WS, title: 'E2E workspace', path: workspace,
      read_peers: [identity], continue_peers: [identity], create_peers: [identity],
    }];
    // Load Pi's public package before opening the adapter listener so cold
    // module evaluation on a mounted workspace does not consume the RPC budget.
    adapter = spawn('node', [
      '--import', pathToFileURL(ctx.cache.piPackage).href, ctx.cache.adapterCli, 'serve',
      '--address', adapterAddress,
      '--token-file', join(state, 'token'),
      '--instance-id', 'pi-e2e',
      '--data-dir', join(state, 'pdata'),
      '--agent-dir', agentDir,
      '--session-dir', sessionDir,
      '--workspaces-json', JSON.stringify(workspaces),
      '--pi-cli', ctx.cache.piCli,
      '--pi-package', ctx.cache.piPackage,
      '--provider', PROVIDER,
      '--model', MODEL,
      '--tools', 'bash',
      ...(grants === 'enabled' ? ['--extensions-json', JSON.stringify([join(agentDir, 'extensions', 'remote-check.ts')])] : []),
    ], { cwd: ctx.cache.directory, env: { ...process.env, ...isolatedEnv(state) }, stdio: ['ignore', 'ignore', 'inherit'] });
    try {
      await waitTcp(adapterAddress, adapter, 120000);
    } catch (error) {
      await stopChild(adapter);
      rmSync(state, {recursive:true, force:true});
      throw error;
    }
  }

  const piHostFile = join(state, 'pi-host.json');
  writeFileSync(piHostFile, JSON.stringify({
    enabled: true,
    instance_id: 'pi-e2e',
    mode: 'attach',
    address: adapterAddress,
    token_file: join(state, 'token'),
    data_dir: join(state, 'pdata'),
    agent_dir: agentDir,
    session_dir: sessionDir,
  }));

  const env: Record_ = {};
  if (grants !== 'disabled') {
    env.ROVEWIRE_PI_HOST = piHostFile;
    if (r3) {
      env.ROVEWIRE_R3_CONTROL_GRANTS = JSON.stringify([{ peer: identity, workspace: WS,
        host: 'pi-rovewire:' + createHash('sha256').update('pi-e2e').digest('hex').slice(0, 24),
        operations:['interaction.respond','interaction.read','extension.invoke','attempt.cancel','model.list',
        'model.select','session.rename','session.resume','context.compact','reasoning.select','input.candidates','command.invoke'] }]);
    }
    env.ROVEWIRE_PI_HOST_GRANTS = grants === 'continue-only' ? 'continue-only' : 'enabled';
  }
  const gatewayPids: string[] = [];
  const transport = new GatewayTransport({
    gatewayCommand: ctx.cache.bridge,
    gatewayArgs: [ctx.cache.fixture, join(state, 'gateway.json'), join(state, 'requester.json')],
    env,
    identity,
    requestTimeoutMs: 120000,
    connectTimeoutMs: 60000,
    shutdownTimeoutMs: 8000,
    onDiagnostic: (line: string) => {
      if (/^Owned Gateway pid=\d+$/.test(line)) gatewayPids.push(line.split('=')[1]!);
      if (/Error|panic/.test(line)) process.stderr.write('[gw] ' + line + '\n');
    },
  });
  return {
    state, workspace, identity, adapterAddress, token, gatewayPids,
    gatewayJson: join(state, 'gateway.json'), requesterJson: join(state, 'requester.json'), piHostFile,
    grants, transport, ...(adapter === undefined ? {} : { adapter }),
  };
}

function countUserText(file: string, needle: string): number {
  if (!existsSync(file)) return 0;
  let count = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record.type === 'message' && record.message?.role === 'user') {
        const content = record.message.content;
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        if (text.includes(needle)) count += 1;
      }
    } catch { /* torn line */ }
  }
  return count;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}

test('R3 paired requester to Pi through real Gateway', {
  skip: process.env.ROVEWIRE_R3_E2E !== '1', timeout: 180000,
}, async t => {
  assert.ok(source);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const agent = process.env.ROVEWIRE_R3_PI_DIST ?? join(source, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist');
  const cache = STRICT ? stageArtifacts(source, agent, t) : { directory: source, bridge: bridge + suffix, fixture: fixture + suffix,
    adapterCli: join(source, 'dist/cli.js'), piCli: join(agent, 'bundle/cli.js'), piPackage: join(agent, 'index.js') };
  const mock = await startMock();
  t.after(() => mock.close());
  const marker = 'r3-' + randomUUID();
  const stack = await createStackOptions({ cache, mockBaseUrl: mock.baseUrl, marker }, 'enabled', true);
  t.after(async () => {
    try { await stack.transport.close(); } finally {
      await stopChild(stack.adapter);
      rmSync(stack.state, {recursive:true, force:true});
    }
  });
  const {call,open,read,submit}=await client(stack.transport);
  const catalog=await read('catalog.list');
  assert.equal(catalog.sessions[0].read_only,true);
  const foreign=await open('session.bind',{mode:'read',native_handle:catalog.sessions[0].native_handle});
  const history=await call(foreign,'history.page');
  assert.match(JSON.stringify(history),new RegExp(marker));
  const made=await open('session.create',{profile:{}});
  await call(made,'session.resume');
  await call(made,'session.rename',{title:'R3 conversation'});
  const before=await call(made,'state.read');
  assert.equal(before.pending_interactions_summary.count,0);
  assert.deepEqual((await call(made,'interaction.read')).pending,[]);
  const models=await call(made,'model.list');
  assert.ok(models.models.length);
  const task=await submit(made,'E2E_TOOL');
  assert.ok(task.receipt.entity_id);
  const deadline=Date.now()+60000;
  let page;
  do{
    page=await call(made,'history.page');
    if(JSON.stringify(page.records).includes('e2e-tool-ok'))break;
  }while(Date.now()<deadline);
  assert.match(JSON.stringify(page.records),/Final answer: inspected e2e-tool-ok/);
  while((await call(made,"live.baseline")).active)assert.ok(Date.now()<deadline,"turn did not settle");
  assert.equal(mock.requests(),2);
  assert.equal((await call(made,'request.lookup',{original_request_id:task.receipt.receipt_id})).found,true);
});

async function client(transport:GatewayTransport){
  const invoke=async(op:string,target:Record_,body:Record_,match?:Record_,request_id=randomUUID())=>{
    const response=await transport.hostExchange({op,target,body,request_id,...(match?{if_match:match}:{})});
    assert.equal(response.request_id,request_id);
    assert.equal(response.op,op);
    assert.equal(response.revision,3);
    return response.result as Record_;
  };
  const described=await invoke('host.describe',{},{});
  assert.equal(described.failures.length,0,JSON.stringify(described.failures));
  const host=described.hosts[0];
  assert.ok(host?.operations['history.page'].enabled);
  const h={host_ref:host.host_ref};
  const read=(op:string,body:Record_={})=>invoke(op,h,body);
  const open=(op:string,body:Record_)=>invoke(op,{...h,workspace_id:WS},body,{profile_epoch:host.profile_epoch});
  const call=async(binding:Record_,op:string,body:Record_={},extra:Record_={},id=randomUUID())=>{
    const {session_id,binding_id}=binding;
    const write=binding.manifest.operations[op]?.preconditions;
    const match:Record_|undefined=binding.manifest.operations[op]?.directions.some((d:string)=>['write','respond'].includes(d))?
      {profile_epoch:binding.manifest.profile_epoch,...extra}:undefined;
    if(match&&write.includes('head'))match.head=(await invoke('state.read',{session_id,binding_id},{})).head;
    return invoke(op,op==='request.lookup'?{}:{session_id,binding_id},body,match,id);
  };
  const submit=(b:Record_,text:string)=>call(b,'message.submit',{mode:'start',client_message_id:randomUUID(),
    content:[{id:'text',type:'text',text}]});
  assert.deepEqual((await read('catalog.search',{query:randomUUID()})).sessions,[]);
  return {invoke,call,open,read,submit};
}

test('R3 paired requester to DSH controller through real Gateway', {
  skip: !process.env.ROVEWIRE_TEST_DSH_CONTROLLER, timeout: 120000,
}, async t => {
  const base = process.env.ROVEWIRE_TEST_DSH_CONTROLLER!;
  const { WebController } = await import(pathToFileURL(join(base, 'web/controller.js')).href);
  const { HistoryController } = await import(pathToFileURL(join(base, 'history/controller.js')).href);
  const { EventEmitter } = await import('node:events');
  const plugin = await import('../src/dsh-host.js');
  const { Context } = await import(pathToFileURL(join(base, '../../../cordis/lib/index.js')).href);
  const state = mkdtempSync(join(TEMP_ROOT, 'r3-dsh-'));
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const identity = execFileSync(bridge + suffix, ['prepare', state, WS], { encoding: 'utf8' }).trim();
  const port = await freePortAsync();
  const tokenFile = join(state, 'dsh-token');
  writeFileSync(tokenFile, randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''), { mode: 0o600 });
  const workspace = { id: WS, path: 'private-path', sessionIds: ['demo'] };
  const bus = new EventEmitter();
  const session = { id: 'demo', seq: 1, header: { cwd: workspace.path } };
  const pending = (id: string) => ({ id, role: 'user', source: { kind: 'user', rpcId: 'private-rpc-' + id },
    content: [{ type: 'text', text: 'queued text' }] });
  const nextTurn: Record_[] = [pending('private-id')];
  const nextStep: Record_[] = [{ ...pending('internal'), source: { kind: 'internal' },
    content: [{ type: 'text', text: 'private-context' }] }];
  const mutations: string[] = [];
  const agent = { session, status: 'running', inbox: { nextTurn, nextStep,
    replace(id: string, item: Record_) { mutations.push('edit'); nextTurn[nextTurn.findIndex(i => i.id === id)] = item; },
    remove(id: string) {
      mutations.push('remove');
      const list = nextTurn.some(i => i.id === id) ? nextTurn : nextStep;
      list.splice(list.findIndex(i => i.id === id), 1);
    } },
    steer(item: Record_) { mutations.push('steer'); nextStep.push(item); } };
  const projections = { asOfSeq: 0, values: { title: 'Demo', tokenUsage: {
    uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } };
  const events = [{ type: 'user/message', data: { role: 'user', id: 'local', source: { kind: 'user', rpcId: 'local' },
    content: [{ type: 'text', text: 'Initial' }] }, seq: 0, time: 101, surfaceOp: 'append' }];
  const prompts: Record_[] = [];
  const dispose: (() => void)[] = [];
  const ctx: Record_ = {
    fiber: { effect(start: () => () => void) { dispose.push(start()); } },
    on(key: string, fn: () => void) { bus.on(key, fn); return () => bus.off(key, fn); },
    effect: (f: () => void) => f(), sessions: { list: () => [session] },
    logger: () => ({ warn() {} }),
    workspaceRegistry: { get: (key: string) => key === WS ? workspace : undefined, list: () => [workspace] },
    sessionProjections: { snapshot: () => projections, onEventChanged: (f: () => void) => ctx.on('proj', f) },
    sessionQuery: { observeSession: async () => ({ header: { id: 'demo', version: 4, createdAt: 100,
      cwd: workspace.path, isSeeded: false }, cursor: 0, inheritedEventCount: 0, events, projections, [Symbol.dispose]() {} }) }
  };
  const web = new WebController(ctx, new HistoryController(ctx), () => {});
  const { StateController } = await import(pathToFileURL(join(base, 'state/controller.js')).href);
  const { SessionCommandController } = await import(pathToFileURL(join(base, 'commands.js')).href);
  ctx.agents = new Map([['demo', agent]]);
  ctx.typertGateway = { getPendingRemoteEvents: () => [] };
  ctx.fileUploads = { retirePrompt() {} };
  const reader = new StateController(ctx, new HistoryController(ctx));
  const commands = new SessionCommandController(ctx, {}, workspace.path);
  const sibling = (name: string, file: string) => import(pathToFileURL(join(base, '../../..', name, 'lib/types', file)).href);
  const { WorkspaceCommands } = await sibling('dsh-api-workspace-controller', 'commands.js');
  const { JobController } = await sibling('dsh-api-job-controller', 'index.js');
  const { continuationProjectionDefinition } = await import(pathToFileURL(join(base, 'continuation.js')).href);
  const archived = new Set<string>();
  Object.assign(ctx.workspaceRegistry, { archivedSessionIds: archived,
    archiveSession: async (id: string, opts: object) => { assert.deepEqual(opts, {}); archived.add(id); },
    unarchiveSession: async (id: string) => { archived.delete(id); } });
  ctx.workspaceController = new WorkspaceCommands(ctx);
  const effects: string[] = [];
  const registry = { events: { subscribe: () => () => effects.push('unsubscribe') },
    list: () => [{ id: 'private-job', owner: 'demo', kind: 'task', status: 'running', startedAt: 10, detail: 'private-path' },
      { id: 'other-job', kind: 'task', status: 'running', startedAt: 10 }] };
  ctx.jobs = { ...registry,
    get: (job: string, owner: string) => assert.deepEqual([job, owner], ['private-job','demo']),
    kill: (job: string, owner: string, reason: string) => {
      assert.deepEqual([job, owner, reason], ['private-job','demo','cancelled by the user']);
      effects.push('kill');
      return 'requested';
    },
  };
  const jobsContext = { ctx, observeFlushMs: 10 };
  ctx.jobController = {
    list: JobController.prototype.list.bind(jobsContext),
    kill: JobController.prototype.kill.bind(jobsContext),
  };
  const children: Record_[] = [];
  ctx.subagents = {
    startActivation: async (input: Record_) => {
      assert.equal(input.parent, agent);
      assert.equal(input.provider, 'spawn');
      assert.equal(input.delivery, 'parent');
      children.push({ kind: 'child', mode: 'continuable', id: 'private-child', parentId: 'demo', depth: 1, activity: 'running' });
      return { childId: 'private-child', name: 'child', result: Promise.resolve({}) };
    },
    listDescendants: async () => [...children, { kind: 'diagnostic', id: 'hidden' }],
    prompt: async (input: Record_) => {
      assert.equal(input.childSessionId, 'private-child');
      assert.equal(input.content[0].text, 'child task');
      effects.push('sent'); return { messageId: 'private-message' };
    },
    interruptByUser: (child: string) => { assert.equal(child, 'private-child'); effects.push('interrupt'); return { accepted: true }; }
  };
  const append = (type: string, data: object) => {
    const e = { seq: events.length, type, data };
    (events as Record_[]).push(e); session.seq++; return e;
  };
  Object.assign(session, { append, snapshotEvents: (offset: number) => events.slice(offset), inheritedEventCount: 0 });
  const continuation = () => events.reduce<Record_>(continuationProjectionDefinition.apply, continuationProjectionDefinition.init());
  const retried: Record_[] = [];
  Object.assign(agent, { runMaintenance: (f: () => unknown) => f(), followup: (message: Record_) => retried.push(message) });
  ctx.sessionProjections.register = () => ({ stateOf: continuation });
  const retryController = new SessionCommandController(ctx, { resolveAgent: async () => ({ agent }) }, workspace.path);
  await retryController.initialize();
  const forks: Record_[] = [];
  ctx.sessionController = {
    list: async () => ({ items: workspace.sessionIds.map(sessionId => ({ sessionId, cwd: workspace.path, projections })) }),
    modelCatalog: async () => ({ routableProviders: ['provider'], groups: [
      { id: 'provider', models: [{ id: 'm', name: 'Demo', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }
    ], failures: [{ id: 'disabled', message: 'private-path' }] }),
    rename: async ({ title }: Record_) => ({ title, seq: 1 }),
    fork: async (input: Record_) => {
      forks.push(input);
      const sessionId = 'demo-child-' + forks.length;
      workspace.sessionIds.push(sessionId);
      return { sessionId };
    },
    observeEvent: async function* () { yield { type: 'ready' }; },
    state: reader.state.bind(reader),
    wait: reader.wait.bind(reader),
    create: async ({ sessionId }: Record_) => { workspace.sessionIds.push(sessionId); return { sessionId }; },
    cancel: commands.cancel.bind(commands),
    updateQueue: commands.updateQueue.bind(commands),
    projections: async () => ({ kind: 'sequenced', asOfSeq: events.length - 1, values: { conversationContinuation: continuation().ending } }),
    prompt: async (input: Record_) => {
      if (!input.content.length) return retryController.prompt(input, { kind: 'retry', rpcId: input.requestId });
      prompts.push(input); return { accepted: true };
    },
    follow: web.follow.bind(web)
  };
  const sessionImpl = ctx.sessionController;
  // Cordis traceable services expose shadow proxies; binding to a fresh proxy read
  // loses the owning receiver context, unlike direct method invocation.
  Object.defineProperty(ctx, 'sessionController', {
    configurable: true,
    get() {
      const proxy: unknown = new Proxy(sessionImpl, {
        get(target, prop) {
          if (prop === 'modelCatalog') {
            const original = (target as Record<string, unknown>)[prop] as () => unknown;
            return new Proxy(original, {
              apply(inner, thisArg, args) {
                if (thisArg !== proxy) throw new Error("cannot get property agentDefaultModel without inject");
                return Reflect.apply(inner, sessionImpl, args);
              },
            });
          }
          return Reflect.get(target, prop);
        },
      });
      return proxy;
    },
  });
  let selected = { provider: 'provider', model: 'previous' };
  Object.assign(agent, { model: { current: () => selected } });
  ctx.sessionController.selectModel = async ({ provider, model }: Record_) => ({ selected: selected = { provider, model } });
  const contributed = 'plugin-' + randomUUID();
  const calls: string[] = [];
  ctx.commands = { list: () => [{ name: contributed, description: 'demo' }],
    execute: async (_: unknown, line: string) => { calls.push(line); return { result: { kind: 'success' } }; } };
  let mode = 'baseline';
  ctx.permissionPresets = { current: () => mode, catalog: () => ({ options: [{ value: contributed, name: 'Plugin' }] }),
    setPreset: ({ preset }: Record_) => ({ currentValue: mode = preset }) };
  const cordis = new Context();
  for (const key of [...plugin.inject, 'commands', 'permissionPresets', 'agents', 'workspaceController', 'jobController', 'subagents']) {
    cordis.provide(key, ctx[key]);
  }
  const fiber = await cordis.plugin(plugin, { tokenFile, port });
  t.after(async () => { await fiber.dispose(); });
  const transport = new GatewayTransport({
    gatewayCommand: bridge + suffix,
    gatewayArgs: [fixture + suffix, join(state, 'gateway.json'), join(state, 'requester.json')],
    env: { ROVEWIRE_R3_CONTROL_GRANTS: JSON.stringify([{ peer: identity,
      workspace: WS, host: 'dsh:local', operations:['model.list','input.candidates','interaction.read','interaction.claim','permission.list','permission.select','queue.update','model.select','command.invoke','session.archive','session.clone','agent.list','agent.start',
        'agent.send','agent.interrupt','job.list','job.cancel','plan.update','interaction.respond','attempt.retry','attempt.cancel'] }]),
      ROVEWIRE_TEST_DSH_ADDRESS: '127.0.0.1:' + port },
    identity, requestTimeoutMs: 30000, connectTimeoutMs: 30000,
  });
  t.after(async () => {
    try { await transport.close(); } finally {
      for (const f of dispose) f();
      rmSync(state, {recursive:true, force:true});
    }
  });
  const {call,open,read,submit}=await client(transport);
  const catalog=await read('catalog.list');
  const made=await open('session.create',{profile:{}});
  assert.ok(made.session_id);
  assert.equal(prompts.length,0);
  const bound=await open('session.bind',{mode:'continue',native_handle:catalog.sessions[0].native_handle});
  const snapshot=await call(bound,'sync.snapshot');
  assert.equal(snapshot.records.length,1);
  const page=await call(bound,'history.page');
  assert.match(JSON.stringify(page.records),/Initial/);
  const delta=await call(bound,'sync.pull',{view_id:bound.view_id,after:'0'});
  assert.equal(delta.events.length,1);
  assert.equal((await call(bound,'sync.ack',{view_id:bound.view_id,cursor:delta.latest_cursor})).acknowledged,delta.latest_cursor);
  const view=await call(bound,'state.read');
  assert.ok(!view.pending);
  const claim=await call(bound,'interaction.claim');
  assert.deepEqual((await call(bound,'interaction.read',{claim_id:claim.claim_id})).pending,[]);
  const catalogModels=await call(bound,'model.list');
  assert.equal(catalogModels.models[0].model_id,'m');
  agent.status="idle";
  await call(bound,'model.select',{provider_id:'provider',model_id:'m',scope:'session_and_host_default'},{entity_revision:view.model.revision});
  assert.equal(selected.model,'m');
  const jobs=await call(bound,'job.list');
  assert.equal(jobs.jobs.length,1);
  const job=jobs.jobs[0];
  await call(bound,'job.cancel',{job_id:job.job_id},{entity_revision:job.revision});
  assert.ok(effects.includes('kill'));
  const input=await call(bound,'input.candidates',{kind:'command',query:contributed});
  assert.equal(input.items[0].id,contributed);
  await call(bound,'command.invoke',{command_id:contributed,arguments:'arg'});
  assert.deepEqual(calls,['/'+contributed+' arg']);
  const result=await submit(bound,'hello');
  assert.equal(result.receipt.state,'queued');
  assert.equal(prompts.length,1);
  assert.equal((await call(bound,'request.lookup',{original_request_id:result.receipt.receipt_id})).found,true);
  const ro=await open('session.bind',{mode:'read',native_handle:catalog.sessions[0].native_handle});
  await assert.rejects(submit(ro,'no'),{code:'grant_denied'});
  assert.equal(prompts.length,1);
});
