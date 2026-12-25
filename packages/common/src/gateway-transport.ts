import { gatewayRequestBudgetMs } from './gateway-deadlines.js';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { isInteger, isNonEmptyString, isRecord, type JsonValue } from './json.js';
import {
  FrameDecoder,
  FrameReader,
  GATEWAY_CAPABILITIES,
  GATEWAY_PROTOCOL,
  GATEWAY_PROTOCOL_VERSIONS,
  GatewayError,
  HELLO_FRAME_LIMIT,
  MAX_RPC_IN_FLIGHT,
  REPLY_FRAME_LIMIT,
  REQUEST_FRAME_LIMIT,
  asGatewayError,
  decodeHelloAck,
  decodeReply,
  encodeGatewayFrame,
  encodeHello,
  encodeRequest,
  isGatewayError,
} from './gateway-wire.js';

/** Default for non-session calls, in milliseconds. R3 budgets depend on the operation. */
export const DEFAULT_GATEWAY_TIMEOUT_MS = 15_000;
/** Default time allowed for spawn plus Hello, in milliseconds. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/** Default grace period before an owned Gateway is force-killed. */
export const DEFAULT_GATEWAY_SHUTDOWN_MS = 7_500;
/**
 * Grace period used when a connect attempt never reached readiness. Nothing is
 * owed a graceful shutdown at that point, so the failed child is killed
 * promptly instead of consuming the full shutdown budget.
 */
export const FAILED_CONNECT_SHUTDOWN_MS = 500;

/** One bidirectional stream pair supplied by an attached Gateway. */
export interface GatewayStreams {
  /** Bytes arriving from the Gateway. */
  readonly readable: Readable;
  /** Bytes sent to the Gateway. */
  readonly writable: Writable;
}

/** Attachment hook for a Gateway somebody else owns. */
export interface GatewayAttach {
  /** Authenticated requester endpoint ID, when known. */
  readonly identity?: string;
  /** Authenticated Gateway endpoint ID for scoped submission recovery. */
  readonly address?: string;
  /** Open one bidirectional stream for one RPC. */
  open(): Promise<GatewayStreams>;
  /** Detach this link without stopping the external Gateway. */
  dispose?(): Promise<void>;
}

/** How to reach a Gateway: an owned process or an attached endpoint. */
export interface GatewayTransportOptions {
  /** Executable that bridges to a Gateway over length-prefixed stdio frames. */
  readonly gatewayCommand?: string;
  readonly gatewayArgs?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Attached endpoint; mutually exclusive with gatewayCommand. */
  readonly attach?: GatewayAttach;
  /** Authenticated endpoint identity; receipts are addressed to it. */
  readonly identity?: string;
  /** Capabilities to require during the Hello. */
  readonly capabilities?: readonly string[];
  /** Override operation-specific defaults for all requests. A per-call timeout takes precedence. */
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  /** Simultaneous RPCs one link may carry. */
  readonly maxPendingCalls?: number;
  /** Bounded write queue in front of an owned Gateway. */
  readonly maxWriteQueue?: number;
  readonly onDiagnostic?: (line: string) => void;
}

/** Per-call controls understood by every Gateway operation. */
export interface GatewayCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly submissionScope?: string;
  /** Bind a read to an existing Hello. A lost link must not trigger a launch. */
  readonly linkedSession?: GatewaySessionInfo;
}

/** Stable Iroh endpoints reported by the authenticated Gateway attachment. */
export function dshSubmissionScope(session: { readonly identity?: string | undefined; readonly address?: string | undefined }): string | undefined {
  const endpointId = /^[a-f0-9]{64}$/;
  if (!session.identity || !session.address || !endpointId.test(session.identity) || !endpointId.test(session.address)) {
    return undefined;
  }
  return session.identity + '/' + session.address;
}

/** Negotiated link facts. */
export interface GatewaySessionInfo {
  readonly revision: string;
  readonly capabilities: readonly string[];
  readonly identity: string | undefined;
  /** Peer address supplied by the authenticated attachment or announced during owned readiness. */
  readonly address: string | undefined;
}
/** Link state machine. */
export type GatewayTransportState = 'idle' | 'connecting' | 'ready' | 'disconnected' | 'closed';

