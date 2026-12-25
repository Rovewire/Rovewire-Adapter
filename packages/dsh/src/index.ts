/** Cordis entry point for the Rovewire connection and optional host adapter. */
import { Service, type Context, type Plugin } from '@deepseek-ai/cordis';
import { isInteger, isNonEmptyString, isRecord, isStringArray } from '@rovewire-labs/common/json';
import { REQUESTER_ID_PATTERN } from './receipts.js';
import { GATEWAY_CAPABILITIES } from '@rovewire-labs/common/gateway-wire';
import { ExchangePanel } from './exchange-client.js';
export { ExchangeClient, ExchangePanel } from './exchange-client.js';
import { GatewayTransport, type GatewayAttach } from '@rovewire-labs/common/gateway-transport';

import { Config as configSchema } from './config-schema.js';
import { ConfigError, parseDevice, parseExposure, parsePresets } from './session-config.js';
import { RemoteUiSettingsController } from './remote-ui.js';
import { FileRemoteUiSettingsStore, MemoryRemoteUiSettingsStore } from './remote-ui-settings.js';
import { registerRemoteUiRoutes, registerSetupRoutes, type RemoteUiWebServer } from './web-host.js';
import { GatewayStatusChecker, PiStatusRegistry } from './gateway-status.js';
import { probeGatewayControl } from './gateway-control.js';
import { RemoteLifecycleGate } from './remote-lifecycle.js';
import {
  authorizeWorkspace, type AgentPermissionPreset, type RemoteDevice, type WorkspaceExposure, type WorkspacePolicyHost,
} from './workspace-policy.js';

export { ConfigError };
export * from './workspace-policy.js';
export * from './remote-lifecycle.js';
export type { ConversationRow, ConversationView } from './conversation-view.js';
export * from '@rovewire-labs/common/json';
export * from './receipts.js';
export * from './storage.js';
export * from '@rovewire-labs/common/gateway-wire';
export * from '@rovewire-labs/common/gateway-transport';
export * from './session-replica.js';
export * from './session-catalog.js';
export * from './remote-ui.js';
export * from './remote-ui-settings.js';
export * from './web-host.js';
export * from './three-column.js';
export * from './gateway-status.js';

/** Service name the plugin registers on the context. */
export const ROVEWIRE_SERVICE_NAME = 'rovewire';

/** Which local store the plugin decided to use. */
export type StoreKind = 'cordis-kv' | 'file' | 'memory';

/** Plugin configuration accepted from the host. */
export interface Config {
  readonly cwd?: string;
  readonly transport?: 'gateway';
  readonly gatewayMode?: 'owned' | 'attached';
  /** Extra environment entries merged over `process.env`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Store selection; `auto` prefers the host KV backend. */
  readonly storage?: 'auto' | 'memory' | 'file' | 'cordis-kv';
  /** File store path; required for `file`. */
  readonly storagePath?: string;
  /** DSH storage backend route; defaults to `json`. */
  readonly backendName?: string;
  /** Expected host identity; negotiation must agree when set. */
  readonly requesterId?: string;
  readonly requestTimeoutMs?: number;
  readonly capabilities?: readonly string[];
  readonly device?: RemoteDevice;
  readonly workspaceExposure?: WorkspaceExposure;
  readonly permissionPresets?: readonly AgentPermissionPreset[];
  /** R1: Gateway executable to spawn (owned mode). */
  readonly gatewayCommand?: string;
  readonly gatewayArgs?: readonly string[];
  /** R1: authenticated Gateway identity; receipts are addressed to it. */
  readonly identity?: string;
  /** R1: directory holding the durable session replica. */
  readonly replicaPath?: string;
  /**
   * R1: read-only Gateway status registry (lock file). The sidebar reads it to
   * distinguish "Gateway stopped" from "Pi adapter unavailable" without
   * connecting or spawning anything.
   */
  readonly gatewayStatusPath?: string;
  /**
   * R1: data directory holding the Gateway instance lock
   * (`gateway.lock`). When set, the sidebar's status check probes the
   * Gateway's own loopback control endpoint read-only, so the Pi layer comes
   * from the Gateway rather than from a guess. Never starts a process.
   */
  readonly gatewayDataDir?: string;
  /**
   * R1: the official terminal command that starts the Gateway, shown to the
   * user while it is stopped. It is display text only and is never executed
   * by the browser; `gatewayCommand` below remains the internal stdio bridge.
   */
  readonly gatewayStartCommand?: string;
  readonly gatewayStartArgs?: readonly string[];
  /**
   * R1: the configured `gatewayCommand` is an attach-only bridge that refuses
   * to start a Gateway. The sidebar may then open the link to a ready Gateway
   * on the first panel load instead of staying store-only.
   */
  readonly gatewayAttachOnly?: boolean;
}

