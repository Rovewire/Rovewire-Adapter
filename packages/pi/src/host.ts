import {selectedPath,workspaceIdentity} from '@rovewire-labs/common/workspace';
import {manifest,lanes,reads,resources,summary} from '@rovewire-labs/common/manifest';
import {idle} from '@rovewire-labs/common/live-window';
function effective(s?:PiSessionState){
  const v={provider_id:s?.provider??null,model_id:s?.model??null,reasoning_effort:null,
    thinking_level:s?.thinking_level??null,source:s?'effective':'unknown'};
  return {...v,revision:alias(v)};
}
function allowedModels(profile: PiAgentProfile, models: readonly PiModelChoice[]): PiModelChoice[] {
  // An explicit profile model pins the session. config.provider/model only
  // seeds a newly created session; it must not hide switchable models.
  return models.filter(m => !profile.model ||
    (profile.model.provider === m.provider && profile.model.id === m.model_id));
}
import { providerFailure } from './pi-exchange.js';
import { PiQueue } from './pi-queue.js';
import { stat } from 'node:fs/promises';
import { alias, commandPage, exchange, isWrite, historyPage, toolDetailsAllowed, respond, row, receipt, entry, status, Rejection } from '@rovewire-labs/common/session-exchange';
import { countPi } from './pi-exchange.js';
import { piWindow } from './pi-window.js';
import { TurnHistory } from './turn-history.js';
import { LiveWindows } from './live-windows.js';
import { loadAttachments, withAttachmentContext, type AttachedFile } from './attachments.js';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { boundedText, canonicalJson, oneLine, safeLabel, sha256Hex } from './canonical.js';
import { decodeCheckpoint, encodeCheckpoint } from './checkpoints.js';
import { HostError, asHostError } from './errors.js';
import { RequestJournal } from './journal.js';
import { SessionLease, type LeaseAttestation } from './lease.js';
import { Outbox, type OutboxState } from './outbox.js';
import { projectLive, projectSession, inferSettled, nativeIndexMap, selectActiveBranch, terminalOutcome } from './projection.js';
import { validateProfile } from './profile.js';
import {
  LocalReplayLog,
  emptyRecoveryReport,
  inspectReceipt,
  isTerminalRequestState,
  type RecoveryRecord,
  type RecoveryReport,
  type ReplayEntry,
  type ReplaySink
} from './recovery.js';
import {
  findSessionPath,
  inWorkspace,
  listSessions,
  managedSessions,
  readSessionFile,
  readSessionHeader,
  samePath,
  sanitizeTitle,
  toSummary
} from './pi/discovery.js';
import { PiDialogs } from './pi/dialogs.js';
import { duringStartup, RpcPiRuntime, type OpenRuntimeOptions, type PiRuntime, type RuntimeFactory } from './pi/runtime.js';
import { readPiModelDirectory, type PiModelChoice } from './pi/models.js';
import type { HostDescribe, HostInputCandidate, HostInputKind, HostLive, HostLiveFrame, PiRuntimeStatus } from './protocol.js';
import { fileCandidates } from './pi/references.js';
import { atomicWrite, ensureDir, readJson } from './store.js';
import type {
  AttemptOutcome,
  Catalog,
  HostDetail,
  LiveEvent,
  PiAgentProfile,
  PiRpcRecord,
  PiSessionEntry,
  PiSessionState,
  ProjectedEvent,
  RequestRecord,
  RovewireEvent
} from './types.js';

export interface WorkspaceConfig {
  id: string;
  title: string;
  path: string;
  read_peers: string[] | '*';
  continue_peers: string[] | '*';
  create_peers: string[] | '*';
}

export interface PiHostConfig {
  workspaces: WorkspaceConfig[];
  sessionDir: string;
  agentDir: string;
  stateDir: string;
  piCli: string;
  instanceId?: string;
  piPackageEntry?: string;
  piVersion?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  extensionPaths?: string[];
  publishReasoning?: boolean;
  leaseTtlMs?: number;
  runtimeFactory?: RuntimeFactory;
  now?: () => Date;
}

export interface Binding {
  session_id: string;
  workspace_id: string;
  workspace_path: string;
  native_session_id: string;
  session_file: string;
  attestation?: LeaseAttestation;
  write_peer?: string;
  profile?: PiAgentProfile;
  profile_digest?: string;
  create_fingerprint?: string;
  created_at: string;
  native_head?: string;
  native_head_position?: number;
  import_started_at?: string;
  imported_through?: number;
}

export interface OpenRequest {
  workspace_id?: string;
  native_session_id: string;
  mode?: 'read' | 'continue';
  import_after?: string;
  window_only?: boolean;
  max_entries?: number;
  // Internal-only defense in depth: the local RPC v1 `open` never transports an
  // attestation, and a requester can never assert adapter-created ownership.
  attestation?: LeaseAttestation;
}

export interface OpenResult {
  session_id: string;
  workspace_id: string;
  native_session_id: string;
  created_at: string;
  busy: boolean;
  cursor: number;
  native_head: string;
  imported_through: number;
  has_more: boolean;
  next_import_after?: string;
  adaptation_complete: boolean;
  gaps: string[];
  entries: ProjectedEvent[];
}

export interface CreateRequest {
  workspace_id: string;
  request_id: string;
  profile_json?: string;
}

export interface ReadResult {
  events: ProjectedEvent[];
  live: LiveEvent[];
  gaps: string[];
  next_cursor: number;
  latest_cursor: number;
  has_more: boolean;
  busy: boolean;
  // False when projection stopped at an unknown required native entry, so the
  // durable fingerprint is never presented as a complete history.
  adaptation_complete: boolean;
  native_session_id: string;
  workspace_id: string;
}

export interface SubmitResult {
  task_id: string;
  attempt_id: string;
  state: RequestRecord['state'];
  cursor: number;
  events: ProjectedEvent[];
  gaps: string[];
  outcome?: AttemptOutcome;
  /** Only set for an original command whose terminal correlation was committed. */
  turn_id?: string;
}

export interface CancelResult {
  cancelled: true;
  evidence: { agent_settled_aborted: true; attempt_id: string };
}

export interface DetailResult {
  reference: string;
  content: string;
  digest: string;
}

interface DetailRecord {
  session_ids: string[];
  session_id?: string;
  content: string;
  digest: string;
}

interface BufferedLive {
  checkpoint: number;
  attempt_id: string;
  event: LiveEvent;
}

interface ImportToken {
  v: 1;
  binding_id: string;
  position: number;
  deadline: number;
}

export const IMPORT_MAX_ENTRIES = 64;
export const IMPORT_MAX_BYTES = 1024 * 1024;
export const IMPORT_MAX_PARTIAL_MS = 900_000;
const IMPORT_TOKEN_VERSION = 1;

export class PiHostService {
  readonly instanceId: string;
  readonly hostRef: string;
  readonly displayName: string;
  private readonly owner: string;
  private readonly runtimes = new Map<string, PiRuntime>();
  // Reuse the active branch only while the native file and binding are unchanged.
  private readonly historyCache = new Map<string, {
    stamp: string; entries: ReturnType<typeof selectActiveBranch>; bytes: number;
  }>();
  private readonly windows = new LiveWindows();
  private readonly liveHints = new Map<string, LiveEvent[]>();
  private readonly liveFrames = new Map<string, BufferedLive[]>();
  private liveSequence = 0;
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly exitUnsubscribers = new Map<string, () => void>();
  private readonly turns: TurnHistory;
  private readonly journal: RequestJournal;
  private readonly lease: SessionLease;
  private readonly outbox: Outbox;
  private readonly factory: RuntimeFactory;
  private readonly queues = new WeakMap<PiRuntime, PiQueue>();
  private readonly providerErrors = new Map<string,string>();
  get providerError() { return [...this.providerErrors.values()].at(-1); }
  private readonly dialogs = new WeakMap<PiRuntime, PiDialogs>();
  private readonly managing = new Set<string>();
  private readonly activeAttempts = new Map<string, string>();
  private readonly attemptSettleBaselines = new Map<string, number>();
  private readonly inflightSubmits = new Set<Promise<unknown>>();
  private readonly runtimeOpens = new Map<string, Promise<PiRuntime>>();
  // An unverified runtime must never be exposed to session readers or writers.
  private readonly failedStarts = new Map<string, PiRuntime>();
  private readonly runtimeProfiles = new Map<string, string>();
  private readonly cooling = new Map<string, NodeJS.Timeout>();
  private readonly users = new Map<string, number>();
  private readonly drains = new Map<string, Promise<void>>();
  private readonly uncertain = new WeakSet<PiRuntime>();
  private readonly leasedSessions = new Set<string>();
  private readonly openFlights = new Map<string, Promise<OpenResult>>();
  private readonly createFlights = new Map<
    string,
    { fingerprint: string; promise: Promise<OpenResult> }
  >();
  private readonly shutdown = new AbortController();
  private get closing() { return this.shutdown.signal.aborted; }
  private recovering: Promise<RecoveryReport> | undefined;
  // Journal updates for one request are serialized so submit and cancel cannot
  // race the atomic file replacement.
  private readonly journalTails = new Map<string, Promise<void>>();

  constructor(readonly config: PiHostConfig) {
    this.instanceId = config.instanceId ?? 'local-default';
    this.hostRef = `pi-rovewire:${sha256Hex(this.instanceId).slice(0, 24)}`;
    this.displayName = `Pi Agent (${this.instanceId})`;
    this.owner = `pi-rovewire-${config.instanceId ?? process.pid}-${randomUUID()}`;
    for (const [label, value] of [
      ['stateDir', config.stateDir],
      ['agentDir', config.agentDir],
      ['sessionDir', config.sessionDir]
    ] as const) {
      if (!value || !isAbsolute(value)) {
        throw new HostError('invalid_request', `${label} must be a non-empty absolute path`);
      }
    }
    const ids = new Set<string>();
    const paths = new Set<string>();
    for (const workspace of config.workspaces) {
      if (!workspace.id || ids.has(workspace.id)) {
        throw new HostError('invalid_request', 'workspace ids must be present and unique');
      }
      ids.add(workspace.id);
      const root = selectedPath(workspace.path);
      if (!root) {
        throw new HostError('invalid_request', `workspace ${workspace.id} path must be absolute`);
      }
      const normalized =
        process.platform === 'win32'
          ? resolve(root).toLowerCase()
          : resolve(root);
      if (paths.has(normalized)) {
        throw new HostError('invalid_request', 'workspace paths must be unique');
      }
      paths.add(normalized);
    }
    this.turns = new TurnHistory(config.stateDir);
    this.journal = new RequestJournal(join(config.stateDir, 'requests'));
    this.lease = new SessionLease(join(config.stateDir, 'leases'));
    this.outbox = new Outbox(join(config.stateDir, 'outbox'));
    this.factory = config.runtimeFactory ?? RpcPiRuntime.open;
  }

  get busy() {
    return this.activeAttempts.size > 0 || this.runtimeOpens.size > 0 || this.managing.size > 0 ||
      this.createFlights.size > 0 || this.failedStarts.size > 0;
  }

  private sessions(path:string){
    if(!this.instanceId.startsWith('managed-'))return this.config.sessionDir;
    return join(this.config.sessionDir,'--'+path.replace(/^[/\\]/,'').replace(/[/\\:]/g,'-')+'--');
  }

  async catalog(peer: string): Promise<Catalog> {
    const workspaces = [];
    const sessions = [];
    const managed=this.instanceId.startsWith('managed-');
    const inventory=managed&&this.config.workspaces.some(w=>this.canRead(peer,w))?
      await managedSessions(this.config.sessionDir):[];
    const readable=this.config.workspaces.filter(w=>this.canRead(peer,w));
    const roots=readable.map(w=>w.path);
    const keys=new Map<string,string|undefined>();
    for(const {cwd} of inventory){
      if(!keys.has(cwd))keys.set(cwd,workspaceIdentity(cwd,roots));
    }
    for (const workspace of readable) {
      workspaces.push({
        workspace_id: workspace.id,
        title: workspace.title,
        can_read: this.canRead(peer, workspace),
        can_continue: this.canContinue(peer, workspace),
        can_create: this.canCreate(peer, workspace)
      });
      const key=managed?workspaceIdentity(workspace.path,roots):undefined;
      const list = managed ? inventory.filter(info=>key&&keys.get(info.cwd)===key)
        : await listSessions(workspace.path,this.config.sessionDir,this.config.piPackageEntry);
      for (const info of list) {
        const sessionId = this.localSessionId(workspace.id, info.id);
        using use = this.drains.has(sessionId) ? undefined : this.hold(sessionId, false);
        const runtime = use && this.runtimes.get(sessionId);
        let busy = this.drains.has(sessionId);
        if (runtime) {
          try {
            busy = (await runtime.state()).is_streaming;
          } catch {
            throw new HostError('gateway_unavailable','Unknown runtime state');
          }
        }
        const binding = await this.loadBinding(sessionId);
        const owned = !!binding?.create_fingerprint && binding.write_peer === peer &&
          binding.attestation === 'adapter_created' && samePath(binding.workspace_path, workspace.path);
        sessions.push({ ...toSummary(info, workspace.id, busy), owned });
      }
    }
    return { workspaces, sessions };
  }

