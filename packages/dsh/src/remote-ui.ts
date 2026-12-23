import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute, basename } from 'node:path';
import { FULL_ACCESS_WARNING, READ_ONLY_PRESET, validateProfile,
  type AgentPermissionPreset, type WorkspaceMode } from './workspace-policy.js';
import { isNonEmptyString, isRecord } from '@rovewire-labs/common/json';
import type { RemoteUiSettings, RemoteUiSettingsStore } from './remote-ui-settings.js';
import type { ResolvedConfig } from './index.js';
import { presentConversation, type ConversationView } from './conversation-view.js';

/** One row the right column renders. */
export interface RemoteSessionSummary {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly workspaceId: string;
  readonly presetId: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly confirmedCursor: number;
  readonly pending: boolean;
}

/** Current permission projection shown by the composer slot. */
export interface RemotePermissionState {
  readonly currentPresetId: string;
  readonly mode: 'standard' | 'full-access';
  readonly label: string;
  readonly presets: readonly AgentPermissionPreset[];
  readonly fullAccessWarning: string;
  readonly locked: boolean;
}

/** Result types for the action bridge. */
export type RemoteUiResult<T> =
  | ({ readonly status: 'ok' } & T)
  | { readonly status: 'confirmation_required'; readonly warning: string }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

/** Everything the client needs to render the panel and its settings card. */
export interface RemoteUiState {
  readonly device: ResolvedConfig['device'];
  readonly presets: readonly AgentPermissionPreset[];
  readonly settings: RemoteUiSettings;
  readonly sessions: readonly RemoteSessionSummary[];
  readonly activeSessionId?: string;
  readonly view?: ConversationView;
  readonly permission?: RemotePermissionState;
}

/** A conversation pair returned whenever the middle column opens a session. */
export interface RemoteConversationState {
  readonly summary: RemoteSessionSummary;
  readonly view: ConversationView;
  readonly permission: RemotePermissionState;
  readonly caughtUp: boolean;
  readonly inserted: number;
}

function isMode(value: unknown): value is WorkspaceMode {
  return value === 'whitelist' || value === 'unrestricted';
}

/** Validate one absolute directory that the operator wants to expose. */
export async function validateExposedDirectory(directory: string): Promise<string> {
  if (!isNonEmptyString(directory) || !isAbsolute(directory)) {
    throw new Error('Exposed directories must be absolute paths');
  }
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error('Exposed path is not a directory');
  return directory;
}

/** Deterministic stable id for one exposed directory. */
export function exposedDirectoryId(directory: string): string {
  return 'dir-' + createHash('sha256').update(directory).digest('hex').slice(0, 12);
}

/** Runtime settings controller: validates and persists the gear-card values. */
export class RemoteUiSettingsController {
  readonly #config: ResolvedConfig;
  readonly #store: RemoteUiSettingsStore;
  #settings: RemoteUiSettings | undefined;

  constructor(config: ResolvedConfig, store: RemoteUiSettingsStore) {
    this.#config = config;
    this.#store = store;
  }