/** Validated configuration with every default resolved. */
export interface ResolvedConfig {
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly storage: 'auto' | 'memory' | 'file' | 'cordis-kv';
  readonly storagePath: string | undefined;
  readonly backendName: string;
  readonly requesterId: string | undefined;
  readonly requestTimeoutMs: number | undefined;
  readonly capabilities: readonly string[];
  readonly transport: 'gateway';
  readonly gatewayMode: 'owned' | 'attached';
  readonly device: RemoteDevice | undefined;
  readonly workspaceExposure: WorkspaceExposure;
  readonly permissionPresets: readonly AgentPermissionPreset[];
  readonly gatewayCommand: string | undefined;
  readonly gatewayArgs: readonly string[];
  readonly identity: string | undefined;
  readonly replicaPath: string | undefined;
  readonly gatewayStatusPath: string | undefined;
  readonly gatewayDataDir: string | undefined;
  readonly gatewayStartCommand: string | undefined;
  readonly gatewayStartArgs: readonly string[];
  readonly gatewayAttachOnly: boolean;
}

export const Config = configSchema;
// Cordis's TypeScript overloads distinguish a Standard Schema from a callable config transform.
const pluginConfig: Pick<typeof Config, '~standard'> = Config;

const BACKEND_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * Validate host configuration.
 *
 * Called from `apply`, so a bad configuration fails the plugin fiber with a
 * message that names the offending field instead of surfacing later as a
 * spawn error or a storage surprise.
 *
 * @param config — raw configuration.
 * @returns configuration with defaults applied.
 * @throws {ConfigError} when any field is missing or mistyped.
 */