/** One frame exchange with an endpoint. */
interface GatewayEndpoint {
  readonly owned: boolean;
  readonly identity: string | undefined;
  readonly address: string | undefined;
  exchange(text: string, limit: number, options: { timeoutMs: number; signal?: AbortSignal }): Promise<string>;
  dispose(failure?: GatewayError, graceMs?: number): Promise<void>;
  readonly closed: boolean;
}

/** Request identity: printable and space-free, as Core keys it. */
const REQUEST_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Workspace identity shape. */
const WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function abortError(signal: AbortSignal | undefined, label: string): GatewayError | undefined {
  if (signal?.aborted !== true) return undefined;
  return new GatewayError('aborted', label + ' was aborted');
}

/** Read the optional endpoint facts announced by the owned Gateway. */
function readReadiness(frame: string): Partial<Pick<GatewaySessionInfo, 'address' | 'identity'>> {
  try {
    const parsed: unknown = JSON.parse(frame);
    if (!isRecord(parsed)) return {};
    const address = parsed.address ?? parsed.endpoint ?? parsed.endpoint_address;
    const identity = parsed.identity;
    return {
      address: typeof address === 'string' && address.length > 0 ? address : undefined,
      identity: typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity) ? identity : undefined,
    };
  } catch {
    return {};
  }
}

/** Node turns delays above the signed 32-bit timer limit into a 1 ms timeout. */
function attachedTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(value, 2_147_483_647) : fallback;
}

function remainingTime(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new GatewayError('timeout', 'Gateway call timed out');
  return remaining;
}

/** Stop waiting without cancelling a shared connect or an external detach. */
async function waitForAttachment<T>(pending: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    const abort = abortError(signal, 'Gateway connect');
    if (abort !== undefined) throw abort;
    timer = setTimeout(() => reject(new GatewayError('timeout', 'Gateway attachment timed out')), remainingTime(deadline));
    onAbort = () => reject(new GatewayError('aborted', 'Gateway connect was aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, interrupted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
  }
}

/** Release only this RPC's stream directions. Never end a late request with a write. */
function discardStreams(streams: GatewayStreams): void {
  for (const stream of new Set([streams.readable, streams.writable])) {
    if (stream.closed && !stream.errored) continue;
    try {
      // A pending write or a custom _destroy may still report an error.
      const ignore = (): void => {};
      stream.once('error', ignore);
      stream.once('close', () => stream.removeListener('error', ignore));
      stream.destroy();
    } catch {
      // A failed stream must not prevent cleanup of its other direction.
    }
  }
}

/** One deadline covers opening the stream, writing the request and reading the reply. */
async function exchangeAttachedFrame(
  attach: GatewayAttach,
  pending: Set<(error: GatewayError) => void>,
  text: string,
  limit: number,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const deadline = Date.now() + options.timeoutMs;
  const bytes = encodeGatewayFrame(text, REQUEST_FRAME_LIMIT);
  const reader = new FrameReader(limit);
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    let streams: GatewayStreams | undefined;
    const cleanup = (): void => {
      streams?.readable.removeListener('data', onData);
      streams?.readable.removeListener('end', onEnd);
      streams?.readable.removeListener('error', onError);
      streams?.writable.removeListener('error', onWriteError);
      pending.delete(fail);
      clearTimeout(timer);
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort);
    };
    const succeed = (frame: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(frame);
    };
    const fail = (error: GatewayError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
      if (streams !== undefined) discardStreams(streams);
    };
    function onData(chunk: Buffer | string): void {
      if (Date.now() >= deadline) return onTimeout();
      try {
        const frame = reader.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        if (frame !== undefined) succeed(frame);
      } catch (error) {
        fail(asGatewayError(error));
      }
    }
    function onEnd(): void {
      try {
        reader.finish();
      } catch (error) {
        fail(asGatewayError(error));
        return;
      }
      fail(new GatewayError('invalid_request', 'Gateway stream ended without a frame'));
    }
    function onError(error: Error): void {
      fail(new GatewayError('disconnected', 'Gateway stream failed: ' + error.message, { cause: error }));
    }
    function onWriteError(error: Error): void {
      fail(new GatewayError('disconnected', 'Cannot write Gateway frame: ' + error.message, { cause: error }));
    }
    function onAbort(): void {
      fail(new GatewayError('aborted', 'Gateway call was aborted'));
    }
    function onTimeout(): void {
      fail(new GatewayError('timeout', 'Gateway call timed out after ' + options.timeoutMs + 'ms'));
    }
    const timer = setTimeout(onTimeout, remainingTime(deadline));
    pending.add(fail);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    async function open(): Promise<void> {
      const opened = await attach.open();
      if (settled) {
        discardStreams(opened);
        return;
      }
      streams = opened;
      // A promise continuation can run before an already due timer.
      if (Date.now() >= deadline) return onTimeout();
      opened.readable.on('error', onError);
      opened.writable.on('error', onWriteError);
      opened.readable.on('end', onEnd);
      opened.readable.on('data', onData);
      if (settled) return;
      opened.writable.end(Buffer.from(bytes), (error?: Error | null) => {
        if (error != null) onWriteError(error);
      });
    }
    void open().catch(error => {
      if (!settled) fail(asGatewayError(error));
    });
  });
}

