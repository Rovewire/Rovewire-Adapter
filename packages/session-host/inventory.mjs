import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { textBlocks } from '@rovewire-labs/common/journal';
import { alias, record, Rejection } from '@rovewire-labs/common/session-exchange';
import { workspaceIdentity } from '@rovewire-labs/common/workspace';
import { probeDirectory } from './installation.mjs';
import { identifier, normalize } from './controls.mjs';

const limit = 4096;
const placeholder = s => s.imported === true && s.sequence === 0 &&
  !s.active && !s.uncertain && !s.origin && !s.settingsRevision && !s.settingsRevisions && !s.nativeTitle;
export const title = text => Array.from(String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, ' ').trim())
  .slice(0, 100).join('') || 'New conversation';

// The private owner pipe asks for candidate directories before granting them.
// Keep only bounded metadata in memory between these two operations. No
// ungranted title, transcript or handle is added to the durable journal.
export class Inventory {
  #entries = new Map();
  #completeGrants;
  #controller;

  // Keep the sighting independent of a warm slot's copy of session state.
  // A restart, failed listing or later settings save cannot clear it.
  replayVersion(journal, id) { return journal.find('native-replay', id)?.scan; }
  replayed(journal, id) { journal.remember({}, 'native-replay', id); }

  abort() { this.#controller?.abort(); }

  async scan(state, connect, workspaces) {
    this.#entries.clear();
    this.#completeGrants = undefined;
    const scope = new Map(Object.entries(workspaces).map(([id, ws]) => [id, ws.root]));
    const grants = [...scope.values()];
    // Keep the native CLI out of the journal and away from project-local
    // bootstrap code. A global session list does not require a project.
    const {path:cwd, dispose} = probeDirectory(join(state, 'inventory-'));
    const controller = new AbortController();
    this.#controller = controller;
    const {signal} = controller;
    const deadline = AbortSignal.timeout(40_000);
    const expire = () => controller.abort(deadline.reason);
    deadline.addEventListener('abort', expire, {once:true});
    const failures = [];
    let driver;
    const entries = new Map();
    let complete = false;
    try {
      driver = await connect({cwd, signal, onEvent:() => {}, request:async () => null});
      if (signal.aborted) throw new Rejection('host_unavailable');
      if (driver.capabilities.list) {
        const seen = new Set();
        const paths = new Map();
        let cursor, count = 0, partial = false;
        do {
          const result = await driver.list({cursor, all:true, signal});
          if (signal.aborted || !Array.isArray(result?.items)) throw new Rejection('host_unavailable');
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
        } while (seen.size < 32 && entries.size < limit);
      }
    } catch (error) {
      failures.push(error);
    } finally {
      // The deadline covers connection and all pages. Owner cancellation
      // still invalidates the scan until cleanup has finished.
      deadline.removeEventListener('abort', expire);
      if (driver) {
        try { await driver.close(); }
        catch (error) {
          failures.push(error);
          controller.abort();
        }
        // Keep the pool reservation even if close returns before process exit.
        try { await driver.exited; }
        catch (error) { failures.push(error); }
      }
      try { await dispose(); }
      catch (error) { failures.push(error); }
      this.#controller = undefined;
    }
    if (failures.length) throw failures[0];
    if (signal.aborted) throw new Rejection('host_unavailable');
    this.#entries = entries;
    // A partial or later listing cannot discharge a previously observed
    // change. Only a successful replay clears the pending check.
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
    const observed = new Map();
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
        if (item && !item.ambiguous) observed.set(item, s);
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
          observed.set(item, s);
          if (placeholder(s)) s.title = item.title;
          delete s.inventoryMissing;
          journal.save(s);
          continue;
        }
        const s = {id:randomUUID(), native:item.id, ...grant, title:item.title,
          sequence:0, imported:true, config:normalize()};
        journal.save(s);
        observed.set(item, s);
      }
      // A workspace update can reuse this listing. Only a fresh sighting
      // should schedule another load, never a poll or repeated grant.
      const scan = randomUUID();
      for (const [item, s] of observed) {
        if (!item.observed && s.nativeHistory && !s.active && !s.uncertain)
          journal.remember({scan}, 'native-replay', s.id);
      }
    });
    for (const item of observed.keys()) item.observed = true;
    return [...found.values()];
  }
}

