import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HostError } from '../errors.js';
import { packageIdentity, resolvePiPackageEntry } from './discovery.js';

/** A model offered by the Pi runtime's own available-model snapshot. */
export interface PiModelChoice {
  provider: string;
  model_id: string;
  label: string;
  efforts: string[];
}

export interface ModelDirectoryOptions {
  agentDir: string;
  piPackageEntry?: string;
  env?: Record<string, string | undefined>;
}

const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high'] as const;

type UnknownRecord = Record<string, unknown>;
function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function piModelLabel(id: string, name: unknown): string {
  if (typeof name === 'string') {
    const value = name.trim();
    if (value) return value.slice(0, 200);
  }
  return id;
}

/**
 * The thinking levels Pi reports as supported for this model, limited to the
 * levels reasoning.select can address. Non-reasoning models expose no effort
 * choice so the session UI selects them directly.
 */
export function piModelEfforts(model: { reasoning?: unknown; thinkingLevelMap?: unknown }): string[] {
  if (model.reasoning !== true) return [];
  const map = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : undefined;
  return EFFORTS.filter((level) => map === undefined || map[level] !== null);
}

interface ModelRuntimeLike {
  registerProvider(name: string, config: UnknownRecord): void;
  refresh(options?: { allowNetwork?: boolean; signal?: AbortSignal }): Promise<unknown>;
  getAvailableSnapshot(): unknown[];
}

interface RuntimeModule {
  ModelRuntime: { create(options: UnknownRecord): Promise<ModelRuntimeLike> };
}

interface AuthModule {
  ReadOnlyAuthStorage: new (authPath?: string) => unknown;
}

interface RuntimeModules {
  runtime: RuntimeModule;
  auth: AuthModule;
}

const modules = new Map<string, Promise<RuntimeModules>>();

function loadModules(dist: string): Promise<RuntimeModules> {
  let pending = modules.get(dist);
  if (!pending) {
    pending = (async () => {
      const load = (relative: string) =>
        import(pathToFileURL(join(dist, relative)).href) as Promise<UnknownRecord>;
      const [runtime, auth] = await Promise.all([
        load('core/model-runtime.js'),
        load('core/auth-storage.js')
      ]);
      const runtimeModule = runtime as unknown as RuntimeModule;
      const authModule = auth as unknown as AuthModule;
      if (typeof runtimeModule.ModelRuntime?.create !== 'function' ||
          typeof authModule.ReadOnlyAuthStorage !== 'function') {
        throw new HostError(
          'unsupported_capability',
          'the installed Pi package has no read-only model directory'
        );
      }
      return { runtime: runtimeModule, auth: authModule };
    })();
    modules.set(dist, pending);
    pending.catch(() => {
      if (modules.get(dist) === pending) modules.delete(dist);
    });
  }
  return pending;
}

/** Read-only stand-in for Pi's FileModelsStore; it never creates or modifies the catalog cache. */
class ReadOnlyModelsStore {
  private loaded = false;
  private entries: UnknownRecord = {};

  constructor(private readonly path: string) {}

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (isRecord(parsed)) this.entries = parsed;
    } catch {
      // A missing or unreadable catalog cache behaves like an empty cache.
    }
  }

  async read(providerId: string): Promise<unknown> {
    await this.load();
    const value = this.entries[providerId];
    return value === undefined ? undefined : structuredClone(value);
  }

  // Refreshes run with allowNetwork=false; any publication is discarded instead of persisted.
  async write(): Promise<void> {}

  async delete(): Promise<void> {}
}

/** Mirrors the approval extension's rovewire-runtime provider registration. */
function rovewireRuntimeProvider(env: Record<string, string | undefined>): UnknownRecord | undefined {
  const apiKey = env.ROVEWIRE_PI_API_KEY;
  if (!apiKey) return undefined;
  const id = env.ROVEWIRE_PI_MODEL;
  const baseUrl = env.ROVEWIRE_PI_BASE_URL;
  if (!id || !baseUrl) return undefined;
  try {
    if (new URL(baseUrl).protocol !== 'https:') return undefined;
  } catch {
    return undefined;
  }
  return {
    baseUrl,
    apiKey,
    api: 'openai-completions',
    models: [{
      id,
      name: id,
      reasoning: false,
      input: ['text'],
      contextWindow: 65536,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }]
  };
}

/**
 * Read the models Pi reports from get_available_models without opening a
 * session runtime. The pinned Pi SDK's ModelRuntime is constructed with
 * read-only credential and catalog stores, so listing never creates auth.json
 * or models-store.json, never touches session files, leases or bindings, and
 * never starts a Pi child process.
 */
export async function readPiModelDirectory(options: ModelDirectoryOptions): Promise<PiModelChoice[]> {
  const entry = options.piPackageEntry ?? resolvePiPackageEntry();
  try {
    const identity = await packageIdentity(entry);
    const { runtime, auth } = await loadModules(dirname(identity.source));
    const env = options.env ?? process.env;
    const modelRuntime = await runtime.ModelRuntime.create({
      authPath: join(options.agentDir, 'auth.json'),
      modelsPath: join(options.agentDir, 'models.json'),
      credentials: new auth.ReadOnlyAuthStorage(join(options.agentDir, 'auth.json')),
      modelsStore: new ReadOnlyModelsStore(join(options.agentDir, 'models-store.json'))
    });
    const provider = rovewireRuntimeProvider(env);
    if (provider) {
      modelRuntime.registerProvider('rovewire-runtime', provider);
      await modelRuntime.refresh({ allowNetwork: false });
    }
    const choices: PiModelChoice[] = [];
    for (const value of modelRuntime.getAvailableSnapshot()) {
      if (!isRecord(value)) continue;
      const providerId = value.provider;
      const id = value.id;
      if (typeof providerId !== 'string' || typeof id !== 'string') continue;
      choices.push({
        provider: providerId,
        model_id: id,
        label: piModelLabel(id, value.name),
        efforts: piModelEfforts(value)
      });
    }
    return choices;
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError(
      'gateway_unavailable',
      `cannot read the Pi model directory: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
