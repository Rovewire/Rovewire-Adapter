import { Rejection } from '@rovewire-labs/common/session-exchange';

const maxChildren = 2;
// ACP session/close can take two seconds, then stdio shutdown escalates
// through 3.5 seconds. Leave time for process exit to be observed.
const closeDeadlineMs = 7000;

// One process owns one native session. A reservation is established before
// asynchronous startup. Cooling entries count against the limit until exit.
export class SessionPool {
  #slots = new Map();
  #closed = false;
  #listing = false;
  constructor(connect, onExit, idleMs = 60_000) {
    this.connect = connect;
    this.onExit = onExit;
    this.idleMs = idleMs;
  }

  get size() { return this.#slots.size + Number(this.#listing); }
  get full() { return this.size >= maxChildren; }

  async inventory(list) {
    if (this.#closed || this.#listing || this.size >= maxChildren) throw new Rejection('session_busy');
    this.#listing = true;
    try { return await list(); }
    finally { this.#listing = false; }
  }

  get(id) {
    const slot = this.#slots.get(id);
    return slot?.driver && !slot.closing && !slot.lifetime.signal.aborted ? slot : undefined;
  }

  // Ownership lasts through exit, even when no caller can use the driver.
  owns(id) { return this.#slots.has(id); }

  async acquire(id, cwd, signal, deadlineMs) {
    for (;;) {
      if (signal?.aborted) throw new Rejection('cancelled');
      if (this.#closed) throw new Rejection('gateway_unavailable');
      const existing = this.#slots.get(id);
      if (existing?.closing) {
        await this.#waitForClose(existing, signal);
        continue;
      }
      if (existing) {
        if (existing.busy || existing.cwd !== cwd) throw new Rejection('session_busy');
        clearTimeout(existing.timer);
        existing.busy = true;
        return existing;
      }
      if (this.size < maxChildren) break;
      // Join an existing eviction before retiring another warm session.
      const slots = [...this.#slots.values()];
      const idle = slots.find(s => s.closing) ?? slots.find(s => !s.busy && s.recoverable && !s.pending);
      if (!idle) throw new Rejection('backpressure');
      await this.#waitForClose(idle, signal);
    }

    const slot = { id, cwd, busy:true, lifetime:new AbortController() };
    this.#slots.set(id, slot);
    slot.starting = this.#connect(slot, deadlineMs);
    const ready = Promise.withResolvers();
    // Detach a cancelled caller immediately. The pool keeps ownership of a
    // late driver until exit, independently of the turn's signal.
    const cancel = () => slot.lifetime.abort();
    const stopped = () => ready.reject(new Rejection(signal?.aborted ? 'cancelled' : 'gateway_unavailable'));
    slot.starting.then(ready.resolve, ready.reject);
    slot.lifetime.signal.addEventListener('abort', stopped, {once:true});
    signal?.addEventListener('abort', cancel, {once:true});
    if (signal?.aborted) cancel();
    if (slot.lifetime.signal.aborted) stopped();
    try {
      await ready.promise;
      if (signal?.aborted) throw new Rejection('cancelled');
      if (this.#closed || slot.lifetime.signal.aborted || this.#slots.get(id) !== slot)
        throw new Rejection('gateway_unavailable');
      return slot;
    } catch (err) {
      slot.lifetime.abort();
      void this.discard(slot)?.catch(() => {});
      if (signal?.aborted) throw new Rejection('cancelled');
      throw err;
    } finally {
      signal?.removeEventListener('abort', cancel);
      slot.lifetime.signal.removeEventListener('abort', stopped);
    }
  }

  async #connect(slot, deadlineMs) {
    try {
      slot.driver = await this.connect(slot, deadlineMs);
    } catch (error) {
      if (this.#slots.get(slot.id) === slot) this.#slots.delete(slot.id);
      throw error;
    } finally {
      delete slot.starting;
    }
    const exited = () => {
      if (this.#slots.get(slot.id) !== slot) return;
      clearTimeout(slot.timer);
      this.#slots.delete(slot.id);
      this.onExit(slot);
    };
    slot.driver.exited.then(exited, exited);
  }

  // A shared close can outlive any individual turn. Remove cancelled waiters
  // instead of accumulating Promise.race continuations on the same driver.
  async #waitForClose(slot, signal) {
    const closing = this.#close(slot);
    const waiters = slot.waiters;
    if (!signal || !waiters) return closing;
    const waiter = Promise.withResolvers();
    const cancel = () => waiter.reject(new Rejection('cancelled'));
    waiters.add(waiter);
    signal.addEventListener('abort', cancel, {once:true});
    if (signal.aborted) cancel();
    try { await waiter.promise; }
    finally {
      waiters.delete(waiter);
      signal.removeEventListener('abort', cancel);
    }
  }

  idle(slot) {
    if (!slot || this.#slots.get(slot.id) !== slot || slot.closing) return;
    slot.busy = false;
    clearTimeout(slot.timer);
    // A detached question is a live native request. It occupies a normal
    // pool slot but must never be answered implicitly by idle eviction.
    if (!slot.recoverable || slot.pending) return;
    // A cold start on Windows can outlast a brief pause between messages.
    // Keep the latest resumable session warm, without retaining two idle CLIs.
    for (const older of this.#slots.values()) {
      if (older !== slot && !older.busy && older.recoverable && !older.pending && !older.closing)
        void this.#close(older).catch(() => {});
    }
    slot.timer = setTimeout(() => {
      if (this.#slots.get(slot.id) !== slot || slot.busy || slot.pending || slot.closing) return;
      void this.#close(slot).catch(() => {});
    }, this.idleMs);
    slot.timer.unref();
  }

  async release(id) {
    const slot = this.#slots.get(id);
    if (!slot) return false;
    if (slot.busy || !slot.recoverable) throw new Rejection('session_busy');
    await this.#close(slot);
    return true;
  }

  discard(slot) {
    if (slot && this.#slots.get(slot.id) === slot) return this.#close(slot);
  }

  #close(slot) {
    if (slot.closing) return slot.closing;
    clearTimeout(slot.timer);
    slot.waiters = new Set();
    // Publish the closing marker before invoking a driver's shutdown hooks.
    // Bound callers without freeing the reservation. Only the exit handler
    // can make a replacement eligible after a failed signal or late exit.
    const completion = Promise.withResolvers();
    slot.closing = completion.promise;
    const timer = setTimeout(() => {
      slot.lifetime.abort();
      completion.reject(new Rejection('release_pending'));
    }, closeDeadlineMs).unref();
    Promise.resolve().then(async () => {
      if (!slot.driver) {
        slot.lifetime.abort();
        try { await slot.starting; }
        catch { return; }
        if (!slot.driver) return;
      }
      try { await slot.driver.close(); }
      finally {
        slot.lifetime.abort();
        await slot.driver.exited;
      }
    }).then(completion.resolve, completion.reject);
    const settle = callback => {
      clearTimeout(timer);
      for (const waiter of slot.waiters) callback(waiter);
      delete slot.waiters;
    };
    slot.closing.then(
      () => settle(waiter => waiter.resolve()),
      error => settle(waiter => waiter.reject(error)),
    );
    return slot.closing;
  }

  async prune(allowed) {
    for (const slot of this.#slots.values()) {
      if (!allowed(slot)) await this.#close(slot);
    }
  }

  abort() {
    this.#closed = true;
    for (const slot of this.#slots.values()) slot.lifetime.abort();
  }

  async close() {
    this.#closed = true;
    await this.prune(() => false);
  }
}