/**
 * Attached endpoint: one fresh stream per RPC, as the wire prescribes.
 *
 * Nothing about the external Gateway is owned here, so dispose only detaches.
 */
class AttachedExchange implements GatewayEndpoint {
  readonly #attach: GatewayAttach;
  readonly #onLost: (error: GatewayError) => void;
  readonly #shutdownMs: number;
  readonly #pending = new Set<(error: GatewayError) => void>();
  #closed = false;

  constructor(attach: GatewayAttach, onLost: (error: GatewayError) => void, shutdownMs?: number) {
    this.#attach = attach;
    this.#onLost = onLost;
    this.#shutdownMs = shutdownMs === 0 ? 0 : attachedTimeout(shutdownMs, DEFAULT_GATEWAY_SHUTDOWN_MS);
  }

  get owned(): boolean {
    return false;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get identity(): string | undefined {
    return this.#attach.identity;
  }

  get address(): string | undefined {
    return this.#attach.address;
  }

  async exchange(
    text: string,
    limit: number,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    if (this.#closed) throw new GatewayError('disconnected', 'Gateway link is closed');
    const abort = abortError(options.signal, 'Gateway call');
    if (abort !== undefined) throw abort;
    try {
      return await exchangeAttachedFrame(this.#attach, this.#pending, text, limit, options);
    } catch (error) {
      const failure = asGatewayError(error);
      if (failure.code === 'disconnected' && !this.#closed) this.#onLost(failure);
      throw failure;
    }
  }

  async dispose(failure = new GatewayError('closed', 'Gateway transport closed'), graceMs = this.#shutdownMs): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const cancel of this.#pending) cancel(failure);
    try {
      const deadline = Date.now() + Math.min(graceMs, this.#shutdownMs);
      const detach = this.#attach.dispose?.();
      if (detach !== undefined) await waitForAttachment(detach, deadline);
    } catch {
      // Detaching is best effort: the external Gateway owes us nothing.
    }
  }
}

interface OwnedWaiter {
  resolve: (frame: string) => void;
  reject: (error: Error) => void;
}

/**
 * Release the parent's pipe ends after an owned child is gone.
 *
 * A grandchild may still hold the inherited descriptors, so ending the pipes
 * here is purely local bookkeeping; it never waits for the other side.
 */
function destroyStdio(child: ChildProcessWithoutNullStreams): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      stream.destroy();
    } catch {
      // A stream that already failed has nothing left to release.
    }
  }
}

/**
 * Owned Gateway child process speaking length-prefixed frames on stdio.
 *
 * The single pipe serializes calls: requests are written in order and replies
 * arrive in order, so the endpoint keeps a FIFO of waiters and a bounded write
 * queue. Readiness is the first frame the child writes.
 */
class OwnedExchange implements GatewayEndpoint {
  readonly #options: GatewayTransportOptions;
  readonly #onLost: (error: GatewayError) => void;
  #child: ChildProcessWithoutNullStreams | undefined;
  #waiters = new Map<number,OwnedWaiter>();
  #sent = 0;
  #received = 0;
  readonly #tagged: boolean;
  #decoder: FrameDecoder;
  #closed = false;
  #lost: GatewayError | undefined;
  #address: string | undefined;
  #identity: string | undefined;
  #ready: { resolve: () => void; reject: (error: Error) => void } | undefined;
  #readyDone = false;

  constructor(options: GatewayTransportOptions, onLost: (error: GatewayError) => void) {
    this.#options = options;
    this.#tagged = options.env?.ROVEWIRE_BRIDGE_TAGGED === '1';
    this.#decoder = new FrameDecoder(REPLY_FRAME_LIMIT + (this.#tagged ? 8 : 0));
    this.#onLost = onLost;
  }

  get owned(): boolean {
    return true;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get identity(): string | undefined {
    return this.#identity ?? this.#options.identity;
  }

  get address(): string | undefined {
    return this.#address;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** Spawn the child and consume its readiness frame. */
  async start(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const command = this.#options.gatewayCommand;
    if (command === undefined || command.trim().length === 0) {
      throw new GatewayError('gateway_unavailable', 'No Gateway command is configured');
    }
    const abort = abortError(signal, 'Gateway connect');
    if (abort !== undefined) throw abort;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, [...(this.#options.gatewayArgs ?? [])], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...(this.#options.cwd === undefined ? {} : { cwd: this.#options.cwd }),
        ...(this.#options.env === undefined ? {} : { env: { ...process.env, ...this.#options.env } }),
      });
    } catch (error) {
      throw new GatewayError('gateway_unavailable', 'Cannot spawn Gateway: ' + String(error), { cause: error });
    }
    this.#child = child;
    child.stdout.on('data', (chunk: Buffer) => this.#onStdout(chunk));
    let diagnosticTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const lines = (diagnosticTail + chunk).split('\n');
      diagnosticTail = (lines.pop() ?? '').slice(-8192);
      for (const line of lines) {
        const trimmed = line.trimEnd();
        if (trimmed.length > 0) this.#options.onDiagnostic?.(trimmed);
      }
    });
    child.stderr.on('end', () => {
      if (diagnosticTail.trimEnd()) this.#options.onDiagnostic?.(diagnosticTail.trimEnd());
    });
    child.on('error', (error: Error) => {
      this.#markLost('Gateway process failed: ' + error.message);
    });
    child.on('exit', (code, signal2) => {
      this.#markLost('Gateway process exited (code=' + String(code) + ', signal=' + String(signal2) + ')');
    });
    child.stdin.on('error', (error: Error) => {
      this.#options.onDiagnostic?.('Gateway stdin error: ' + error.message);
    });
    await this.#awaitReady(timeoutMs, signal);
  }

  async exchange(
    text: string,
    limit: number,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    if (this.#closed) throw new GatewayError('closed', 'Gateway transport is closed');
    const lost = this.#lost;
    if (lost !== undefined) throw lost;
    const abort = abortError(options.signal, 'Gateway call');
    if (abort !== undefined) throw abort;
    const child = this.#child;
    if (child === undefined) throw new GatewayError('disconnected', 'Gateway process is not running');
    const maxQueue = this.#options.maxWriteQueue ?? MAX_RPC_IN_FLIGHT;
    if (this.#waiters.size >= maxQueue) {
      throw new GatewayError('backpressure', 'Gateway write queue is full (' + String(maxQueue) + ' pending)');
    }
    const bytes = encodeGatewayFrame(text, REQUEST_FRAME_LIMIT);
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const entry: OwnedWaiter = {
        resolve: (frame: string): void => succeed(frame),
        reject: (error: Error): void => fail(error),
      };
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const succeed = (frame: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(frame);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        // Keep the FIFO slot until its reply arrives. A timeout or abort
        // cannot give the next caller this request's reply.
        reject(error);
      };
      function onAbort(): void {
        fail(new GatewayError('aborted', 'Gateway call was aborted'));
      }
      if (options.timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(new GatewayError('timeout', 'Gateway call timed out after ' + options.timeoutMs + 'ms'));
        }, options.timeoutMs);
        timer.unref();
      }
      if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true });
      this.#waiters.set(this.#sent++ >>> 0, entry);
      child.stdin.write(Buffer.from(bytes), (error?: Error | null) => {
        if (error !== null && error !== undefined) {
          this.#markLost('Cannot write Gateway frame: ' + error.message);
        }
      });
    });
  }

  /**
   * Stop the owned child within a bounded time.
   *
   * Waiting for `close` is wrong: a grandchild that inherited the piped stdio
   * keeps the pipe descriptors open after the direct child is gone, so `close`
   * may never fire. The `exit` event is the process-level fact we actually
   * need; after it, the transport destroys its own pipe ends so they cannot
   * hold the host event loop. A last-resort timeout keeps the whole method
   * bounded even when the platform never reports `exit`.
   */
  async dispose(failure = new GatewayError('closed', 'Gateway transport closed'), graceOverride?: number): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(failure);
    const child = this.#child;
    this.#child = undefined;
    if (child === undefined) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      destroyStdio(child);
      return;
    }
    const grace = graceOverride ?? this.#options.shutdownTimeoutMs ?? DEFAULT_GATEWAY_SHUTDOWN_MS;
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      // Spawn failures (ENOENT and similar) emit `error` without `exit`.
      child.once('error', () => resolve());
    });
    try {
      child.stdin.end();
    } catch {
      // The child may already have closed its end.
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already reaped.
      }
    }, grace);
    timer.unref();
    const deadline = new Promise<void>((resolve) => {
      const guard = setTimeout(resolve, grace + 1_000);
      guard.unref();
    });
    await Promise.race([exited, deadline]);
    clearTimeout(timer);
    destroyStdio(child);
  }

  #awaitReady(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.#readyDone) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#ready = undefined;
              reject(new GatewayError('timeout', 'Gateway did not announce readiness within ' + String(timeoutMs) + 'ms'));
            }, timeoutMs)
          : undefined;
      timer?.unref();
      const onAbort = (): void => {
        this.#ready = undefined;
        reject(new GatewayError('aborted', 'Gateway connect was aborted'));
      };
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });
      this.#ready = {
        resolve: (): void => {
          if (timer !== undefined) clearTimeout(timer);
          if (signal !== undefined) signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (error: Error): void => {
          if (timer !== undefined) clearTimeout(timer);
          if (signal !== undefined) signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
    });
  }

  #onStdout(chunk: Buffer): void {
    let frames: string[];
    try {
      frames = this.#decoder.push(chunk);
    } catch (error) {
      this.#markLost(asGatewayError(error).message);
      return;
    }
    for (const frame of frames) this.#absorb(frame);
  }

  #absorb(frame: string): void {
    if (!this.#readyDone) {
      this.#readyDone = true;
      const { address, identity } = readReadiness(frame);
      this.#address = address;
      this.#identity = identity;
      const ready = this.#ready;
      this.#ready = undefined;
      ready?.resolve();
      return;
    }
    // Hello has sequence zero and is always untagged. Keep timed-out
    // positions reserved until the corresponding late frame is consumed.
    let id = this.#received++ >>> 0;
    if (this.#tagged && this.#received > 1) {
      if (!/^[0-9a-f]{8}/.test(frame)) {
        this.#markLost('Missing bridge reply sequence');
        return;
      }
      id = Number.parseInt(frame.slice(0,8),16);
      frame = frame.slice(8);
    }
    const waiter = this.#waiters.get(id);
    this.#waiters.delete(id);
    if (waiter !== undefined) {
      waiter.resolve(frame);
      return;
    }
    this.#options.onDiagnostic?.('Discarded unsolicited Gateway frame');
  }

  #markLost(reason: string): GatewayError {
    if (this.#lost !== undefined) return this.#lost;
    const failure = new GatewayError('disconnected', reason);
    this.#lost = failure;
    const ready = this.#ready;
    this.#ready = undefined;
    ready?.reject(failure);
    this.#failAll(failure);
    this.#onLost(failure);
    return failure;
  }

  #failAll(error: GatewayError): void {
    for (const waiter of this.#waiters.values()) waiter.reject(error);
    this.#waiters.clear();
  }
}

