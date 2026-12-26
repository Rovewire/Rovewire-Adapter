import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { asHostError, HostError } from '../errors.js';
import type { PiRpcRecord, PiSessionEntry, PiSessionState } from '../types.js';
import { managedTools, PiRpcProcess, type PiProcessOptions } from './rpc.js';
import type { PiModelChoice } from './models.js';

export interface PiRuntime {
  answer?(input: Record<string, unknown>): Promise<void>;
  stats?(): Promise<unknown>;
  queue?(mode: 'steer' | 'follow_up', message: string): Promise<unknown>;
  compact?(instructions?: string): Promise<unknown>;
  rename?(name: string): Promise<void>;
  models?(): Promise<PiModelChoice[]>;
  selectThinking?(level:string):Promise<void>;
  selectModel?(provider: string, id: string): Promise<void>;
  commands?(): Promise<PiCommand[]>;
  state(): Promise<PiSessionState>;
  entries(since?: string): Promise<{ entries: PiSessionEntry[]; leafId: string | null }>;
  prompt(message: string, images?: readonly import('../attachments.js').PiImage[]): Promise<{ disposition: string }>;
  abort(): Promise<void>;
  waitForSettled(timeoutMs?: number, afterCount?: number): Promise<PiRpcRecord>;
  settlementCount(): number;
  onEvent(listener: (record: PiRpcRecord) => void): () => void;
  onExit(listener: () => void): () => void;
  lastSettled(): PiRpcRecord | undefined;
  close(): Promise<void>;
  nativeSessionId(): Promise<string>;
}

export interface PiCommand {
  name: string;
  description?: string;
}

export interface OpenRuntimeOptions {
  /** Retain the session lease when a failed startup still owns a live process. */
  onExitPending?: (runtime: PiRuntime) => void;
  startupSignal?: AbortSignal;
  piCli: string;
  workspace: string;
  agentDir: string;
  sessionDir: string;
  nativeSessionId?: string;
  sessionFile?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  extensionPaths?: string[];
  env?: Record<string, string>;
}

export type RuntimeFactory = (options: OpenRuntimeOptions) => Promise<PiRuntime>;

// Cancelling startup returns control to the caller responsible for retiring
// the child. A late reply cannot trigger a follow-up native request.
export async function duringStartup<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, {once:true});
  });
  try { return await Promise.race([read(), cancelled]); }
  finally { signal.removeEventListener('abort', stop); }
}

export class RpcPiRuntime implements PiRuntime {
  private constructor(private readonly process: PiRpcProcess) {}

  static async open(options: OpenRuntimeOptions): Promise<RpcPiRuntime> {
    if (/\.[cm]?[jt]s$/i.test(options.piCli)) {
      const script = resolve(options.workspace, options.piCli);
      const entry = await stat(script).catch((error: unknown) => {
        throw new HostError('execution_failed', `cannot access Pi CLI at ${script}: ${asHostError(error).message}`);
      });
      if (!entry.isFile()) {
        throw new HostError('execution_failed', `Pi CLI is not a file at ${script}`);
      }
    }
    const processOptions: PiProcessOptions = {
      cli: options.piCli,
      cwd: options.workspace,
      agentDir: options.agentDir,
      sessionDir: options.sessionDir,
      ...(options.nativeSessionId ? { sessionId: options.nativeSessionId } : {}),
      ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.thinking ? { thinking: options.thinking } : {}),
      ...(options.tools ? { tools: options.tools } : {}),
      ...(options.extensionPaths ? { extraArgs: options.extensionPaths.flatMap((path) => ['--extension', path]) } : {}),
      ...(options.env ? { env: options.env } : {})
    };
    const {startupSignal} = options;
    startupSignal?.throwIfAborted();
    const process = new PiRpcProcess(processOptions);
    const runtime = new RpcPiRuntime(process);
    try {
      await duringStartup(startupSignal, () => runtime.state());
      if (managedTools(processOptions)) {
        const commands = await duringStartup(startupSignal, () => process.getCommands());
        if (!commands.some(c => c.name === 'rovewire-approval-ready')) {
          throw new HostError('execution_failed', 'Pi approval guard unavailable');
        }
      }
      startupSignal?.throwIfAborted();
      return runtime;
    } catch (error) {
      const exit = await process.close(1000);
      if (process.pid && exit.code === null && exit.signal === null) {
        options.onExitPending?.(runtime);
        throw new HostError('outcome_unknown', 'Pi startup failed and process exit is pending');
      }
      startupSignal?.throwIfAborted();
      throw new HostError(
        'execution_failed',
        `Pi failed to start with piCli ${options.piCli}: ${asHostError(error).message}`
      );
    }
  }

  answer(input: Record<string, unknown>) { return this.process.answer(input); }
  stats() { return this.process.stats(); }
  queue(mode: 'steer' | 'follow_up', message: string) { return this.process.queue(mode, message); }
  compact(instructions?: string) { return this.process.compact(instructions); }
  rename(name: string) { return this.process.setSessionName(name); }
  models() { return this.process.availableModels(); }
  selectThinking(level:string){return this.process.selectThinking(level)}
  selectModel(provider: string, id: string) { return this.process.selectModel(provider, id); }

  commands(): Promise<PiCommand[]> {
    return this.process.getCommands().then(commands=>commands.filter(c=>c.name!=='rovewire-approval-ready'));
  }

  state(): Promise<PiSessionState> {
    return this.process.getState();
  }

  entries(since?: string): Promise<{ entries: PiSessionEntry[]; leafId: string | null }> {
    return since ? this.process.getEntries(since) : this.process.getEntries();
  }

  prompt(message: string, images?: readonly import('../attachments.js').PiImage[]): Promise<{ disposition: string }> {
    return this.process.prompt(message, undefined, images);
  }

  abort(): Promise<void> {
    return this.process.abort();
  }

  waitForSettled(timeoutMs = 30000, afterCount?: number): Promise<PiRpcRecord> {
    return this.process.waitForSettled(timeoutMs, afterCount);
  }

  settlementCount(): number {
    return this.process.settledCountValue;
  }

  onEvent(listener: (record: PiRpcRecord) => void): () => void {
    return this.process.onEvent(listener);
  }

  onExit(listener: () => void): () => void {
    let active = true;
    void this.process.exit().then(() => {
      if (active) listener();
    });
    return () => {
      active = false;
    };
  }

  lastSettled(): PiRpcRecord | undefined {
    return this.process.lastSettledRecord;
  }

  async close(): Promise<void> {
    const exit = await this.process.close();
    if (exit.code === null && exit.signal === null) {
      throw new HostError('outcome_unknown', 'Pi exit has not been confirmed');
    }
  }

  async nativeSessionId(): Promise<string> {
    return (await this.state()).session_id;
  }

  stderr(): string {
    return this.process.stderr();
  }

  static async assertAvailable(options: OpenRuntimeOptions): Promise<void> {
    const runtime = await RpcPiRuntime.open(options);
    try {
      await runtime.state();
    } finally {
      await runtime.close();
    }
  }
}

export function requireRuntime(runtime: PiRuntime | undefined): PiRuntime {
  if (!runtime) throw new HostError('execution_failed', 'Pi runtime is not open');
  return runtime;
}
