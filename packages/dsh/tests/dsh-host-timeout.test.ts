import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { validReply } from '@rovewire-labs/common/manifest';
import { alias, type Row } from '@rovewire-labs/common/session-exchange';
import { apply, capabilities } from '../src/dsh-host.js';
import { DshFrames } from '../src/dsh-image-frame.js';
import { DshWindow } from '../src/dsh-live.js';

const token = 'a'.repeat(64);
const peer = 'b'.repeat(64);
const profile_epoch = capabilities().profile_epoch;
const options = { timeout: 10_000 };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function frame(command: object, secret = token) {
  const bytes = Buffer.from(JSON.stringify({ token: secret, peer, revision: 3, command }));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(bytes.length);
  return Buffer.concat([prefix, bytes]);
}

function r3(op: string, body: object = {}, extra: object = {}) {
  const binding = op === 'session.create' || op === 'catalog.list' ? {} : {
    target: { session_id: 'test', binding_id: 'bound' },
    route: { workspace_id: 'ws', session: 'test', mode: 'continue' },
  };
  return { op: 'host_exchange', exchange: {
    method: 'host_exchange', revision: 3, request_id: randomUUID(), op, body, ...binding, ...extra,
  } };
}

async function fixture(t: TestContext, sessionController: object, scoped = false) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'rovewire-dsh-timeout-')));
  const tokenFile = join(path, 'token');
  let port = 0;
  let disable: (() => void) | undefined;
  t.after(async () => {
    disable?.();
    await rm(path, { recursive: true, force: true });
  });
  await writeFile(tokenFile, token, { mode: 0o600 });
  const workspace = { id: 'ws', path, sessionIds: ['test'] };
  const events: Row[] = [];
  const dispose = t.mock.fn();
  const track = t.mock.fn((_id: string) => {});
  const ctx = {
    fiber: { effect() {} },
    logger: () => ({ warn() {} }),
    workspaceRegistry: { list: () => [workspace], get: () => workspace },
    sessionQuery: { observeSession: async () => ({ header: {}, events, [Symbol.dispose]: dispose }) },
    sessionController,
  };
  await apply(ctx as unknown as Context, {
    tokenFile, port, track, ready(p) { port = p; }, registerDisable(stop) { disable = stop; },
    ...(scoped && { grants: [{ workspace_id: 'ws', path, read: [peer], write: [peer], create: [peer] }] }),
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());

  // Observe accept and dispatch completion without replacing the frame reader,
  // authentication, journal or TCP half-close protocol.
  type Accepted = { server: Socket; handled: Promise<object> };
  let accepted = deferred<Accepted>();
  const receive = DshFrames.prototype.receive;
  t.mock.method(DshFrames.prototype, 'receive', function (this: DshFrames, ...args: Parameters<typeof receive>) {
    const handled = receive.apply(this, args);
    accepted.resolve({ server: args[0] as Socket, handled });
    return handled;
  });
  async function open() {
    const client = connect(port, '127.0.0.1');
    t.after(() => { client.destroy(); });
    const chunks: Buffer[] = [];
    client.on('data', chunk => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    const closed = once(client, 'close');
    const { server, handled } = await accepted.promise;
    accepted = deferred<Accepted>();
    const finished = once(server, 'close');
    async function read() {
      await Promise.all([closed, finished]);
      const bytes = Buffer.concat(chunks);
      if (!bytes.length) return;
      assert.equal(bytes.readUInt32BE(), bytes.length - 4);
      return JSON.parse(bytes.subarray(4).toString()) as { status: string; body: Row };
    }
    async function result() {
      const response = await read();
      assert.ok(response);
      assert.equal(response.status, 'ok');
      assert.ok(validReply(response.body));
      assert.ok(response.body.result);
      return response.body.result as Row;
    }
    return { client, server, handled, read, result };
  }
  return { open, ctx, workspace, events, dispose, track };
}

test('an incomplete frame cannot extend 15 s admission by sending more bytes', options, async t => {
  const state = t.mock.fn();
  const { open } = await fixture(t, { state });
  const rpc = await open();
  const bytes = frame(r3('state.read'));
  for (const chunk of [bytes.subarray(0, 2), bytes.subarray(2)]) {
    t.mock.timers.tick(7_000);
    const received = once(rpc.server, 'readable');
    rpc.client.write(chunk);
    await received;
  }
  // Even the complete JSON is provisional until the peer sends EOF.
  t.mock.timers.tick(999);
  assert.equal(rpc.server.destroyed, false);
  t.mock.timers.tick(1);
  assert.ok(rpc.server.destroyed);
  assert.equal(await rpc.read(), undefined);
  assert.equal(state.mock.callCount(), 0);
});

test('bad authentication and malformed R3 calls never reach native dispatch', options, async t => {
  const state = t.mock.fn();
  const { open } = await fixture(t, { state });
  for (const [bytes, code] of [
    [frame(r3('state.read'), 'c'.repeat(64)), 'authentication'],
    [frame(r3('state.read', { unexpected: true })), 'invalid_request'],
  ] as const) {
    const rpc = await open();
    rpc.client.end(bytes);
    const response = await rpc.read();
    assert.ok(response);
    assert.equal(response.status, 'error');
    assert.equal(response.body.code, code);
  }
  assert.equal(state.mock.callCount(), 0);
});

for (const [name, command, budget] of [
  ['legacy catalog', { op: 'catalog' }, 15_000],
  ['catalog.list', r3('catalog.list', {}, { target: { host_ref: 'dsh:local' } }), 25_000],
  ['state.wait', r3('state.wait', { after: '0', timeout_ms: 25_000 }), 28_000],
  ['state.read', r3('state.read'), 100_000],
] as const) {
  test(name + ' includes frame receipt in its deadline and aborts before close', options, async t => {
    const started = deferred<AbortSignal>();
    async function pending(_: object, signal: AbortSignal) {
      started.resolve(signal);
      await once(signal, 'abort');
      signal.throwIfAborted();
    }
    const { open } = await fixture(t, { list: pending, state: pending, wait: pending });
    const rpc = await open();
    t.mock.timers.tick(4_000);
    rpc.client.end(frame(command));
    const signal = await started.promise;
    t.mock.timers.tick(budget - 4_001);
    assert.equal(signal.aborted, false);
    assert.equal(rpc.server.destroyed, false);
    t.mock.timers.tick(1);
    assert.ok(signal.aborted);
    assert.ok(rpc.server.destroyed);
    await assert.rejects(rpc.handled, { name: 'AbortError' });
    assert.equal(await rpc.read(), undefined);
  });
}

test('a live pull can wait 25 s and a slow frame still counts against its 28 s deadline', options, async t => {
  const { open } = await fixture(t, {
    state: async () => ({ running: true }),
    async *follow(_: object, signal: AbortSignal) {
      yield { assistantStream: { revision: 0, activeAttempt: { attemptId: 'a', turn: 1, nextIndex: 0, stream: [] } } };
      await once(signal, 'abort');
    },
  });
  const baseline = await open();
  baseline.client.end(frame(r3('live.baseline')));
  const { epoch, after } = await baseline.result();
  const wait = DshWindow.prototype.wait;
  let started = deferred<AbortSignal>();
  t.mock.method(DshWindow.prototype, 'wait', function (this: DshWindow, ...args: Parameters<typeof wait>) {
    const pending = wait.apply(this, args);
    started.resolve(args[1]!);
    return pending;
  });
  for (const admission of [0, 4_000]) {
    const rpc = await open();
    if (admission) t.mock.timers.tick(admission);
    rpc.client.end(frame(r3('live.pull', { epoch, after, wait_ms: 25_000 })));
    const signal = await started.promise;
    started = deferred<AbortSignal>();
    t.mock.timers.tick(Math.min(25_000, 28_000 - admission) - 1);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    if (admission) {
      assert.ok(signal.aborted);
      assert.equal(await rpc.read(), undefined);
    } else {
      assert.deepEqual(await rpc.result(), { epoch, frames: [], next: after, has_more: false });
      const destroy = t.mock.method(rpc.server, 'destroy');
      t.mock.timers.tick(100_000);
      assert.equal(destroy.mock.callCount(), 0, 'closed sockets must not keep deadline timers');
    }
  }
});

test('a cold create rechecks elapsed time after workspace registration, even before timers run', options, async t => {
  const create = t.mock.fn(async (input: { sessionId: string }) => input);
  const { ctx, open, workspace } = await fixture(t, { create }, true);
  for (const elapsed of [99_999, 100_000]) {
    const started = deferred();
    const release = deferred();
    Object.assign(ctx.workspaceRegistry, {
      list: () => [],
      async create() { started.resolve(); await release.promise; return workspace; },
    });
    const rpc = await open();
    rpc.client.end(frame(r3('session.create', { profile: {} }, {
      target: { host_ref: 'dsh:local', workspace_id: 'ws' }, if_match: { profile_epoch },
    })));
    await started.promise;
    // Simulate a busy event loop resuming the registration before the timer callback.
    t.mock.timers.setTime(Date.now() + elapsed);
    release.resolve();
    if (elapsed < 100_000) {
      assert.ok((await rpc.result()).session_id);
    } else {
      await assert.rejects(rpc.handled, { name: 'AbortError' });
      assert.equal(await rpc.read(), undefined);
    }
    assert.equal(create.mock.callCount(), 1);
  }
});

test('an expired queue pre-check does not reserve the message ID or submit a prompt', options, async t => {
  const started = deferred<AbortSignal>();
  const release = deferred();
  const prompt = t.mock.fn(async () => ({ accepted: true }));
  const { open } = await fixture(t, {
    prompt,
    async state(_: object, signal: AbortSignal) {
      started.resolve(signal);
      await release.promise;
      return { running: true, queue: [] };
    },
  });
  const request = frame(r3('message.submit', {
    mode: 'queue', client_message_id: 'draft', content: [{ id: 't', type: 'text', text: 'hello' }],
  }, { if_match: { profile_epoch, head: '0', queue_revision: alias('bound', []) } }));
  const late = await open();
  late.client.end(request);
  const signal = await started.promise;
  t.mock.timers.tick(100_000);
  assert.ok(signal.aborted);
  release.resolve();
  await assert.rejects(late.handled, { name: 'AbortError' });
  assert.equal(await late.read(), undefined);
  assert.equal(prompt.mock.callCount(), 0);
  const fresh = await open();
  fresh.client.end(request);
  assert.equal((await fresh.result()).placement, 'next_turn');
  assert.equal(prompt.mock.callCount(), 1);
});

test('expiry during the initial follow snapshot aborts startup and prevents a late prompt', options, async t => {
  const started = deferred<AbortSignal>();
  const release = deferred();
  const prompt = t.mock.fn(async () => ({ accepted: true }));
  const { open, dispose } = await fixture(t, {
    prompt,
    async *follow(_: object, signal: AbortSignal) {
      started.resolve(signal);
      await release.promise;
      yield { assistantStream: { revision: 0 } };
    },
  });
  const rpc = await open();
  rpc.client.end(frame(r3('message.submit', {
    mode: 'start', client_message_id: 'draft', content: [{ id: 't', type: 'text', text: 'hello' }],
  }, { if_match: { profile_epoch, head: '0' } })));
  const signal = await started.promise;
  t.mock.timers.tick(99_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.ok(signal.aborted);
  release.resolve();
  // The journal retains its reservation when admission has already begun.
  await assert.rejects(rpc.handled, { code: 'gateway_unavailable' });
  assert.equal(await rpc.read(), undefined);
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(prompt.mock.callCount(), 0);
});

test('expired retries leave follow slots free and preserve an existing stream', options, async t => {
  let pending: ReturnType<typeof deferred<AbortSignal>> | undefined;
  const streams: AbortSignal[] = [];
  const order: string[] = [];
  const controller = {
    async prompt() {
      order.push('prompt');
      return { accepted: true };
    },
    async *follow(_: object, signal: AbortSignal) {
      streams.push(signal);
      yield { assistantStream: { revision: 0 } };
      order.push('ready');
      await once(signal, 'abort');
    },
    async projections(_: object, signal: AbortSignal) {
      if (pending) {
        pending.resolve(signal);
        await once(signal, 'abort');
      }
      return { kind: 'sequenced', asOfSeq: 1, values: { conversationContinuation: 1 } };
    },
  };
  const { open, ctx, workspace, events, dispose, track } = await fixture(t, controller);
  events.push({ seq: 0, type: 'assistant/attempt', data: {} }, { seq: 1, type: 'turn/end', data: {} });
  Object.assign(ctx, { agents: { get: (id: string) => ({ status: 'idle', session: { id, seq: 2 } }) } });
  const attempt_id = alias('bound', 'failed', 0, 1);
  const retry = (session: string) => frame(r3('attempt.retry', { attempt_id }, {
    target: { session_id: session, binding_id: 'bound' }, route: { workspace_id: 'ws', session, mode: 'continue' },
    if_match: { profile_epoch, head: '2', attempt_id },
  }));
  for (let i = 0; i < 8; i++) {
    const session = 'expired-' + i;
    workspace.sessionIds.push(session);
    pending = deferred<AbortSignal>();
    const late = await open();
    late.client.end(retry(session));
    const signal = await pending.promise;
    t.mock.timers.tick(25_000);
    assert.ok(signal.aborted);
    await assert.rejects(late.handled, { name: 'AbortError' });
    assert.equal(await late.read(), undefined);
  }
  pending = undefined;
  assert.equal(dispose.mock.callCount(), 8);
  assert.equal(streams.length, 0);
  assert.deepEqual(order, []);
  const fresh = await open();
  fresh.client.end(retry('test'));
  assert.equal((await fresh.result()).predecessor_attempt_id, attempt_id);
  assert.deepEqual(order, ['ready', 'prompt']);
  // Expire after follow returns but before prompt, without running the timer.
  for (const session of ['test', 'expired-0']) {
    track.mock.mockImplementationOnce(() => {
      t.mock.timers.setTime(Date.now() + 25_000);
      return undefined;
    });
    const late = await open();
    late.client.end(retry(session));
    await assert.rejects(late.handled, { name: 'AbortError' });
    assert.equal(await late.read(), undefined);
  }
  assert.equal(streams.length, 2);
  assert.equal(streams[0]!.aborted, false);
  assert.equal(streams[1]!.aborted, true);
  assert.deepEqual(order, ['ready', 'prompt', 'ready']);
});