export function resolveConfig(config: unknown = {}): ResolvedConfig {
  if (!isRecord(config)) throw new ConfigError('Plugin config must be an object');
  const cwd = config.cwd;
  if (cwd !== undefined && !isNonEmptyString(cwd)) throw new ConfigError('config.cwd must be a non-empty string');
  const env = config.env;
  if (env !== undefined) {
    if (!isRecord(env) || !Object.values(env).every((value) => typeof value === 'string')) {
      throw new ConfigError('config.env must map names to strings');
    }
  }
  const storage = config.storage ?? 'auto';
  if (storage !== 'auto' && storage !== 'memory' && storage !== 'file' && storage !== 'cordis-kv') {
    throw new ConfigError("config.storage must be 'auto', 'memory', 'file', or 'cordis-kv'");
  }
  const storagePath = config.storagePath;
  if (storagePath !== undefined && !isNonEmptyString(storagePath)) {
    throw new ConfigError('config.storagePath must be a non-empty string');
  }
  if (storage === 'file' && storagePath === undefined) {
    throw new ConfigError("config.storagePath is required when config.storage is 'file'");
  }
  const backendName = config.backendName ?? 'json';
  if (!isNonEmptyString(backendName) || !BACKEND_NAME_PATTERN.test(backendName)) {
    throw new ConfigError('config.backendName must match ^[a-z][a-z0-9_]*$');
  }
  const requesterId = config.requesterId;
  if (requesterId !== undefined && (typeof requesterId !== 'string' || !REQUESTER_ID_PATTERN.test(requesterId))) {
    throw new ConfigError('config.requesterId must be 64 lowercase hex characters');
  }
  const requestTimeoutMs = config.requestTimeoutMs;
  if (requestTimeoutMs !== undefined && !isInteger(requestTimeoutMs, 1, 600_000)) {
    throw new ConfigError('config.requestTimeoutMs must be an integer between 1 and 600000');
  }
  const transport = 'gateway';
  if (config.transport !== undefined && config.transport !== transport) throw new ConfigError('Gateway required');
  const gatewayMode = config.gatewayMode === undefined ? 'owned' : config.gatewayMode;
  if (gatewayMode !== 'owned' && gatewayMode !== 'attached') {
    throw new ConfigError("config.gatewayMode must be 'owned' or 'attached'");
  }
  const gatewayCommand = config.gatewayCommand;
  if (gatewayCommand !== undefined && !isNonEmptyString(gatewayCommand)) {
    throw new ConfigError('config.gatewayCommand must be a non-empty string');
  }
  if (config.gatewayMode === 'owned' && gatewayCommand === undefined) {
    throw new ConfigError("config.gatewayCommand is required when config.transport is 'gateway'");
  }
  const gatewayArgs = config.gatewayArgs;
  if (gatewayArgs !== undefined && !isStringArray(gatewayArgs)) {
    throw new ConfigError('config.gatewayArgs must be an array of strings');
  }
  if (transport === 'gateway' && gatewayMode === 'attached'
      && (gatewayCommand !== undefined || (gatewayArgs?.length ?? 0) > 0)) {
    throw new ConfigError('Attached Gateway mode cannot configure an owned Gateway command or arguments');
  }
  const identity = config.identity;
  if (identity !== undefined && (typeof identity !== 'string' || !REQUESTER_ID_PATTERN.test(identity))) {
    throw new ConfigError('config.identity must be 64 lowercase hex characters');
  }
  const replicaPath = config.replicaPath;
  if (replicaPath !== undefined && !isNonEmptyString(replicaPath)) {
    throw new ConfigError('config.replicaPath must be a non-empty string');
  }
  // A status registry is optional: without one the checker reports the live
  // link state only, which is conservative and never implies a running Gateway.
  const gatewayStatusPath = config.gatewayStatusPath ?? process.env.ROVEWIRE_GATEWAY_STATUS;
  if (gatewayStatusPath !== undefined && !isNonEmptyString(gatewayStatusPath)) {
    throw new ConfigError('config.gatewayStatusPath must be a non-empty string');
  }
  const gatewayDataDir = config.gatewayDataDir ?? process.env.ROVEWIRE_GATEWAY_DATA_DIR;
  if (gatewayDataDir !== undefined && !isNonEmptyString(gatewayDataDir)) {
    throw new ConfigError('config.gatewayDataDir must be a non-empty string');
  }
  const gatewayStartCommand = config.gatewayStartCommand;
  if (gatewayStartCommand !== undefined && !isNonEmptyString(gatewayStartCommand)) {
    throw new ConfigError('config.gatewayStartCommand must be a non-empty string');
  }
  const gatewayStartArgs = config.gatewayStartArgs;
  if (gatewayStartArgs !== undefined && !isStringArray(gatewayStartArgs)) {
    throw new ConfigError('config.gatewayStartArgs must be an array of strings');
  }
  const gatewayAttachOnly = config.gatewayAttachOnly ?? false;
  if (typeof gatewayAttachOnly !== 'boolean') {
    throw new ConfigError('config.gatewayAttachOnly must be a boolean');
  }
  const capabilities =
    config.capabilities ?? GATEWAY_CAPABILITIES;
  if (!isStringArray(capabilities)) throw new ConfigError('config.capabilities must be an array of strings');
  return {
    cwd,
    env: env as Readonly<Record<string, string>> | undefined,
    storage,
    storagePath,
    backendName,
    requesterId,
    requestTimeoutMs,
    capabilities,
    transport,
    gatewayMode,
    device: parseDevice(config.device),
    workspaceExposure: parseExposure(config.workspaceExposure),
    permissionPresets: parsePresets(config.permissionPresets),
    gatewayCommand,
    gatewayArgs: gatewayArgs ?? [],
    identity,
    replicaPath,
    gatewayStatusPath,
    gatewayDataDir,
    gatewayStartCommand,
    gatewayStartArgs: gatewayStartArgs ?? [],
    gatewayAttachOnly,
  };
}

