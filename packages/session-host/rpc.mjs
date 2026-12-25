import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const maxFrame = 8 * 1024 * 1024;
const maxPending = 64;
const maxReverse = 16;
const failure = code => Object.assign(new Error(code), { code });
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 256);

// Carry native error details only to the driver. They never belong in a reply or log.
function remoteError(error) {
  const result = failure('rpc_error');
  Object.defineProperties(result, {
    rpcCode: { value: error.code },
    data: { value: error.data },
    rpcMessage: { value: typeof error.message === 'string' ? error.message : '' },
  });
  return result;
}

// Agent Client Protocol uses one JSON-RPC object per line. Reverse requests can
// remain pending while prompts, cancellation and unrelated notifications flow.
export class StdioRpc {
  #child;
  #pending = new Map();
  #reverse = new Map();
  #sequence = 0;
  #decoder = new TextDecoder('utf-8', { fatal: true });
  #partial = Buffer.alloc(0);
  #length = 0;
  #closed = false;
  #notify;
  #request;

  constructor({ command, args, env, cwd, signal, onNotification, onRequest }) {
    if (!isAbsolute(command) || !isAbsolute(cwd)) throw failure('invalid_host_binary');
    if (signal?.aborted) throw failure('cancelled');
    this.#notify = onNotification;
    this.#request = onRequest;
    const child = this.#child = spawn(command, args, {
      cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const abort = () => this.#stop('cancelled');
    this.exited = new Promise(resolve => {
      // Close pipes ourselves after exit. A grandchild may have inherited a
      // descriptor and would otherwise keep a dead session alive indefinitely.
      const finished = () => {
        signal?.removeEventListener('abort', abort);
        this.#stop('unavailable');
        child.stdout.destroy();
        child.stdin.destroy();
        resolve();
      };
      child.once('exit', finished);
      child.on('error', () => {
        this.#stop('spawn_failed');
        if (!child.pid) finished();
      });
    });
    child.stdin.on('error', () => this.#stop('unavailable'));
    child.stdout.on('error', () => this.#stop('unavailable'));
    child.stdout.on('end', () => this.#stop('unavailable'));
    child.stdout.on('data', chunk => {
      try { this.#read(chunk); }
      catch { this.#stop('invalid_response'); }
    });
    signal?.addEventListener('abort', abort, { once: true });
  }

  #read(chunk) {
    for (let offset = 0; offset < chunk.length && !this.#closed;) {
      const end = chunk.indexOf(10, offset);
      const size = (end < 0 ? chunk.length : end) - offset;
      const length = this.#length + size;
      if (length > maxFrame) throw failure('payload_too_large');
      if (length > this.#partial.length) {
        const next = Buffer.allocUnsafe(Math.max(length, 4096, this.#partial.length * 2));
        this.#partial.copy(next, 0, 0, this.#length);
        this.#partial = next;
      }
      chunk.copy(this.#partial, this.#length, offset, offset + size);
      this.#length = length;
      if (end < 0) break;
      offset = end + 1;
      if (!length) continue;
      const text = this.#decoder.decode(this.#partial.subarray(0, length));
      this.#length = 0;
      if (this.#partial.length > 65536) this.#partial = Buffer.alloc(0);
      if (text !== '\r') this.#receive(JSON.parse(text));
    }
  }

  #receive(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || Array.isArray(msg)) throw failure('invalid_response');
    if (typeof msg.method === 'string') {
      if (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) throw failure('invalid_response');
      if (!Object.hasOwn(msg, 'id')) {
        // The two directions have separate ID spaces. A cancellation from
        // the agent can only refer to a request that the agent initiated.
        if (msg.method === '$/cancel_request') {
          this.#reverse.get(msg.params?.requestId)?.abort();
          return;
        }
        const task = this.#notify?.(msg.method, msg.params);
        if (task?.then) task.catch(() => this.#stop('invalid_response'));
      } else {
        if (!validId(msg.id) || this.#reverse.has(msg.id) || this.#reverse.size >= maxReverse) {
          throw failure('invalid_response');
        }
        const controller = new AbortController();
        this.#reverse.set(msg.id, controller);
        void this.#answer(msg, controller.signal);
      }
      return;
    }
    if (!validId(msg.id) || Object.hasOwn(msg, 'result') === Object.hasOwn(msg, 'error') ||
        (Object.hasOwn(msg, 'error') && !Number.isInteger(msg.error?.code))) throw failure('invalid_response');
    const complete = this.#pending.get(msg.id);
    // A timed-out request may still receive one late reply. IDs are never reused.
    if (complete) complete(msg.error ? remoteError(msg.error) : null, msg.result);
  }

  async #answer({ id, method, params }, signal) {
    let response;
    try {
      const result = await this.#request?.(method, params, { id, signal });
      response = result === undefined
        ? { error: { code: -32601, message: 'Method not found' } } : { result };
    } catch (error) {
      response = { error: {
        code: Number.isInteger(error?.rpcCode) ? error.rpcCode : -32603,
        message: 'Request rejected',
      } };
    } finally {
      this.#reverse.delete(id);
    }
    if (!this.#closed) {
      try { await this.#send({ id, ...response }); }
      catch { this.#stop('unavailable'); }
    }
  }

  async #send(message) {
    if (this.#closed) throw failure('unavailable');
    const line = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > maxFrame + 1) throw failure('payload_too_large');
    if (this.#child.stdin.writableLength + bytes > 2 * maxFrame) throw failure('backpressure');
    return new Promise((resolve, reject) => {
      this.#child.stdin.write(line, err => err ? reject(failure('unavailable')) : resolve());
    });
  }

  notify(method, params) { return this.#send({ method, params }); }

  async call(method, params, { timeoutMs = 15000, signal, onResult } = {}) {
    if (this.#closed) throw failure('unavailable');
    if (signal?.aborted) throw failure('cancelled');
    if (this.#pending.size >= maxPending) throw failure('backpressure');
    const id = ++this.#sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) return reject(error);
        // Commit synchronous state in wire order. The next frame in this
        // chunk may supersede the result before an await can resume.
        try { onResult?.(result); }
        catch (err) { return reject(err); }
        resolve(result);
      };
      const abort = () => finish(failure('cancelled'));
      const timer = timeoutMs ? setTimeout(() => finish(failure('timeout')), timeoutMs) : undefined;
      this.#pending.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      this.#send({ id, method, params }).catch(finish);
    });
  }

  #stop(code) {
    if (this.#closed) return;
    this.#closed = true;
    for (const finish of this.#pending.values()) finish(failure(code));
    for (const controller of this.#reverse.values()) controller.abort();
    this.#reverse.clear();
    const child = this.#child;
    child.stdin.end();
    this.#partial = Buffer.alloc(0);
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    // Allow stdin EOF to shut down the agent's own services before escalation.
    const term = setTimeout(() => child.kill('SIGTERM'), 1000);
    const kill = setTimeout(() => child.kill('SIGKILL'), 3500);
    this.exited.then(() => { clearTimeout(term); clearTimeout(kill); });
  }

  close() {
    this.#stop('cancelled');
    return this.exited;
  }
}