  async read(): Promise<RemoteUiSettings> {
    if (this.#settings !== undefined) return this.#settings;
    const saved = await this.#store.load();
    this.#settings = this.#normalize(saved ?? this.#defaults());
    return this.#settings;
  }

  async update(patch: unknown, options: { confirmed?: boolean } = {}): Promise<
    RemoteUiResult<{ settings: RemoteUiSettings }>
  > {
    const current = await this.read();
    if (!isRecord(patch)) return { status: 'error', code: 'invalid_input', message: 'Settings payload must be an object' };
    const next: RemoteUiSettings = { ...current };
    if (patch.gatewayMode !== undefined) {
      if (patch.gatewayMode !== 'owned' && patch.gatewayMode !== 'attached') {
        return { status: 'error', code: 'invalid_input', message: 'gatewayMode must be owned or attached' };
      }
    }
    const replicaPath = patch.replicaPath === undefined ? next.replicaPath
      : patch.replicaPath === null || patch.replicaPath === ''
        ? undefined
        : isNonEmptyString(patch.replicaPath) ? patch.replicaPath : next.replicaPath;
    const candidate: RemoteUiSettings = {
      gatewayMode: patch.gatewayMode === undefined ? next.gatewayMode : patch.gatewayMode as RemoteUiSettings['gatewayMode'],
      ...(replicaPath === undefined ? {} : { replicaPath }),
      model: patch.model === undefined ? next.model : isNonEmptyString(patch.model) ? patch.model : next.model,
      defaultPresetId: patch.defaultPresetId === undefined ? next.defaultPresetId : String(patch.defaultPresetId),
      workspaceExposure: patch.workspaceExposure === undefined
        ? next.workspaceExposure
        : parseExposurePatch(patch.workspaceExposure, next.workspaceExposure),
    };
    if (!this.#config.permissionPresets.some((preset) => preset.id === candidate.defaultPresetId)) {
      return { status: 'error', code: 'invalid_input', message: 'Unknown default permission preset' };
    }
    if (candidate.workspaceExposure.mode === 'unrestricted'
        && current.workspaceExposure.mode !== 'unrestricted'
        && options.confirmed !== true) {
      return { status: 'confirmation_required', warning: FULL_ACCESS_WARNING };
    }
    for (const entry of candidate.workspaceExposure.directories) {
      try {
        await validateExposedDirectory(entry.directory);
      } catch (error) {
        return { status: 'error', code: 'invalid_input', message: error instanceof Error ? error.message : String(error) };
      }
    }
    this.#settings = candidate;
    await this.#store.save(candidate);
    return { status: 'ok', settings: candidate };
  }

  /** Release the settings store. Idempotent. */
  async close(): Promise<void> {
    await this.#store.close();
  }

  async addDirectory(directory: unknown, label?: unknown): Promise<RemoteUiResult<{ settings: RemoteUiSettings }>> {
    const current = await this.read();
    let resolved: string;
    try {
      resolved = await validateExposedDirectory(String(directory));
    } catch (error) {
      return { status: 'error', code: 'invalid_input', message: error instanceof Error ? error.message : String(error) };
    }
    const id = exposedDirectoryId(resolved);
    if (current.workspaceExposure.directories.some((entry) => entry.id === id)) {
      return { status: 'ok', settings: current };
    }
    const display = isNonEmptyString(label) ? String(label) : basename(resolved);
    const next: RemoteUiSettings = {
      ...current,
      workspaceExposure: {
        ...current.workspaceExposure,
        directories: [...current.workspaceExposure.directories, { id, directory: resolved, label: display }],
      },
    };
    this.#settings = next;
    await this.#store.save(next);
    return { status: 'ok', settings: next };
  }

  async removeDirectory(id: string): Promise<RemoteUiSettings> {
    const current = await this.read();
    const next: RemoteUiSettings = {
      ...current,
      workspaceExposure: {
        ...current.workspaceExposure,
        directories: current.workspaceExposure.directories.filter((entry) => entry.id !== id),
      },
    };
    this.#settings = next;
    await this.#store.save(next);
    return next;
  }

  #defaults(): RemoteUiSettings {
    return {
      gatewayMode: this.#config.gatewayMode,
      ...(this.#config.replicaPath === undefined ? {} : { replicaPath: this.#config.replicaPath }),
      model: 'deepseek',
      defaultPresetId: this.#config.permissionPresets[0]?.id ?? READ_ONLY_PRESET.id,
      workspaceExposure: {
        mode: this.#config.workspaceExposure.mode ?? 'whitelist',
        directories: (this.#config.workspaceExposure.directories ?? []).map((entry) => ({
          id: entry.id,
          directory: entry.directory,
          label: basename(entry.directory),
        })),
      },
    };
  }

  #normalize(value: RemoteUiSettings): RemoteUiSettings {
    return {
      gatewayMode: value.gatewayMode === 'attached' ? 'attached' : 'owned',
      ...(isNonEmptyString(value.replicaPath) ? { replicaPath: value.replicaPath } : {}),
      model: isNonEmptyString(value.model) ? value.model : 'deepseek',
      defaultPresetId: this.#config.permissionPresets.some((preset) => preset.id === value.defaultPresetId)
        ? value.defaultPresetId : this.#config.permissionPresets[0]?.id ?? READ_ONLY_PRESET.id,
      workspaceExposure: {
        mode: value.workspaceExposure?.mode === 'unrestricted' ? 'unrestricted' : 'whitelist',
        directories: Array.isArray(value.workspaceExposure?.directories)
          ? value.workspaceExposure.directories.filter((entry) => isRecord(entry)
            && typeof entry.id === 'string' && typeof entry.directory === 'string')
          : [],
      },
    };
  }
}

function parseExposurePatch(value: unknown, fallback: RemoteUiSettings['workspaceExposure']): RemoteUiSettings['workspaceExposure'] {
  if (!isRecord(value)) return fallback;
  const mode = isMode(value.mode) ? value.mode : fallback.mode;
  const directories = Array.isArray(value.directories) ? value.directories : fallback.directories;
  return { mode, directories };
}

function errorResult(error: unknown): { status: 'error'; code: string; message: string } {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'error';
  return { status: 'error', code, message: error instanceof Error ? error.message : String(error) };
}