  async inputCandidates(peer: string, sessionId: string, kind: HostInputKind, query: string): Promise<HostInputCandidate[]> {
    if (typeof sessionId !== 'string' || typeof query !== 'string' ||
        Buffer.byteLength(query) > 512 || /[\u0000-\u001f\u007f]/.test(query) ||
        (kind !== 'command' && kind !== 'file' && kind !== 'session')) {
      throw new HostError('invalid_request', 'invalid input query');
    }
    const binding = await this.requireBinding(peer, sessionId);
    const workspace = this.workspaceById(binding.workspace_id);
    if (!this.canContinue(peer, workspace) || binding.write_peer !== peer) {
      throw new HostError('grant_denied', 'input discovery requires a write binding');
    }
    const search = query.toLowerCase();
    if (kind === 'file') return fileCandidates(workspace.path, search);
    if (kind === 'session') {
      const sessions = this.instanceId.startsWith('managed-') ?
        (await managedSessions(this.config.sessionDir)).filter(s=>inWorkspace(s.cwd,workspace.path)) :
        await listSessions(workspace.path,this.sessions(workspace.path),this.config.piPackageEntry);
      return sessions.filter((session) => session.id !== binding.native_session_id)
        .map((session) => ({ id: session.id, label: sanitizeTitle(session.name || session.firstMessage || session.id) || session.id }))
        .filter((candidate) => candidate.label.toLowerCase().includes(search) || candidate.id.toLowerCase().includes(search))
        .slice(0, 50);
    }
    // A completion query must never acquire a lease or start a CLI.
    using use = this.hold(sessionId, false);
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return [];
    const commands = await runtime.commands?.() ?? [];
    return commands.filter((command) => command.name.toLowerCase().includes(search))
      .map((command) => ({
        id: command.name,
        label: command.name,
        ...(command.description ? { description: oneLine(command.description, 256) } : {})
      }));
  }

  describe(): HostDescribe {
    return {
      instance_id: this.instanceId,
      host_ref: this.hostRef,
      display_name: this.displayName,
      operations: ['catalog', 'open', 'create', 'read', 'submit', 'live', 'cancel', 'detail', 'lookup', 'input_candidates'],
      constraints: {
        import: {
          max_entries: IMPORT_MAX_ENTRIES,
          max_bytes: IMPORT_MAX_BYTES,
          max_partial_ms: IMPORT_MAX_PARTIAL_MS
        },
        live: { supported: true, mode: 'ephemeral' },
        busy: { behavior: 'reject' },
        cancel: { supported: true },
        create_session: { routing: 'explicit_required' }
      }
    };
  }

  /**
   * Read-only runtime availability for adapter diagnostics. `unavailable` is
   * reported only while the adapter is closing; a not-yet-opened runtime is
   * normal and means Pi is available on demand.
   */
  runtimeStatus(): PiRuntimeStatus {
    return {
      runtime: this.closing ? 'unavailable' : 'available',
      open_sessions: this.runtimes.size,
      closing: this.closing
    };
  }

  async open(peer: string, request: OpenRequest): Promise<OpenResult> {
    this.shutdown.signal.throwIfAborted();
    const key = request.native_session_id;
    const previous = this.openFlights.get(key);
    const work = (async () => {
      await previous?.catch(() => undefined);
      return this.openInner(peer, request);
    })();
    this.openFlights.set(key, work);
    try {
      return await work;
    } finally {
      if (this.openFlights.get(key) === work) this.openFlights.delete(key);
    }
  }

  private async openInner(peer: string, request: OpenRequest): Promise<OpenResult> {
    const mode = request.mode ?? 'read';
    if (mode !== 'read' && mode !== 'continue') {
      throw new HostError('invalid_request', 'open mode must be read or continue');
    }
    const workspace = await this.resolveWorkspace(peer, request, mode);
    const sessionPath = await findSessionPath(
      request.native_session_id,
      workspace.path,
      this.sessions(workspace.path),this.config.piPackageEntry,
      this.instanceId.startsWith('managed-') ? this.config.sessionDir : undefined
    );
    // A managed window request uses its own cursor. Do not advance the
    // legacy import watermark or project any history just to acquire a lease.
    const deferred=request.window_only===true && !request.import_after;
    const file=deferred ? {header:await readSessionHeader(sessionPath),entries:[]} : await readSessionFile(sessionPath);
    if (file.header.id !== request.native_session_id) {
      throw new HostError('conflict', 'session file identity does not match the requested ID');
    }
    if (!inWorkspace(file.header.cwd, workspace.path)) {
      throw new HostError('grant_denied', 'session belongs to a different workspace');
    }
    const sessionId = this.localSessionId(workspace.id, request.native_session_id);
    using use = this.hold(sessionId, mode === 'continue');
    let binding = await this.loadBinding(sessionId);
    if (mode === 'continue' && binding?.write_peer !== undefined && binding.write_peer !== peer) {
      throw new HostError('grant_denied', 'another peer owns continuation of this session');
    }
    if (!binding) {
      binding = {
        session_id: sessionId,
        workspace_id: workspace.id,
        workspace_path: workspace.path,
        native_session_id: request.native_session_id,
        session_file: sessionPath,
        created_at: this.now().toISOString()
      };
    } else if (!samePath(binding.session_file, sessionPath)) {
      binding.session_file = sessionPath;
    }
    const runtime = this.runtimes.get(sessionId);
    let busy = false;
    if (runtime) {
      try {
        busy = (await runtime.state()).is_streaming;
      } catch {
        throw new HostError('gateway_unavailable','Unknown runtime state');
      }
    }
    const branch = selectActiveBranch(file.entries);
    const projected = projectSession(branch, {
      includeUserInput: true,
      publishReasoning: this.config.publishReasoning === true,
      settled: !busy && inferSettled(branch),
      nativeIndex: nativeIndexMap(file.entries)
    });
    await this.rememberDetails(sessionId, projected.events);
    if (!deferred && binding.native_head === undefined) {
      binding.native_head = branch.at(-1)?.id ?? '';
      binding.native_head_position = projected.events.at(-1)?.native_position ?? 0;
      binding.import_started_at = this.now().toISOString();
      binding.imported_through = 0;
    }
    let startPosition = binding.imported_through ?? 0;
    if (request.import_after !== undefined) {
      const position = this.parseImportToken(sessionId, request.import_after, startPosition);
      startPosition = Math.max(startPosition, position);
      binding.imported_through = startPosition;
    }
    const cutPosition = binding.native_head_position ?? 0;
    const requestedEntries =
      request.max_entries === undefined
        ? IMPORT_MAX_ENTRIES
        : Math.max(0, Math.trunc(request.max_entries));
    const remaining = projected.events.filter(
      (event) => event.native_position > startPosition && event.native_position <= cutPosition
    );
    const page = pageForImport(remaining, Math.min(IMPORT_MAX_ENTRIES, requestedEntries));
    if (page.length > 0) {
      binding.imported_through = page.at(-1)?.native_position ?? startPosition;
      binding.import_started_at ??= this.now().toISOString();
    }
    if (mode === 'continue') {
      if (this.activeAttempts.has(sessionId) || this.managing.has(sessionId)) {
        throw new HostError('busy', 'a submit is already active for this session');
      }
      const requested = request.attestation;
      if (requested !== undefined && requested !== 'operator_closed') {
        throw new HostError(
          'session_not_exclusive',
          'a requester cannot assert adapter-created ownership'
        );
      }
      const attestation: LeaseAttestation = requested ?? (binding.create_fingerprint?'adapter_created':'native_resume');
      await this.lease.acquire(sessionId, this.owner, attestation, this.config.leaseTtlMs);
      binding.attestation = attestation;
      binding.write_peer = peer;
    }
    try {
      await this.saveBinding(binding);
    } catch (error) {
      if (mode === 'continue' && !this.leasedSessions.has(sessionId)) {
        await this.lease.release(sessionId, this.owner);
      }
      throw error;
    }
    if (mode === 'continue') this.leasedSessions.add(sessionId);
    const importedThrough = binding.imported_through ?? startPosition;
    const hasMore = !deferred && importedThrough < cutPosition;
    const startedAt = binding.import_started_at ?? this.now().toISOString();
    return {
      session_id: sessionId,
      workspace_id: workspace.id,
      native_session_id: request.native_session_id,
      created_at: binding.created_at,
      busy,
      cursor: 0,
      native_head: deferred ? '' : binding.native_head ?? '',
      imported_through: importedThrough,
      has_more: hasMore,
      ...(hasMore
        ? { next_import_after: this.mintImportToken(sessionId, importedThrough, startedAt) }
        : {}),
      adaptation_complete: !projected.fatal,
      gaps: projected.gaps,
      entries: stripDetails(page)
    };
  }

