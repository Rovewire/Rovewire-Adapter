import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GATEWAY_PROTOCOL, type SessionLogEntry } from '../src/gateway-wire.js';
import {
  GatewayTransport,
  createGatewayTransport,
  dshSubmissionScope,
  isGatewayError,
  type GatewayTransportOptions,
} from '../src/gateway-transport.js';
import {
  FAKE_DETAIL_REF,
  FAKE_IDENTITY,
  FAKE_SESSION_ID,
  FAKE_TASK_ID,
  FakeCore,
  createAttachedGateway,
} from './fixtures/fake-gateway.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-gateway.js', import.meta.url));

function attachTransport(core: FakeCore, extra: Partial<GatewayTransportOptions> = {}): GatewayTransport {
  return createGatewayTransport({
    attach: createAttachedGateway(core),
    identity: FAKE_IDENTITY,
    requestTimeoutMs: 3_000,
    connectTimeoutMs: 3_000,
    ...extra,
  });
}

function ownedTransport(extra: Partial<GatewayTransportOptions> = {}): GatewayTransport {
  return createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [FIXTURE],
    identity: FAKE_IDENTITY,
    requestTimeoutMs: 5_000,
    connectTimeoutMs: 15_000,
    shutdownTimeoutMs: 2_000,
    ...extra,
  });
}

function seededEntry(cursor: number): SessionLogEntry {
  return {
    schema: 'roverire.session-event.v1',
    session_id: FAKE_SESSION_ID,
    session_cursor: cursor,
    event_kind: 'user_input',
    occurred_at: 1_700_000_000 + cursor,
    payload: { text: 'event ' + String(cursor) },
  };
}

async function waitUntilDead(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('process ' + String(pid) + ' was not reaped');
}

test('negotiates the Hello and reports the accepted capabilities', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  try {
    const session = await transport.connect();
    assert.deepEqual(session.capabilities, ['host_session_v1_r3']);
    assert.equal(session.identity, FAKE_IDENTITY);
    assert.equal(session.revision, '1');
    assert.equal(core.calls[0]?.method, 'hello');
    assert.equal(transport.running, true);
    assert.equal(transport.owned, false);
  } finally {
    await transport.close();
  }
});

test('uses owned Gateway readiness identities to scope DSH submissions', async () => {
  const peer = 'cd'.repeat(32);
  const transport = createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [FIXTURE],
    env: { FAKE_GATEWAY_REQUESTER: FAKE_IDENTITY, FAKE_GATEWAY_ENDPOINT: peer },
  });
  try {
    assert.equal(dshSubmissionScope(await transport.connect()), FAKE_IDENTITY + '/' + peer);
  } finally {
    await transport.close();
  }
});

test('connect fails with unsupported_capability when a required name is rejected', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core, { capabilities: ['host_session_v1_r3', 'fixture.extra'] });
  try {
    await assert.rejects(transport.connect(), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'unsupported_capability');
      return true;
    });
    assert.equal(transport.state, 'disconnected');
  } finally {
    await transport.close();
  }
});

test('an owned Gateway announces readiness and is reaped on dispose', async () => {
  const transport = ownedTransport();
  const session = await transport.connect();
  const pid = transport.pid;
  assert.equal(transport.owned, true);
  assert.match(session.address ?? '', /^fake:\/\/gateway\//);
  assert.ok(pid !== undefined && pid > 0);
  await transport.close();
  assert.equal(transport.running, false);
  assert.equal(transport.state, 'closed');
  await waitUntilDead(pid);
});

test('an attached dispose detaches and leaves the external Gateway running', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  await transport.connect();
  await transport.close();
  assert.equal(core.detached, 1);
  assert.equal(transport.owned, false);
  assert.equal(transport.state, 'closed');
  const reply = await core.handle('{"method":"lookup","request_id":"nobody"}');
  assert.match(String(reply), /not_found/);
});

test('a failed connect against a pipe-holding descendant returns boundedly instead of waiting for close', async () => {
  // The fixture never announces readiness and leaves a grandchild holding the
  // inherited stdio pipes, so the child's `close` event never fires.
  const stuck = fileURLToPath(new URL('./fixtures/stuck-gateway.js', import.meta.url));
  const transport = createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [stuck],
    connectTimeoutMs: 250,
    shutdownTimeoutMs: 300,
  });
  const started = Date.now();
  try {
    await assert.rejects(transport.connect(), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'timeout');
      return true;
    });
    const elapsed = Date.now() - started;
    // connect timeout (250 ms) + failed-connect shutdown grace (500 ms) + margin.
    assert.ok(elapsed < 2_000, 'a failed connect must return boundedly, took ' + String(elapsed) + 'ms');
    assert.equal(transport.state, 'disconnected');
    assert.equal(transport.running, false);
  } finally {
    await transport.close();
  }
});

const describe = {
  op: 'host.describe', request_id: 'aa112233-4455-4677-8899-aabbccddeeff', body: {}, target: {},
};

test('R3 rejects a mismatched response and never retries a lost call on another method', async t => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  t.after(() => transport.close());
  const handle = core.handle.bind(core);
  let calls = 0;
  core.handle = async text => {
    const frame = JSON.parse(text);
    if (!frame.method) return handle(text);
    assert.equal(frame.method, 'host_exchange');
    assert.equal(frame.revision, 3);
    calls++;
    const data = { ...describe, revision: calls === 1 ? 1 : 3, result: {} };
    return JSON.stringify({status:'ok',body:{method: frame.method, data}});
  };
  await assert.rejects(transport.hostExchange(describe), {code:'protocol_error'});
  assert.equal((await transport.hostExchange(describe)).revision, 3);
  core.handle = handle;
  core.dropNext('host_exchange');
  await assert.rejects(transport.hostExchange(describe), {code:'disconnected'});
  assert.deepEqual(core.calls.filter(x => x.method !== 'hello').map(x => x.method), ['host_exchange']);
});

test('a silent R3 peer is bounded and cannot accumulate pending calls', async t => {
  const core = new FakeCore();
  const transport = attachTransport(core, { maxPendingCalls: 1 });
  t.after(() => transport.close());
  await transport.connect();
  core.silent('host_exchange');
  const pending = transport.hostExchange(describe, { timeoutMs: 150 });
  await assert.rejects(transport.hostExchange(describe), {code:'backpressure'});
  await assert.rejects(pending, {code:'timeout'});
});
