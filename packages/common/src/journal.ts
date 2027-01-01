import { isAbsolute, toNamespacedPath } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { budgets } from './live-window.js';
import { alias, nativeWindow, record, Rejection, row, type Row } from './session-exchange.js';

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
  // A read-through prefix has no rows in SQLite. Only the owner of the
  // original transcript can reconstruct it and verify its revision.
  nativePrefix?: {count:number; digest:string};
  nativeTail?: {count:number; digest:string; sequence:number};
};

export type NativePrefix = {
  count: number;
  revision: (at:number)=>string;
  read: (at:number)=>Row;
  text: (at:number,role:unknown)=>string;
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
  private readonly legacyPage: StatementSync;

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
      // Node 22.14 can finalize a temporary statement during iteration.
      // Keep the statement alive as long as this journal can serve a page.
      this.legacyPage = this.db.prepare(`SELECT data FROM events WHERE session=? AND sequence>? AND sequence<=?
        ORDER BY sequence LIMIT 256`);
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

  // After passive replay, replace only a byte-for-byte reproducible text
  // payload. Preserve the original event, timestamps and live block IDs.
  linkText(session:Session,sequence:number,at:number,text:string) {
    const item=this.db.prepare('SELECT data FROM events WHERE session=? AND sequence=?').get(session.id,sequence);
    if(!item)return false;
    const event=JSON.parse(String(item.data));
    const blocks=event.payload?.blocks;
    if(event.kind!=='message.committed' || !Array.isArray(blocks))return false;
    const block=blocks[0]?.block_id;
    if(!block || JSON.stringify(blocks)!==JSON.stringify(textBlocks(block,text)))return false;
    event.payload.blocks={native:at,block};
    this.db.prepare('UPDATE events SET data=? WHERE session=? AND sequence=?')
      .run(JSON.stringify(event),session.id,sequence);
    return true;
  }

  // A confirmed native compaction can remove the only source behind a
  // reference. Preserve those events in the same settlement transaction.
  retainBeforeCompaction(session:Session,source:NativePrefix) {
    if (!session.nativeTail) return;
    if (source.revision(session.nativeTail.count)!==session.nativeTail.digest)
      throw new Rejection('history_unavailable');
    let after=0;
    if (session.nativePrefix) {
      if (session.nativePrefix.count!==source.count || session.nativePrefix.digest!==source.revision(source.count))
        throw new Rejection('history_unavailable');
      const insert=this.db.prepare('INSERT INTO events VALUES (?, ?, ?)');
      while (after<source.count) {
        after++;
        insert.run(session.id,after,JSON.stringify(source.read(after)));
      }
      delete session.nativePrefix;
    }
    const get=this.db.prepare('SELECT sequence,data FROM events WHERE session=? AND sequence>? ORDER BY sequence LIMIT 128');
    const update=this.db.prepare('UPDATE events SET data=? WHERE session=? AND sequence=?');
    while(after<session.sequence) {
      const page=get.all(session.id,after);
      if (!page.length) throw new Rejection('history_unavailable');
      for(const item of page) {
        after=Number(item.sequence);
        const event=JSON.parse(String(item.data));
        const ref=event.payload?.blocks;
        if(event.kind!=='message.committed'||!ref?.native)continue;
        event.payload.blocks=textBlocks(ref.block,source.text(ref.native,event.payload.role));
        update.run(JSON.stringify(event),session.id,after);
      }
    }
    delete session.nativeTail;
  }

  // Only the pending prompt in this turn can transition to a reference.
  // The caller has already matched both texts against the native transcript.
  // The update and the answer share the same settlement transaction.
  referenceTurn(session:Session, through:number, digest:string) {
    if (!session.active || through<2) throw new Rejection('history_unavailable');
    const prompt = this.db.prepare('SELECT data FROM events WHERE session=? AND sequence=?')
      .get(session.id,session.sequence);
    const event = prompt && JSON.parse(String(prompt.data));
    if (event?.kind!=='message.committed'||event.payload.role!=='user') throw new Rejection('history_unavailable');
    event.payload.blocks={native:through-1,block:event.entity_id};
    this.db.prepare('UPDATE events SET data=? WHERE session=? AND sequence=?')
      .run(JSON.stringify(event),session.id,session.sequence);
    const id=alias(session.id,session.active,'assistant',session.sequence);
    this.event(session,'message.committed',id,{message_id:id,role:'assistant',
      blocks:{native:through,block:session.active}});
    session.nativeTail={count:through,digest,sequence:session.sequence};
  }

  end(session: Session, status: 'completed' | 'failed' | 'unknown' | 'interrupted') {
    if (!session.active) throw new Error('Missing active turn');
    const confirmed=session.nativeTail?.sequence===session.sequence;
    this.event(session, 'turn.changed', session.active, { turn_id: session.active, status });
    if (confirmed && session.nativeTail) session.nativeTail.sequence=session.sequence;
    if (status === 'unknown') session.uncertain = true;
    delete session.active;
    this.save(session);
  }

  // The Gateway converts this private append-only checkpoint to a peer-scoped view.
  history(session: Session, route: Row, op = 'history.page', body: Row = {}, prefix?: NativePrefix, skipVerifiedPrefix = false) {
    const offset = prefix?.count ?? 0;
    if (session.nativePrefix && (!prefix || offset !== session.nativePrefix.count ||
        prefix.revision(offset) !== session.nativePrefix.digest)) throw new Rejection('history_unavailable');
    if (session.nativeTail && (!prefix || prefix.revision(session.nativeTail.count)!==session.nativeTail.digest))
      throw new Rejection('history_unavailable');
    const decode=(data:string)=>{
      const event=JSON.parse(data);
      const ref=event?.payload?.blocks;
      if (event.kind==='message.committed' && row(ref) && typeof ref.native==='number') {
        if (!prefix || typeof ref.block!=='string') throw new Rejection('history_unavailable');
        event.payload.blocks=textBlocks(ref.block,prefix.text(ref.native,event.payload.role));
      }
      return event;
    };
    if (route.import === true && route.native_window === 4) {
      // Native rows precede the first locally admitted event. The host
      // supplies the revision scheme and validates each requested row.
      const db = this.db;
      const boundary = (at:number) => {
        if (prefix && offset && at <= offset) return {head:at, source:prefix.revision(at)};
        const edge = at && db.prepare('SELECT data FROM events WHERE session=? AND sequence=?').get(session.id, at);
        if (at && !edge) throw new Rejection('stale_cursor');
        const data=edge && (session.nativeTail ? JSON.stringify(decode(String(edge.data))) : edge.data);
        const source = alias(session.id, at, data);
        return {head:at, source:prefix && offset ? alias(source, prefix.revision(offset)) : source};
      };
      return nativeWindow(route, op, body, session.sequence, boundary, function* (start, end, reverse) {
        const order = reverse ? 'DESC' : 'ASC';
        const query = db.prepare('SELECT sequence,data FROM events WHERE session=? AND sequence>? AND sequence<=? ORDER BY sequence ' + order);
        const last = Math.min(end, offset);
        if (prefix && !reverse) for (let n=start+1; n<=last; n++) yield prefix.read(n);
        const localStart = Math.max(start, offset);
        let sequence = reverse ? end : localStart + 1;
        for (const item of query.iterate(session.id, localStart, end)) {
          if (item.sequence !== sequence) throw new Rejection('stale_cursor');
          sequence += reverse ? -1 : 1;
          yield decode(String(item.data));
        }
        if (prefix && reverse) for (let n=last; n>start; n--) yield prefix.read(n);
      });
    }
    const prior = route.checkpoint;
    const anchor = (at: number, cut: number) => {
      const id = alias(session.id, route.view_id, at, cut);
      return prefix && offset ? alias(id, prefix.revision(Math.min(cut, offset))) : id;
    };
    let after = skipVerifiedPrefix ? offset : 0;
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
    while (prefix && after < Math.min(offset,cut) && records.length < 256) {
      const item = prefix.read(after+1);
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > 1024 * 1024) {
        if (!records.length) throw new Rejection('payload_too_large');
        break;
      }
      records.push(item);
      after++;
    }
    const rows = this.legacyPage.iterate(session.id, after, cut);
    for (const item of rows) {
      if (after < offset || records.length >= 256) break;
      const data = String(item.data);
      const event = decode(data);
      bytes += Buffer.byteLength(session.nativeTail ? JSON.stringify(event) : data) + 1;
      if (bytes > 1024 * 1024) {
        if (!records.length) throw new Rejection('payload_too_large');
        break;
      }
      records.push(event);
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
