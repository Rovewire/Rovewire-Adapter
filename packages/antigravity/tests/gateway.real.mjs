import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { GatewayTransport } from '@rovewire-labs/common/gateway-transport';
import { antigravityHistory, readAntigravityThread } from '../dist/native-history.js';
import { Host } from '../dist/host.js';
import { qualify } from '../dist/installation.js';
import { serve } from '../dist/server.js';
import { runTurn } from '../index.mjs';
import { requireSignedOut } from './preflight.mjs';

async function provider(t) {
  const requests = [];
  const service = createServer(async (req, res) => {
    if (req.method !== 'POST' || !/^\/v1beta\/models\/[^/?]+:streamGenerateContent$/.test(req.url.split('?')[0])) {
      return res.writeHead(404).end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body).contents);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (text, extra = {}) => {
      const candidate = { index: 0, content: { role: 'model', parts: [{ text }] }, ...extra };
      res.write('data: ' + JSON.stringify({ candidates: [candidate] }) + '\n\n');
    };
    send('reply-');
    send(String(requests.length), { finishReason: 'STOP' });
    res.end();
  }).listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => { service.closeAllConnections(); service.close(); });
  return { requests, endpoint: 'http://127.0.0.1:' + service.address().port };
}

test('real agy continues one thread across an adapter restart through the R3 Gateway', {
  timeout: 90000,
}, async t => {
  // An older CLI can ignore custom endpoints. Fail closed before starting it.
  assert.ok(Object.values(networkInterfaces()).flat().every(entry => entry.internal),
    'Use a network namespace with only loopback enabled.');
  const exe = process.env.ROVEWIRE_AGY_EXE;
  const target = process.env.ROVEWIRE_PI_HOST_GATEWAY_TARGET;
  assert.ok(exe && isAbsolute(exe) && target && isAbsolute(target));
  const base = mkdtempSync(join(tmpdir(), 'agy-pair-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const [home, state, root] = ['profile', 'journal', 'workspace'].map(name => join(base, name));
  for (const path of [home, state, root]) mkdirSync(path, { mode: 0o700 });
  const bridge = join(target, 'rovewire-gateway-bridge');
  const fixture = join(target, 'rovewire-gateway-fixture');
  const peer = execFileSync(bridge, ['prepare', base, 'ws'], { encoding: 'utf8' }).trim();
  const token = randomBytes(32).toString('hex');
  const token_file = join(base, 'dsh-token');
  writeFileSync(token_file, token, { mode: 0o600 });
  const host = 'antigravity:local';
  const spec = { host, port: 17868, exe, home, state, token_file,
    workspaces: { ws: { root, read: [peer], write: [peer], create: [peer] } } };
  // The desktop host inherits the OS environment. Pin the test CLI and its ACP
  // reader to exactly the same empty profile used for the signed-out check.
  const isolated={HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,
    XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),TMPDIR:home,PATH:''};
  const probe = qualify(spec, 'antigravity');
  requireSignedOut({ executable: exe, cwd: root, env: isolated });
  t.diagnostic('agy ' + probe.version);
  const settings = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
  const { requests, endpoint } = await provider(t);
  const ids = [], chunks = [];
  async function launch(port) {
    const install = qualify({ ...spec, port: port || spec.port }, 'antigravity');
    // Inject only into this isolated test instance. Leave launcher policy unchanged.
    install.env={...isolated};
    install.env.GEMINI_API_KEY = 'loopback-only';
    install.env.GOOGLE_GEMINI_BASE_URL = endpoint;
    const connector = new Host(install, options => runTurn({
      ...options,
      onConversation(id) { ids.push(id); options.onConversation(id); },
      onText(delta) { chunks.push(delta); options.onText(delta); },
    }));
    const server = serve(connector, token, port);
    await once(server, 'listening');
    return server;
  }
  let server = await launch(0);
  const port = server.address().port;
  const transport = new GatewayTransport({
    gatewayCommand: bridge, gatewayArgs: [fixture, join(base, 'gateway.json'), join(base, 'requester.json')],
    env: { ROVEWIRE_TEST_HOST_REF: host, ROVEWIRE_TEST_DSH_ADDRESS: '127.0.0.1:' + port },
    identity: peer, requestTimeoutMs: 15000, connectTimeoutMs: 15000,
  });
  async function call(op, target = {}, body = {}, if_match, request_id = randomUUID()) {
    const reply = await transport.hostExchange({ op, target, body, request_id, ...(if_match && { if_match }) });
    assert.equal(reply.request_id, request_id);
    assert.equal(reply.op, op);
    assert.equal(reply.revision, 3);
    return reply.result;
  }
  try {
    const { hosts, failures } = await call('host.describe');
    assert.deepEqual(failures, []);
    assert.equal(hosts[0].host_ref, host);
    const epoch = { profile_epoch: hosts[0].profile_epoch };
    const opened = await call('session.create', { host_ref: host, workspace_id: 'ws' }, { profile: {} }, epoch);
    const binding = { session_id: opened.session_id, binding_id: opened.binding_id };
    await call('catalog.list', { host_ref: host });
    await call('history.page', binding);
    assert.equal(requests.length, 0);
    for (const round of [1, 2]) {
      const before = await call('state.read', binding);
      assert.equal(before.occupancy, 'detached_idle');
      const text = 'fixture-question-' + round;
      const body = { mode: 'start', client_message_id: randomUUID(), content: [{ id: 'p', type: 'text', text }] };
      const match = { ...epoch, head: before.head };
      const id = randomUUID();
      const first = await call('message.submit', binding, body, match, id);
      assert.equal(first.receipt.state, 'accepted');
      const replay = await call('message.submit', binding, body, match, id);
      assert.equal(replay.receipt.turn_id, first.receipt.turn_id);
      let current = await call('state.read', binding);
      const deadline = Date.now() + 25000;
      while (current.occupancy === 'managed_active') {
        assert.ok(Date.now() < deadline, 'turn did not settle');
        const live = await call('live.baseline', binding);
        if (live.active) await call('live.pull', binding, { epoch: live.epoch, after: live.after, wait_ms: 500 });
        current = await call('state.read', binding);
      }
      assert.equal(current.occupancy, 'detached_idle');
      const page = await call('history.page', binding);
      assert.equal(requests.length, round);
      for (const role of ['user', 'assistant']) {
        assert.equal(page.records.filter(row => row.payload.role === role).length, round);
      }
      assert.equal(JSON.stringify(page.records).split('reply-' + round).length, 2);
      assert.ok((await call('request.lookup', {}, { original_request_id: id })).found);
      if (round === 1) {
        await server.shutdown();
        server = await launch(port);
      }
    }
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
    assert.deepEqual(chunks.join('').trim().split(/\s+/), ['reply-1', 'reply-2']);
    const source=qualify(spec,'antigravity');
    source.env={...isolated};
    source.env.GEMINI_API_KEY='loopback-only';
    source.env.GOOGLE_GEMINI_BASE_URL=endpoint;
    const threads=await antigravityHistory(source,new Set([root]));
    const [,minor,patch] = probe.version.split('.').map(Number);
    // Starting in 1.6.4, ACP hides headless runs until interactive resume.
    // Direct replay still has to return the exact two native exchanges.
    if(minor>6 || (minor===6 && patch>=4)) assert.deepEqual(threads,[]);
    else assert.deepEqual(threads.map(thread=>thread.id),[ids[0]]);
    const target={id:ids[0],cwd:root};
    await assert.rejects(readAntigravityThread(source,target,[home]),/history_unavailable/);
    const transcript=await readAntigravityThread(source,target,[root]);
    assert.deepEqual(transcript.map(m=>m.text),['fixture-question-1','reply-1','fixture-question-2','reply-2']);
    assert.equal(requests.length,2);
    const context = JSON.stringify(requests[1]);
    assert.match(context, /fixture-question-1.*reply-1.*fixture-question-2/);
  } finally {
    await transport.close();
    await server.shutdown();
  }
});
