import childProcess from 'node:child_process';
import { isAbsolute } from 'node:path';
import { crc32 } from 'node:zlib';
import { superviseStdio } from './rpc.mjs';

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
const maxPickerDrain = 64 * 1024 * 1024;
const rpcTimeoutMs = 30_000;
const decoder = new TextDecoder('utf-8', { fatal: true });
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 256);

// The native reader calls toString('utf8') on each pipe chunk independently.
// Escape UTF-16 code units (including both halves of a surrogate pair) so any
// byte boundary is safe. Bound the replacement work before joining the line.
function encodeLine(message) {
  const json = JSON.stringify(message);
  if (json.length >= maxLine) throw failure('payload_too_large');
  if (!/[^\x00-\x7f]/.test(json)) return json + '\n';
  const escape = unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0');
  const block = 16384;
  let line = '';
  for (let i = 0; i < json.length; i += block) {
    line += json.slice(i, i + block).replace(/[^\x00-\x7f]/g, escape);
    // ASCII length is the wire byte count. Reserve one byte for LF.
    if (line.length >= maxLine) throw failure('payload_too_large');
  }
  return line + '\n';
}

// A compatibility resume returns the full history, including inline images.
// Keep JSON syntax, escapes and UTF-8 intact for validation, eliding only long
// ASCII runs inside strings. Never deliver the compacted value to a caller.
class PickerDrain {
  #buffer;
  #length = 0;
  #quoted = false;
  #escaped = false;
  #run = 0;

