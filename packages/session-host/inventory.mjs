import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { alias, Rejection } from '@rovewire-labs/common/session-exchange';
import { workspaceIdentity } from '@rovewire-labs/common/workspace';
import { identifier, normalize } from './controls.mjs';

const limit = 4096;
const placeholder = s => s.imported === true && s.sequence === 0 &&
  !s.active && !s.uncertain && !s.origin && !s.settingsRevision && !s.nativeTitle;
export const title = text => Array.from(String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, ' ').trim())
  .slice(0, 100).join('') || 'New conversation';

// The private owner pipe asks for candidate directories before granting them.
// Keep only bounded metadata in memory between these two operations. No
// ungranted title, transcript or handle is added to the durable journal.
export class Inventory {
  #entries = new Map();
  #completeGrants;
  #controller;

  abort() { this.#controller?.abort(); }

  async scan(state, connect, workspaces) {
    this.#entries.clear();
    this.#completeGrants = undefined;
    const scope = new Map(Object.entries(workspaces).map(([id, ws]) => [id, ws.root]));
    const grants = [...scope.values()];
    // Keep the native CLI out of the journal and away from project-local
    // bootstrap code. A global session list does not require a project.
    const cwd = mkdtempSync(join(state, 'inventory-'));
    this.#controller = new AbortController();
    const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(40000)]);
    let driver;
    const entries = new Map();
    let complete = false;
    try {
      driver = await connect({cwd, signal, onEvent:() => {}, request:async () => null});
      if (driver.capabilities.list) {
        const seen = new Set();
        const paths = new Map();
        let cursor, count = 0, partial = false;
        do {
          const result = await driver.list({cursor, all:true});
          if (!Array.isArray(result?.items)) throw new Rejection('host_unavailable');
          count += result.items.length;
          if (result.partial || result.truncated || result.complete === false) partial = true;
          for (const item of result.items) {
            if (entries.size >= limit) break;
            if (!identifier(item?.id) || typeof item.cwd !== 'string' || item.cwd.length > 4096) {
              partial = true;
              continue;
            }
            if (!paths.has(item.cwd)) paths.set(item.cwd, workspaceIdentity(item.cwd, grants));
            const identity = paths.get(item.cwd);
            if (!identity) {
              partial = true;
              continue;
            }
            const key = alias(identity, item.id);
            const previous = entries.get(key);
            if (previous && previous.path !== item.cwd) {
              previous.ambiguous = true;
              partial = true;
            } else if (!previous) entries.set(key, {
              path:item.cwd, identity, id:item.id, title:title(item.title),
            });
          }
          cursor = result.next;
          // A capped native listing can end without a cursor. Count raw rows
          // before deduplication so even repeated handles consume that budget.
          if (cursor == null) {
            complete = !partial && count < limit && !result.hasMore;
            break;
          }
          if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) break;
          seen.add(cursor);
        } while (!signal.aborted && seen.size < 32 && entries.size < limit);
      }
    } finally {
      try { await driver?.close(); }
      finally {
        this.#controller = undefined;
        rmSync(cwd, {recursive:true, force:true, maxRetries:2});
      }
    }
    if (signal.aborted) throw new Rejection('host_unavailable');
    this.#entries = entries;
    if (complete) this.#completeGrants = scope;
    return driver.capabilities;
  }

  reconcile(journal, workspaces) {
    // A later grant may use positive sightings from the picker. Absence is
    // evidence only once, immediately after a successful exhaustive scan.
    const complete = this.#completeGrants;
    this.#completeGrants = undefined;
    const roots = new Map();
    const found = new Map();
    const retired = new Map();
    const changed = [];
    for (const [workspace, {root}] of Object.entries(workspaces)) {
      const identity = workspaceIdentity(root, [root]);
      if (!identity) continue;
      // Multiple grants can name one physical directory. Never choose a
      // recipient by iteration order or move a handle between those aliases.
      roots.set(identity, roots.has(identity) ? null : {workspace, root});
    }
    for (const [identity, grant] of roots) {
      if (!grant) continue;
      const {workspace, root} = grant;
      for (const s of journal.sessions(root)) {
        if (!s.native || s.root !== root) continue;
        const key = alias(identity, s.native);
        const item = this.#entries.get(key);
        if (s.workspace !== workspace) {
          // A native ID is only meaningful within this exact journal root.
          // Ambiguous or still-owned rows must also prevent a fresh duplicate.
          if (!item) continue;
          const reusable = !retired.has(key) && !s.active && !Object.hasOwn(workspaces, s.workspace);
          retired.set(key, reusable ? s.id : null);
          continue;
        }
        if (placeholder(s)) {
          if (s.inventoryMissing) {
            if (!item || item.ambiguous) continue;
            delete s.inventoryMissing;
            s.title = item.title;
            changed.push(s);
          } else if (!item && complete?.get(workspace) === root) {
            s.inventoryMissing = true;
            changed.push(s);
            continue;
          }
        }
        found.set(key, {path:root, count:1});
      }
    }
    journal.atomic(() => {
      for (const s of changed) journal.save(s);
      for (const [key, item] of this.#entries) {
        if (found.has(key)) continue;
        const grant = roots.get(item.identity);
        found.set(key, {path:grant?.root ?? item.path, count:1});
        const prior = retired.get(key);
        if (!grant || item.ambiguous || prior === null) continue;
        if (prior) {
          // Keep the original event stream, native settings and uncertain
          // outcome fence. Old bindings remain scoped to the revoked grant.
          const s = journal.session(prior, grant.root);
          s.workspace = grant.workspace;
          if (placeholder(s)) s.title = item.title;
          delete s.inventoryMissing;
          journal.save(s);
          continue;
        }
        journal.save({id:randomUUID(), native:item.id, ...grant, title:item.title,
          sequence:0, imported:true, config:normalize()});
      }
    });
    return [...found.values()];
  }
}
