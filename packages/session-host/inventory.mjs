import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { alias, Rejection } from '@rovewire-labs/common/session-exchange';
import { workspaceIdentity } from '@rovewire-labs/common/workspace';
import { identifier, normalize } from './controls.mjs';

const limit = 4096;
export const title = text => Array.from(String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, ' ').trim())
  .slice(0, 100).join('') || 'New conversation';

// The private owner pipe asks for candidate directories before granting them.
// Keep only bounded metadata in memory between these two operations. No
// ungranted title, transcript or handle is added to the durable journal.
export class Inventory {
  #entries = new Map();
  #controller;

  abort() { this.#controller?.abort(); }

  async scan(state, connect, workspaces) {
    const grants = Object.values(workspaces).map(v => v.root);
    // Keep the native CLI out of the journal and away from project-local
    // bootstrap code. A global session list does not require a project.
    const cwd = mkdtempSync(join(state, 'inventory-'));
    this.#controller = new AbortController();
    const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(40000)]);
    let driver;
    const entries = new Map();
    try {
      driver = await connect({cwd, signal, onEvent:() => {}, request:async () => null});
      if (driver.capabilities.list) {
        const seen = new Set();
        const paths = new Map();
        let cursor;
        do {
          const result = await driver.list({cursor, all:true});
          for (const item of result.items) {
            if (entries.size >= limit) break;
            if (!identifier(item?.id) || typeof item.cwd !== 'string' || item.cwd.length > 4096) continue;
            if (!paths.has(item.cwd)) paths.set(item.cwd, workspaceIdentity(item.cwd, grants));
            const identity = paths.get(item.cwd);
            if (!identity) continue;
            const key = alias(identity, item.id);
            if (!entries.has(key)) entries.set(key, {
              path:item.cwd, identity, id:item.id, title:title(item.title),
            });
          }
          cursor = result.next;
          if (!cursor || seen.has(cursor)) break;
          seen.add(cursor);
        } while (!signal.aborted && seen.size < 32 && entries.size < limit);
      }
      if (signal.aborted) throw new Rejection('host_unavailable');
      this.#entries = entries;
      return driver.capabilities;
    } finally {
      try { await driver?.close(); }
      finally {
        this.#controller = undefined;
        rmSync(cwd, {recursive:true, force:true, maxRetries:2});
      }
    }
  }

  reconcile(journal, workspaces) {
    const roots = new Map();
    const found = new Map();
    for (const [workspace, {root}] of Object.entries(workspaces)) {
      const identity = workspaceIdentity(root, [root]);
      if (!identity) continue;
      roots.set(identity, {workspace, root});
      for (const s of journal.sessions(root)) {
        if (s.native && s.workspace === workspace)
          found.set(alias(identity, s.native), {path:root, count:1});
      }
    }
    journal.atomic(() => {
      for (const [key, item] of this.#entries) {
        if (found.has(key)) continue;
        const grant = roots.get(item.identity);
        found.set(key, {path:grant?.root ?? item.path, count:1});
        if (!grant) continue;
        journal.save({id:randomUUID(), native:item.id, ...grant, title:item.title,
          sequence:0, imported:true, config:normalize()});
      }
    });
    return [...found.values()];
  }
}