  constructor(pending, buffer, length, part) {
    // Match the native serializer's success prefix exactly, including the
    // numeric ID and its delimiter. An ID in a nested field cannot opt in.
    const previous = buffer.subarray(0, length);
    const header = Buffer.concat([previous, part], 48).toString('latin1');
    const match = /^\{"id":([1-9]\d{0,15}),"result":\{/.exec(header);
    this.id = Number(match?.[1]);
    if (!pending.get(this.id)?.optionalModelPicker) throw failure('invalid_response');

    // Compaction only removes bytes, so the write cursor can never overtake
    // the reader. Reuse the accumulated line instead of retaining two copies.
    this.#buffer = buffer.length === maxLine ? buffer : Buffer.allocUnsafe(maxLine);
    this.append(previous);
    this.append(part);
  }

  append(bytes) {
    for (const byte of bytes) {
      if (this.#quoted && !this.#escaped && byte >= 32 && byte < 128 && byte !== 34 && byte !== 92) {
        // Keep more than a complete \uXXXX escape across arbitrary chunks.
        if (++this.#run > 256) continue;
      } else {
        this.#run = 0;
        if (this.#escaped) this.#escaped = false;
        else if (byte === 34) this.#quoted = !this.#quoted;
        else if (this.#quoted && byte === 92) this.#escaped = true;
      }
      if (this.#length === maxLine) throw failure('invalid_response');
      this.#buffer[this.#length++] = byte;
    }
  }

  validate() {
    const msg = JSON.parse(decoder.decode(this.#buffer.subarray(0, this.#length)));
    if (msg.id !== this.id || Object.keys(msg).length !== 2 || !msg.result ||
        typeof msg.result !== 'object' || Array.isArray(msg.result)) throw failure('invalid_response');
  }
}

export class ZCodeRpc {
  #child;
  #seq = 0;
  #pending = new Map();
  #io;
  #onWire;
  #onState;
  #deferred;
  #drain;
  #picker;

  constructor({ command, args, env, cwd, signal }, onWire, onState) {
    if (!isAbsolute(command) || !isAbsolute(cwd)) throw failure('invalid_host_binary');
    if (signal?.aborted) throw failure('cancelled');
    this.#onWire = onWire;
    this.#onState = onState;
    try {
      this.#child = childProcess.spawn(command, args, {
        cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      throw failure('unavailable');
    }
    // LF is the only delimiter. Decode after joining to preserve split UTF-8.
    let buffer = Buffer.alloc(0), size = 0;
    const append = part => {
      const offset = size;
      size += part.length;
      if (size > maxPickerDrain) throw failure('invalid_response');
      if (this.#drain) return this.#drain.append(part);
      if (size > maxLine) {
        this.#drain = new PickerDrain(this.#pending, buffer, offset, part);
        buffer = Buffer.alloc(0);
        return;
      }
      if (size > buffer.length) {
        const capacity = Math.min(maxLine, Math.max(4096, size, buffer.length * 2));
        const next = Buffer.allocUnsafe(capacity);
        buffer.copy(next, 0, 0, offset);
        buffer = next;
      }
      part.copy(buffer, offset);
    };
    const onData = chunk => {
      try {
        for (let start = 0; start < chunk.length && !this.#io.closed;) {
          const end = chunk.indexOf(10, start);
          append(chunk.subarray(start, end < 0 ? chunk.length : end));
          if (end < 0) break;
          if (this.#drain) {
            this.#drain.validate();
            const { id } = this.#drain;
            this.#drain = undefined;
            this.#pending.get(id).finish(failure('payload_too_large'));
          } else if (size) this.#receive(JSON.parse(decoder.decode(buffer.subarray(0, size))));
          if (buffer.length > 65536) buffer = Buffer.alloc(0);
          size = 0;
          start = end + 1;
        }
      } catch {
        this.#io.stop('invalid_response');
      }
    };
    this.#io = superviseStdio(this.#child, {
      signal, onData,
      onStop:code => {
        buffer = Buffer.alloc(0);
        this.#drain = undefined;
        this.#deferred = this.#onWire = this.#onState = undefined;
        for (const { finish } of this.#pending.values()) finish(failure(code));
      },
    });
    this.exited = this.#io.exited;
  }

  #write(message, onDispatch) {
    if (!this.#io.writable) throw failure('unavailable');
    const line = encodeLine(message);
    if (this.#child.stdin.writableLength + line.length > 2 * maxLine) throw failure('unavailable');
    this.#child.stdin.write(line);
    onDispatch?.();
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
        else if (method === 'state.updated') this.#onState?.(params);
        return;
      }
      if (!this.#io.writable) return;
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
    this.#pending.get(id)?.finish(Object.hasOwn(msg, 'error') ? nativeFailure(msg.error) : null, msg.result);
  }

  // Only the caller's wait expires early. Keep the native request ID and
  // its original deadline so even a partial, oversized reply is validated
  // before reading the next frame. A late picker can still update the UI.
  async modelPicker(params, { signal, waitMs, onResult }) {
    if (signal?.aborted || waitMs <= 0) return;
    const picker = this.#picker = this.call('session/resume', params, {optionalModelPicker:true, onResult});
    const clear = () => { if (this.#picker === picker) this.#picker = undefined; };
    picker.then(clear,clear);
    return this.waitForModels({signal, waitMs});
  }

  // A directory opened immediately after session creation can join the
  // original request. Leaving that directory never cancels the native read.
  async waitForModels({signal, waitMs}) {
    const picker = this.#picker;
    if (!picker || signal?.aborted || waitMs <= 0) return;
    const waiting = Promise.withResolvers();
    const release = () => waiting.resolve();
    const timer = waitMs < rpcTimeoutMs ? setTimeout(release, waitMs).unref() : undefined;
    signal?.addEventListener('abort', release, { once: true });
    try {
      await Promise.race([picker, waiting.promise]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', release);
    }
  }

  // Keep listening for the original ACK while checking the native inbox.
  // Both reads cover the same command and share the former 60s + 30s limit.
  async command(envelope, {onDispatch, remainingMs = Infinity} = {}) {
    const timeoutMs = Math.min(90_000, remainingMs);
    if (timeoutMs <= 0) throw failure('timeout');
    const {sessionId, commandId} = envelope;
    const stop = new AbortController();
    const {signal} = stop;
    const receipt = Promise.withResolvers();
    const check = setTimeout(async () => {
      try {
        const {results} = await this.call('v4/commands/query', {
          commands:[{sessionId, commandId}],
        }, {signal});
        const ack = results.find(({key}) => key?.commandId === commandId && key.sessionId === sessionId)?.result;
        if (ack?.commandId === commandId && Number.isSafeInteger(ack.revisionAtDecision) &&
            ['accepted','duplicate','noop','rejected','stale','failed'].includes(ack.status)) receipt.resolve(ack);
      } catch {
        // An unavailable inbox or an incomplete record cannot settle a write.
      }
    }, Math.floor(timeoutMs * 2 / 3)).unref();
    try {
      const direct = this.call('v4/command', envelope, {signal, timeoutMs, onDispatch});
      return await Promise.race([direct, receipt.promise]);
    } catch (error) {
      if (error.code === 'timeout') throw failure('outcome_unknown');
      throw error;
    } finally {
      clearTimeout(check);
      stop.abort();
    }
  }

  async call(method, params, { signal, timeoutMs = rpcTimeoutMs, onResult, onDispatch, optionalModelPicker } = {}) {
    if (!this.#io.writable || this.#pending.size >= 64) throw failure('unavailable');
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
      const expire = code => {
        finish(failure(code));
        // An unfinished oversized line cannot outlive its sole exemption.
        if (this.#drain?.id === id) this.#io.stop('invalid_response');
      };
      const abort = () => expire('cancelled');
      const timer = setTimeout(() => expire('timeout'), timeoutMs).unref();
      signal?.addEventListener('abort', abort, { once: true });
      this.#pending.set(id, {
        finish, optionalModelPicker: method === 'session/resume' && optionalModelPicker === true,
      });
      try { this.#write({ id, method, params }, onDispatch); }
      catch (err) { finish(failure(err?.code === 'payload_too_large' ? err.code : 'unavailable')); }
    });
  }

  close() {
    this.#io.stop('cancelled');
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
        this.#timeout = setTimeout(() => { this.clear(); this.onGap(); }, 30000).unref();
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
    const timer = setTimeout(() => pending.reject(failure('timeout')), 60000).unref();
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
