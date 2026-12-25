import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { SessionPool } from '../pool.mjs';

const cwd = process.cwd();
const limit = { timeout:10000 };

// A native close request can precede the process exit by an arbitrary interval.
function processFixture(hold = false) {
  const closed = Promise.withResolvers(), exit = Promise.withResolvers();
  let count = 0;
  const driver = {
    exited:exit.promise,
    close() {
      count++;
      closed.resolve();
      if (!hold) exit.resolve();
      return exit.promise;
    },
  };
  return { driver, closing:closed.promise, exit:exit.resolve, get closes() { return count; } };
}

test('a turn owns only startup, never a warm or already acquired driver', limit, async () => {
  const process = processFixture();
  const pool = new SessionPool(() => process.driver, () => {});
  await assert.rejects(pool.acquire('a', cwd, AbortSignal.abort()), /cancelled/);
  assert.equal(pool.size, 0);
  const first = new AbortController();
  const slot = await pool.acquire('a', cwd, first.signal);
  assert.equal(getEventListeners(first.signal, 'abort').length, 0);
  first.abort();
  slot.recoverable = true;
  pool.idle(slot);
  await assert.rejects(pool.acquire('a', cwd, AbortSignal.abort()), /cancelled/);
  assert.equal(slot.busy, false);
  const next = new AbortController();
  assert.equal(await pool.acquire('a', cwd, next.signal), slot);
  next.abort();
  assert.equal(slot.lifetime.signal.aborted, false);
  assert.equal(process.closes, 0);
  await pool.close();
  assert.equal(process.closes, 1);
});

for (const same of [true, false]) {
  test('cancelling a wait during ' + (same ? 'same-session release' : 'capacity eviction') +
    ' leaves other callers and the retiring driver alone', limit, async () => {
    const old = processFixture(true), other = processFixture(), replacement = processFixture();
    const calls = [], exited = [];
    const pool = new SessionPool(slot => {
      calls.push(slot.id);
      return [old, other, replacement][calls.length - 1].driver;
    }, slot => exited.push(slot.id));
    const original = await pool.acquire('old', cwd);
    original.recoverable = true;
    pool.idle(original);
    const busy = await pool.acquire('other', cwd);
    const release = same ? pool.release('old') : undefined;
    const cancel = new AbortController();
    const pending = pool.acquire(same ? 'old' : 'cancelled', cwd, cancel.signal);
    await old.closing;
    const live = new AbortController();
    const next = pool.acquire('old', cwd, live.signal);
    cancel.abort();
    await assert.rejects(pending, /cancelled/);
    assert.equal(getEventListeners(cancel.signal, 'abort').length, 0);
    assert.equal(original.lifetime.signal.aborted, false);
    assert.equal(busy.lifetime.signal.aborted, false);
    assert.equal(pool.size, 2);
    assert.equal(pool.owns('old'), true);
    assert.equal(pool.get('old'), undefined);
    assert.deepEqual(calls, ['old', 'other']);
    old.exit();
    if (same) assert.equal(await release, true);
    assert.equal((await next).driver, replacement.driver);
    assert.equal(getEventListeners(live.signal, 'abort').length, 0);
    assert.deepEqual(calls, ['old', 'other', 'old']);
    assert.deepEqual(exited, ['old']);
    assert.equal(old.closes, 1);
    assert.equal(other.closes, 0);
    await pool.close();
  });
}

test('cancelled startup owns its reservation through a late successful connect and exit', limit, async () => {
  const opening = Promise.withResolvers();
  const late = processFixture(true), replacement = processFixture(), other = processFixture();
  const attempts = [];
  const pool = new SessionPool(slot => {
    if (slot.id === 'other') return other.driver;
    attempts.push(slot);
    return attempts.length === 1 ? opening.promise : replacement.driver;
  }, () => {});
  const busy = await pool.acquire('other', cwd);
  const cancel = new AbortController();
  const pending = pool.acquire('a', cwd, cancel.signal);
  cancel.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(getEventListeners(cancel.signal, 'abort').length, 0);
  assert.equal(attempts[0].lifetime.signal.aborted, true);
  assert.equal(busy.lifetime.signal.aborted, false);
  assert.equal(pool.size, 2);
  const retry = pool.acquire('a', cwd);
  opening.resolve(late.driver);
  await late.closing;
  assert.equal(pool.get('a'), undefined);
  assert.equal(pool.size, 2);
  assert.equal(attempts.length, 1);
  assert.equal(other.closes, 0);
  late.exit();
  const active = await retry;
  assert.equal(active.driver, replacement.driver);
  assert.equal(late.closes, 1);
  assert.equal(pool.get('a'), active);
  assert.equal(pool.discard(attempts[0]), undefined);
  assert.equal(replacement.closes, 0);
  await pool.close();
});

