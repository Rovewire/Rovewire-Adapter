import assert from 'node:assert/strict';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';

// In a ZIP the launcher sits next to node_modules. In the checkout use the
// same common package as the session host, without installing it at the root.
const launcher = new URL('../../../scripts/launch.mjs', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === launcher.href && specifier.startsWith('@rovewire-labs/common/'))
      return nextResolve(specifier, {...context, parentURL:import.meta.url});
    return nextResolve(specifier, context);
  },
});
const { runOwner } = await import(launcher).finally(() => hooks.deregister());

const limit = {timeout:10000};
const host = {host_ref:'kimi-code:fixture', generation:1};
function frame(request) {
  const body = Buffer.from(JSON.stringify(request));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}
const inventory = frame({op:'host.inventory', ...host});
const stop = frame({op:'stop'});
const unavailable = {error:'inventory_unavailable'};

// Cancellation starts native teardown. Only the test can finish it, so a
// premature reply or concurrent stop is observable without timing a process.
async function scanning(t, {busy = false, stopError} = {}) {
  const input = new PassThrough();
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const release = Promise.withResolvers();
  const refused = Promise.withResolvers();
  const native = new AbortController();
  native.signal.addEventListener('abort', cancelled.resolve, {once:true});
  const events = [];
  const runtime = {
    async inventory() {
      events.push('inventory');
      started.resolve();
      await release.promise;
      events.push('settled');
      native.signal.throwIfAborted();
      return [];
    },
    abortInventory() {
      events.push('abort');
      native.abort();
    },
    busy() {
      events.push('busy');
      return busy;
    },
    async stop() {
      events.push('stop');
      if (stopError) throw stopError;
    },
  };
  const done = runOwner(input, reply => {
    if (reply.ready) return;
    events.push(reply);
    if (reply.error === 'wait_confirmation') refused.resolve();
  }, async () => ({runtime}));
  t.after(() => {
    release.resolve();
    input.destroy();
  });
  input.write(Buffer.concat([frame({...host, agent_id:'kimi-code', workspaces:[]}), inventory]));
  await started.promise;
  return {input, events, done, cancelled:cancelled.promise, release:release.resolve,
    refused:refused.promise, idle:() => { busy = false; }};
}

for (const notify of [false, true]) {
  test('owner EOF interrupts inventory ' + (notify ? 'behind a stop frame' : 'without a stop frame'), limit, async t => {
    const r = await scanning(t);
    r.input.end(notify ? stop : undefined);
    await r.cancelled;
    assert.deepEqual(r.events, ['inventory', 'abort']);
    r.release();
    assert.equal(await r.done, 0);
    assert.deepEqual(r.events, ['inventory', 'abort', 'settled', unavailable,
      ...(notify ? ['busy', 'stop', {stopped:true}] : ['stop'])]);
  });
}

test('a busy stop still replies wait_confirmation before EOF releases ownership', limit, async t => {
  const r = await scanning(t, {busy:true});
  r.input.end(stop);
  await r.cancelled;
  r.release();
  assert.equal(await r.done, 0);
  assert.deepEqual(r.events, ['inventory', 'abort', 'settled', unavailable,
    'busy', {error:'wait_confirmation'}, 'stop']);
});

test('a fragmented stop on an open pipe stays ordered and a busy owner can retry', limit, async t => {
  const r = await scanning(t, {busy:true});
  for (const part of [stop.subarray(0, 2), stop.subarray(2)]) {
    const readable = once(r.input, 'readable');
    r.input.write(part);
    await readable;
    assert.equal(r.input.readableLength, 0);
  }
  assert.deepEqual(r.events, ['inventory']);
  r.release();
  await r.refused;
  assert.deepEqual(r.events, ['inventory', 'settled', {roots:[]}, 'busy', {error:'wait_confirmation'}]);
  r.idle();
  r.input.write(stop);
  assert.equal(await r.done, 0);
  assert.deepEqual(r.events.slice(5), ['busy', 'stop', {stopped:true}]);
});

test('EOF never starts a queued second scan and a failed stop is not retried', limit, async t => {
  const r = await scanning(t, {stopError:new Error('release_pending')});
  r.input.end(Buffer.concat([inventory, stop]));
  await r.cancelled;
  r.release();
  assert.equal(await r.done, 1);
  assert.deepEqual(r.events, ['inventory', 'abort', 'settled', unavailable, unavailable,
    'busy', 'stop', {error:'release_pending'}]);
});

test('broken owner input interrupts inventory and releases the host once', limit, async t => {
  const r = await scanning(t);
  r.input.destroy(new Error('disconnected'));
  await r.cancelled;
  r.release();
  assert.equal(await r.done, 1);
  assert.deepEqual(r.events, ['inventory', 'abort', 'settled', unavailable, {error:'disconnected'}, 'stop']);
});

test('read-ahead exceeding a maximum framed request cancels without waiting for EOF', limit, async t => {
  const r = await scanning(t);
  const first = Buffer.alloc(524288 + 4);
  first.writeUInt32BE(1048576);
  const readable = once(r.input, 'readable');
  r.input.write(first);
  await readable;
  assert.deepEqual(r.events, ['inventory']);
  r.input.write(Buffer.alloc(524288 + 1));
  await r.cancelled;
  r.release();
  assert.equal(await r.done, 1);
  assert.deepEqual(r.events, ['inventory', 'abort', 'settled', unavailable, {error:'invalid_request'}, 'stop']);
});
