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
 *   ROVEWIRE_RUN_PI_HOST_E2E=1 node --test .test-dist/tests/pi-host-e2e.test.js
 *
 * Use a native Linux checkout. Each case runs a fresh, unmodified copy of
 * the built adapter and Gateway with the installed Pi and a local model.
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { ExchangePanel } from '../src/exchange-client.js';
import { detailId } from '../src/conversation-view.js';
import { GatewayTransport } from '../src/gateway-transport.js';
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

function stageArtifacts(from: string, t: { diagnostic(message: string): void; after(fn: () => void): void }) {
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
  for (const artifact of [bridge, fixture, join(repositoryRoot(), '.test-dist', 'src'), join(from, 'dist'),
    join(from, 'package.json'), join(from, 'package-lock.json'), join(from, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist')]) {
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
  mkdirSync(join(directory, 'pirun'));
  symlinkSync(join(from, 'node_modules'), join(directory, 'pirun', 'node_modules'), 'dir');
  return {
    directory,
    bridge: join(directory, 'rovewire-gateway-bridge'),
    fixture: join(directory, 'rovewire-gateway-fixture'),
    adapterCli: join(directory, 'adapter', 'dist', 'cli.js'),
    piCli: join(directory, 'pirun', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'),
    piPackage: join(directory, 'pirun', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js'),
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
    if (text === 'R2_ABORT') {
      await new Promise<void>(resolve => res.once('close', resolve));
      return;
    }
    if (text === 'R2_HOLD') await held;
    if (text.includes('E2E_TOOL') && !hasTool(parsed)) {
      res.write(sse(chunk({ role: 'assistant', reasoning_content: 'Planning the inspection.' })));
      await delay(300);
      res.write(sse(chunk({ content: 'Draft: reading ' })));
      await delay(300);
      res.write(sse(chunk({ content: 'the workspace. ' })));
      await delay(1600);
      res.write(sse(chunk({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_e2e_bash', type: 'function', function: { name: 'bash', arguments: '{"command":"sleep 1 && echo e2e-tool-ok"}' } }],
      })));
      res.write(sse(chunk({}, 'tool_calls')));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (text.includes('E2E_TOOL') && hasTool(parsed)) {
      await delay(1400);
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

async function waitTcp(address: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: address.split(':')[0]!, port: Number(address.split(':')[1]) });
      const done = (value: boolean): void => { socket.destroy(); resolve(value); };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      setTimeout(() => done(false), 500);
    });
    if (ok) return true;
    await delay(100);
  }
  return false;
}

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
  r2 = false,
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
  if (r2) writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
  if (grants === 'enabled') {
    mkdirSync(join(agentDir, 'extensions'), { recursive: true });
    writeFileSync(join(agentDir, 'extensions', 'remote-check.ts'), [
      "import { appendFileSync } from 'node:fs';",
      'export default function(pi) {',
      '  pi.registerCommand("ask-live", { handler: async (_args, ctx) => {',
      '    const yes = await ctx.ui.confirm("R2 confirmation", "Continue?", {timeout: 12000});',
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
    if (!(await waitTcp(adapterAddress, 120000))) throw new Error('adapter did not become reachable');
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
    if (r2) {
      env.ROVEWIRE_R2_CONTROL_GRANTS = JSON.stringify([{ peer: identity, workspace: WS,
        host: 'pi-rovewire:' + createHash('sha256').update('pi-e2e').digest('hex').slice(0, 24),
        operations: ['interaction.respond', 'extension.invoke'] }]);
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

function traceOperations(transport: GatewayTransport) {
  const exchange = transport.hostExchange.bind(transport);
  const seen = new Set<string>();
  transport.hostExchange = async (input, options) => {
    if (!seen.has(input.op)) {
      await assert.rejects(exchange({ ...input, request_id: randomUUID(), body: { ...input.body, invalid_field: true } }, options),
        { code: 'invalid_request' });
    }
    const reply = await exchange(input, options);
    assert.equal(reply.request_id, input.request_id);
    assert.equal(reply.op, input.op);
    assert.ok(reply.result && typeof reply.result === 'object' && !Array.isArray(reply.result));
    seen.add(input.op);
    return reply;
  };
  return (host: string, expected: number, manifest: string) => {
    const version = JSON.parse(readFileSync(manifest, 'utf8')).version;
    assert.equal(typeof version, 'string');
    console.log('R2 paths', host, version, [...seen].sort().join(','));
    assert.equal(seen.size, expected);
  };
}

test('R2 paired DSH requester to Pi through real Gateway', {
  skip: process.env.ROVEWIRE_R2_E2E !== '1', timeout: 180000,
}, async t => {
  assert.ok(source);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const agent = process.env.ROVEWIRE_R2_PI_DIST ?? join(source, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist');
  const cache = { directory: source, bridge: bridge + suffix, fixture: fixture + suffix,
    adapterCli: join(source, 'dist/cli.js'), piCli: join(agent, 'bundle/cli.js'), piPackage: join(agent, 'index.js') };
  const mock = await startMock();
  t.after(() => mock.close());
  const marker = 'r2-' + randomUUID();
  const stack = await createStackOptions({ cache, mockBaseUrl: mock.baseUrl, marker }, 'enabled', true);
  t.after(async () => {
    try { await stack.transport.close(); } finally { await stopChild(stack.adapter); }
  });
  const call = async (op: string, target: Record_, body: Record_, request_id: string = randomUUID()): Promise<Record_> => {
    const result = await stack.transport.hostExchange({ op, request_id, target, body });
    return result.result as Record_;
  };
  const waitForCompletion = async (requestId: string, taskId: string, deadline: number, target: Record_ = {}) => {
    assert.ok(taskId, 'expected a task receipt');
    do {
      const lookup = await call('request.lookup', target, { original_request_id: requestId });
      assert.equal(lookup.found, true);
      assert.equal(lookup.outcome.task_id, taskId);
      const state = lookup.outcome.state;
      if (state === 'completed') return;
      assert.ok(['accepted', 'queued', 'running'].includes(state), `unexpected task outcome: ${state}`);
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail(`task ${taskId} did not complete before the deadline`);
  };
  const coverage = traceOperations(stack.transport);
  const panel = new ExchangePanel(stack.transport,
    new RemoteUiSettingsController(resolveConfig({gatewayMode:'attached'}), new MemoryRemoteUiSettingsStore()));
  const state = await panel.state();
  const externalId = (state.sessions as Record_[])[0]!.sessionId;
  const history = await panel.action({ type: 'open', sessionId: externalId, sessionRoute: state.sessionRoute }) as Record_;
  assert.equal(history.view.revision, 2);
  assert.ok(JSON.stringify(history.view.rows).includes(marker));
  const described = await call('host.describe', {}, {});
  const h = { host_ref: described.hosts[0].host_ref };
  const catalog = await call('catalog.list', h, {});
  assert.equal((await call('catalog.search', h, { query: 'absent-' + randomUUID() })).sessions.length, 0);
  assert.equal(catalog.sessions[0].read_only, true);
  await assert.rejects(call('session.bind', h, { mode: 'continue', native_handle: externalId }), { code: 'grant_denied' });
  const foreignBinding = await call('session.bind', h, { mode: 'read', native_handle: externalId });
  assert.equal(history.submissionSessionId, foreignBinding.binding.session_id);
  const external = { session_id: foreignBinding.binding.session_id, binding_id: foreignBinding.binding.binding_id };
  const archive = await call('sync.snapshot', external, {});
  assert.ok(JSON.stringify(archive).includes(marker));
  assert.ok(JSON.stringify((await call('history.page', external, { through: archive.snapshot_cursor })).records).includes(marker));
  const exchange = stack.transport.hostExchange.bind(stack.transport);
  let owned!: Record_;
  stack.transport.hostExchange = async (input, options) => {
    const reply = await exchange(input, options);
    if (input.op === 'session.create') owned = (reply.result as Record_).binding;
    return reply;
  };
  const initial = await panel.action({ type: 'create', sessionRoute: state.sessionRoute,
    selection: { workspaceId: (state.device as Record_).workspaces[0].id } }) as Record_;
  stack.transport.hostExchange = exchange;
  const { session_id, binding_id } = owned;
  const sessionId = initial.summary.sessionId;
  assert.equal(sessionId, session_id);
  const bound = { session_id, binding_id };
  const createTarget = { ...h, workspace_id: WS };
  await assert.rejects(call('session.create', createTarget, { profile: { preset: 'unknown' } }),
    { code: 'unsupported_semantics' });
  const createId = randomUUID();
  const profile = { tools: ['bash'], streaming: 'final_only', approval_policy: 'never' };
  const created = await call('session.create', createTarget, { profile }, createId);
  assert.notEqual(created.session.session_id, session_id);
  assert.deepEqual(await call('session.create', createTarget, { profile }, createId), created);
  const resumed = await call('session.resume', bound, {});
  assert.equal(resumed.session.session_id, session_id);
  const rename = randomUUID();
  const renamed = await call('session.rename', bound, { title: 'Portal' }, rename);
  assert.equal(renamed.session.title, 'Portal');
  assert.deepEqual(await call('session.rename', bound, { title: 'Portal' }, rename), renamed);
  await assert.rejects(call('session.rename', bound, { title: 'Different' }, rename), { code: 'conflict' });
  const choices = await call('model.list', bound, {});
  assert.ok(choices.models.length);
  const chosen = await call('model.select', bound, { scope: 'session', model: choices.models[0] });
  assert.equal(chosen.session.model.model_id, choices.models[0].model_id);
  const snap = await call('sync.snapshot', bound, {});
  assert.ok(snap.view_id);
  const baseline = await call('live.baseline', bound, {});
  assert.ok(Array.isArray((await call('live.pull', bound, { epoch: baseline.epoch, after: baseline.revision })).frames));
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwqLgEAAJWAXtCQbGjAAAAAElFTkSuQmCC', 'base64');
  const sha256 = createHash('sha256').update(image).digest('hex');
  const { upload_id } = await call('resource.begin', bound, {
    media_type: 'image/png', bytes: String(image.length), kind: 'image', name: 'pixel.png', sha256,
  });
  for (let n = 0; n < 2; n++) {
    const write = await call('resource.write', bound, {
      upload_id, offset: '0', data: image.toString('base64'), chunk_sha256: sha256,
    });
    assert.equal(write.next_offset, String(image.length));
  }
  const { resource_id } = await call('resource.finish', bound, { upload_id });
  const read = await call('resource.read', bound, { resource_id, offset: '0', max_bytes: 256, expected_sha256: sha256 });
  assert.deepEqual(Buffer.from(read.data, 'base64'), image);
  const content = [{ id: 'p', type: 'text', text: 'R2_E2E' }, { id: 'i', type: 'image', resource_id }];
  const body = { client_message_id: 'echo', mode: 'start', content };
  await assert.rejects(call('message.submit', bound, { ...body, content: [...content, { id: 'q', type: 'text', text: 'tail' }] }),
    { code: 'unsupported_semantics' });
  assert.equal(mock.requests(), 0);
  const id = randomUUID();
  for (const text of ["@demo.txt read", "  @中文.txt", "[rovewire-ref:file:demo.txt]"]) {
    const bad = randomUUID();
    await assert.rejects(call("message.submit", bound, { ...body, content: [{ id: "p", type: "text", text }] }, bad),
      { code: "unsupported_semantics", effect: "none" });
    assert.equal((await call("request.lookup", {}, { original_request_id: bad })).found, false);
  }
  const receipt = await call('message.submit', bound, body, id);
  assert.ok(receipt.task_id);
  assert.deepEqual(await call('message.submit', bound, body, id), receipt);
  assert.equal((await call('request.lookup', {}, { original_request_id: id })).found, true);
  const deadline = Date.now() + 60000;
  let events: Record_[] = [];
  do {
    await delay(300);
    const page = await call('sync.pull', bound, { view_id: snap.view_id, after: events.at(-1)?.cursor ?? snap.snapshot_cursor });
    for (const event of page.events) {
      assert.equal(BigInt(event.cursor), BigInt(events.at(-1)?.cursor ?? snap.snapshot_cursor) + 1n);
      events.push(event);
    }
  } while (Date.now() < deadline && !events.some(e => e.payload.role === 'assistant'));
  assert.ok(events.some(e => e.payload.role === 'assistant'));
  assert.equal(mock.requests(), 1);
  const rendered = await panel.action({ type: 'sync', sessionId }) as Record_;
  assert.equal(rendered.view.rows.filter((row: Record_) => row.kind === 'user' && row.text.includes('R2_E2E')).length, 1);
  assert.ok(rendered.view.rows.some((row: Record_) => row.kind === 'agent' && row.text === 'ok'));
  const sessions = join(stack.state, 'sessions');
  const log = readdirSync(sessions, { recursive: true, encoding: 'utf8' }).find(name =>
    name.endsWith('.jsonl') && readFileSync(join(sessions, name), 'utf8').includes('R2_E2E'));
  assert.ok(log);
  const native = readFileSync(join(sessions, log), 'utf8');
  assert.ok(native.includes(image.toString('base64')));
  const cursor = events.at(-1)!.cursor;
  assert.equal((await call('sync.ack', bound, { view_id: snap.view_id, cursor })).acknowledged, cursor);
  // The assistant row can be visible before Pi releases the active attempt.
  await waitForCompletion(id, receipt.task_id, deadline);
  await assert.rejects(call('context.compact', bound, { expected_range: {} }), { code: 'unsupported_semantics' });
  assert.equal(mock.requests(), 1);
  const compactId = randomUUID();
  const instructions = { instructions: 'Focus on R2_COMPACT_FOCUS' };
  const compacted = await call('context.compact', bound, instructions, compactId);
  assert.equal(compacted.receipt.state, 'completed');
  assert.equal(compacted.receipt.entity_id, compacted.compaction.id);
  assert.equal(compacted.compaction.summary_availability, 'restricted');
  assert.deepEqual(await call('context.compact', bound, instructions, compactId), compacted);
  await assert.rejects(call('context.compact', bound, {}, compactId), { code: 'conflict' });
  const page = await call('sync.pull', bound, { view_id: snap.view_id, after: cursor });
  const observed = page.events.filter((e: Record_) => e.payload.key === 'compaction');
  assert.equal(observed.length, 1);
  assert.equal(observed[0].payload.value.id, compacted.compaction.id);
  assert.equal(observed[0].payload.value.first_kept, compacted.compaction.first_kept);
  assert.equal(observed[0].payload.value.tokens_before, compacted.compaction.tokens_before);
  assert.equal(observed[0].payload.value.summary, undefined);
  assert.match(mock.lastUser(), /R2_COMPACT_FOCUS/);
  const stored = readFileSync(join(sessions, log), 'utf8');
  assert.equal(stored.split('\n').filter(line => line && JSON.parse(line).type === 'compaction').length, 1);
  assert.ok(stored.includes('R2_E2E'));
  assert.ok(readFileSync(join(sessions, NATIVE + '.jsonl'), 'utf8').includes(marker));
  const count = mock.requests();
  const commands = await call('input.candidates', bound, { kind: 'command', query: 'remote-check' });
  const command_id = commands.candidates[0].id;
  assert.equal(command_id, 'remote-check');
  await assert.rejects(call('command.invoke', bound, { command_id: 'missing-command', arguments: '' }),
    { code: 'unsupported_capability' });
  await assert.rejects(call('command.invoke', bound, { command_id, arguments: '[rovewire-ref:file:foo]' }),
    { code: 'unsupported_semantics' });
  await assert.rejects(call('message.submit', bound, { client_message_id: 'slash', mode: 'start',
    content: [{ id: 'a', type: 'text', text: '/remote-check literal' }] }), { code: 'unsupported_semantics' });
  const commandId = randomUUID();
  const invoke = () => panel.action({ type: 'command', sessionId, submissionScope: initial.submissionScope,
    requestId: commandId, commandId: command_id, arguments: 'argument with spaces' }) as Promise<Record_>;
  const accepted = await invoke();
  assert.ok(accepted.task_id);
  assert.deepEqual(await invoke(), accepted);
  await waitForCompletion(commandId, accepted.task_id, Date.now() + 30000);
  assert.equal(readFileSync(join(stack.state, 'command.log'), 'utf8'), '"argument with spaces"\n');
  assert.equal(mock.requests(), count);
  const stats = { namespace: 'rovewire.pi.stats', version: 1, action: 'read', value: {} };
  await assert.rejects(call('extension.invoke', bound, { ...stats, action: 'unknown' }), { code: 'unsupported_semantics' });
  const counters = await call('extension.invoke', bound, stats);
  assert.equal(Number(counters.value.user_messages), 1); // The foreign marker belongs to the read-only session.
  const panelStats = { type: 'control', sessionId, submissionScope: initial.submissionScope,
    requestId: randomUUID(), operation: 'extension.invoke', input: stats };
  assert.ok(initial.features.includes('extension.invoke'));
  assert.deepEqual((await panel.action(panelStats) as Record_).value, counters.value);
  await assert.rejects(panel.action({ ...panelStats, operation: 'message.submit' }), { code: 'unsupported_capability' });
  await assert.rejects(panel.action({ ...panelStats, submissionScope: 'foreign' }), { code: 'invalid_request' });
  assert.doesNotMatch(JSON.stringify(counters), /sessionFile|jsonl/);
  const ask = randomUUID();
  const dialog = await call('command.invoke', bound, { command_id: 'ask-live', arguments: '' }, ask);
  for (const [kind, value] of [['confirm', false], ['select', '1'], ['input', 'name'], ['editor', 'edited']]) {
    const by = Date.now() + 8000;
    let item;
    do {
      await delay(60);
      item = (await call('state.read', bound, { keys: ['session.interactions'] })).pending[0];
    } while (!item && Date.now() < by);
    assert.equal(item?.kind, kind);
    const answer = { interaction_id: item.interaction_id, revision: item.revision, value };
    const key = randomUUID();
    if (kind === 'confirm') await assert.rejects(call('interaction.respond', bound, { ...answer, value: 'false' }),
      { code: 'invalid_request' });
    const delivered = await call('interaction.respond', bound, answer, key);
    assert.equal(delivered.receipt.state, 'accepted');
    assert.deepEqual(await call('interaction.respond', bound, answer, key), delivered);
    await assert.rejects(call('interaction.respond', bound, answer), { code: 'interaction_expired' });
  }
  await waitForCompletion(ask, dialog.task_id, Date.now() + 15000);
  assert.deepEqual(JSON.parse(readFileSync(join(stack.state, 'answers.log'), 'utf8')), [false, 'Green', 'name', 'edited']);
  assert.equal(mock.requests(), count);
  const holdId = randomUUID();
  const running = await call('message.submit', bound, { mode: 'start', client_message_id: 'held',
    content: [{ type: 'text', id: 'start', text: 'R2_HOLD' }] }, holdId);
  assert.ok(running.attempt_id);
  const heldUntil = Date.now() + 15000;
  while (mock.lastUser() !== 'R2_HOLD' && Date.now() < heldUntil) await delay(100);
  assert.equal(mock.lastUser(), 'R2_HOLD');
  const enqueue = (mode: string, attempt_id: string, request_id: string = randomUUID()) =>
    stack.transport.hostExchange({ op: 'message.submit', request_id, target: bound,
      if_match: { attempt_id }, body: { mode, client_message_id: mode, content: [{ type: 'text', id: 't', text: 'test-' + mode }] } });
  try {
    await assert.rejects(enqueue('steer', 'obsolete'), { code: 'stale_revision' });
    await assert.rejects(call('context.compact', bound, {}), { code: 'session_busy' });
    for (const mode of ['steer', 'follow_up']) {
      const key = randomUUID();
      const queued = await enqueue(mode, running.attempt_id, key);
      assert.equal((queued.result as Record_).state, 'queued');
      assert.deepEqual(await enqueue(mode, running.attempt_id, key), queued);
      assert.equal((await call('request.lookup', {}, { original_request_id: key })).outcome.mode, mode);
    }
  } finally { mock.release(); }
  const settleBy = Date.now() + 30000;
  while (Date.now() < settleBy && mock.lastUser() !== 'test-follow_up') await delay(150);
  assert.equal(mock.lastUser(), 'test-follow_up');
  const contentLog = readFileSync(join(sessions, log), 'utf8');
  for (const mode of ['steer', 'follow_up']) assert.equal(contentLog.split('test-' + mode).length, 2);
  assert.ok(contentLog.indexOf('test-steer') < contentLog.indexOf('test-follow_up'));
  const cancelDeadline = Date.now() + 15000;
  await waitForCompletion(holdId, running.task_id, cancelDeadline, bound);
  assert.equal((await call('state.read', bound, { keys: ['session.state','session.interactions'] })).projections[0].value, 'idle');
  const submitted = await call('message.submit', bound, { mode: 'start', client_message_id: 'cancel-test',
    content: [{ type: 'text', id: 'text', text: 'R2_ABORT' }] });
  while (mock.lastUser() !== 'R2_ABORT' && Date.now() < cancelDeadline) await delay(100);
  assert.equal(mock.lastUser(), 'R2_ABORT');
  const cancel = randomUUID();
  const target = { attempt_id: submitted.attempt_id };
  const cancelled = await call('attempt.cancel', bound, target, cancel);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.evidence.attempt_id, submitted.attempt_id);
  assert.deepEqual(await call('attempt.cancel', bound, target, cancel), cancelled);
  coverage('pi', 28, join(agent, '../package.json'));
});

// Use the actual DSH stream controller with synthetic session storage and admission.
test('R2 paired DSH requester to DSH controller through real Gateway', {
  skip: !process.env.ROVEWIRE_TEST_DSH_CONTROLLER, timeout: 120000,
}, async t => {
  const base = process.env.ROVEWIRE_TEST_DSH_CONTROLLER!;
  const { WebController } = await import(pathToFileURL(join(base, 'web/controller.js')).href);
  const { HistoryController } = await import(pathToFileURL(join(base, 'history/controller.js')).href);
  const { EventEmitter } = await import('node:events');
  const plugin = await import('../src/dsh-host.js');
  const { Context } = await import(pathToFileURL(join(base, '../../../cordis/lib/index.js')).href);
  const state = mkdtempSync(join(TEMP_ROOT, 'r2-dsh-'));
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
    env: { ROVEWIRE_R2_CONTROL_GRANTS: JSON.stringify([{ peer: identity,
      workspace: WS, host: 'dsh:local', operations: ['model.select','command.invoke','extension.invoke','session.archive','session.clone','agent.list','agent.start',
        'agent.send','agent.interrupt','job.list','job.cancel','plan.update','interaction.respond','attempt.retry','attempt.cancel'] }]),
      ROVEWIRE_TEST_DSH_ADDRESS: '127.0.0.1:' + port },
    identity, requestTimeoutMs: 30000, connectTimeoutMs: 30000,
  });
  t.after(async () => {
    try { await transport.close(); } finally { for (const f of dispose) f(); }
  });
  const coverage = traceOperations(transport);
  async function call(op: string, target: Record_, body: Record_, request_id: string = randomUUID()) {
    const result = await transport.hostExchange({ op, request_id, target, body });
    assert.doesNotMatch(JSON.stringify(result), /private-path/);
    return result.result as Record_;
  }
  const described = await call('host.describe', {}, {});
  const host = { host_ref: described.hosts[0].host_ref };
  const catalog = await call('catalog.list', host, {});
  assert.equal((await call('catalog.search', host, { query: 'absent-' + randomUUID() })).sessions.length, 0);
  const made = await call('session.create', { ...host, workspace_id: WS }, { profile: {} });
  assert.ok(made.binding.session_id);
  assert.equal(prompts.length, 0);
  const open = await call('session.bind', host, { mode: 'continue', native_handle: catalog.sessions[0].native_handle });
  const { session_id, binding_id } = open.binding;
  const bound = { session_id, binding_id };
  assert.notEqual(open.binding.profile.profile_id, described.hosts[0].profile_id);
  assert.deepEqual(open.binding.profile.features.find((f: Record_) => f.name === 'interaction.respond').directions, ['respond']);
  await assert.rejects(transport.hostExchange({ op: 'state.read', target: bound, request_id: randomUUID(),
    body: { keys: ['session.interactions'] }, if_match: { profile_epoch: '1' } }), { code: 'stale_revision' });
  const snapshot = await call('sync.snapshot', bound, {});
  assert.equal(snapshot.records[0].payload.content[0].text, 'Initial');
  for (const op of ['history.revert','workspace.restore']) {
    assert.ok(!open.binding.profile.features.some((f: Record_) => f.name === op));
    await assert.rejects(call(op, bound, { anchor: { kind: 'message', ref: 'm', revision: '1', boundary: 'before' } }),
      { code: 'unsupported_capability' });
  }
  assert.equal(forks.length, 0);
  assert.equal((await call('history.page', bound, { through: snapshot.snapshot_cursor })).records.length, 1);
  assert.equal((await call('sync.ack', bound, { view_id: snapshot.view_id, cursor: snapshot.snapshot_cursor })).acknowledged,
    snapshot.snapshot_cursor);
  const wait = await call('state.wait', bound, { timeout_ms: 100 });
  assert.equal(wait.reason, 'timeout');
  const bytes = Buffer.from('DSH');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { upload_id } = await call('resource.begin', bound, { kind: 'file', bytes: '3', media_type: 'text/plain', sha256 });
  assert.equal((await call('resource.write', bound, { upload_id, offset: '0', data: bytes.toString('base64'),
    chunk_sha256: sha256 })).next_offset, '3');
  const { resource_id } = await call('resource.finish', bound, { upload_id });
  assert.equal((await call('resource.read', bound, { resource_id, offset: '0', max_bytes: 3 })).data, bytes.toString('base64'));
  const queued = await call('state.read', bound, { keys: ['session.queue'] });
  assert.doesNotMatch(JSON.stringify(queued), /private-|queue_proof/);
  assert.equal(queued.queue.length, 1);
  const item_id = queued.queue[0].queue_id;
  const update = async (action: string, entity_revision: string, request_id: string = randomUUID()) => {
    const body = { action, item_id, ...(action === 'edit' ? { content: [{ id: 'b', type: 'text', text: 'edited' }] } : {}) };
    return (await transport.hostExchange({ op: 'queue.update', request_id, target: bound, body,
      if_match: { entity_revision } })).result as Record_;
  };
  await assert.rejects(call('queue.update', bound, { action: 'remove', item_id }), { code: 'invalid_request' });
  await assert.rejects(update('clear', queued.queue_revision), { code: 'unsupported_semantics' });
  assert.deepEqual(mutations, []);
  const editId = randomUUID();
  const edited = await update('edit', queued.queue[0].revision, editId);
  assert.equal(edited.queue[0].content[0].text, 'edited');
  assert.deepEqual(await update('edit', queued.queue_revision, editId), edited);
  await assert.rejects(update('remove', queued.queue_revision), { code: 'stale_revision' });
  assert.deepEqual(mutations, ['edit']);
  const steered = await update('steer', edited.queue_revision);
  assert.equal(steered.queue[0].placement, 'next_step');
  await assert.rejects(update('steer', steered.queue_revision), { code: 'session_busy' });
  const removed = await update('remove', steered.queue_revision);
  assert.deepEqual(removed.queue, []);
  assert.deepEqual(mutations, ['edit', 'remove', 'steer', 'remove']);
  assert.equal(nextStep[0]!.id, 'internal');
  assert.equal(nextStep.length, 1);
  const message = snapshot.records[0].payload;
  const anchor = { kind: 'message', ref: message.message_id, revision: message.revision, boundary: 'through' };
  await assert.rejects(call('session.fork', bound, { anchor: { ...anchor, revision: '2' } }), { code: 'stale_revision' });
  assert.equal(forks.length, 0);
  const forkId = randomUUID();
  const forked = await call('session.fork', bound, { anchor }, forkId);
  assert.notEqual(forked.session.session_id, session_id);
  assert.equal(forked.session.branch.source_session_id, session_id);
  assert.deepEqual(await call('session.fork', bound, { anchor }, forkId), forked);
  assert.deepEqual(forks, [{ sessionId: 'demo', atSeq: 0, allowMigration: false }]);
  const renamed = await call('session.rename', bound, { title: 'Revised' });
  assert.equal(renamed.session.title, 'Revised');
  const choices = await call('model.list', bound, {});
  assert.equal(choices.models[0].efforts[0].id, 'high');
  await assert.rejects(call('model.select', bound, { model: choices.models[0], scope: 'session' }),
    { code: 'unsupported_semantics' });
  const initial = await call('live.baseline', bound, {});
  let revision = 0;
  function emit(frame: Record_) {
    bus.emit('agent/assistant-stream', { agent, frame: { ...frame, attemptId: 'a', revision: ++revision } });
  }
  emit({ type: 'start', turn: 1, step: 1 });
  emit({ type: 'chunk', index: 0, time: 110, chunk: { type: 'block-start', index: 0, blockType: 'text' } });
  emit({ type: 'chunk', index: 1, time: 111, chunk: { type: 'text-delta', index: 0, text: 'A' } });
  const first = await call('live.pull', bound, { epoch: initial.epoch, after: initial.revision });
  assert.equal(first.frames.at(-1).payload.text, 'A');
  const reconnect = await call('live.baseline', bound, {});
  assert.notEqual(initial.epoch, reconnect.epoch);
  assert.equal(reconnect.active[0].blocks[0].text, 'A');
  await assert.rejects(call('live.pull', bound, { epoch: initial.epoch, after: first.next }), { code: 'stale_cursor' });
  emit({ type: 'end', index: 2, outcome: { kind: 'abandoned' } });
  const ended = await call('live.pull', bound, { epoch: reconnect.epoch, after: reconnect.revision });
  assert.equal(ended.frames[0].payload.state, 'abandoned');
  assert.equal((await call('sync.pull', bound, { view_id: snapshot.view_id, after: snapshot.snapshot_cursor })).events.length, 0);
  const request = randomUUID();
  for (let i = 0; i < 2; i++) {
    const answer = await call('message.submit', bound, {
      mode: 'queue', client_message_id: 'echo', content: [{ id: 'p', type: 'text', text: 'test' }],
    }, request);
    assert.equal(answer.state, 'queued');
  }
  assert.equal((await call('request.lookup', bound, { original_request_id: request })).found, true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.content[0].text, 'test');
  const steer = randomUUID();
  for (let i = 0; i < 2; i++) {
    const answer = await call('message.submit', bound, {
      mode: 'steer', client_message_id: 'guide', content: [{ id: 's', type: 'text', text: 'guide' }],
    }, steer);
    assert.equal(answer.mode, 'steer');
  }
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1]!.mode, 'steer');
  for (const value of [true, false]) {
    const result = await call('session.archive', bound, { archived: value });
    assert.equal(result.session.archived, value);
    assert.equal(archived.has('demo'), value);
  }
  const jobs = await call('job.list', bound, {});
  assert.equal(jobs.jobs.length, 1);
  assert.doesNotMatch(JSON.stringify(jobs), /private-|other-job/);
  await assert.rejects(call('job.cancel', bound, { job_id: 'other-job' }), { code: 'not_found' });
  const cancelId = randomUUID();
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('job.cancel', bound, { job_id: jobs.jobs[0].job_id }, cancelId)).outcome, 'requested');
  }
  assert.equal(effects.filter(s => s === 'kill').length, 1);
  const content = [{ id: 'text', type: 'text', text: 'child task' }];
  const started = await call('agent.start', bound, { profile: { label: 'verify' }, content });
  const agents = await call('agent.list', bound, {});
  const agent_id = started.agent.agent_id;
  assert.equal(agents.agents.length, 1);
  assert.equal(agents.agents[0].agent_id, agent_id);
  assert.doesNotMatch(JSON.stringify(agents), /private-|hidden/);
  await assert.rejects(call('agent.interrupt', bound, { agent_id: 'hidden' }), { code: 'not_found' });
  await call('agent.send', bound, { agent_id, content });
  await call('agent.interrupt', bound, { agent_id });
  assert.deepEqual(effects.slice(-2), ['sent','interrupt']);
  const controls = async () => (await call('state.read', bound, { keys: ['session.controls'] })).controls;
  const firstControl = await controls();
  const plan = { plan_id: firstControl.plan.plan_id, items: [{ text: 'verify', state: 'in_progress' }] };
  const change = { revision: firstControl.plan.revision, plan };
  const updated = await call('plan.update', bound, change);
  assert.deepEqual((await controls()).plan, updated.plan);
  await assert.rejects(call('plan.update', bound, change), { code: 'stale_revision' });
  await assert.rejects(call('session.clone', bound, { anchor: firstControl.head }), { code: 'stale_revision' });
  const cloned = await call('session.clone', bound, { anchor: (await controls()).head });
  assert.notEqual(cloned.session.session_id, session_id);
  assert.equal(forks[1]!.atSeq, events.length - 1);
  const pendingItems = async () => (await call('state.read', bound, { keys: ['session.interactions'] })).pending;
  assert.deepEqual(await pendingItems(), []);
  const ask = (name: string, input: Record_) => cordis.waterfall(name, input, () => Promise.resolve('local'));
  const approval = ask('approval/request', { agent, toolName: 'inspect', reason: 'test' });
  const live = (await pendingItems())[0];
  const answer = { interaction_id: live.interaction_id, revision: live.revision, decision: 'reject' };
  await assert.rejects(call('interaction.respond', bound, { ...answer, decision: 'always' }), { code: 'invalid_request' });
  await call('interaction.respond', bound, answer);
  assert.equal(await approval, 'rejected');
  await assert.rejects(call('interaction.respond', bound, answer), { code: 'interaction_expired' });
  const question = ask('user-questions/request', { agent, questions: [{ id: 'q', question: 'Pick',
    options: [{ label: 'first' }, { label: 'second' }] }] });
  const dialog = (await pendingItems())[0];
  await call('interaction.respond', bound, { interaction_id: dialog.interaction_id, revision: dialog.revision,
    answers: [{ id: 'q', selected_ids: ['1'] }] });
  assert.deepEqual(await question, { answers: [{ id: 'q', selected: ['second'] }] });
  agent.status = 'idle';
  append('assistant/attempt', {});
  append('turn/end', { reason: { kind: 'error', error: { code: 'SERVER' } } });
  const retry = { attempt_id: (await controls()).retry_attempt_id };
  await assert.rejects(call('attempt.retry', bound, { attempt_id: 'old' }), { code: 'stale_revision' });
  const attempt = randomUUID();
  for (let i = 0; i < 2; i++) assert.equal((await call('attempt.retry', bound, retry, attempt)).receipt.state, 'queued');
  assert.equal(retried.length, 1);
  assert.equal(retried[0]!.source.kind, 'retry');
  assert.deepEqual(retried[0]!.content, []);
  agent.status = 'running';
  let cancelled = 0;
  Object.assign(agent, { cancel: (reason: unknown, opts: unknown) => {
    assert.deepEqual(opts, { keepInbox: true });
    assert.deepEqual(reason, { kind: 'user' });
    cancelled++;
    append('turn/end', { turn: 7, reason: { kind: 'aborted', reason } });
  } });
  append('turn/start', { turn: 7 });
  const target = { attempt_id: (await controls()).active_attempt_id };
  await assert.rejects(call('attempt.cancel', bound, { attempt_id: 'old' }), { code: 'stale_revision' });
  assert.equal((await call('attempt.cancel', bound, target)).state, 'cancelled');
  await assert.rejects(call('attempt.cancel', bound, target), { code: 'stale_revision' });
  assert.equal(cancelled, 1);
  const read = await call('session.bind', host, { mode: 'read', native_handle: catalog.sessions[0].native_handle });
  const readerTarget = { session_id: read.binding.session_id, binding_id: read.binding.binding_id };
  assert.ok(!read.binding.profile.features.some((f: Record_) => f.name === 'interaction.respond'));
  await assert.rejects(call('state.read', readerTarget, { keys: ['session.interactions'] }), { code: 'grant_denied' });
  await assert.rejects(call('session.archive', readerTarget, { archived: true }), { code: 'grant_denied' });
  assert.equal(archived.size, 0);
  agent.status = 'idle';
  const selection = { model: { provider: 'provider', model_id: 'm' }, scope: 'session_and_host_default' };
  assert.equal((await call('model.select', bound, selection)).receipt.scope_effect, selection.scope);
  const permission = { namespace: 'rovewire.permissions', version: 1, action: 'catalog', value: {} };
  const options = (await call('extension.invoke', bound, permission)).value.items;
  assert.equal(options.find((i: Record_) => i.id === mode).selectable, false);
  const select = { ...permission, action: 'select', value: { id: contributed } };
  await assert.rejects(call('extension.invoke', readerTarget, select), { code: 'grant_denied' });
  assert.equal((await call('extension.invoke', bound, select)).value.current, contributed);
  const list = await call('input.candidates', bound, { kind: 'command', query: 'plugin-' });
  assert.equal(list.candidates[0].id, contributed);
  const invoke = { command_id: contributed, arguments: 'arg' };
  await assert.rejects(call('command.invoke', bound, { ...invoke, command_id: 'missing' }), { code: 'unsupported_semantics' });
  const commandRequest = randomUUID();
  for (let i = 0; i < 2; i++) assert.equal((await call('command.invoke', bound, invoke, commandRequest)).state, 'completed');
  assert.deepEqual(calls, ['/' + contributed + ' arg']);
  agent.status = 'running';
  coverage('dsh', 39, join(base, '../../package.json'));
  append('turn/start', { turn: 8 });
  await assert.rejects(call('attempt.cancel', bound, { attempt_id: (await controls()).active_attempt_id }),
    { code: 'outcome_unknown' });
});
