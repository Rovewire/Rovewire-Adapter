import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { crc32 } from 'node:zlib';

// The app-server's strict NDJSON schema rejects a JSON-RPC version field.
// Only local, stable codes leave this module. Native diagnostics can contain
// provider URLs, headers, excerpts of prompts and local filesystem paths.
export const failure = code => Object.assign(new Error(code), { code });

export function nativeFailure(detail, fallback = 'execution_failed') {
  const cause = detail?.attribution ?? detail?.data ?? {};
  const status = cause.statusCode ?? detail?.statusCode;
  const reason = [detail?.reasonCode, detail?.code, cause.code, cause.reason,
    cause.providerErrorCode, detail?.message].filter(v => typeof v === 'string').join(' ');
  if (status === 401 || status === 403 ||
      /unauth|forbidden|credential|api[_ -]?key|auth(?:entication)?[_ .-]?(?:required|failed)|not.?logged|sign.?in|login|未登录|鉴权/i.test(reason)) {
    return failure('authentication_required');
  }
  if (detail?.code === -32601 || /unsupported|notimplemented|not.supported/i.test(reason)) {
    return failure('unsupported_capability');
  }
  if (/provider\.notInRegistry|model.*(?:missing|unavailable|unknown|not.?found|invalid)|no.?model|不存在 Model|reasoning.level/i.test(reason)) {
    return failure('model_unavailable');
  }
  if (detail?.code === -32004 || /session.*(?:unavailable|not.?found)|resumeFailed/i.test(reason)) {
    return failure('unavailable');
  }
  if (/cancelled|canceled|interrupted/i.test(reason)) return failure('cancelled');
  return failure(fallback);
}

const maxLine = 16 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 256);

export class ZCodeRpc {
  #child;
  #seq = 0;
  #pending = new Map();
  #closed = false;
  #onWire;
  #deferred;