const unavailable = () => { throw new Rejection('history_unavailable'); };

// A native compression can replace whole turns with a summary. Save only
// a digest of the replay confirmed in that operation, never another copy
// of the user's transcript. Frame each role and text to preserve boundaries.
function replayDigest(messages, count) {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) {
    const {role, text} = messages[i];
    hash.update(JSON.stringify([role, text]));
  }
  return hash.digest('hex');
}

export function recordCompression(journal, session, messages) {
  const count = messages.length;
  if (!count) unavailable();
  journal.remember({through:session.sequence, count, digest:replayDigest(messages,count)},
    'compression', session.id);
}

// Hermes replays each persisted message with Python str.strip(), including
// the text on either side of a tool. Never trim individual deltas, the
// displayed transcript, or the new messages supplied by another client.
const padding = /[\p{White_Space}\u001c-\u001f]/u;
export function hermesContent(text, start = true) {
  let first = 0, end = text.length;
  if (start) while (first < end && padding.test(text[first])) first++;
  while (end > first && padding.test(text[end-1])) end--;
  return {body:text.slice(first,end), tail:text.slice(end)};
}

function committedText(blocks, agent) {
  if (agent !== 'hermes') return blocks.filter(b => b.kind === 'text').map(b => b.text).join('');
  // Text blocks can split a single message to fit the event size limit.
  let message = '', answer = '';
  for (const block of blocks) {
    if (block.kind === 'text') message += block.text;
    if (block.tool) {
      answer += hermesContent(message).body;
      message = '';
    }
  }
  return answer + hermesContent(message).body;
}

// A checkpoint counts all events, including tools and turn boundaries. Compare
// only committed text in order, even across pages. Never use text as a unique
// identifier: identical requests and answers can legitimately occur twice.
function prefix(journal, session, messages, agent, source, matches) {
  let page;
  let turn;
  let index = source?.count ?? 0, sequence = index;
  const base = journal.find('compression', session.id);
  if (base) {
    if (base.through > session.sequence || base.count > messages.length ||
        replayDigest(messages,base.count) !== base.digest) unavailable();
    index = base.count;
  }

  function matchAnswer(expected) {
    // Confirmed compaction may omit an earlier assistant reply. Any
    // retained text and all later replies must still match in full.
    if (sequence <= session.compactedThrough && messages[index]?.role !== 'assistant') return;
    const hash = expected.digest && createHash('sha256');
    let length = 0;
    while (length < expected.length && messages[index]?.role === 'assistant') {
      const {text} = messages[index++];
      if (hash) hash.update(text, 'utf16le');
      else if (!expected.startsWith(text, length)) unavailable();
      length += text.length;
    }
    if (length !== expected.length || (hash && hash.digest('hex') !== expected.digest)) unavailable();
  }

  do {
    page = journal.history(session, {view_id:session.id, checkpoint:page?.checkpoint}, 'history.page', {}, source, true);
    for (const {kind, payload} of page.records) {
      sequence++;
      if (sequence <= base?.through) continue;
      if (kind === 'turn.changed') {
        if (payload.status === 'running') turn = journal.find('local-turn', session.id, payload.turn_id);
        else {
          // Check the full stream even if the entire answer exceeded the
          // display budget and there was no message.committed event.
          if (turn?.digest) matchAnswer(turn);
          turn = undefined;
        }
        continue;
      }
      if (turn?.local || kind !== 'message.committed') continue;
      if ((turn?.digest || turn?.noticesOnly) && payload.role === 'assistant') continue;
      const text = committedText(payload.blocks, agent);
      if (!text) continue;
      const at=index;
      if (payload.role === 'assistant') matchAnswer(text);
      else {
        // User message boundaries stay exact, even for repeated prompts.
        const item = messages[index++];
        if (item?.role !== payload.role || item.text !== text) unavailable();
      }
      if (matches && sequence >= session.referenceFrom && index===at+1 && messages[at].text===text)
        matches.push({sequence,at:index,text});
    }
  } while (page.has_more);
  return index;
}