/**
 * Cordis service exposing the connection to other plugins as `ctx.rovewire`.
 *
 * Registration and removal are handled by {@link Service}; the client teardown
 * is registered separately by `apply` so it runs before the service is
 * withdrawn from the context.
 */
export class RovewireConnectionService extends Service {
  readonly config: ResolvedConfig;
  readonly gateway: GatewayTransport | null;
  readonly panel: ExchangePanel | null;
  readonly uiSettings: RemoteUiSettingsController | null;
  readonly lifecycle = new RemoteLifecycleGate();

  constructor(ctx: Context, config: ResolvedConfig, attach?: GatewayAttach) {
    if (config.transport === 'gateway' && config.gatewayMode === 'attached' && attach === undefined) {
      throw new ConfigError('Attached Gateway mode requires an authenticated Gateway attachment adapter');
    }
    if (config.transport === 'gateway' && config.gatewayMode === 'attached' && attach?.identity !== undefined
        && config.identity !== undefined && config.identity !== attach.identity) {
      throw new ConfigError('Gateway attachment identity does not match config.identity');
    }
    super(ctx, ROVEWIRE_SERVICE_NAME);
    this.config = config;
    if (config.gatewayMode === 'owned' && !config.gatewayCommand) {
      this.gateway = this.panel = this.uiSettings = null;
      return;
    }
      const endpoint = config.gatewayMode === 'attached' && attach !== undefined
        ? { attach }
        : {
            ...(config.gatewayCommand === undefined ? {} : { gatewayCommand: config.gatewayCommand }),
            gatewayArgs: config.gatewayArgs,
            ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
            ...(config.env === undefined ? {} : { env: config.env }),
          };
      const transport = new GatewayTransport({
        ...endpoint,
        ...(config.identity === undefined ? {} : { identity: config.identity }),
        capabilities: config.capabilities,
        ...(config.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: config.requestTimeoutMs }),
      });
      this.gateway = transport;
      this.uiSettings = new RemoteUiSettingsController(config, createUiSettingsStore(config));
    this.panel = new ExchangePanel(transport, this.uiSettings);
  }

  /** True while the peer process is alive. */
  get connected(): boolean {
    return this.gateway?.running ?? false;
  }

  /** Peer process id, when a peer has been spawned. */
  get pid(): number | undefined {
    return this.gateway?.pid;
  }

  async authorizeWorkspace(workspaceId: string, profile: unknown, host: WorkspacePolicyHost) {
    return await authorizeWorkspace(this.config.workspaceExposure, workspaceId, profile, host);
  }

  /** Close the host registrations, peer, and stores. Idempotent. */
  async dispose(): Promise<void> {
    this.lifecycle.close();
    try { await this.gateway?.close(); } finally { await this.uiSettings?.close(); }
  }
}

function createUiSettingsStore(config: ResolvedConfig) {
  if (config.replicaPath !== undefined) return new FileRemoteUiSettingsStore(config.replicaPath);
  return new MemoryRemoteUiSettingsStore();
}

/** Read the optional DSH web server service structurally. */
function readWebServer(ctx: Context): RemoteUiWebServer | undefined {
  const candidate = ctx.reflect.get('webServer', false) as unknown;
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const server = candidate as Partial<RemoteUiWebServer>;
  if (typeof server.register !== 'function' || typeof server.host !== 'string'
      || typeof server.port !== 'number') return undefined;
  return server as RemoteUiWebServer;
}

