import { sharePath } from './workspace.js';

/** Launch and control messages are local JSON, independent of the R3 exchange. */
export const sessionAgents = [
  'zcode', 'kimi-code', 'opencode', 'copilot', 'hermes', 'minimax-code', 'cline', 'kilo', 'qoder', 'cursor',
] as const;
const agents = [...sessionAgents, 'codex', 'claude-code', 'antigravity', 'dsh', 'pi'] as const;
const kinds = ['native', 'appx', 'npm', 'managed_package'] as const;

export interface WorkspaceGrant {
  workspace_id: string;
  path: string;
  read: string[];
  write: string[];
  create: string[];
}

interface HostGeneration {
  host_ref: string;
  generation: number;
}

export interface LaunchContractV1 extends HostGeneration {
  schema_version: 1;
  agent_id: typeof agents[number];
  installation_id: string;
  runtime_env: 'native';
  installation: {
    kind: typeof kinds[number];
    entry_path: string;
    package_root?: string;
  };
  state_dir: string;
  token_file: string;
  listen: { host: '127.0.0.1'; port: number };
  workspaces: WorkspaceGrant[];
  control_pipe?: string;
}

export interface HostUpdateGrantsRequest extends HostGeneration {
  op: 'host.update_grants';
  expected_grants_revision: number;
  grants_revision: number;
  workspaces: WorkspaceGrant[];
}

export interface HostUpdateGrantsReply extends HostGeneration {
  op: 'host.update_grants';
  grants_revision: number;
}

type Fields = Record<string, unknown>;

function closed(value: unknown, required: string[], optional: string[] = []): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    required.every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => required.includes(k) || optional.includes(k));
}
function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,255}$/.test(value);
}
function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Check both native path dialects even when consuming Windows fixtures on Unix.
// File identity, reparse points and ownership must be checked by the local host.
function absolute(value: unknown): value is string {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return false;
  const drive = /^[a-z]:[\\/]/i.test(value);
  if (!drive && (!value.startsWith('/') || value.includes('\\'))) return false;
  return value.slice(drive ? 3 : 1).split(/[\\/]/).every(part =>
    part !== '' && part !== '.' && part !== '..' &&
    (!drive || !/[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part)));
}
function peers(value: unknown): boolean {
  return Array.isArray(value) && new Set(value).size === value.length && Array.from(value).every(id);
}
function selected(value: unknown): boolean {
  return absolute(value) || sharePath(value) !== undefined;
}

function grants(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!closed(item, ['workspace_id', 'path', 'read', 'write', 'create']) ||
        !id(item.workspace_id) || seen.has(item.workspace_id) || !selected(item.path) ||
        !peers(item.read) || !peers(item.write) || !peers(item.create)) return false;
    seen.add(item.workspace_id);
  }
  return true;
}

const hostKeys = ['host_ref', 'generation'];
function host(value: Fields): boolean {
  return id(value.host_ref) && counter(value.generation);
}
export function validLaunchContract(value: unknown): value is LaunchContractV1 {
  if (!closed(value, [...hostKeys, 'schema_version', 'agent_id', 'installation_id', 'runtime_env',
    'installation', 'state_dir', 'token_file', 'listen', 'workspaces'], ['control_pipe'])) return false;
  const { installation, listen, control_pipe } = value;
  return value.schema_version === 1 && value.runtime_env === 'native' && host(value) &&
    agents.some(agent => agent === value.agent_id) && id(value.installation_id) &&
    closed(installation, ['kind', 'entry_path'], ['package_root']) &&
    kinds.some(kind => kind === installation.kind) && selected(installation.entry_path) &&
    (!Object.hasOwn(installation, 'package_root') || selected(installation.package_root)) &&
    absolute(value.state_dir) && absolute(value.token_file) &&
    closed(listen, ['host', 'port']) && listen.host === '127.0.0.1' &&
    counter(listen.port) && listen.port <= 65535 && grants(value.workspaces) &&
    (!Object.hasOwn(value, 'control_pipe') || (typeof control_pipe === 'string' &&
      (/^\\\\\.\\pipe\\[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/.test(control_pipe) ||
       (control_pipe.startsWith('/') && absolute(control_pipe)))));
}

function update(value: Fields): boolean {
  return value.op === 'host.update_grants' && host(value) && counter(value.grants_revision);
}
export function validHostUpdateGrantsRequest(value: unknown): value is HostUpdateGrantsRequest {
  return closed(value, [...hostKeys, 'op', 'expected_grants_revision', 'grants_revision', 'workspaces']) &&
    update(value) && counter(value.expected_grants_revision) &&
    value.grants_revision === value.expected_grants_revision + 1 && grants(value.workspaces);
}
export function validHostUpdateGrantsReply(value: unknown): value is HostUpdateGrantsReply {
  return closed(value, [...hostKeys, 'op', 'grants_revision']) && update(value);
}