test('a late startup rejection releases the slot without failing a new acquisition', limit, async () => {
  const opening = Promise.withResolvers(), replacement = processFixture();
  let calls = 0;
  const pool = new SessionPool(() => ++calls === 1 ? opening.promise : replacement.driver, () => {});
  const cancel = new AbortController();
  const pending = pool.acquire('a', cwd, cancel.signal);
  cancel.abort();
  await assert.rejects(pending, /cancelled/);
  const retry = pool.acquire('a', cwd, new AbortController().signal);
  opening.reject(new Error('late transport failure'));
  assert.equal((await retry).driver, replacement.driver);
  assert.equal(calls, 2);
  await pool.close();
  assert.equal(pool.size, 0);
});

test('an abort-aware connector can reject during cancellation without changing its cause', limit, async () => {
  const entered = Promise.withResolvers();
  const pool = new SessionPool(slot => new Promise((_, reject) => {
    slot.lifetime.signal.addEventListener('abort', () => reject(new Error('transport closed')), {once:true});
    entered.resolve();
  }), () => {});
  const turn = new AbortController();
  const pending = pool.acquire('a', cwd, turn.signal);
  await entered.promise;
  turn.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(pool.owns('a'), false);
  assert.equal(getEventListeners(turn.signal, 'abort').length, 0);
  await pool.close();
});

test('a missed close deadline unblocks waiters but cannot release a live native process', limit, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const first = processFixture(true);
  const replacement = processFixture();
  let calls = 0;
  const pool = new SessionPool(() => (calls++ ? replacement : first).driver, () => {});
  const slot = await pool.acquire('a',cwd);
  slot.recoverable = true;
  pool.idle(slot);
  const controller = new AbortController();
  const release = assert.rejects(pool.release('a'),/release_pending/);
  const waiter = assert.rejects(pool.acquire('a',cwd,controller.signal),/release_pending/);
  await first.closing;
  t.mock.timers.tick(7000);
  await release;
  await waiter;
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
  assert.equal(slot.lifetime.signal.aborted,true);
  assert.equal(pool.size,1);
  assert.equal(pool.get('a'),undefined);
  await assert.rejects(pool.acquire('a',cwd),/release_pending/);
  assert.equal(calls,1);
  first.exit();
  await first.driver.exited;
  const next = await pool.acquire('a',cwd);
  assert.equal(next.driver,replacement.driver);
  assert.equal(first.closes,1);
  await pool.close();
});

test('a failed close still holds the slot until exit and shares the failure with waiters', limit, async () => {
  const peer = processFixture(true);
  const pool = new SessionPool(() => ({
    exited:peer.driver.exited,
    close() { throw new Error('close failed'); },
  }), () => {});
  const slot = await pool.acquire('a', cwd);
  slot.recoverable = true;
  pool.idle(slot);
  const stopped = Promise.withResolvers();
  slot.lifetime.signal.addEventListener('abort', stopped.resolve, {once:true});
  const release = assert.rejects(pool.release('a'), /close failed/);
  const waiter = new AbortController();
  const pending = assert.rejects(pool.acquire('a', cwd, waiter.signal), /close failed/);
  await stopped.promise;
  assert.equal(pool.owns('a'), true);
  assert.equal(pool.get('a'), undefined);
  peer.exit();
  await Promise.all([release, pending]);
  assert.equal(getEventListeners(waiter.signal, 'abort').length, 0);
  assert.equal(pool.size, 0);
});

test('pool shutdown during startup disposes the late child before reporting closed', limit, async () => {
  const opening = Promise.withResolvers(), late = processFixture(true);
  const pool = new SessionPool(() => opening.promise, () => {});
  const pending = pool.acquire('a', cwd);
  const closing = pool.close();
  await assert.rejects(pending, /gateway_unavailable/);
  opening.resolve(late.driver);
  await late.closing;
  assert.equal(pool.size, 1);
  late.exit();
  await closing;
  assert.equal(pool.size, 0);
  assert.equal(late.closes, 1);
});

test('a driver already exited at connect cannot be handed to the caller', limit, async () => {
  const early = processFixture();
  early.exit();
  const pool = new SessionPool(() => early.driver, () => {});
  await assert.rejects(pool.acquire('a', cwd), /gateway_unavailable/);
  assert.equal(pool.size, 0);
  await pool.close();
});
