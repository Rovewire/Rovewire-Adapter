import { join } from 'node:path';
import { alias, historyPage, record, row, type LocalExchange, type Row } from '@rovewire-labs/common/session-exchange';
import { countPi, projectPi } from './pi-exchange.js';
import { createJsonExclusive, readJson } from './store.js';
import type { PiSessionEntry } from './types.js';

function terminal(entry: PiSessionEntry) {
  const m = entry.message;
  return entry.type === 'message' && m?.role === 'assistant' &&
    (m.stopReason === 'stop' || m.stopReason === 'error' || m.stopReason === 'aborted');
}

function baselineIndex(entries: readonly PiSessionEntry[], id: string | null) {
  if (id !== null) {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.id === id) return i;
  }
  return -1;
}

// Close unmatched proposals at the terminal, never by rewriting a call
// whose cursor a reader may already have consumed.
function pendingTools(entries: readonly PiSessionEntry[]) {
  const missing = new Map<PiSessionEntry, string[]>();
  const open = new Set<string>();
  for (const entry of entries) {
    const m = entry.message;
    if (!m || entry.type !== 'message') continue;
    if (m.role === 'user') open.clear();
    if (m.role === 'toolResult' && m.toolCallId) open.delete(m.toolCallId);
    if (m.role !== 'assistant') continue;
    if (m.stopReason !== 'error' && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'toolCall' && typeof part.id === 'string' && typeof part.name === 'string') open.add(part.id);
      }
    }
    if (terminal(entry) && open.size) {
      missing.set(entry, [...open]);
      open.clear();
    }
  }
  // Keep the counter stable so historyPage can reuse a frozen branch's index.
  return {missing, count:(entry: PiSessionEntry) => countPi(entry) + (missing.get(entry)?.length ?? 0)};
}

// Only the submitter can correlate a native entry to a Gateway attempt.
// A file per confirmed end keeps lookups proportional to the requested
// window. It contains no transcript, path, title or native identifier.
export class TurnHistory {
  private readonly pending = new Map<string, {attempt:string; baseline:string | null}>();
  private readonly tools = new WeakMap<readonly PiSessionEntry[], ReturnType<typeof pendingTools>>();
  constructor(private readonly state: string) {}

  private path(peer: string, session: string, end: PiSessionEntry) {
    return join(this.state, 'turn-ends', alias(peer, session, end.id, end.parentId, end.timestamp, end.message?.stopReason) + '.json');
  }

  begin(session: string, attempt: string, baseline: string | null) {
    this.pending.set(session, {attempt, baseline});
  }

  baseline(session: string) { return this.pending.get(session)?.baseline; }

  release(session: string, attempt: string) {
    if (this.pending.get(session)?.attempt === attempt) this.pending.delete(session);
  }

  async confirm(peer: string, session: string, attempt: string, branch: PiSessionEntry[],
    end: PiSessionEntry, state: string) {
    const run = this.pending.get(session);
    if (run?.attempt !== attempt || !terminal(end)) return;
    const at = baselineIndex(branch, run.baseline);
    if (at < 0 && run.baseline != null) return;
    const fresh = branch.slice(at + 1);
    if (fresh.filter(v => v.message?.role === 'user').length !== 1 ||
        fresh.filter(terminal).length !== 1 || !fresh.includes(end)) return;
    const status = state === 'cancelled' ? 'interrupted' : state;
    if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') return;
    if (status === 'completed' && end.message?.stopReason !== 'stop') return;
    return createJsonExclusive(this.path(peer, session, end), {attempt, status});
  }

  async read(x: LocalExchange, entries: readonly PiSessionEntry[], reasoning: boolean,
    details: boolean, writer?: string, segment=false) {
    const {session_id:session, binding_id:scope} = x.target;
    const run = this.pending.get(session);
    // The SDK can flush its JSONL before agent_settled. Never let a reader
    // advance past an unresolved end and miss the eventual correlation.
    if (run) {
      const at = baselineIndex(entries, run.baseline);
      if (at >= 0 || run.baseline == null) {
        for (let i = at + 1; i < entries.length; i++) {
          if (terminal(entries[i]!)) { entries = entries.slice(0, i); break; }
        }
      }
    }
    let tools = this.tools.get(entries);
    if (!tools) {
      tools = pendingTools(entries);
      this.tools.set(entries, tools);
    }
    const {missing, count} = tools;
    const ends = new Map<unknown, PiSessionEntry>();
    const project = (entry: PiSessionEntry) => {
      const rows = projectPi(scope, entry, reasoning, details);
      const end = rows.at(-1);
      if (end?.kind !== 'turn.changed') return rows;
      if (writer) ends.set(end.key, entry);
      const calls = missing.get(entry);
      if (calls) {
        const closed = calls.map(id => {
          const key = alias(scope, 'unanswered', entry.id, id);
          return record(key, 'tool.result', key, {result_id:key, call_id:alias(scope, 'tool', id),
            status:entry.message?.stopReason === 'aborted' ? 'cancelled' : 'unknown',
            availability:'not_recorded'}, Number(end.occurred_at));
        });
        rows.splice(rows.length - 1, 0, ...closed);
      }
      return rows;
    };
    const window:Row = segment ? {records:entries.flatMap(project)} : await historyPage(x, entries, project, count);
    if (writer && Array.isArray(window.records)) {
      for (const event of window.records as Row[]) {
        const entry = ends.get(event.key);
        if (!entry) continue;
        const proof = await readJson<unknown>(this.path(writer, session, entry)).catch(() => undefined);
        if (!row(proof) || typeof proof.attempt !== 'string' || !proof.attempt || !row(event.payload) ||
            (proof.status !== event.payload.status && proof.status !== 'interrupted')) continue;
        event.attempt_id = event.entity_id = event.payload.turn_id = proof.attempt;
        event.payload.status = proof.status;
      }
    }
    return window;
  }
}