  async create(peer: string, request: CreateRequest): Promise<OpenResult> {
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const workspace = this.workspaceById(request.workspace_id);
    if (!this.canCreate(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow new sessions for this peer');
    }
    const profile = this.parseProfile(request.profile_json, workspace.id);
    const nativeId = this.createdNativeId(peer, workspace.id, request.request_id);
    const sessionId = this.localSessionId(workspace.id, nativeId);
    const fingerprint = sha256Hex(
      canonicalJson({ workspace_id: workspace.id, request_id: request.request_id, profile: profile.profile })
    );
    if (this.failedStarts.has(sessionId) || this.drains.has(sessionId)) {
      throw new HostError('busy', 'Pi writer is closing');
    }
    const pending = this.createFlights.get(sessionId);
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        throw new HostError('conflict', 'create request ID was reused with a different fingerprint');
      }
      return pending.promise;
    }
    const work = this.createInner(peer, request);
    this.createFlights.set(sessionId, { fingerprint, promise: work });
    try {
      return await work;
    } finally {
      this.createFlights.delete(sessionId);
    }
  }

  private async createInner(peer: string, request: CreateRequest): Promise<OpenResult> {
    const workspace = this.workspaceById(request.workspace_id);
    if (!this.canCreate(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow new sessions for this peer');
    }
    const profile = this.parseProfile(request.profile_json, workspace.id);
    const nativeId = this.createdNativeId(peer, workspace.id, request.request_id);
    const sessionId = this.localSessionId(workspace.id, nativeId);
    const createFingerprint = sha256Hex(
      canonicalJson({ workspace_id: workspace.id, request_id: request.request_id, profile: profile.profile })
    );
    const existing = await this.loadBinding(sessionId);
    if (existing) {
      if (existing.create_fingerprint && existing.create_fingerprint !== createFingerprint) {
        throw new HostError('conflict', 'create request ID was reused with a different fingerprint');
      }
      return {
        session_id: sessionId,
        workspace_id: workspace.id,
        native_session_id: nativeId,
        created_at: existing.created_at,
        busy: false,
        cursor: 0,
        native_head: '',
        imported_through: 0,
        has_more: false,
        adaptation_complete: true,
        gaps: [],
        entries: []
      };
    }
    const existingPath = await findSessionPath(
      nativeId,
      workspace.path,
      this.sessions(workspace.path),this.config.piPackageEntry,
      this.instanceId.startsWith('managed-') ? this.config.sessionDir : undefined
    ).catch((error: unknown) => {
      if (error instanceof HostError && error.code === 'not_found') return undefined;
      throw error;
    });
    if (existingPath) {
      throw new HostError(
        'session_not_exclusive',
        'a Pi session with this deterministic ID already exists without a binding; adopt it explicitly'
      );
    }
    // Take the session lease before spawning Pi or writing a binding. A second
    // adapter on the same state directory then fails busy without creating a
    // second child or overwriting the winner's binding.
    await this.lease.acquire(sessionId, this.owner, 'adapter_created', this.config.leaseTtlMs);
    this.leasedSessions.add(sessionId);
    try {
      const concurrent = await this.loadBinding(sessionId);
      if (concurrent) {
        if (concurrent.create_fingerprint && concurrent.create_fingerprint !== createFingerprint) {
          throw new HostError('conflict', 'create request ID was reused with a different fingerprint');
        }
        await this.releaseLease(sessionId);
        return {
          session_id: sessionId,
          workspace_id: workspace.id,
          native_session_id: nativeId,
          created_at: concurrent.created_at,
          busy: false,
          cursor: 0,
          native_head: '',
          imported_through: 0,
          has_more: false,
          adaptation_complete: true,
          gaps: [],
          entries: []
        };
      }
      const {runtime, state} = await this.openRuntime({
        workspaceId: workspace.id,
        nativeSessionId: nativeId,
        profile: profile.profile,
        configDefault: true
      });
      try {
        const sessionFile = state.session_file;
        if (!sessionFile) throw new HostError('execution_failed', 'Pi did not report a session file');
        const binding: Binding = {
          session_id: sessionId,
          workspace_id: workspace.id,
          workspace_path: workspace.path,
          native_session_id: nativeId,
          session_file: sessionFile,
          attestation: 'adapter_created',
          write_peer: peer,
          profile: profile.profile,
          profile_digest: profile.digest,
          create_fingerprint: createFingerprint,
          created_at: this.now().toISOString(),
          native_head: '',
          native_head_position: 0,
          import_started_at: this.now().toISOString(),
          imported_through: 0
        };
        await this.saveBinding(binding);
        this.registerRuntime(sessionId, runtime, profile.digest);
        return {
          session_id: sessionId,
          workspace_id: workspace.id,
          native_session_id: nativeId,
          created_at: binding.created_at,
          busy: false,
          cursor: 0,
          native_head: '',
          imported_through: 0,
          has_more: false,
          adaptation_complete: true,
          gaps: [],
          entries: []
        };
      } catch (error) {
        await this.discardStartup(sessionId, runtime);
        throw error;
      }
    } catch (error) {
      if (!this.failedStarts.has(sessionId)) await this.releaseLease(sessionId);
      throw error;
    }
  }

  async read(
    peer: string,
    sessionId: string,
    after: number,
    maxEntries: number
  ): Promise<ReadResult> {
    if (!Number.isFinite(after) || after < 0) {
      throw new HostError('invalid_request', 'after cursor must be a non-negative integer');
    }
    using use = this.hold(sessionId, false);
    const binding = await this.requireBinding(peer, sessionId);
    const file = await readSessionFile(binding.session_file);
    if (file.header.id !== binding.native_session_id) {
      throw new HostError('conflict', 'session file identity no longer matches the binding');
    }
    if (!this.matchesBinding(file.header.cwd, binding)) {
      throw new HostError('grant_denied', 'session file moved outside its workspace');
    }
    const runtime = this.runtimes.get(sessionId);
    let busy = false;
    if (runtime) {
      try {
        busy = (await runtime.state()).is_streaming;
      } catch {
        throw new HostError('gateway_unavailable','Unknown runtime state');
      }
    }
    let entries = file.entries;
    let leafId: string | null | undefined;
    if (runtime) {
      try {
        const liveEntries = await runtime.entries();
        entries = liveEntries.entries;
        leafId = liveEntries.leafId;
      } catch {
        // Fall back to the durable file if the runtime is shutting down.
      }
    }
    const branch = selectActiveBranch(entries, leafId);
    const projected = projectSession(branch, {
      includeUserInput: true,
      publishReasoning: this.config.publishReasoning === true,
      settled: !busy && inferSettled(branch),
      nativeIndex: nativeIndexMap(entries)
    });
    await this.rememberDetails(sessionId, projected.events);
    const limit = Math.min(IMPORT_MAX_ENTRIES, Math.max(1, Math.trunc(maxEntries || IMPORT_MAX_ENTRIES)));
    const latest = projected.events.at(-1)?.native_position ?? 0;
    if (after > latest) {
      throw new HostError('stale_cursor', 'cursor is ahead of the session watermark');
    }
    const remaining = projected.events.filter((event) => event.native_position > after);
    const page: ProjectedEvent[] = [];
    let bytes = 0;
    for (const event of remaining) {
      if (page.length >= limit) break;
      const size = Buffer.byteLength(JSON.stringify(event), 'utf8');
      if (page.length > 0 && bytes + size > IMPORT_MAX_BYTES) break;
      bytes += size;
      page.push(event);
    }
    // Import progress is durable so a reconnect can resume the same cut without
    // re-importing an entry it has already handed out.
    const lastPosition = page.at(-1)?.native_position;
    if (lastPosition !== undefined) {
      const previous = binding.imported_through ?? 0;
      if (lastPosition > previous) {
        binding.imported_through = lastPosition;
        binding.import_started_at ??= this.now().toISOString();
        await this.saveBinding(binding);
      }
    }
    // Live deltas are ephemeral UI hints: hand each one out exactly once so a
    // reconnecting reader cannot duplicate streamed fragments. Durable history
    // remains the source of truth and is never derived from this buffer.
    const live = [...(this.liveHints.get(sessionId) ?? [])];
    this.liveHints.delete(sessionId);
    return {
      events: stripDetails(page),
      live,
      gaps: projected.gaps,
      next_cursor: page.at(-1)?.native_position ?? after,
      latest_cursor: latest,
      has_more: page.length < remaining.length,
      busy,
      adaptation_complete: !projected.fatal,
      native_session_id: binding.native_session_id,
      workspace_id: binding.workspace_id
    };
  }

  capabilities(composed = false){
    const settings={scopes:['session']};
    return manifest({host:this.hostRef,version:this.config.piVersion??'unknown',adapter:'0.0.1',content:composed?['text','image','file']:['text'],
      enabled:[...(composed ? [...reads,...resources,'session.create'] :
        ['host.describe','catalog.list','catalog.search','state.read','live.baseline','live.pull']),'session.resume','session.rename','message.submit',
      'attempt.cancel','interaction.read','interaction.respond','model.list','model.select','reasoning.select','context.compact',
      'input.candidates','command.invoke','extension.invoke'],
      features:{'message.submit':composed?lanes('steer','follow_up'):{...lanes('steer','follow_up'),modes:['steer','follow_up']},'input.candidates':{kinds:['command','file','session']},
        'model.select':settings,'reasoning.select':settings,'extension.invoke':{modes:['read']}},
      extensions:[{namespace:'rovewire.pi.stats',version:1,action:'read'}]});
  }

  async exchange(peer: string, input: unknown, composed = false): Promise<object> {
    const x = exchange(input);
    return respond(x, async () => {
      const caps=this.capabilities(composed);
      if(x.op==='host.describe')return {hosts:[caps],failures:[]};
      if(x.if_match&&x.if_match.profile_epoch!==caps.profile_epoch)throw new Rejection('stale_revision');
      if(x.op==='catalog.list'||x.op==='catalog.search'){
        if(!('host_ref' in x.target)||x.target.host_ref!==this.hostRef)throw new Rejection('grant_denied');
        const c=await this.catalog(peer);
        const selected=(id:string)=>!Array.isArray(x.body.workspace_ids)||x.body.workspace_ids.includes(id);
        const query=String(x.body.query??'').toLowerCase();
        const sessions=c.sessions.filter(v=>selected(v.workspace_id)&&v.title.toLowerCase().includes(query));
        const start=Number(x.body.page??0),end=start+Number(x.body.limit??50);
        if(!Number.isSafeInteger(start)||start<0||start>sessions.length)throw new Rejection('stale_cursor');
        return {workspaces:c.workspaces.filter(v=>selected(v.workspace_id)).map(v=>({workspace_id:v.workspace_id,label:v.title})),
          sessions:sessions.slice(start,end).map(v=>entry(alias(peer,this.hostRef,v.workspace_id,v.native_session_id),
            v.workspace_id,v.title,!this.canContinue(peer,this.workspaceById(v.workspace_id)),v.busy?'managed_active':'detached_idle')),
          has_more:end<sessions.length,...(end<sessions.length?{next:String(end)}:{})};
      }
      // The Gateway owns bind/create, receipts, synchronization and resource transfer.
      if(!x.target.session_id)throw new Rejection('unsupported_capability');
      const session = x.target.session_id;
      // History imports read the durable file and can follow a confirmed idle exit.
      if (!isWrite(x.op) && this.drains.has(session)) await this.drains.get(session);
      if (this.drains.has(session)) throw new Rejection('release_pending');
      using use = this.hold(session, isWrite(x.op));
      const binding = await this.requireBinding(peer, session);
      if (binding.workspace_id !== x.target.workspace_id) throw new Rejection('grant_denied');
      const writable=binding.write_peer===peer&&x.route?.mode==='continue'&&this.canContinue(peer,this.workspaceById(binding.workspace_id));
      const attempt=this.activeAttempts.get(session);
      const scope=alias(peer,session,x.target.binding_id);
      if(x.op==='input.candidates'){
        const kind=x.body.kind as HostInputKind;
        const values=await this.inputCandidates(peer,session,kind,String(x.body.query));
        const items=values.map(v=>({...v,kind}));
        return kind === 'command' ? commandPage(x, items) : {items,has_more:false};
      }
      if(x.op==='command.invoke'){
        const name=String(x.body.command_id);
        if (!writable) throw new Rejection('grant_denied');
        const profile = this.parseProfile(binding.profile ? canonicalJson(binding.profile) : undefined, binding.workspace_id);
        await this.ensureWriteLease(binding);
        await this.ensureRuntime(binding, profile.profile, profile.digest);
        if(!(await this.inputCandidates(peer,session,'command',name)).some(c=>c.id===name))throw new Rejection('grant_denied');
        const result=await this.submit(peer,session,x.request_id,('/'+name+' '+String(x.body.arguments)).trim(),undefined);
        if(result.state!=='completed')throw new Rejection('outcome_unknown');
        const ids = result.turn_id ? {turn_id:result.turn_id,attempt_id:result.attempt_id} : {};
        return {receipt:receipt(x,'completed',ids),command_id:name};
      }
      if(x.op==='attempt.cancel'){
        if(!writable||!attempt||attempt!==x.body.attempt_id||attempt!==x.if_match?.turn_id)throw new Rejection('stale_revision');
        // The cancel operation has its own receipt ID. Pi journals the
        // original submit under the Gateway's attempt ID.
        if (x.if_match?.attempt_id !== attempt) throw new Rejection('stale_revision');
        try {
          await this.cancel(peer,session,attempt,attempt);
        } catch (error) {
          if (error instanceof HostError && error.code === 'outcome_unknown') throw new Rejection('outcome_unknown');
          throw error;
        }
        return {receipt:receipt(x,'completed',{attempt_id:attempt,turn_id:attempt,evidence:{kind:'aborted_by_user',entity_id:attempt,
          attempt_id:attempt,turn_id:attempt,revision:x.request_id}})};
      }
      if(x.op==='state.read'||x.op==='interaction.read'){
        const runtime=this.runtimes.get(session);
        const info=await runtime?.state();
        if(info&&(info.session_id!==binding.native_session_id||runtime!==this.runtimes.get(session)))throw new Rejection('stale_binding');
        const dialogs=runtime?this.dialogs.get(runtime):undefined;
        const pending=dialogs?.list(scope,attempt)??[];
        if(x.op==='interaction.read'){
          if(!writable)throw new Rejection('grant_denied');
          const list=pending.filter(v=>!x.body.interaction_id||v.interaction_id===x.body.interaction_id);
          if(x.body.interaction_id&&!list.length)throw new Rejection('interaction_expired');
          return {pending:list};
        }
        const q=runtime&&info?this.queues.get(runtime)?.view(info.pending_message_count):undefined;
        const busy=info?.is_streaming||info?.is_compacting||!!attempt||!!pending.length||!!info?.pending_message_count;
        const control=!!attempt&&writable;
        const uncertain = !!runtime && this.uncertain.has(runtime);
        const occupancy = busy ? 'managed_active' : runtime && !uncertain ? 'managed_cooling' : 'external_unknown';
        return status(caps,String(info?.message_count??0),occupancy,writable && !uncertain,
          {pending_interactions_summary:summary(pending),model:effective(info),
           ...(Array.isArray(x.body.keys)&&x.body.keys.includes('session.interactions')?{pending:writable?pending:[]}:{}),
           queue:{status:writable?q?.queue_status??'inactive':'restricted',queue_revision:q?.queue_revision??'0',persistence:'ephemeral',
             items:writable?q?.queue.map(v=>({queue_id:v.queue_id,placement:v.placement,truncated:false,
               content:v.content.map((c,i)=>({...c,id:String(i)}))}))??[]:[],expired_queue:[]}},
          {can_cancel:control,can_steer:control,can_respond:control&&pending.length>0,...(attempt?{active_attempt_id:attempt,turn_id:attempt}:{})});
      }
      if (x.op === 'interaction.respond' || x.op === 'extension.invoke') {
        if (binding.write_peer !== peer || !this.canContinue(peer, this.workspaceById(binding.workspace_id))) {
          throw new Rejection('grant_denied');
        }
        const runtime = this.runtimes.get(session);
        if (!runtime) throw new Rejection('interaction_expired');
        await this.lease.assertOwned(session, this.owner);
        const current = await runtime.state();
        if (runtime !== this.runtimes.get(session) || current.session_id !== binding.native_session_id) {
          throw new Rejection('stale_revision');
        }
        if (x.op === 'extension.invoke') {
          if (!runtime.stats || x.body.namespace !== 'rovewire.pi.stats' || x.body.action !== 'read' ||
              x.body.version !== 1 || !row(x.body.value) || Object.keys(x.body.value).length) {
            throw new Rejection('unsupported_semantics');
          }
          const stats = await runtime.stats();
          if (!row(stats) || stats.sessionId !== current.session_id || !row(stats.tokens)) throw new Rejection('adaptation_incomplete');
          const count = (n: unknown) => {
            if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Rejection('adaptation_incomplete');
            return String(n);
          };
          return { value: { user_messages: count(stats.userMessages), assistant_messages: count(stats.assistantMessages),
              tool_calls: count(stats.toolCalls), tool_results: count(stats.toolResults), total_messages: count(stats.totalMessages),
              tokens: { input: count(stats.tokens.input), output: count(stats.tokens.output),
                cache_read: count(stats.tokens.cacheRead), cache_write: count(stats.tokens.cacheWrite), total: count(stats.tokens.total) } } };
        }
        const dialogs = this.dialogs.get(runtime);
        if (!dialogs || !runtime.answer) throw new Rejection('unsupported_capability');
        if(!row(x.body.answer)||x.body.claim_id!==undefined||x.if_match?.interaction_revision!==x.body.revision)throw new Rejection('stale_revision');
        const input = dialogs.take(scope, attempt, {...x,body:{...x.body,...x.body.answer}});
        try { await runtime.answer(input); }
        catch { this.uncertain.add(runtime); throw new Rejection('outcome_unknown'); }
        return { receipt: { receipt_id: x.request_id, state: 'accepted', effect:'admitted', entity_id: x.body.interaction_id } };
      }
      if (x.op === 'message.submit') {
        const mode = x.body.mode;
        const blocks = x.body.content;
        const attempt = x.if_match?.attempt_id;
        if ((mode !== 'steer' && mode !== 'follow_up') || !Array.isArray(blocks) || blocks.length !== 1 ||
            !row(blocks[0]) || blocks[0].type !== 'text' || typeof blocks[0].text !== 'string' ||
            !blocks[0].text.trim() || /^[!/]/.test(blocks[0].text.trimStart()) || blocks[0].text.includes('[rovewire-ref:') ||
            typeof attempt !== 'string' || !attempt) throw new Rejection('unsupported_semantics');
        if (binding.write_peer !== peer || !this.canContinue(peer, this.workspaceById(binding.workspace_id))) {
          throw new Rejection('grant_denied');
        }
        const runtime = this.runtimes.get(session);
        if (attempt !== this.activeAttempts.get(session) || !runtime) throw new Rejection('stale_revision');
        if (!runtime.queue) throw new Rejection('unsupported_capability');
        await this.lease.assertOwned(session, this.owner);
        const current = await runtime.state();
        if (current.session_id !== binding.native_session_id || !current.is_streaming || current.is_compacting ||
            runtime !== this.runtimes.get(session) || attempt !== this.activeAttempts.get(session) ||
            runtime.settlementCount() !== this.attemptSettleBaselines.get(session)) throw new Rejection('stale_revision');
        const result = await runtime.queue(mode, blocks[0].text).catch(() => {
          this.uncertain.add(runtime);
          throw new Rejection('outcome_unknown');
        });
        if (!row(result) || (result.disposition !== 'queued' && result.disposition !== 'handled')) {
          this.uncertain.add(runtime);
          throw new Rejection('outcome_unknown');
        }
        const pending = this.queues.get(runtime)?.view(0);
        const item = pending?.queue.slice().reverse().find(i => i.placement === (mode === 'steer' ? 'next_step' : 'follow_up'));
        return {receipt:receipt(x,result.disposition==='queued'?'queued':'accepted',{client_message_id:x.body.client_message_id,attempt_id:attempt,turn_id:attempt}),
          placement:mode==='steer'?'next_step':'follow_up',persistence:'ephemeral',...(item?{queue_id:item.queue_id}:{}),
          ...(pending?{queue_revision:pending.queue_revision}:{})};
      }
      if (x.op === 'live.baseline' || x.op === 'live.pull') {
        const live = this.windows.current(session);
        const runtime=this.runtimes.get(session);
        const pending=runtime?this.dialogs.get(runtime)?.list(scope,attempt)??[]:[];
        if (!live) return x.op==='live.baseline' ? idle() : {rebaseline_required:true,reason:'turn_ended'};
        const result = x.op==='live.baseline'
          ? live.baseline(summary(pending),writable?pending.map(v=>v.interaction_id):[])
          : await live.wait(x.body);
        return live.scoped(x.target.binding_id, result);
      }
      if (['session.resume', 'session.rename', 'model.list', 'model.select','reasoning.select', 'context.compact'].includes(x.op)) {
        const workspace = this.workspaceById(binding.workspace_id);
        if (!this.canContinue(peer, workspace) || binding.write_peer !== peer) throw new Rejection('grant_denied');
        const instructions = x.body.instructions;
        if (x.op === 'context.compact' && (x.body.expected_range !== undefined ||
            (instructions !== undefined && typeof instructions !== 'string'))) throw new Rejection('unsupported_semantics');
        const title = x.body.title;
        const model = x.body.model_id?{provider:x.body.provider_id,model_id:x.body.model_id}:undefined;
        if (x.op === 'session.rename' && (typeof title !== 'string' || !title || title !== sanitizeTitle(title))) {
          throw new Rejection('invalid_request');
        }
        if (x.op === 'model.select' && (x.body.scope !== 'session' || !row(model) ||
            Object.keys(model).length !== 2 || typeof model.provider !== 'string' || typeof model.model_id !== 'string')) {
          throw new Rejection('unsupported_semantics');
        }
        const offset = x.body.page ?? '0';
        if (typeof offset !== 'string' || !/^(0|[1-9][0-9]{0,6})$/.test(offset)) throw new Rejection('stale_cursor');
        const profile = this.parseProfile(binding.profile ? canonicalJson(binding.profile) : undefined, workspace.id);
        let runtime = this.runtimes.get(session);
        if (x.op === 'model.list') {
          // A pure read: borrow the live runtime's directory when there is one,
          // otherwise read Pi's model directory without acquiring a write lease
          // or starting a runtime for the cold session.
          const choices = allowedModels(profile.profile, await this.modelDirectory(runtime));
          const start = Number(offset);
          if (start > choices.length) throw new Rejection('stale_cursor');
          const more = choices.length > start + 64;
          return {
            models: choices.slice(start, start + 64).map(m => ({
              provider_id: m.provider,
              model_id: m.model_id,
              label: m.label,
              available: true,
              efforts: m.efforts
            })),
            providers: [...new Set(choices.map(m => m.provider))].map(id => ({
              provider_id: id,
              label: id,
              configured: true,
              is_default: false
            })),
            failures: [],
            has_more: more,
            ...(more ? { next: String(start + 64) } : {})
          };
        }
        const wasCold = !runtime;
        await this.ensureWriteLease(binding);
        runtime = await this.ensureRuntime(binding, profile.profile, profile.digest);
        let current = await runtime.state();
        if (current.session_id !== binding.native_session_id) throw new Rejection('grant_denied');
        if(model&&effective(current).revision!==x.if_match?.entity_revision){
          // state.read reports the model as unknown while no runtime is open.
          // The first selection on such a cold session warms the runtime and
          // reveals the restored model (same provider/model as the file), so
          // the placeholder revision from that cold state is still accepted.
          if (!wasCold || x.if_match?.entity_revision !== effective(undefined).revision) {
            throw new Rejection('stale_revision');
          }
        }
        if (x.op === 'model.select'||x.op==='reasoning.select') {
          const choices = allowedModels(profile.profile, await this.modelDirectory(runtime));
          if (!row(model) || !choices.some(m => m.provider === model.provider && m.model_id === model.model_id)) {
            throw new Rejection('grant_denied');
          }
          if (x.op === 'reasoning.select' && !(choices.find(m =>
              m.provider === model.provider && m.model_id === model.model_id)?.efforts ?? [])
              .includes(String(x.body.thinking_level))) {
            throw new Rejection('unsupported_semantics');
          }
        }
        if (x.op !== 'session.resume') {
          if (current.is_streaming || current.is_compacting || this.activeAttempts.has(session) || this.managing.has(session)) {
            throw new Rejection('session_busy');
          }
          this.managing.add(session);
          try {
            if (x.op === 'context.compact') {
              if (!runtime.compact) throw new Rejection('unsupported_capability');
              if (current.pending_message_count) throw new Rejection('session_busy');
              const before = await runtime.entries();
              if (!before.leafId) throw new Rejection('unsupported_semantics');
              const branch = selectActiveBranch(before.entries, before.leafId);
              if (branch.at(-1)?.type === 'compaction') throw new Rejection('unsupported_semantics');
              // Match the persisted boundary to this RPC before acknowledging completion.
              try {
                const result = await runtime.compact(typeof instructions === 'string' ? instructions : undefined);
                const after = await runtime.entries(before.leafId);
                const boundary = after.entries.find(e => e.id === after.leafId && e.type === 'compaction');
                if (!row(result) || !boundary?.id || boundary.parentId !== before.leafId ||
                    !boundary.firstKeptEntryId || !branch.some(e => e.id === boundary.firstKeptEntryId) ||
                    boundary.firstKeptEntryId !== result.firstKeptEntryId || boundary.summary !== result.summary ||
                    typeof result.summary !== 'string' || typeof result.tokensBefore !== 'number' ||
                    !Number.isSafeInteger(result.tokensBefore) || result.tokensBefore < 0 ||
                    boundary.tokensBefore !== result.tokensBefore ||
                    (await runtime.state()).session_id !== binding.native_session_id) throw new Rejection('outcome_unknown');
                return {receipt:receipt(x,'completed',{entity_id:alias(x.target.binding_id,boundary.id)})};
              } catch { throw new Rejection('outcome_unknown'); }
            }
            if (x.op === 'session.rename' && typeof title === 'string' && runtime.rename) await runtime.rename(title);
            else if (x.op === 'model.select' && row(model) && runtime.selectModel) {
              await runtime.selectModel(String(model.provider), String(model.model_id));
            } else if(x.op==='reasoning.select'&&runtime.selectThinking&&model?.model_id===current.model&&model?.provider===current.provider){
              await runtime.selectThinking(String(x.body.thinking_level));
            } else throw new Rejection('unsupported_capability');
            current = await runtime.state();
            if (current.session_id !== binding.native_session_id ||
                (x.op==='reasoning.select'&&x.body.thinking_level!==current.thinking_level)||
                (x.op === 'session.rename' && current.session_name !== title) ||
                (row(model) && (current.provider !== model.provider || current.model !== model.model_id))) {
              throw new Rejection('outcome_unknown');
            }
          } catch (error) {
            if (error instanceof Rejection && error.message === 'outcome_unknown') this.uncertain.add(runtime);
            throw error;
          } finally { this.managing.delete(session); }
        }
        if(x.op==='session.rename')return {receipt:receipt(x),title};
        if(x.op==='session.resume')return {receipt:receipt(x),session:entry(alias(session),binding.workspace_id,
          current.session_name??'',false,current.is_streaming?'managed_active':'managed_cooling')};
        const value=effective(current);
        return {receipt:receipt(x),scope_effect:'session',current:value,revision:value.revision};
      }
      if (!x.route?.import)throw new Rejection('unsupported_capability');
      const stamp = async () => {
        const info = await stat(binding.session_file, { bigint: true });
        return { key: [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].join('/'), bytes: Number(info.size) };
      };
      const key = JSON.stringify([peer, session, binding.native_session_id, binding.workspace_path, binding.session_file]);
      // The SDK creates the JSONL lazily. An absent file is an empty history
      // only for a fresh live creation with no native messages.
      let current = await stamp().catch(async error => {
        if (error.code !== 'ENOENT' || !binding.create_fingerprint) throw error;
        const runtime = this.runtimes.get(session);
        const info = await runtime?.state();
        if (!info || runtime !== this.runtimes.get(session) || info.session_id !== binding.native_session_id) {
          throw new Rejection('stale_binding');
        }
        // The first append can land while get_state is in flight. Never throw
        // the stale ENOENT or infer a missing history from the RPC alone.
        return stamp().catch(second => {
          if (second.code !== 'ENOENT') throw second;
          if (info.message_count === 0) return undefined;
          throw new Rejection('stale_cursor');
        });
      });
      if (!current) return historyPage(x, [], () => [], countPi);
      if (current.bytes>=256*1024 && x.route.native_window===4) {
        const header=await readSessionHeader(binding.session_file);
        if(header.id!==binding.native_session_id || !this.matchesBinding(header.cwd,binding))
          throw new Rejection('grant_denied');
        const space=this.workspaceById(binding.workspace_id);
        const details=toolDetailsAllowed(x,binding.write_peer===peer && this.canContinue(peer,space));
        const snapshot=current.key;
        const baseline=this.turns.baseline(session);
        const check=async()=>{
          if(this.turns.baseline(session)!==baseline || (await stamp()).key!==snapshot)throw new Rejection('stale_cursor');
          if(!this.canRead(peer,space)||((details||writable)&&!this.canContinue(peer,space)))
            throw new Rejection('grant_denied');
        };
        const page=await piWindow(x,this.config.stateDir,binding.session_file,alias(key,details,this.config.publishReasoning),
          async entries=>{
            const chunk=await this.turns.read(x,entries,this.config.publishReasoning!==false,details,
              writable ? peer:undefined,true);
            return chunk.records as Record<string,unknown>[];
          },check,baseline);
        await check();
        return page;
      }
      let cached = this.historyCache.get(key);
      this.historyCache.delete(key);
      for (let scan = 0; cached?.stamp !== current.key; scan++) {
        if (scan === 4) throw new Rejection('backpressure');
        const file = await readSessionFile(binding.session_file);
        if (file.header.id !== binding.native_session_id || !this.matchesBinding(file.header.cwd, binding)) {
          throw new Rejection('grant_denied');
        }
        const end = await stamp();
        if (end.key !== current.key) {
          current = end;
          continue;
        }
        cached = { stamp: current.key, entries: selectActiveBranch(file.entries), bytes: current.bytes };
      }
      if (!cached) throw new Rejection('stale_cursor');
      if (cached.bytes <= 16 * 1024 * 1024) {
        Object.freeze(cached.entries);
        this.historyCache.set(key, cached);
        let bytes = [...this.historyCache.values()].reduce((n, v) => n + v.bytes, 0);
        for (const [old, value] of this.historyCache) {
          if (this.historyCache.size <= 16 && bytes <= 32 * 1024 * 1024) break;
          this.historyCache.delete(old);
          bytes -= value.bytes;
        }
      }
      const details = toolDetailsAllowed(x, binding.write_peer === peer &&
        this.canContinue(peer, this.workspaceById(binding.workspace_id)));
      const window = await this.turns.read(x, cached.entries, this.config.publishReasoning !== false,
        details, writable ? peer : undefined);
      const space = this.workspaceById(binding.workspace_id);
      if (!this.canRead(peer, space) || ((details || writable) && !this.canContinue(peer, space))) throw new Rejection('grant_denied');
      return window;
    });
  }

  async live(
    peer: string,
    sessionId: string,
    afterLiveCheckpoint?: string,
    maxFrames = 64
  ): Promise<HostLive> {
    const after = this.decodeLiveCheckpoint(afterLiveCheckpoint);
    await this.requireBinding(peer, sessionId);
    const buffered = this.liveFrames.get(sessionId) ?? [];
    const readable = buffered.filter((frame) => frame.checkpoint > after);
    const limit = Math.min(256, Math.max(1, Math.trunc(maxFrames || 64)));
    const page = readable.slice(0, limit);
    const frames: HostLiveFrame[] = [];
    // The numeric sequence is adapter-internal; the wire carries only the opaque
    // encoded checkpoint on both each frame and the resume token.
    for (const frame of page) {
      const kind = liveKind(frame.event);
      if (!kind) continue;
      const text = frame.event.text ?? (frame.event.tool_call_id ? frame.event.name : undefined);
      frames.push({
        kind,
        attempt_id: frame.attempt_id,
        ...(frame.event.tool_call_id ? { tool_call_id: frame.event.tool_call_id } : {}),
        native_checkpoint: encodeCheckpoint(frame.checkpoint),
        transient: true,
        ...(text !== undefined ? { text } : {}),
        ...(frame.event.status ? { status: frame.event.status } : {}),
        ...(frame.event.outcome ? { outcome: frame.event.outcome } : {})
      });
    }
    // Advance across internal events even when a page contains no public frame.
    const lastCheckpoint = page.at(-1)?.checkpoint;
    return {
      frames,
      ...(lastCheckpoint !== undefined
        ? { next_live_checkpoint: encodeCheckpoint(lastCheckpoint) }
        : {}),
      has_more: page.length < readable.length
    };
  }

  // Live checkpoints are opaque strings on the wire; an absent or empty value
  // means "from the beginning", and a malformed value is a caller error.
  private decodeLiveCheckpoint(value: string | undefined): number {
    if (value === undefined || value === '') return 0;
    const decoded = decodeCheckpoint(value);
    if (decoded === undefined) {
      throw new HostError('invalid_request', 'after_live_checkpoint is not a valid checkpoint');
    }
    return decoded;
  }

  async submit(
    peer: string,
    sessionId: string,
    requestId: string,
    prompt: string,
    profileJson: string | undefined,
    attachments: readonly AttachedFile[] = []
  ): Promise<SubmitResult> {
    using use = this.hold(sessionId, true);
    const work = this.submitInner(peer, sessionId, requestId, prompt, profileJson, attachments);
    this.inflightSubmits.add(work);
    try {
      return await work;
    } finally {
      this.inflightSubmits.delete(work);
    }
  }

  private async submitInner(
    peer: string,
    sessionId: string,
    requestId: string,
    prompt: string,
    profileJson: string | undefined,
    attachments: readonly AttachedFile[]
  ): Promise<SubmitResult> {
    if (!requestId || requestId.length > 128) {
      throw new HostError('invalid_request', 'request_id is required');
    }
    if (!prompt || Buffer.byteLength(prompt, 'utf8') > 64 * 1024) {
      throw new HostError('invalid_request', 'prompt is empty or too large');
    }
    if (unsupportedInteraction(prompt)) {
      throw new HostError(
        'unsupported_capability',
        'typed slash, @reference, or attachment input is unsupported; send plain prompt text'
      );
    }
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const binding = await this.loadBinding(sessionId);
    if (!binding) throw new HostError('not_found', 'session binding not found');
    const workspace = this.workspaceById(binding.workspace_id);
    if (!this.canContinue(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow continuing sessions for this peer');
    }
    if (binding.write_peer !== peer) {
      throw new HostError(
        'session_not_exclusive',
        'submit requires a write open by this peer before execution'
      );
    }

    let profile: { profile: PiAgentProfile; digest: string };
    if (profileJson === undefined && binding.profile) {
      profile = {
        profile: binding.profile,
        digest: binding.profile_digest ?? sha256Hex(canonicalJson(binding.profile))
      };
    } else {
      profile = this.parseProfile(profileJson, workspace.id);
    }
    if (binding.profile_digest && profile.digest !== binding.profile_digest) {
      throw new HostError(
        'conflict',
        'submit profile differs from the profile registered for this session'
      );
    }

    const { images, documents } = await loadAttachments(this.config.stateDir, attachments).catch(error => {
      if (error instanceof HostError) throw error;
      throw new HostError('invalid_request', 'Gateway attachment is unavailable');
    });
    const tools = profile.profile.tools ?? this.config.tools;
    if (documents.some(document => 'path' in document) && tools && !tools.includes('read')) {
      throw new HostError('unsupported_capability', 'Binary or large text attachments require the Pi read tool');
    }
    const effectivePrompt = withAttachmentContext(prompt, documents);
    const beginRequest = {
      request_id: requestId,
      requester: peer,
      session_id: sessionId,
      native_session_id: binding.native_session_id,
      prompt: effectivePrompt,
      ...(attachments.length ? { attachment_manifest: sha256Hex(canonicalJson(attachments)) } : {}),
      profile_digest: profile.digest
    };
    // Deduplicate before touching the lease or spawning Pi: a lost receipt must
    // return the original state without a second execution attempt.
    const existing = await this.journal.lookup(peer, sessionId, requestId);
    if (existing) {
      if (existing.fingerprint !== this.journal.fingerprint(beginRequest)) {
        throw new HostError('conflict', 'request ID was reused with a different fingerprint');
      }
      return this.fromRecord(existing);
    }

    await this.ensureWriteLease(binding);

    const begun = await this.journal.begin(beginRequest);
    if (!begun.created) return this.fromRecord(begun.record);
    let record = await this.updateJournal(begun.record, {
      state: 'running',
      task_id: randomUUID(),
      // The host-session contract defines the attempt id as the request id the
      // Gateway passes to `submit` (wiring doc: request_id = attempt_id). Live
      // frames and cancellation must correlate with that same id; minting a
      // separate local id would orphan every draft and make cancel unmatchable.
      attempt_id: requestId
    });
    const attemptId = record.attempt_id as string;
    if (this.activeAttempts.has(sessionId) || this.managing.has(sessionId)) {
      await this.journal.remove(peer, sessionId, requestId);
      throw new HostError('busy', 'another attempt is already active for this session');
    }
    this.activeAttempts.set(sessionId, attemptId);

    let promptAttempted = false;
    const command = /^\/([^\s]+)/.exec(prompt.trimStart())?.[1];
    const notifications: string[] = [];
    let stopNotifications: (() => void) | undefined;
    try {
      const runtime = await this.ensureRuntime(binding, profile.profile, profile.digest);
      const state = await runtime.state();
      if (state.is_streaming || state.is_compacting) {
        await this.journal.remove(peer, sessionId, requestId);
        throw new HostError('busy', 'Pi is already processing this session');
      }
      const currentBinding = await this.loadBinding(sessionId);
      if (currentBinding?.write_peer !== peer) {
        await this.journal.remove(peer, sessionId, requestId);
        throw new HostError(
          'session_not_exclusive',
          'write ownership changed before this attempt started'
        );
      }

      if (command && !(await runtime.commands?.())?.some((entry) => entry.name === command)) {
        throw new HostError('unsupported_capability', 'Pi does not offer this command in the current session');
      }
      const before = await runtime.entries();
      const baselineEntryId = before.entries.at(-1)?.id;
      const beforeProjection = projectSession(selectActiveBranch(before.entries, before.leafId), {
        includeUserInput: false,
        publishReasoning: this.config.publishReasoning === true,
        settled: true,
        nativeIndex: nativeIndexMap(before.entries)
      });
      // Persist the resume point before prompting so a crash-time lookup can read
      // the session up to the last published native position without re-running.
      const baselineCursor = beforeProjection.events.at(-1)?.native_position ?? 0;
      record = await this.updateJournal(record, {
        ...(baselineEntryId ? { baseline_entry_id: baselineEntryId } : {}),
        cursor: baselineCursor
      });
      const settleBaseline = runtime.settlementCount();
      this.attemptSettleBaselines.set(sessionId, settleBaseline);
      let notificationFailed = false;
      if (command) {
        stopNotifications = runtime.onEvent((event) => {
          if (event.type !== 'extension_ui_request' || event.method !== 'notify') return;
          if (event.notifyType === 'error') notificationFailed = true;
          if (typeof event.message === 'string' && notifications.length < 16) {
            notifications.push(boundedText(event.message.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''), 1024));
          }
        });
      }
      const settleBy = performance.now() + 80_000;
      this.turns.begin(sessionId, attemptId, before.leafId ?? baselineEntryId ?? null);
      this.windows.beginTurn(sessionId,attemptId);
      promptAttempted = true;
      const accepted = await runtime.prompt(
        command ? prompt.trimStart() : withAttachmentContext(prompt, documents), images);
      if (accepted.disposition === 'handled') {
        if (!command) {
          const unknown = await this.updateJournal(record, { state: 'outcome_unknown' });
          return this.fromRecord(unknown);
        }
        const commandResult: ProjectedEvent = {
          native_entry_id: attemptId + ':command',
          native_position: baselineCursor + 1,
          event: { type: 'agent_output', text: notifications.filter(Boolean).join('\n') || 'Pi handled /' + command }
        };
        const state = notificationFailed ? 'failed' : 'completed';
        const updated = await this.updateJournal(record, { state, command_result: commandResult });
        await this.outbox.markTerminal(attemptId, state);
        return this.fromRecord(updated);
      }
      // A handled extension has no agent_settled event. The runtime also
      // replays a settlement after our baseline if it arrived during prompt.
      const settled = await runtime.waitForSettled(Math.max(1, settleBy - performance.now()), settleBaseline);

      const after = await runtime.entries();
      const afterProjection = projectSession(selectActiveBranch(after.entries, after.leafId), {
        includeUserInput: false,
        publishReasoning: this.config.publishReasoning === true,
        settled: true,
        nativeIndex: nativeIndexMap(after.entries)
      });
      // Diff by native entry identity: Pi can rewrite indices during compaction
      // or branching, so positional comparison would lose the new turn.
      const beforeIds = new Set(beforeProjection.events.map((event) => event.native_entry_id));
      const freshEvents = afterProjection.events.filter(
        (event) => !beforeIds.has(event.native_entry_id)
      );
      await this.rememberDetails(sessionId, freshEvents);
      const cursor = afterProjection.events.at(-1)?.native_position ?? 0;
      for (const event of freshEvents) {
        const outbox = await this.outbox.load(attemptId);
        const position = this.outbox.nextPosition(outbox);
        const pending = {
          position,
          ingress_id: this.outbox.ingressId(attemptId, position),
          event: event.event,
          ...(event.detail ? { detail: event.detail } : {})
        };
        const fresh = await this.outbox.reserve(attemptId);
        if (!fresh) {
          const previous = await this.outbox.load(attemptId);
          if (previous?.pending) await this.outbox.acknowledge(attemptId, previous.pending);
        }
        await this.outbox.stage(attemptId, pending);
        await this.outbox.acknowledge(attemptId, pending);
      }

      const branchAfter = selectActiveBranch(after.entries, after.leafId);
      let lastUserIndex = -1;
      for (let index = 0; index < branchAfter.length; index += 1) {
        if (branchAfter[index]?.message?.role === 'user') lastUserIndex = index;
      }
      const final =
        lastUserIndex >= 0
          ? [...branchAfter.slice(lastUserIndex + 1)]
              .reverse()
              .find((entry) => entry.message?.role === 'assistant')
          : undefined;
      const outcome: AttemptOutcome =
        settled.aborted === true || final?.message?.stopReason === 'aborted'
          ? 'cancelled'
          : afterProjection.fatal || !final
            ? 'outcome_unknown'
            : terminalOutcome(
                false,
                final.message?.stopReason,
                final.message?.stopReason === 'error'
              );
      if (outcome === 'outcome_unknown') this.uncertain.add(runtime);
      const updated = await this.updateJournal(record, { state: mapOutcome(outcome), cursor });
      // Losing optional correlation must not change a committed result.
      const confirmed = final && !before.entries.some(entry => entry.id === final.id) &&
        await this.turns.confirm(peer, sessionId, attemptId, branchAfter, final, updated.state).catch(() => false);
      await this.outbox.markTerminal(attemptId, mapOutcome(outcome) as OutboxTerminal);
      return {
        task_id: updated.task_id as string,
        attempt_id: attemptId,
        ...(command && confirmed && updated.state === 'completed' ? {turn_id:attemptId} : {}),
        state: updated.state,
        cursor,
        events: stripDetails(freshEvents),
        gaps: afterProjection.gaps,
        outcome
      };
    } catch (error) {
      const host = asHostError(error);
      if (
        !promptAttempted ||
        host.code === 'busy' ||
        host.code === 'not_accepted' ||
        host.code === 'invalid_request' ||
        host.code === 'invalid_profile' ||
        host.code === 'unsupported_capability'
      ) {
        // Pi never started a run, so the request ID stays retryable.
        await this.journal.remove(peer, sessionId, requestId).catch(() => undefined);
        throw host;
      }
      const uncertainRuntime = this.runtimes.get(sessionId);
      if (uncertainRuntime) this.uncertain.add(uncertainRuntime);
      const updated = await this.updateJournal(record, { state: 'outcome_unknown' });
      if (updated.state === 'outcome_unknown') {
        throw new HostError('outcome_unknown', 'Pi may have received the prompt; refusing to resubmit');
      }
      throw host;
    } finally {
      this.turns.release(sessionId, attemptId);
      stopNotifications?.();
      if (this.activeAttempts.get(sessionId) === attemptId) {
        this.windows.delete(sessionId);
        const currentRuntime=this.runtimes.get(sessionId);
        if(currentRuntime)this.dialogs.get(currentRuntime)?.list("",undefined);
        this.activeAttempts.delete(sessionId);
        this.attemptSettleBaselines.delete(sessionId);
      }
    }
  }

  async cancel(
    peer: string,
    sessionId: string,
    attemptId: string,
    requestId: string
  ): Promise<CancelResult> {
    const binding = await this.loadBinding(sessionId);
    if (!binding) throw new HostError('not_found', 'session binding not found');
    const workspace = this.workspaceById(binding.workspace_id);
    if (!this.canContinue(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow continuing sessions for this peer');
    }
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      throw new HostError(
        'unsupported_capability',
        'the Pi runtime is not held by this process; cancellation after restart is unsupported'
      );
    }
    await this.lease.assertOwned(sessionId, this.owner);
    const record = await this.journal.lookup(peer, sessionId, requestId);
    if (!record || record.attempt_id !== attemptId || record.state !== 'running') {
      throw new HostError('conflict', 'cancellation does not match an active running request');
    }
    const baseline = this.attemptSettleBaselines.get(sessionId);
    if (this.activeAttempts.get(sessionId) !== attemptId || baseline === undefined) {
      throw new HostError('conflict', 'the target attempt is not active in Pi');
    }
    const state = await runtime.state();
    if (this.activeAttempts.get(sessionId) !== attemptId || this.runtimes.get(sessionId) !== runtime ||
        this.attemptSettleBaselines.get(sessionId) !== baseline) {
      throw new HostError('conflict', 'the active run changed while checking cancellation');
    }
    const count = runtime.settlementCount();
    if (!state.is_streaming) {
      // A reused Pi process retains the previous turn's settlement until the next one arrives.
      if (count === baseline + 1 && runtime.lastSettled()?.aborted === true) {
        const updated = await this.updateJournal(record, { state: 'cancelled' });
        if (updated.state !== 'cancelled') {
          throw new HostError('conflict', 'the request had already settled with a different outcome');
        }
        return {
          cancelled: true,
          evidence: { agent_settled_aborted: true, attempt_id: attemptId }
        };
      }
      throw new HostError('conflict', 'the target run is no longer streaming');
    }
    if (count !== baseline) {
      throw new HostError('conflict', 'the active run changed while checking cancellation');
    }
    // The in-flight submit owns cleanup until it has reconciled the final
    // native entry. Releasing its slot here could admit a second turn first.
    const settleBy = performance.now() + 30_000;
    try {
      await runtime.abort();
      const settled = await runtime.waitForSettled(Math.max(1, settleBy - performance.now()), baseline);
      if (settled.aborted !== true) {
        // The submit path owns natural completion. An unconfirmed abort
        // must not race it to an irreversible outcome_unknown journal entry.
        throw new HostError('outcome_unknown', 'abort returned without aborted settlement evidence');
      }
      const updated = await this.updateJournal(record, { state: 'cancelled' });
      if (updated.state !== 'cancelled') {
        throw new HostError('conflict', 'the request had already settled with a different outcome');
      }
      return {
        cancelled: true,
        evidence: { agent_settled_aborted: true, attempt_id: attemptId }
      };
    } catch (error) {
      if (error instanceof HostError && error.code === 'conflict') throw error;
      if (error instanceof HostError && error.code === 'outcome_unknown') throw error;
      const updated = await this.updateJournal(record, { state: 'outcome_unknown' }).catch(
        () => undefined
      );
      if (updated && updated.state !== 'outcome_unknown') {
        throw new HostError('conflict', 'the request settled before abort evidence arrived');
      }
      throw new HostError('unsupported_capability', 'Pi abort evidence is unavailable');
    }
  }

  async detail(peer: string, reference: string, expectedDigest?: string): Promise<DetailResult> {
    if (!/^sha256\/[a-f0-9]{64}$/.test(reference)) {
      throw new HostError('invalid_request', 'detail reference must be sha256/<hex>');
    }
    const record = await readJson<DetailRecord>(this.detailPath(reference));
    if (!record) throw new HostError('not_found', 'detail is not available');
    const owners = record.session_ids ?? (record.session_id ? [record.session_id] : []);
    let authorized = false;
    for (const owner of owners) {
      try {
        await this.requireBinding(peer, owner);
        authorized = true;
        break;
      } catch {
        // Try the next owning session; a detail can be shared by many sessions.
      }
    }
    if (!authorized) throw new HostError('grant_denied', 'peer cannot read this detail');
    const digest = sha256Hex(record.content);
    if (`sha256/${digest}` !== reference || (expectedDigest && digest !== expectedDigest)) {
      throw new HostError('gateway_unavailable', 'detail digest verification failed');
    }
    return { reference, content: record.content, digest };
  }

  async lookup(peer: string, sessionId: string, requestId: string): Promise<RequestRecord | null> {
    await this.requireBinding(peer, sessionId);
    return (await this.journal.lookup(peer, sessionId, requestId)) ?? null;
  }

  async recover(replay?: ReplaySink): Promise<RecoveryReport> {
    if (this.recovering) return this.recovering;
    const sink = replay ?? new LocalReplayLog(join(this.config.stateDir, 'replay'));
    const work = this.recoverInner(sink);
    this.recovering = work;
    try {
      return await work;
    } finally {
      this.recovering = undefined;
    }
  }

  private async recoverInner(sink: ReplaySink): Promise<RecoveryReport> {
    const report = emptyRecoveryReport();
    const records = await this.journal.list();
    report.scanned = records.length;
    for (const record of records) {
      const entry: RecoveryRecord = {
        request_id: record.request_id,
        requester: record.requester,
        session_id: record.session_id,
        ...(record.attempt_id ? { attempt_id: record.attempt_id } : {}),
        previous_state: record.state,
        state: record.state,
        receipt: 'skipped',
        replayed_ingress_ids: [],
        duplicated_ingress_ids: []
      };
      try {
        if (record.attempt_id && this.activeAttempts.get(record.session_id) === record.attempt_id) {
          entry.receipt = 'active';
          entry.note = 'attempt is still active in this process';
          report.records.push(entry);
          continue;
        }
        await this.replayOutbox(record, sink, entry, report);
        if (isTerminalRequestState(record.state)) {
          report.terminal_skipped += 1;
          report.records.push(entry);
          continue;
        }
        const inspection = await this.inspectJournalRecord(record);
        entry.receipt = inspection.receipt;
        if (inspection.note) entry.note = inspection.note;
        const target = mapOutcome(inspection.outcome ?? 'outcome_unknown');
        const updated = await this.updateJournal(record, { state: target });
        entry.state = updated.state;
        if (updated.state === target) {
          if (record.attempt_id) {
            await this.outbox.markTerminal(record.attempt_id, target as OutboxTerminal);
          }
        } else {
          entry.note = 'journal state changed during recovery; terminal state kept';
        }
        if (inspection.outcome) entry.outcome = inspection.outcome;
        report.resolved += 1;
        if (updated.state === 'outcome_unknown') report.outcome_unknown += 1;
      } catch (error) {
        entry.note = error instanceof Error ? error.message : 'recovery failed';
      }
      report.records.push(entry);
    }
    return report;
  }

  /**
   * Deliver staged outbox events to an idempotent sink and advance the outbox.
   * A failed delivery keeps the pending event for the next recovery pass.
   */
  private async replayOutbox(
    record: RequestRecord,
    sink: ReplaySink,
    entry: RecoveryRecord,
    report: RecoveryReport
  ): Promise<void> {
    if (!record.attempt_id) return;
    for (let guard = 0; guard < 128; guard += 1) {
      const outbox = await this.outbox.load(record.attempt_id);
      const pending = outbox.pending;
      if (!pending) return;
      const replay: ReplayEntry = {
        ingress_id: pending.ingress_id,
        attempt_id: record.attempt_id,
        request_id: record.request_id,
        requester: record.requester,
        session_id: record.session_id,
        native_session_id: record.native_session_id,
        event: pending.event,
        ...(pending.detail ? { detail: pending.detail } : {}),
        ...(pending.gap ? { gap: pending.gap } : {})
      };
      let disposition: 'delivered' | 'duplicated';
      try {
        disposition = await sink.replay(replay);
      } catch {
        report.replay_failures += 1;
        entry.note = 'replay sink did not accept the pending ingress event';
        return;
      }
      if (disposition === 'delivered') {
        report.replayed += 1;
        entry.replayed_ingress_ids.push(pending.ingress_id);
      } else {
        report.duplicated += 1;
        entry.duplicated_ingress_ids.push(pending.ingress_id);
      }
      await this.outbox.acknowledge(record.attempt_id, pending);
    }
  }

  private async inspectJournalRecord(record: RequestRecord): Promise<{
    receipt: RecoveryRecord['receipt'];
    outcome?: AttemptOutcome;
    note?: string;
  }> {
    const binding = await this.loadBinding(record.session_id);
    if (!binding) return { receipt: 'unavailable', note: 'session binding is missing' };
    let file;
    try {
      file = await readSessionFile(binding.session_file);
    } catch {
      return { receipt: 'unavailable', note: 'native session file is unreadable' };
    }
    if (
      file.header.id !== binding.native_session_id ||
      binding.native_session_id !== record.native_session_id
    ) {
      return { receipt: 'unavailable', note: 'native session identity does not match the binding' };
    }
    if (!this.matchesBinding(file.header.cwd, binding)) {
      return { receipt: 'unavailable', note: 'native session moved outside its workspace' };
    }
    const inspection = inspectReceipt(
      selectActiveBranch(file.entries),
      record.prompt,
      record.baseline_entry_id
    );
    if (inspection.receipt === 'absent') return { receipt: 'absent' };
    if (!inspection.terminal) return { receipt: 'unsettled' };
    return {
      receipt: 'proven',
      outcome: inspection.outcome ?? 'outcome_unknown'
    };
  }

  // A read may borrow a live runtime but never renew its idle deadline.
  // Invalidate the prior timer synchronously before a write can await I/O.
  private hold(id: string, write: boolean) {
    if (this.closing) throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    if (this.drains.has(id) || (write && this.failedStarts.has(id))) throw new HostError('busy', 'Pi writer is closing');
    if (write) this.stopCooling(id);
    this.users.set(id, (this.users.get(id) ?? 0) + 1);
    return { [Symbol.dispose]: () => {
      const count = this.users.get(id)! - 1;
      if (count) this.users.set(id, count);
      else this.users.delete(id);
      if (write) this.cool(id);
    }};
  }

  private stopCooling(id: string) {
    clearTimeout(this.cooling.get(id));
    this.cooling.delete(id);
  }

  private cool(id: string) {
    const runtime = this.runtimes.get(id);
    if (this.closing || !runtime || this.uncertain.has(runtime) || this.cooling.has(id)) return;
    const timer = setTimeout(() => {
      if (this.cooling.get(id) !== timer) return;
      void this.releaseIdle(id).catch(() => {
        // A failed observation is not evidence that it is safe to close.
      }).finally(() => {
        if (this.cooling.get(id) === timer) {
          this.cooling.delete(id);
          if (this.runtimes.get(id) === runtime) this.cool(id);
        }
      });
    }, 9000);
    timer.unref();
    this.cooling.set(id, timer);
  }

  // Local housekeeping only. A Pi lease does not prove external terminal ownership.
  async releaseIdle(id: string): Promise<boolean> {
    const runtime = this.runtimes.get(id);
    const timer = this.cooling.get(id);
    const eligible = () => !this.closing && this.runtimes.get(id) === runtime &&
      this.cooling.get(id) === timer && !this.users.has(id) && !this.drains.has(id) &&
      !this.activeAttempts.has(id) && !this.managing.has(id) && !this.runtimeOpens.has(id);
    if (!runtime || !timer || this.uncertain.has(runtime) || !eligible()) return false;
    const state = await runtime.state();
    if (!eligible() || state.is_streaming || state.is_compacting || state.pending_message_count !== 0 ||
        !state.session_file || !state.message_count) return false;
    // A newly created Pi session has no JSONL until the first durable turn.
    const binding = await this.loadBinding(id);
    if (!eligible() || !binding || binding.native_session_id !== state.session_id ||
        !samePath(binding.session_file, state.session_file)) return false;
    const { leafId } = await runtime.entries();
    if (!eligible()) return false;
    const file = await readSessionFile(binding.session_file);
    if (!leafId || file.entries.at(-1)?.id !== leafId ||
        !this.matchesBinding(file.header.cwd, binding) ||
        file.header.id !== state.session_id || !eligible() || this.uncertain.has(runtime) ||
        this.dialogs.get(runtime)?.pending ||
        this.queues.get(runtime)?.view(0).queue_status !== 'current') return false;
    this.stopCooling(id);
    const drain = this.drainWriter(id, runtime);
    this.drains.set(id, drain);
    try { await drain; return true; }
    finally { this.drains.delete(id); }
  }

  private async drainWriter(id: string, runtime: PiRuntime) {
    try { await runtime.close(); }
    catch (error) { this.uncertain.add(runtime); throw error; }
    this.removeRuntime(runtime);
    await this.lease.release(id, this.owner);
    this.leasedSessions.delete(id);
  }

  private async releaseLease(sessionId: string): Promise<void> {
    if (!this.leasedSessions.delete(sessionId)) return;
    await this.lease.release(sessionId, this.owner).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.shutdown.abort(new HostError('gateway_unavailable', 'the adapter is shutting down'));
    for (const id of this.cooling.keys()) this.stopCooling(id);
    // Wait for startup to either register the writer or transfer its lease
    // to failedStarts before considering the remaining leases for release.
    await Promise.allSettled([
      ...this.drains.values(), ...this.openFlights.values(), ...this.runtimeOpens.values(),
      ...[...this.createFlights.values()].map(flight => flight.promise)
    ]);
    const closeRuntimes = async () => {
      const errors: unknown[] = [];
      for (const runtime of this.runtimes.values()) {
        try {
          await runtime.close();
          this.removeRuntime(runtime);
        } catch (error) {
          // Retain this lease without preventing sibling shutdown.
          errors.push(error);
        }
      }
      for (const [id, runtime] of this.failedStarts) {
        try {
          await runtime.close();
          this.finishStartupExit(id, runtime);
        } catch (error) {
          errors.push(error);
        }
      }
      await Promise.allSettled(this.drains.values());
      for (const id of [...this.leasedSessions]) {
        if (!this.runtimes.has(id) && !this.failedStarts.has(id)) await this.releaseLease(id);
      }
      if (errors.length) throw new AggregateError(errors, 'Pi exit unconfirmed');
      this.windows.clear();
      this.historyCache.clear();
    };
    await closeRuntimes();
    if (this.inflightSubmits.size > 0) {
      // Closing a runtime rejects any pending settlement wait, so in-flight
      // submits settle into outcome_unknown before close returns.
      await Promise.allSettled([...this.inflightSubmits]);
      await closeRuntimes();
    }
  }

  private async modelDirectory(runtime?: PiRuntime): Promise<PiModelChoice[]> {
    try {
      if (runtime?.models) return await runtime.models();
      return await readPiModelDirectory({
        agentDir: this.config.agentDir,
        ...(this.config.piPackageEntry ? { piPackageEntry: this.config.piPackageEntry } : {}),
        env: process.env
      });
    } catch {
      throw new Rejection('gateway_unavailable');
    }
  }

  private async ensureWriteLease(binding: Binding): Promise<void> {
    const sessionId = binding.session_id;
    await this.lease.assertOwned(sessionId, this.owner).catch(async () => {
      const adopt = binding.attestation;
      if (!adopt) {
        throw new HostError(
          'session_not_exclusive',
          'submit requires an adapter-owned lease or a recorded write open'
        );
      }
      await this.lease.acquire(sessionId, this.owner, adopt, this.config.leaseTtlMs);
      this.leasedSessions.add(sessionId);
    });
  }

  private async ensureRuntime(
    binding: Binding,
    profile: PiAgentProfile,
    digest?: string
  ): Promise<PiRuntime> {
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const existing = this.runtimes.get(binding.session_id);
    if (existing) {
      if (this.uncertain.has(existing)) {
        throw new HostError('outcome_unknown', 'Confirm the previous Pi operation before continuing');
      }
      const known = this.runtimeProfiles.get(binding.session_id);
      if (digest && known && digest !== known) {
        throw new HostError(
          'conflict',
          'the open Pi runtime was started with a different profile'
        );
      }
      return existing;
    }
    if (this.failedStarts.has(binding.session_id) || this.drains.has(binding.session_id)) {
      throw new HostError('busy', 'Pi writer is closing');
    }
    const pending = this.runtimeOpens.get(binding.session_id);
    if (pending) return pending;
    const opening = (async () => {
      const header = await readSessionHeader(binding.session_file);
      if (header.id !== binding.native_session_id) {
        throw new HostError('conflict', 'session file identity no longer matches the binding');
      }
      if (!this.matchesBinding(header.cwd, binding)) {
        throw new HostError('grant_denied', 'session file moved outside its workspace');
      }
      const {runtime} = await this.openRuntime({
        workspaceId: binding.workspace_id,
        nativeSessionId: binding.native_session_id,
        sessionFile: binding.session_file,
        profile
      });
      this.registerRuntime(binding.session_id, runtime, digest);
      return runtime;
    })().finally(() => {
      this.runtimeOpens.delete(binding.session_id);
    });
    this.runtimeOpens.set(binding.session_id, opening);
    return opening;
  }

  private async openRuntime(options: {
    workspaceId: string;
    nativeSessionId: string;
    sessionFile?: string;
    profile: PiAgentProfile;
    /** Apply the adapter's configured provider/model as a new session's default only. */
    configDefault?: boolean;
  }): Promise<{ runtime: PiRuntime; state: PiSessionState }> {
    if (this.closing) throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    const workspace = this.workspaceById(options.workspaceId).path;
    const sessionId = this.localSessionId(options.workspaceId, options.nativeSessionId);
    const configuredTools = this.config.tools;
    let tools: string[] | undefined;
    if (options.profile.tools) {
      if (configuredTools && configuredTools.length === 0) {
        throw new HostError('unsupported_capability', 'the operator tool policy denies all tools');
      }
      if (configuredTools) {
        const allowed = new Set(configuredTools);
        const denied = options.profile.tools.filter((tool) => !allowed.has(tool));
        if (denied.length > 0) {
          throw new HostError(
            'unsupported_capability',
            `profile tools exceed the operator allowlist: ${denied.join(', ')}`
          );
        }
      }
      tools = options.profile.tools;
    } else if (configuredTools && configuredTools.length > 0) {
      tools = configuredTools;
    }
    const open: OpenRuntimeOptions = {
      piCli: this.config.piCli,
      ...(this.config.extensionPaths ? { extensionPaths: this.config.extensionPaths } : {}),
      workspace,
      agentDir: this.config.agentDir,
      sessionDir: this.sessions(workspace),
      startupSignal: this.shutdown.signal,
      onExitPending: runtime => this.retainStartup(sessionId, runtime),
      ...(options.sessionFile ? { sessionFile: options.sessionFile } : { nativeSessionId: options.nativeSessionId }),
      ...(options.profile.model?.provider && options.profile.model.id
        ? { provider: options.profile.model.provider, model: options.profile.model.id }
        : options.configDefault && this.config.provider && this.config.model
          ? { provider: this.config.provider, model: this.config.model }
          : {}),
      ...(options.profile.thinking
        ? { thinking: options.profile.thinking }
        : this.config.thinking
          ? { thinking: this.config.thinking }
          : {}),
      ...(tools ? { tools } : {})
    };
    const runtime = await this.factory(open);
    try {
      const state = await duringStartup(this.shutdown.signal, () => runtime.state());
      this.shutdown.signal.throwIfAborted();
      if (state.session_id !== options.nativeSessionId) {
        throw new HostError('conflict', 'the opened Pi session does not match the binding');
      }
      return { runtime, state };
    } catch (error) {
      await this.discardStartup(sessionId, runtime);
      throw error;
    }
  }

  private async discardStartup(id: string, runtime: PiRuntime) {
    try {
      await runtime.close();
    } catch {
      this.retainStartup(id, runtime);
      throw new HostError('outcome_unknown', 'Pi startup failed and process exit is pending');
    }
  }

  private retainStartup(id: string, runtime: PiRuntime) {
    this.failedStarts.set(id, runtime);
    runtime.onExit(() => this.finishStartupExit(id, runtime));
  }

  private finishStartupExit(id: string, runtime: PiRuntime) {
    if (this.failedStarts.get(id) !== runtime || this.drains.has(id)) return;
    const drain = this.releaseLease(id).finally(() => {
      this.failedStarts.delete(id);
      this.drains.delete(id);
    });
    this.drains.set(id, drain);
  }

  private registerRuntime(
    sessionId: string,
    runtime: PiRuntime,
    profileDigest?: string
  ): void {
    this.runtimes.set(sessionId, runtime);
    this.liveHints.set(sessionId, []);
    this.liveFrames.set(sessionId, []);
    if (profileDigest) this.runtimeProfiles.set(sessionId, profileDigest);
    const dialogs = new PiDialogs();
    const queue = new PiQueue();
    this.queues.set(runtime, queue);
    this.dialogs.set(runtime, dialogs);
    const unsubscribe = runtime.onEvent((record) => {
      if (this.runtimes.get(sessionId) !== runtime) return;
      if (record.type === 'message_end' && row(record.message) && record.message.role === 'assistant') {
        if (record.message.stopReason === 'error') this.providerErrors.set(sessionId, providerFailure(record.message.errorMessage));
        else if (record.message.stopReason !== 'aborted') this.providerErrors.delete(sessionId);
      }
      queue.capture(record);
      dialogs.capture(record, this.activeAttempts.get(sessionId));
      this.windows.current(sessionId)?.push(record, this.config.publishReasoning !== false);
      const event = projectLive(record);
      if (!event) return;
      const buffer = this.liveHints.get(sessionId) ?? [];
      buffer.push(event);
      if (buffer.length > 512) buffer.splice(0, buffer.length - 512);
      this.liveHints.set(sessionId, buffer);
      // Ephemeral frames are kept in memory only: they never touch the journal,
      // the outbox, or any durable cursor, so losing them cannot fail a turn.
      // A replacement Pi child must advance past the old child's checkpoints.
      const checkpoint = ++this.liveSequence;
      const frames = this.liveFrames.get(sessionId) ?? [];
      frames.push({
        checkpoint,
        attempt_id: this.activeAttempts.get(sessionId) ?? '',
        event
      });
      if (frames.length > 2048) frames.splice(0, frames.length - 2048);
      this.liveFrames.set(sessionId, frames);
    });
    this.unsubscribers.set(sessionId, unsubscribe);
    const offExit = runtime.onExit(() => {
      // A crashed child leaves the runtime map unusable; drop it so the next
      // submit spawns a fresh Pi and reads the durable session file.
      this.removeRuntime(runtime);
    });
    this.exitUnsubscribers.set(sessionId, offExit);
  }

  private removeRuntime(runtime: PiRuntime): void {
    for (const [sessionId, candidate] of this.runtimes) {
      if (candidate !== runtime) continue;
      this.unsubscribers.get(sessionId)?.();
      this.unsubscribers.delete(sessionId);
      this.exitUnsubscribers.get(sessionId)?.();
      this.exitUnsubscribers.delete(sessionId);
      this.stopCooling(sessionId);
      this.runtimes.delete(sessionId);
      this.runtimeProfiles.delete(sessionId);
      this.liveHints.delete(sessionId);
      this.liveFrames.delete(sessionId);
      this.windows.delete(sessionId);
    }
  }

  private matchesBinding(cwd: string, binding: Binding): boolean {
    // A persisted binding is not a grant, including during recovery.
    const workspace = this.config.workspaces.find(item => item.id === binding.workspace_id);
    return !!workspace && samePath(binding.workspace_path, workspace.path) && inWorkspace(cwd, workspace.path);
  }

  private parseProfile(input: string | undefined, workspaceId: string): { profile: PiAgentProfile; digest: string } {
    if (input !== undefined) {
      let value: unknown;
      try {
        value = JSON.parse(input);
      } catch {
        throw new HostError('invalid_profile', 'profile_json is not valid JSON');
      }
      return validateProfile(value, workspaceId);
    }
    const fallback: PiAgentProfile = {
      schema: 'rovewire.agent-profile.v1',
      workspace_id: workspaceId,
      approval_policy: 'never',
      streaming: 'final_only',
      mcp: 'disabled'
    };
    return validateProfile(fallback, workspaceId);
  }

  private localSessionId(workspaceId: string, nativeSessionId: string): string {
    return `pi-${createHash('sha256')
      .update(`${workspaceId}\n${nativeSessionId}`)
      .digest('hex')
      .slice(0, 32)}`;
  }

  private async resolveWorkspace(
    peer: string,
    request: OpenRequest,
    mode: 'read' | 'continue'
  ): Promise<WorkspaceConfig> {
    if (request.workspace_id !== undefined) {
      const workspace = this.workspaceById(request.workspace_id);
      if (!this.modePermits(peer, workspace, mode)) {
        throw new HostError(
          'grant_denied',
          mode === 'continue'
            ? 'workspace does not allow continuing sessions for this peer'
            : 'workspace is not readable'
        );
      }
      return workspace;
    }
    const allowed = this.config.workspaces.filter((workspace) =>
      this.modePermits(peer, workspace, mode)
    );
    if (allowed.length === 0) {
      throw new HostError('grant_denied', 'peer has no workspace grant for this open mode');
    }
    for (const workspace of allowed) {
      try {
        const sessionPath = await findSessionPath(
          request.native_session_id,
          workspace.path,
          this.sessions(workspace.path),this.config.piPackageEntry,
          this.instanceId.startsWith('managed-') ? this.config.sessionDir : undefined
        );
        const header = await readSessionHeader(sessionPath);
        if (header.id === request.native_session_id && inWorkspace(header.cwd, workspace.path)) return workspace;
      } catch (error) {
        if (error instanceof HostError && error.code === 'not_found') continue;
        throw error;
      }
    }
    throw new HostError('not_found', 'session is not present in any readable workspace');
  }

  private modePermits(
    peer: string,
    workspace: WorkspaceConfig,
    mode: 'read' | 'continue'
  ): boolean {
    return mode === 'continue' ? this.canContinue(peer, workspace) : this.canRead(peer, workspace);
  }

  private mintImportToken(sessionId: string, position: number, startedAt: string): string {
    const started = Date.parse(startedAt);
    const deadline = (Number.isFinite(started) ? started : Date.now()) + IMPORT_MAX_PARTIAL_MS;
    const token: ImportToken = {
      v: IMPORT_TOKEN_VERSION,
      binding_id: sessionId,
      position,
      deadline
    };
    return Buffer.from(JSON.stringify(token), 'utf8').toString('base64url');
  }

  private parseImportToken(sessionId: string, token: string, importedThrough: number): number {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    } catch {
      throw new HostError('invalid_request', 'import_after is not a valid resume token');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new HostError('invalid_request', 'import_after is not a valid resume token');
    }
    const value = parsed as Record<string, unknown>;
    if (
      value.v !== IMPORT_TOKEN_VERSION ||
      typeof value.binding_id !== 'string' ||
      typeof value.position !== 'number' ||
      typeof value.deadline !== 'number'
    ) {
      throw new HostError('invalid_request', 'import_after is not a valid resume token');
    }
    if (value.binding_id !== sessionId) {
      throw new HostError('invalid_request', 'import_after belongs to another binding');
    }
    if (!Number.isInteger(value.position) || value.position < 0) {
      throw new HostError('invalid_request', 'import_after position is invalid');
    }
    if (value.position < importedThrough || Date.now() > value.deadline) {
      throw new HostError('stale_cursor', 'import_after has regressed or its import window elapsed');
    }
    return value.position;
  }

  private createdNativeId(peer: string, workspaceId: string, requestId: string): string {
    const hash = createHash('sha256')
      .update(`${peer}\n${workspaceId}\n${requestId}`)
      .digest('hex')
      .slice(0, 24);
    return `rovewire-${hash}`;
  }

  private bindingPath(sessionId: string): string {
    return join(this.config.stateDir, 'bindings', `${safeLabel(sessionId)}.json`);
  }

  private async loadBinding(sessionId: string): Promise<Binding | undefined> {
    return readJson<Binding>(this.bindingPath(sessionId));
  }

  private async saveBinding(binding: Binding): Promise<void> {
    await ensureDir(join(this.config.stateDir, 'bindings'));
    await atomicWrite(this.bindingPath(binding.session_id), JSON.stringify(binding));
  }

  private async requireBinding(peer: string, sessionId: string): Promise<Binding> {
    const binding = await this.loadBinding(sessionId);
    if (!binding) throw new HostError('not_found', 'session binding not found');
    const workspace = this.requireWorkspace(peer, binding.workspace_id);
    if (!samePath(binding.workspace_path,workspace.path)||!this.canRead(peer, workspace)) throw new HostError('grant_denied', 'workspace is not readable');
    return binding;
  }

  private workspaceById(workspaceId: string): WorkspaceConfig {
    const workspace = this.config.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new HostError('not_found', 'workspace is not registered');
    return workspace;
  }

  private requireWorkspace(peer: string, workspaceId: string): WorkspaceConfig {
    const workspace = this.workspaceById(workspaceId);
    if (!this.canRead(peer, workspace)) throw new HostError('grant_denied', 'workspace is not readable');
    return workspace;
  }

  private canRead(peer: string, workspace: WorkspaceConfig): boolean {
    return workspace.read_peers === '*' || workspace.read_peers.includes(peer);
  }

  private canContinue(peer: string, workspace: WorkspaceConfig): boolean {
    return workspace.continue_peers === '*' || workspace.continue_peers.includes(peer);
  }

  private canCreate(peer: string, workspace: WorkspaceConfig): boolean {
    return workspace.create_peers === '*' || workspace.create_peers.includes(peer);
  }

  private detailPath(reference: string): string {
    return join(this.config.stateDir, 'details', `${reference.slice('sha256/'.length)}.json`);
  }

  private async rememberDetails(sessionId: string, events: readonly ProjectedEvent[]): Promise<void> {
    for (const event of events) {
      if (!event.detail) continue;
      const path = this.detailPath(event.detail.reference);
      const digest = event.detail.reference.slice('sha256/'.length);
      if (sha256Hex(event.detail.content) !== digest) {
        throw new HostError('gateway_unavailable', 'projected detail digest is invalid');
      }
      const existing = await readJson<DetailRecord>(path);
      const owners = new Set<string>(
        existing?.session_ids ?? (existing?.session_id ? [existing.session_id] : [])
      );
      owners.add(sessionId);
      const record: DetailRecord = {
        session_ids: [...owners],
        content: event.detail.content,
        digest
      };
      await atomicWrite(path, JSON.stringify(record));
    }
  }

  private async updateJournal(
    record: RequestRecord,
    patch: Partial<RequestRecord>
  ): Promise<RequestRecord> {
    const key = `${record.requester}\n${record.session_id}\n${record.request_id}`;
    const previous = this.journalTails.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.journal.update(record, patch));
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.journalTails.set(key, tail);
    void tail.then(() => {
      if (this.journalTails.get(key) === tail) this.journalTails.delete(key);
    });
    return next;
  }

  private fromRecord(record: RequestRecord): SubmitResult {
    const outcome =
      record.state === 'completed' ||
      record.state === 'failed' ||
      record.state === 'cancelled' ||
      record.state === 'outcome_unknown'
        ? (record.state as AttemptOutcome)
        : undefined;
    return {
      task_id: record.task_id ?? '',
      attempt_id: record.attempt_id ?? '',
      state: record.state,
      cursor: record.cursor ?? 0,
      events: record.command_result ? [record.command_result] : [],
      gaps: [],
      ...(outcome ? { outcome } : {})
    };
  }

  private now(): Date {
    return this.config.now?.() ?? new Date();
  }
}