/**
 * Gateway transport over an owned child process or an attached endpoint.
 *
 * One transport owns at most one live link. Calling connect twice returns the
 * same session; a lost link fails every pending call with disconnected and
 * leaves the transport ready for a fresh connect, which is what incremental
 * reconnect needs.
 */
export class GatewayTransport {
  readonly #options: GatewayTransportOptions;
  #endpoint: GatewayEndpoint | undefined;
  #retiring: Promise<void> | undefined;
  #state: GatewayTransportState = 'idle';
  #session: GatewaySessionInfo | undefined;
  #connecting: Promise<GatewaySessionInfo> | undefined;
  #diagnostics: string[] = [];
  #closed = false;
  #inFlight = 0;

  constructor(options: GatewayTransportOptions) {
    if (options.attach !== undefined && options.gatewayCommand !== undefined) {
      throw new GatewayError(
        'ingress_rejected',
        'Configure either gatewayCommand (owned) or attach (attached), not both',
      );
    }
    if (options.attach === undefined && options.gatewayCommand === undefined) {
      throw new GatewayError('gateway_unavailable', 'Either gatewayCommand or attach must be configured');
    }
    this.#options = options;
  }

  /** Link state. */
  get state(): GatewayTransportState {
    return this.#state;
  }

  /** True when this transport spawned the Gateway process it talks to. */
  get owned(): boolean {
    return this.#options.attach === undefined;
  }