// Keep the latest, verified native replay in memory only. The owner may
// evict it and reconstruct it from an explicitly read-only session load.
function replaySource(messages,session) {
  const id=session.id;
  // Hash the native load once. Sparse in-memory hash states bound the
  // cost of verifying a page boundary under the original digest format.
  const hash=createHash('sha256'), anchors=[];
  let bytes=0, oversized=false;
  for(let i=0;i<messages.length;i++){
    const {role,text}=messages[i];
    const length=Buffer.byteLength(text);
    if(length>384*1024) oversized=true;
    bytes+=length+64;
    if(i%256===0)anchors.push(hash.copy());
    hash.update(JSON.stringify([role,text]));
  }
  const digest=hash.digest('hex');
  return {
    count:session.nativePrefix?.count ?? 0,
    bytes, oversized,
    revision(count) {
      if (!Number.isSafeInteger(count)||count<0||count>messages.length) unavailable();
      if (count===messages.length)return digest;
      const block=Math.floor(count/256), partial=anchors[block].copy();
      for(let i=block*256;i<count;i++){
        const {role,text}=messages[i];
        partial.update(JSON.stringify([role,text]));
      }
      return partial.digest('hex');
    },
    read(at) {
      const item=messages[at-1];
      if (!item) unavailable();
      const key=alias(id,'replay',at-1);
      return record(alias(id,at),'message.committed',key,{
        message_id:key,role:item.role,blocks:textBlocks(key,item.text),
      });
    },
    text(at,role) {
      const item=messages[at-1];
      if (!item || item.role!==role) unavailable();
      return item.text;
    },
  };
}

// Called inside the same transaction that saves the session and the head.
export function appendNativeHistory(journal, session, history, agent, passive) {
  if (!Array.isArray(history)) unavailable();
  const messages = [];
  for (const item of history) {
    if (!['user','assistant'].includes(item?.role) || typeof item.text !== 'string') unavailable();
    if (item.role === 'user' && identifier(item.guide) &&
        journal.find('zcode-guide', session.id, item.guide)?.guided === true) continue;
    if (item.text) messages.push({role:item.role,text:item.text});
  }
  if (!passive && session.nativeTail) unavailable();
  const source=passive ? replaySource(messages,session) : undefined;
  const prior=session.nativePrefix;
  if (prior && (!source || source.revision(prior.count)!==prior.digest)) unavailable();
  // A passively imported prefix has no local events. Represent it with
  // one durable proof. Local continuations keep their existing event IDs.
  if (source && (prior ? session.sequence===prior.count :
      (session.imported || session.nativeRange) && !session.sequence && messages.length>=256)) {
    if(source.oversized)throw new Rejection('payload_too_large');
    session.sequence=source.count=messages.length;
    session.nativePrefix={count:source.count,digest:source.revision(source.count)};
    session.nativeTail={...session.nativePrefix,sequence:session.sequence};
    return source;
  }
  const matches=source ? [] : undefined;
  const start = session.sequence ? prefix(journal, session, messages, agent, source, matches) : 0;
  let linked=session.nativeTail?.count ?? 0;
  for (const {sequence,at,text} of matches??[]) {
    if (journal.linkText(session,sequence,at,text)) linked=Math.max(linked,at);
  }
  for (let i = start; i < messages.length; i++) {
    const item = messages[i];
    if (Buffer.byteLength(item.text) > 384 * 1024) throw new Rejection('payload_too_large');
    if (!source) journal.message(session, item.role, item.text);
    else {
      const id=alias(session.id,'replay',session.sequence);
      journal.event(session,'message.committed',id,{
        message_id:id,role:item.role,blocks:{native:i+1,block:id},
      });
      linked=i+1;
    }
  }
  if (linked) {
    session.nativeTail={count:linked,digest:source.revision(linked),sequence:session.sequence};
    return source;
  }
}
