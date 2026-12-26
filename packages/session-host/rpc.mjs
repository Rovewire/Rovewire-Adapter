import childProcess from 'node:child_process';
import { isAbsolute } from 'node:path';

const maxFrame = 8 * 1024 * 1024;
const maxImageFrame = 24 * 1024 * 1024;
// A replay notification carries one content block. Even a 6 MiB image
// fills maxFrame in base64 before the JSON envelope is added.
const maxReplayImage = 8 * 1024 * 1024;
const maxReplayEnvelope = 64 * 1024;
const maxReplayFrame = 4 * Math.ceil(maxReplayImage / 3) + maxReplayEnvelope;
const replayMessages = new Set(['user_message_chunk','agent_message_chunk','user_message_delta','agent_message_delta']);
const maxPending = 64;
const maxReverse = 16;
const failure = code => Object.assign(new Error(code), { code });
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 256);

function isReplayImage(msg, length) {
  const update = msg.params?.update;
  const content = update?.content;
  if (msg.method !== 'session/update' || Object.hasOwn(msg, 'id') ||
      typeof msg.params?.sessionId !== 'string' || !replayMessages.has(update?.sessionUpdate) ||
      content?.type !== 'image' || typeof content.mimeType !== 'string' || !content.mimeType.startsWith('image/')) return false;
  const { data } = content;
  if (typeof data !== 'string' || data.length % 4 || length - data.length > maxReplayEnvelope) return false;
  // Count decoded bytes without allocating a second copy of the image.
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return data.length / 4 * 3 - padding <= maxReplayImage &&
    !/[^A-Za-z0-9+/]/.test(data.slice(0, data.length - padding));
}