  /** True while the link is negotiated and usable. */
  get running(): boolean {
    return this.#state === 'ready' && !this.#closed;
  }

  /** Negotiated link facts, once connected. */
  get session(): GatewaySessionInfo | undefined {
    return this.#session;
  }

  /** Operating system process id of an owned Gateway, once spawned. */
  get pid(): number | undefined {
    const endpoint = this.#endpoint;
    return endpoint instanceof OwnedExchange ? endpoint.pid : undefined;
  }

  /** Bounded diagnostic lines, newest last. */
  diagnostics(): readonly string[] {
    return [...this.#diagnostics];
  }

  /**
   * Open the link and negotiate the Hello.
   *
   * @throws {GatewayError} on spawn, readiness, negotiation, or Hello failures.
   */
  async connect(options?: GatewayCallOptions): Promise<GatewaySessionInfo> {
    let deadline: number | undefined;
    if (!this.owned) {
      const limit = attachedTimeout(this.#options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
      deadline = Date.now() + Math.min(limit, attachedTimeout(options?.timeoutMs, limit));
    }
    if (this.#retiring !== undefined) {
      if (deadline === undefined) await this.#retiring;
      else await waitForAttachment(this.#retiring, deadline, options?.signal);
    }
    if (this.#closed) throw new GatewayError('closed', 'Gateway transport is closed');
    if (deadline !== undefined) {
      const abort = abortError(options?.signal, 'Gateway connect');
      if (abort !== undefined) throw abort;
      remainingTime(deadline);
    }
    const session = this.#session;
    if (session !== undefined) return session;
    const inFlight = this.#connecting;
    if (inFlight !== undefined) {
      return deadline === undefined ? await inFlight : await waitForAttachment(inFlight, deadline, options?.signal);
    }
    const promise = this.#performConnect(options, deadline);
    this.#connecting = promise;
    try {
      return await promise;
    } finally {
      if (this.#connecting === promise) this.#connecting = undefined;
    }
  }

  /**
   * Close the current link and keep the transport reusable.
   *
   * Pending calls fail with disconnected; the next connect starts a fresh link.
   */
  async disconnect(reason = 'Gateway link was disconnected'): Promise<void> {
    const endpoint = this.#endpoint;
    this.#endpoint = undefined;
    this.#session = undefined;
    if (!this.#closed) this.#state = 'disconnected';
    if (endpoint !== undefined) {
      this.#diagnose(reason);
      await this.#retire(endpoint, new GatewayError('disconnected', reason));
    } else {
      await this.#retiring;
    }
  }

  /** Terminate an owned Gateway or detach an attached one. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return await this.#retiring;
    this.#closed = true;
    this.#state = 'closed';
    const endpoint = this.#endpoint;
    this.#endpoint = undefined;
    this.#session = undefined;
    if (endpoint !== undefined) await this.#retire(endpoint);
    else await this.#retiring;
  }

  async transfer(op: string, body: Record<string, JsonValue>, scope?: string) {
    const result = await this.#invoke('file_transfer', { op, body }, undefined, REPLY_FRAME_LIMIT, scope);
    if (!isRecord(result)) throw new GatewayError('protocol_error', 'Malformed transfer response');
    return result;
  }
  async hostExchange(input: {
    request_id: string; op: string; target: Record<string, JsonValue>; body: Record<string, JsonValue>;
    requires?: string[]; if_match?: Record<string, JsonValue>; extensions?: JsonValue[]; accept_loss?: JsonValue[];
  }, options?: GatewayCallOptions): Promise<Record<string, JsonValue>> {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.request_id) ||
        !isRecord(input.body) || !isRecord(input.target) || 'method' in input || 'revision' in input) {
      throw new GatewayError('invalid_request', 'Malformed R3 request');
    }
    const timeoutMs = options?.timeoutMs ?? this.#options.requestTimeoutMs ?? gatewayRequestBudgetMs(input.op);
    const value = await this.#invoke('host_exchange', { ...input, revision: 3 }, { ...options, timeoutMs });
    if (!isRecord(value) || value.revision !== 3 || value.request_id !== input.request_id || value.op !== input.op ||
        ('result' in value) === ('error' in value) || ('gaps' in value && !Array.isArray(value.gaps))) {
      throw new GatewayError('protocol_error', 'Mismatched R3 response');
    }
    if ('error' in value) {
      const err = value.error;
      if (!isRecord(err) || typeof err.code !== 'string' || typeof err.message !== 'string' ||
          typeof err.effect !== 'string' || typeof err.retryable !== 'boolean' || typeof err.stage !== 'string') {
        throw new GatewayError('protocol_error', 'Invalid R3 error');
      }
      throw Object.assign(new Error(err.message), err);
    }
    if (!isRecord(value.result)) throw new GatewayError('protocol_error', 'Invalid R3 result');
    return value as Record<string, JsonValue>;
  }

  async #performConnect(options: GatewayCallOptions | undefined, deadline?: number): Promise<GatewaySessionInfo> {
    this.#state = 'connecting';
    const timeoutMs = this.#options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const attach = this.#options.attach;
    const onLost = (error: GatewayError): void => this.#onLinkLost(endpoint, error);
    const endpoint = attach === undefined
      ? new OwnedExchange(this.#options, onLost)
      : new AttachedExchange(attach, onLost, this.#options.shutdownTimeoutMs);
    this.#endpoint = endpoint;
    const required = this.#options.capabilities ?? GATEWAY_CAPABILITIES, optional: string[] = [];
    try {
      if (attach?.identity?.length === 0) {
        throw new GatewayError('ingress_rejected', 'attach.identity must be a non-empty identity');
      }
      if (endpoint instanceof OwnedExchange) await endpoint.start(timeoutMs, options?.signal);
      if (this.#options.identity !== undefined
          && endpoint.identity !== undefined && endpoint.identity !== this.#options.identity) {
        throw new GatewayError('invalid_request', 'The Gateway requester identity does not match the configured identity');
      }
      const helloText = await endpoint.exchange(encodeHello(required, optional), HELLO_FRAME_LIMIT, {
        timeoutMs: deadline === undefined ? timeoutMs : remainingTime(deadline),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      const ack = decodeHelloAck(helloText, required, optional);
      if (this.#endpoint !== endpoint) throw new GatewayError('disconnected', 'Gateway link was closed during Hello');
      const session: GatewaySessionInfo = {
        revision: ack.revision,
        capabilities: ack.capabilities,
        identity: endpoint.identity ?? this.#options.identity,
        address: endpoint.address,
      };
      this.#session = session;
      this.#state = 'ready';
      this.#diagnose(
        'link ready (revision=' + ack.revision + ', capabilities=' + ack.capabilities.join(',') + ')',
      );
      return session;
    } catch (error) {
      if (this.#endpoint === endpoint) {
        this.#endpoint = undefined;
        this.#state = 'disconnected';
        // The attempt never became usable: do not spend the full graceful
        // shutdown budget on a child that never announced readiness.
        const retiring = this.#retire(endpoint, undefined, FAILED_CONNECT_SHUTDOWN_MS);
        // An unresponsive detach must not extend the failed caller's deadline.
        if (endpoint.owned) await retiring;
      } else if (endpoint.owned) {
        await this.#retiring;
      }
      throw asGatewayError(error);
    }
  }

  async #retire(endpoint: GatewayEndpoint, failure?: GatewayError, graceMs?: number): Promise<void> {
    // A new attachment must never join a Hello cancelled by disconnect().
    if (!endpoint.owned) this.#connecting = undefined;
    const disposing = endpoint.dispose(failure, graceMs);
    this.#retiring = disposing;
    try {
      await disposing;
    } finally {
      if (this.#retiring === disposing) this.#retiring = undefined;
    }
  }

  #onLinkLost(endpoint: GatewayEndpoint, error: GatewayError): void {
    this.#diagnose('link lost: ' + error.message);
    if (this.#endpoint !== endpoint) return;
    this.#state = 'disconnected';
    this.#session = undefined;
    this.#endpoint = undefined;
    void this.#retire(endpoint, error);
  }

  async #invoke(
    method: string,
    fields: Record<string, JsonValue>,
    options: GatewayCallOptions | undefined,
    limit = REPLY_FRAME_LIMIT,
    submissionScope?: string,
  ): Promise<JsonValue> {
    submissionScope ??= options?.submissionScope;
    if (this.#closed) throw new GatewayError('closed', 'Gateway transport is closed');
    const max = this.#options.maxPendingCalls ?? MAX_RPC_IN_FLIGHT;
    if (this.#inFlight >= max) {
      throw new GatewayError('backpressure', 'Gateway link already carries ' + String(max) + ' calls');
    }
    // The slot is reserved before the first await so the bound is strict even
    // when several callers start in the same tick.
    this.#inFlight += 1;
    try {
      const timeoutMs = options?.timeoutMs ?? this.#options.requestTimeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
      const deadline = this.owned ? undefined : Date.now() + attachedTimeout(timeoutMs, DEFAULT_GATEWAY_TIMEOUT_MS);
      const session = options?.linkedSession ?? await this.connect(
        deadline === undefined ? options : { ...options, timeoutMs: remainingTime(deadline) },
      );
      if (options?.linkedSession && session !== this.#session) {
        throw new GatewayError('disconnected', 'Gateway link changed during a read', { method });
      }
      if (!session.capabilities.includes('host_session_v1_r3') || !['host_exchange','file_transfer'].includes(method)) {
        throw new GatewayError('unsupported_capability', 'R3 is required', { method });
      }
      const endpoint = this.#endpoint;
      if (!endpoint || (submissionScope !== undefined && this.#session !== session)) {
        throw new GatewayError('disconnected', 'Gateway link is not connected', { method });
      }
      if (submissionScope !== undefined && submissionScope !== dshSubmissionScope(session)) {
        throw new GatewayError('invalid_request', 'The Gateway identities for this submission have changed', { method });
      }
      const reply = await endpoint.exchange(encodeRequest(method, fields), limit, {
        timeoutMs: deadline === undefined ? timeoutMs : remainingTime(deadline),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      return decodeReply(reply, method);
    } catch (error) {
      throw asGatewayError(error, method);
    } finally {
      this.#inFlight -= 1;
    }
  }

  #diagnose(line: string): void {
    this.#diagnostics.push(line);
    if (this.#diagnostics.length > 200) this.#diagnostics.shift();
    this.#options.onDiagnostic?.(line);
  }
}

export function createGatewayTransport(options: GatewayTransportOptions): GatewayTransport {
  return new GatewayTransport(options);
}

export { GatewayError, isGatewayError };