type OutboxTerminal = NonNullable<OutboxState['terminal']>;

function stripDetails(events: ProjectedEvent[]): ProjectedEvent[] {
  return events.map(({ detail: _detail, ...event }) => event);
}

/**
 * Take the next import page from the remaining events, honouring both the entry
 * count cap and the serialized byte cap. `limit <= 0` yields an empty page so a
 * caller can discover the native remainder without importing it.
 */
function pageForImport(events: readonly ProjectedEvent[], limit: number): ProjectedEvent[] {
  if (limit <= 0) return [];
  const page: ProjectedEvent[] = [];
  let bytes = 0;
  for (const event of events) {
    if (page.length >= limit) break;
    const size = Buffer.byteLength(JSON.stringify(event), 'utf8');
    if (page.length > 0 && bytes + size > IMPORT_MAX_BYTES) break;
    bytes += size;
    page.push(event);
  }
  return page;
}

function mapOutcome(outcome: AttemptOutcome): RequestRecord['state'] {
  switch (outcome) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'outcome_unknown';
  }
}

function unsupportedInteraction(prompt: string): boolean {
  const trimmed = prompt.trimStart();
  if (trimmed.startsWith('@') || prompt.includes('[rovewire-ref:')) return true;
  if (/\[attachment[:=]|<attachment\b|\[file:/i.test(prompt)) return true;
  return false;
}

function liveKind(event: LiveEvent): string | undefined {
  switch (event.type) {
    case 'message_delta':
      return 'text_delta';
    case 'thinking_delta':
      return 'thinking_delta';
    case 'tool_started':
      return 'tool_started';
    case 'tool_updated':
      return 'tool_updated';
    case 'tool_finished':
      return 'tool_finished';
    case 'run_started':
      return 'run_started';
    case 'run_finished':
      return 'run_settled';
    default:
      return undefined;
  }
}
