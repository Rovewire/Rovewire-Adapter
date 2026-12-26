import { isAbsolute, toNamespacedPath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { budgets } from './live-window.js';
import { alias, record, Rejection, row, type Row } from './session-exchange.js';

export type Session = {
  id: string;
  root: string;
  workspace: string;
  title: string;
  native?: string;
  model?: string;
  permissionMode?: string;
  permissionRevision?: string;
  observedMode?: string;
  active?: string;
  uncertain?: boolean;
  sequence: number;
};

export type Decision = { digest: string; result: Row; workspace: string; binding?: string };

// Windows SQLite can reject a long file name that node:fs just created.
// Apply the native spelling only at the SQLite boundary, after validation.
// Keep relative names and special SQLite targets such as :memory: unchanged.
export function sqlitePath(file: string): string {
  return isAbsolute(file) ? toNamespacedPath(file) : file;
}

// Persistence is separate from the native CLI's home. Nothing enumerates or edits
// conversations outside this installation's own admitted turns.
export class Journal {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(sqlitePath(file));
    try {
      this.db.exec(`
        PRAGMA locking_mode = EXCLUSIVE;
        PRAGMA synchronous = FULL;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, state TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS workspace_sessions ON sessions(root);
        CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events (
          session TEXT NOT NULL, sequence INTEGER NOT NULL, data TEXT NOT NULL,
          PRIMARY KEY(session, sequence)
        );
        COMMIT;
      `);
      // An interrupted process may already have acted outside the journal.
      // Preserve its receipt and block further writes to that conversation.
      this.atomic(() => {
        for (const item of this.db.prepare(
          "SELECT state FROM sessions WHERE json_extract(state, '$.active') IS NOT NULL"
        ).all()) {
          const session = parse(item.state);
          this.end(session, 'unknown');
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  atomic<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  find<T>(...key: string[]): T | undefined {
    const item = this.db.prepare('SELECT payload FROM facts WHERE key = ?').get(alias(key));
    return item && JSON.parse(String(item.payload)) as T;
  }

  remember(value: object, ...key: string[]) {
    this.db.prepare('INSERT OR REPLACE INTO facts VALUES (?, ?)').run(alias(key), JSON.stringify(value));
  }

  save(session: Session) {
    this.db.prepare(`INSERT INTO sessions VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state`)
      .run(session.id, session.root, JSON.stringify(session));
  }

  session(id: string, root: string) {
    const item = this.db.prepare('SELECT state FROM sessions WHERE id = ? AND root = ?').get(id, root);
    if (!item) throw new Rejection('not_found');
    return parse(item.state);
  }

  *sessions(root: string) {
    const entries = this.db.prepare('SELECT state FROM sessions WHERE root = ? ORDER BY rowid DESC');
    for (const item of entries.iterate(root)) yield parse(item.state);
  }

  event(session: Session, kind: string, id: string, payload: Row) {
    const seq = ++session.sequence;
    const event = record(alias(session.id, seq), kind, id, payload, Date.now());
    this.db.prepare('INSERT INTO events VALUES (?, ?, ?)').run(session.id, seq, JSON.stringify(event));
  }

  message(session: Session, role: 'user' | 'assistant', text: string, client?: string) {
    const id = alias(session.id, session.active, role, session.sequence);
    this.event(session, 'message.committed', id, {
      message_id: id, role, ...(client ? { client_message_id: client } : {}),
      blocks: textBlocks(role === 'assistant' && session.active ? session.active : id, text),
    });
  }

  end(session: Session, status: 'completed' | 'failed' | 'unknown' | 'interrupted') {
    if (!session.active) throw new Error('Missing active turn');
    this.event(session, 'turn.changed', session.active, { turn_id: session.active, status });
    if (status === 'unknown') session.uncertain = true;
    delete session.active;
    this.save(session);
  }

  // The Gateway converts this private append-only checkpoint to a peer-scoped view.
  history(session: Session, route: Row) {
    const prior = route.checkpoint;
    const anchor = (at: number, cut: number) => alias(session.id, route.view_id, at, cut);
    let after = 0;
    let cut = session.sequence;
    if (prior !== undefined && prior !== null) {
      if (!row(prior) || typeof prior.after !== 'number' || typeof prior.cut !== 'number' ||
          !Number.isSafeInteger(prior.after) || !Number.isSafeInteger(prior.cut) ||
          prior.after < 0 || prior.after > prior.cut || prior.cut > cut ||
          prior.anchor !== anchor(prior.after, prior.cut)) throw new Rejection('stale_cursor');
      after = prior.after;
      if (after < prior.cut) cut = prior.cut;
    }
    const records: Row[] = [];
    let bytes = 0;
    const rows = this.db.prepare(`SELECT data FROM events WHERE session=? AND sequence>? AND sequence<=?
      ORDER BY sequence LIMIT 256`).iterate(session.id, after, cut);
    for (const item of rows) {
      const data = String(item.data);
      bytes += Buffer.byteLength(data) + 1;
      if (bytes > 1024 * 1024) {
        if (!records.length) throw new Rejection('payload_too_large');
        break;
      }
      records.push(JSON.parse(data));
      after++;
    }
    return { records, checkpoint: { after, cut, anchor: anchor(after, cut) }, has_more: after < cut };
  }
}

// Preserve the live block ID on the first fragment so readers retire its preview.
// The R3 budget includes JSON escapes and metadata, even for a short UTF-8 answer.
export function textBlocks(id: string, text: string, kind: 'text' | 'reasoning' = 'text') {
  const block = (order: number, value: string) => ({
    block_id: order ? alias(id, order) : id, kind, order: String(order),
    revision: '1', availability: 'available', text: value, truncated: false,
  });
  const whole = block(0, text);
  if (Buffer.byteLength(JSON.stringify(whole)) <= budgets.block) return [whole];

  const blocks = [];
  let current = block(0, '');
  let available = budgets.block - Buffer.byteLength(JSON.stringify(current));
  for (const point of text) {
    const size = Buffer.byteLength(JSON.stringify(point)) - 2;
    if (size > available) {
      blocks.push(current);
      current = block(blocks.length, '');
      available = budgets.block - Buffer.byteLength(JSON.stringify(current));
    }
    current.text += point;
    available -= size;
  }
  blocks.push(current);
  return blocks;
}

function parse(data: unknown): Session {
  return JSON.parse(String(data)) as Session;
}