// The root can exit before its final stdout read, or a descendant can keep the
// pipe open indefinitely. Stop sending on exit, then give the reader a bounded
// opportunity to consume complete replies. Explicit shutdown skips this grace.
export function superviseStdio(child, { signal, onData, onStop, spawnFailure = 'unavailable' }) {
  const { promise:exited, resolve } = Promise.withResolvers();
  let gone = false, closed = false, finished = false;
  let drain, term, kill;
  const abort = () => stop('cancelled');
  const eof = () => stop('unavailable');

  function signalChild(name) {
    if (gone || child.exitCode !== null || child.signalCode !== null) return;
    // Permission changes and a concurrent exit can both make kill fail.
    // The pool must retain this process until the actual exit event.
    try { child.kill(name); } catch {}
  }

  function stop(code) {
    if (!closed) {
      closed = true;
      signal?.removeEventListener('abort', abort);
      child.stdout.off('data', onData);
      onStop(code);
      if (!gone) {
        child.stdin.end();
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          // Let stdin EOF shut down the agent's services before escalation.
          term = setTimeout(() => signalChild('SIGTERM'), 1000).unref();
          kill = setTimeout(() => signalChild('SIGKILL'), 3500).unref();
        }
      }
    }
    if (!gone || finished) return;
    finished = true;
    clearTimeout(drain);
    clearTimeout(term);
    clearTimeout(kill);
    child.stdout.destroy();
    child.stdin.destroy();
    // A final ACK can share the last read with the terminal notification.
    // Let the driver's awaiting command consume both before its exit handler.
    setImmediate(resolve);
  }

  child.once('exit', () => {
    gone = true;
    if (closed || child.stdout.readableEnded || child.stdout.destroyed) eof();
    else drain = setTimeout(eof, 500).unref();
  });
  child.on('error', () => {
    if (!child.pid) gone = true;
    stop(spawnFailure);
  });
  child.stdin.on('error', () => { if (!gone) eof(); });
  child.stdout.on('error', eof);
  child.stdout.once('end', eof);
  child.stdout.once('close', eof);
  child.stdout.on('data', onData);
  signal?.addEventListener('abort', abort, { once:true });
  return {
    exited, stop,
    get closed() { return closed; },
    get draining() { return gone && !closed; },
    get writable() { return !closed && !gone && !!child.pid && child.stdin.writable; },
  };
}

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
  #frameSequence = 0;
  #io;
  #notify;
  #request;

  constructor({ command, args, env, cwd, signal, onNotification, onRequest }) {
    if (!isAbsolute(command) || !isAbsolute(cwd)) throw failure('invalid_host_binary');
    if (signal?.aborted) throw failure('cancelled');
    this.#notify = onNotification;
    this.#request = onRequest;
    const child = this.#child = childProcess.spawn(command, args, {
      cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.#io = superviseStdio(child, {
      signal, spawnFailure:'spawn_failed',
      onData:chunk => {
        try { this.#read(chunk); }
        catch { this.#io.stop('invalid_response'); }
      },
      onStop:code => {
        for (const { finish } of this.#pending.values()) finish(failure(code));
        for (const controller of this.#reverse.values()) controller.abort();
        this.#reverse.clear();
        this.#partial = Buffer.alloc(0);
        this.#notify = this.#request = undefined;
      },
    });
    this.exited = this.#io.exited;
  }

  // A load must have been dispatched before the first byte of this line
  // and still be pending at its delimiter. A later load cannot adopt it.
  #loading(sessionId) {
    for (const [id, pending] of this.#pending) {
      if (id > this.#frameSequence) break;
      if (pending.load && (sessionId === undefined || pending.load === sessionId)) return true;
    }
    return false;
  }

  #read(chunk) {
    for (let offset = 0; offset < chunk.length && !this.#io.closed;) {
      if (!this.#length) this.#frameSequence = this.#sequence;
      const end = chunk.indexOf(10, offset);
      const size = (end < 0 ? chunk.length : end) - offset;
      const length = this.#length + size;
      const limit = length > maxFrame && this.#loading() ? maxReplayFrame : maxFrame;
      if (length > limit) throw failure('payload_too_large');
      if (length > this.#partial.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(length, 4096, this.#partial.length * 2)));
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
      // Only the base64 string can span this entire region. Bound JSON
      // object/array expansion before parsing, allowing JSON escapes here.
      if (length > maxFrame && /[^A-Za-z0-9+/=\\]/.test(text.slice(maxReplayEnvelope, -maxReplayEnvelope))) {
        throw failure('invalid_response');
      }
      if (text !== '\r') this.#receive(JSON.parse(text), length);
    }
  }

  #receive(msg, length) {
    if (!msg || msg.jsonrpc !== '2.0' || Array.isArray(msg)) throw failure('invalid_response');
    if (length > maxFrame && (!isReplayImage(msg, length) || !this.#loading(msg.params.sessionId))) {
      throw failure('invalid_response');
    }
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
        if (task?.then) task.catch(() => this.#io.stop('invalid_response'));
      } else {
        if (!this.#io.writable) return;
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
    const complete = this.#pending.get(msg.id)?.finish;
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
    if (this.#io.writable) {
      try { await this.#send({ id, ...response }); }
      catch { if (this.#io.writable) this.#io.stop('unavailable'); }
    }
  }

  async #send(message, onDispatch) {
    if (!this.#io.writable) throw failure(this.#child.pid ? 'unavailable' : 'spawn_failed');
    // The gateway admits up to 16 MiB of raw images, encoded as base64 here.
    const imagePrompt = message.method === 'session/prompt' && Array.isArray(message.params?.prompt) &&
      message.params.prompt.some(block => block?.type === 'image');
    const line = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > (imagePrompt ? maxImageFrame : maxFrame) + 1) throw failure('payload_too_large');
    const queueLimit = imagePrompt ? maxImageFrame + 1 : 2 * maxFrame;
    if (this.#child.stdin.writableLength + bytes > queueLimit) throw failure('backpressure');
    return new Promise((resolve, reject) => {
      this.#child.stdin.write(line, err => err ? reject(failure('unavailable')) : resolve());
      // A false return still enqueued the frame. A later error is ambiguous.
      if (message.method === 'session/load' && typeof message.params?.sessionId === 'string') {
        const pending = this.#pending.get(message.id);
        if (pending) pending.load = message.params.sessionId;
      }
      onDispatch?.();
    });
  }

  get draining() { return this.#io.draining; }

  notify(method, params) { return this.#send({ method, params }); }

  async call(method, params, { timeoutMs = 15000, signal, onResult, onDispatch } = {}) {
    if (!this.#io.writable) throw failure(this.#child.pid ? 'unavailable' : 'spawn_failed');
    if (signal?.aborted) throw failure('cancelled');
    if (this.#pending.size >= maxPending) throw failure('backpressure');
    const id = ++this.#sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        // Release a stalled oversized line as soon as its last load expires.
        if (this.#length > maxFrame && !this.#io.closed && !this.#loading()) this.#io.stop('invalid_response');
        if (error) return reject(error);
        // Commit synchronous state in wire order. The next frame in this
        // chunk may supersede the result before an await can resume.
        try { onResult?.(result); }
        catch (err) { return reject(err); }
        resolve(result);
      };
      const abort = () => finish(failure('cancelled'));
      const timer = timeoutMs ? setTimeout(() => finish(failure('timeout')), timeoutMs).unref() : undefined;
      this.#pending.set(id, { finish });
      signal?.addEventListener('abort', abort, { once: true });
      this.#send({ id, method, params }, onDispatch).catch(finish);
    });
  }

  close() {
    this.#io.stop('cancelled');
    return this.exited;
  }
}
