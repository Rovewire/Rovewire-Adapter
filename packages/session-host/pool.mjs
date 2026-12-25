import { Rejection } from '@rovewire-labs/common/session-exchange';

const maxChildren = 2;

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

  async inventory(list) {
    if (this.#closed || this.#listing || this.size >= maxChildren) throw new Rejection('session_busy');
    this.#listing = true;
    try { return await list(); }
    finally { this.#listing = false; }
  }

  get(id) {
    const slot = this.#slots.get(id);
    return !slot?.closing && slot?.driver ? slot : undefined;
  }

  async acquire(id, cwd) {
    if (this.#closed) throw new Rejection('gateway_unavailable');
    const existing = this.#slots.get(id);
    if (existing?.closing) {
      await existing.closing;
      return this.acquire(id, cwd);
    }
    if (existing) {
      if (existing.busy || existing.cwd !== cwd) throw new Rejection('session_busy');
      clearTimeout(existing.timer);
      existing.busy = true;
      return existing;
    }
    if (this.size >= maxChildren) {
      const idle = [...this.#slots.values()].find(s => !s.busy && s.recoverable);
      if (!idle) throw new Rejection('backpressure');
      await this.release(idle.id);
      return this.acquire(id, cwd);
    }
    const slot = { id, cwd, busy:true, lifetime:new AbortController() };
    this.#slots.set(id, slot);
    try {
      slot.driver = await this.connect(slot);
      const exited = () => {
        if (this.#slots.get(id) !== slot) return;
        clearTimeout(slot.timer);
        this.#slots.delete(id);
        this.onExit(slot);
      };
      slot.driver.exited.then(exited, exited);
      if (this.#closed || slot.lifetime.signal.aborted) {
        await this.#close(slot);
        throw new Rejection('gateway_unavailable');
      }
      return slot;
    } catch (err) {
      if (this.#slots.get(id) === slot && !slot.driver) this.#slots.delete(id);
      slot.lifetime.abort();
      throw err;
    }
  }

  idle(slot) {
    if (!slot || this.#slots.get(slot.id) !== slot || slot.closing) return;
    slot.busy = false;
    clearTimeout(slot.timer);
    if (!slot.recoverable) return;
    // A cold start on Windows can outlast a brief pause between messages.
    // Keep the latest resumable session warm, without retaining two idle CLIs.
    for (const older of this.#slots.values()) {
      if (older !== slot && !older.busy && older.recoverable && !older.closing)
        void this.#close(older).catch(() => {});
    }
    slot.timer = setTimeout(() => {
      if (this.#slots.get(slot.id) !== slot || slot.busy || slot.closing) return;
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
    clearTimeout(slot.timer);
    return slot.closing ??= (async () => {
      try { await slot.driver?.close(); }
      finally { slot.lifetime.abort(); }
      await slot.driver?.exited;
    })();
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