  constructor({ command, args, env, cwd, signal }, onWire) {
    if (!isAbsolute(command) || !isAbsolute(cwd)) throw failure('invalid_host_binary');
    if (signal?.aborted) throw failure('cancelled');
    this.#onWire = onWire;
    try {
      this.#child = spawn(command, args, {
        cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      throw failure('unavailable');
    }
    const child = this.#child;
    const abort = () => this.close();
    this.exited = new Promise(resolve => {
      const exited = () => {
        signal?.removeEventListener('abort', abort);
        this.#stop('unavailable');
        child.stdout.destroy();
        child.stdin.destroy();
        resolve();
      };
      child.once('exit', exited);
      child.on('error', () => {
        this.#stop('unavailable');
        if (!child.pid) exited();
      });
    });
    signal?.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', () => this.#stop('unavailable'));
    child.stdout.on('error', () => this.#stop('unavailable'));
    child.stdout.on('end', () => this.#stop('unavailable'));
    // LF is the only delimiter. Decode after joining to preserve split UTF-8.
    let parts = [], size = 0;
    child.stdout.on('data', chunk => {
      try {
        for (let start = 0; start < chunk.length && !this.#closed;) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end < 0 ? chunk.length : end);
          size += part.length;
          if (size > maxLine) throw failure('invalid_response');
          parts.push(part);
          if (end < 0) break;
          if (size) this.#receive(JSON.parse(decoder.decode(Buffer.concat(parts, size))));
          parts = [];
          size = 0;
          start = end + 1;
        }
      } catch {
        this.#stop('invalid_response');
      }
    });
  }

  #write(message) {
    const line = JSON.stringify(message) + '\n';
    const length = Buffer.byteLength(line);
    if (length > maxLine) throw failure('payload_too_large');
    if (this.#child.stdin.writableLength + length > 2 * maxLine) throw failure('unavailable');
    this.#child.stdin.write(line);
  }

  // After a history-first snapshot ZCode can start a runtime in the
  // background. Keep an import entirely passive, even if that runtime asks
  // for preferences. Only an explicit continuation needs those replies.
  set historyOnly(enabled) {
    if (enabled) {
      this.#deferred ??= new Map();
    } else if (this.#deferred) {
      const requests = this.#deferred;
      this.#deferred = undefined;
      for (const [id, method] of requests) this.#receive({ id, method });
    }
  }

  #receive(msg) {
    if (!msg || Array.isArray(msg) || typeof msg !== 'object') throw failure('invalid_response');
    const { id, method, params } = msg;
    if (id !== undefined && !validId(id)) throw failure('invalid_response');
    if (typeof method === 'string') {
      if (id === undefined) {
        if (method === 'v4/conversation/frame') this.#onWire(params);
        return;
      }
      // The broker races the legacy request against v4/command. A legacy
      // response (including an error) would settle it ahead of the user.
      if (method === 'interaction/requestPermission' || method === 'interaction/requestUserInput') return;
      if (this.#deferred) {
        if (this.#deferred.size >= 16 && !this.#deferred.has(id)) throw failure('invalid_response');
        this.#deferred.set(id, method);
        return;
      }
      if (method === 'session/requestRuntimePreferences') {
        this.#write({ id, result: { nativeSearchEnhancementsEnabled: true } });
      } else if (method === 'session/readReplyLanguage') {
        this.#write({ id, result: { language: null } });
      } else {
        this.#write({ id, error: { code: -32601, message: 'Method not found' } });
      }
      return;
    }
    if (id === undefined || Object.hasOwn(msg, 'error') === Object.hasOwn(msg, 'result')) {
      throw failure('invalid_response');
    }
    this.#pending.get(id)?.(Object.hasOwn(msg, 'error') ? nativeFailure(msg.error) : null, msg.result);
  }

  async call(method, params, { signal, timeoutMs = 30000, onResult } = {}) {
    if (this.#closed || this.#pending.size >= 64) throw failure('unavailable');
    if (signal?.aborted) throw failure('cancelled');
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) return reject(error);
        // The ACK and its first frame can arrive in the same stdout chunk.
        // Bind the subscription synchronously before the next line is read.
        try {
          onResult?.(value);
          resolve(value);
        } catch {
          reject(failure('invalid_response'));
        }
      };
      const abort = () => finish(failure('cancelled'));
      const timer = setTimeout(() => finish(failure('timeout')), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      this.#pending.set(id, finish);
      try { this.#write({ id, method, params }); }
      catch (err) { finish(failure(err?.code === 'payload_too_large' ? err.code : 'unavailable')); }
    });
  }

  #stop(code) {
    if (this.#closed) return;
    this.#closed = true;
    this.#deferred = undefined;
    for (const finish of this.#pending.values()) finish(failure(code));
    const child = this.#child;
    child.stdin.end();
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const term = setTimeout(() => child.kill('SIGTERM'), 1000);
    const kill = setTimeout(() => child.kill('SIGKILL'), 3500);
    this.exited.then(() => { clearTimeout(term); clearTimeout(kill); });
  }

  close() {
    this.#stop('cancelled');
    return this.exited;
  }
}

// Physical wire v3 carries V4 topic frames. One in-order stream per
// subscription, with a bounded, checksummed assembly for large snapshots.
export class TopicFrames {
  #partial;
  #last = 0;
  #timeout;

  constructor(onGap) { this.onGap = onGap; }

  clear() {
    clearTimeout(this.#timeout);
    this.#partial = undefined;
  }

  decode(wire) {
    const { logicalFrameOrdinal: ordinal, logicalFrameId: id } = wire;
    if (wire.wireVersion !== 3 || !Number.isSafeInteger(ordinal) || ordinal < 1) {
      throw failure('invalid_response');
    }
    if (ordinal <= this.#last) return;
    let frame;
    if (wire.kind === 'complete') {
      frame = wire.frame;
    } else if (wire.kind === 'fragment') {
      const { fragmentIndex: index, fragmentCount: count, logicalBytes, checksum } = wire;
      if (!Number.isSafeInteger(count) || count < 1 || count > 1024 ||
          !Number.isSafeInteger(index) || index < 0 || index >= count ||
          !Number.isSafeInteger(logicalBytes) || logicalBytes < count || logicalBytes > maxLine ||
          checksum?.algorithm !== 'crc32' || typeof wire.dataBase64 !== 'string') {
        throw failure('invalid_response');
      }
      if (!this.#partial) {
        this.#partial = { ordinal, id, count, logicalBytes, crc: checksum.value, chunks: [], size: 0 };
        this.#timeout = setTimeout(() => { this.clear(); this.onGap(); }, 30000);
      }
      const p = this.#partial;
      if (p.ordinal !== ordinal || p.id !== id || p.count !== count ||
          p.logicalBytes !== logicalBytes || p.crc !== checksum.value) throw failure('invalid_response');
      const bytes = Buffer.from(wire.dataBase64, 'base64');
      if (!bytes.length || bytes.toString('base64') !== wire.dataBase64) throw failure('invalid_response');
      if (index < p.chunks.length && p.chunks[index].equals(bytes)) return;
      if (index !== p.chunks.length || p.size + bytes.length > logicalBytes) throw failure('invalid_response');
      p.chunks.push(bytes);
      p.size += bytes.length;
      if (p.chunks.length < count) return;
      const data = Buffer.concat(p.chunks);
      if (data.length !== logicalBytes || crc32(data).toString(16).padStart(8, '0') !== p.crc) {
        throw failure('invalid_response');
      }
      frame = JSON.parse(decoder.decode(data));
    }
    this.clear();
    if (frame?.topic !== wire.topic || frame.subscriptionId !== wire.subscriptionId ||
        !Number.isSafeInteger(frame.fromSeq) || !Number.isSafeInteger(frame.toSeq) ||
        frame.fromSeq < 0 || frame.toSeq < frame.fromSeq) throw failure('invalid_response');
    this.#last = ordinal;
    return frame;
  }
}

// A subscription's ACK contains no snapshot. The following notification can
// arrive before the call's Promise settles, so install its receiver first.
export class Subscription {
  #frames = new TopicFrames(() => this.#gap());
  #pending;
  #loading;
  #seq = -1;
  #epoch;
  #id;
  #closed = false;

  constructor(rpc, params, apply, fail) {
    this.rpc = rpc;
    this.params = params;
    this.apply = apply;
    this.fail = fail;
  }

  get target() {
    return { topic: this.params.topic, connectionId: this.params.connectionId, subscriptionId: this.#id };
  }

  refresh() {
    if (!this.#loading) {
      this.#loading = this.#load().finally(() => { this.#loading = undefined; });
    }
    return this.#loading;
  }

  async #load() {
    if (this.#closed) throw failure('unavailable');
    const first = !this.#id;
    const method = first ? 'v4/conversation/subscribe' : 'v4/conversation/resync';
    const params = first ? this.params : { ...this.target, base: null, forceSnapshot: true };
    const pending = this.#pending = Promise.withResolvers();
    const timer = setTimeout(() => pending.reject(failure('timeout')), 60000);
    this.#frames.clear();
    try {
      const ack = this.rpc.call(method, params, {
        timeoutMs: 60000,
        onResult: ({ ack }) => {
          if (ack.mode !== 'snapshot' || !ack.subscriptionId || !ack.logEpoch ||
              (!first && ack.subscriptionId !== this.#id)) throw failure('invalid_response');
          this.#id = ack.subscriptionId;
          this.#epoch = ack.logEpoch;
          pending.ready = true;
        },
      });
      await Promise.all([ack, pending.promise]);
    } finally {
      clearTimeout(timer);
      if (this.#pending === pending) this.#pending = undefined;
    }
  }

  #gap() {
    if (this.#closed) return;
    if (this.#pending) {
      this.#pending.reject(failure('invalid_response'));
      return;
    }
    // A gap can follow the initial snapshot in the very same read.
    if (this.#loading) {
      this.#loading.then(() => this.#gap(), this.fail);
      return;
    }
    this.refresh().catch(this.fail);
  }

  receive(wire) {
    if (this.#closed || !this.#id || wire.subscriptionId !== this.#id ||
        (this.#pending && !this.#pending.ready)) return;
    let frame;
    try { frame = this.#frames.decode(wire); }
    catch { return this.#gap(); }
    if (!frame) return;
    const { fromSeq, toSeq, payload } = frame;
    if (payload?.kind === 'snapshot') {
      if (payload.snapshot?.logEpoch !== this.#epoch) return this.#gap();
      if (!this.#pending && toSeq <= this.#seq) return;
    } else {
      if (this.#pending || toSeq <= this.#seq) return;
      if (fromSeq !== this.#seq || payload?.kind !== 'deltas' || !Array.isArray(payload.deltas)) {
        return this.#gap();
      }
    }
    this.#seq = toSeq;
    try {
      this.apply(payload);
      this.#pending?.resolve();
      this.#pending = undefined;
    } catch (error) {
      const reason = failure(error?.code === 'outcome_unknown' ? error.code : 'invalid_response');
      if (this.#pending) this.#pending.reject(reason);
      else this.fail(reason);
    }
  }

  close(reason = failure('cancelled')) {
    this.#closed = true;
    this.#frames.clear();
    this.#pending?.reject(reason);
  }
}