export interface RovewireHostAdapters {
  readonly attach?: GatewayAttach;
  readonly connect?: { registerNavigation(entry: { id: string; label: string; open(): ExchangePanel }): () => void };
}

function install(ctx: Context, config: Config | undefined, host?: RovewireHostAdapters): void {
  const service = new RovewireConnectionService(ctx, resolveConfig(config), host?.attach);
  ctx.fiber.effect(() => () => service.dispose(), 'rovewire:connection');
  const panel = service.panel;
  if (host?.connect && panel) ctx.fiber.effect(() => host.connect!.registerNavigation({
    id: 'rovewire-connect', label: 'Rovewire Connect', open: () => panel,
  }));
  // The Web host is optional: Desktop profiles without a local web server keep
  // the service usable through the host adapter only.
  ctx.inject(['webServer'], (scope) => {
    const server = readWebServer(scope);
    if (server === undefined) return;
    const settings = service.uiSettings;
    if (!panel || !settings) {
      scope.fiber.effect(() => registerSetupRoutes(server), 'rovewire:web-host');
      return;
    }
    const piStatus = new PiStatusRegistry();
    const gateway = service.gateway;
    const status = gateway === null ? undefined : new GatewayStatusChecker({
      transport: gateway,
      gatewayMode: service.config.gatewayMode,
      ...(service.config.gatewayCommand === undefined ? {} : { gatewayCommand: service.config.gatewayCommand }),
      gatewayArgs: service.config.gatewayArgs,
      ...(service.config.gatewayStartCommand === undefined ? {} : { startCommand: service.config.gatewayStartCommand }),
      ...(service.config.gatewayStartArgs.length === 0 ? {} : { startArgs: service.config.gatewayStartArgs }),
      ...(service.config.gatewayStatusPath === undefined ? {} : { registryPath: service.config.gatewayStatusPath }),
      // Read-only: this is a getter over the last gated host read, and it is
      // consulted only after the transport reports a live link.
      piProbe: () => piStatus.get(),
      // read-only control probe: the Gateway itself answers with the
      // real Pi layer. It never starts or stops anything.
      ...(service.config.gatewayDataDir === undefined ? {} : {
        probe: async () => {
          const probed = await probeGatewayControl(service.config.gatewayDataDir!);
          return probed === undefined ? {} : { gateway: probed.gateway, pi: probed.pi };
        },
        // A dead Gateway can leave the bundled bridge's stdio link open for a
        // moment. Drop that stale link so the sidebar reports stopped and the
        // next attach starts from a real connection, not a zombie.
        detach: async () => { await gateway.disconnect('Gateway control probe reported a dead instance'); },
      }),
      // Only an attach-only bridge can open a link to a ready Gateway without
      // risking a new process; an owned bridge must stay store-only.
      ...(service.config.gatewayAttachOnly ? { attachOnReady: true } : {}),
    }, async () => { await gateway.connect(); }, false,
      // Explicit attach step, available only for an attach-only entry. A cold
      // connect is a bridge spawn plus Hello, so it runs outside the panel's
      // one-second status read and the panel requests it after `attach:
      // required`. An owned entry stays store-only.
      service.config.gatewayAttachOnly ? async () => { await gateway.connect(); } : undefined);
    scope.fiber.effect(() => registerRemoteUiRoutes(server, panel, settings, status), 'rovewire:web-host');
  });
}

/** Load the packaged bundle through the normal Cordis entry point. */
export function apply(ctx: Context, config?: Config): void {
  install(ctx, config);
}

/** Integrate a host-supplied navigation adapter or authenticated Gateway attachment. */
export function createRovewirePlugin(host: RovewireHostAdapters) {
  return {
    name: ROVEWIRE_SERVICE_NAME,
    Config: pluginConfig,
    apply: (ctx: Context, config?: Config) => install(ctx, config, host),
  } satisfies Plugin.Object;
}

export const name = ROVEWIRE_SERVICE_NAME;
export const RovewirePlugin = { name, Config: pluginConfig, apply } satisfies Plugin.Object;
export default RovewirePlugin;
