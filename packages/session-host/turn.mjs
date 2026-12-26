import { createHash } from 'node:crypto';
import { TurnWindow } from '@rovewire-labs/common/live-window';
import { textBlocks } from '@rovewire-labs/common/journal';
import { alias, Rejection, toolArguments } from '@rovewire-labs/common/session-exchange';
import { hermesContent } from './inventory.mjs';
import { Changes } from './changes.mjs';
import { Interactions } from './interactions.mjs';

const imageTypes = new Set(['image/png','image/jpeg','image/gif','image/webp']);
const maxImage = 8 * 1024 * 1024;

export function prompt(x, imagesEnabled) {
  const parts = x.body.content;
  if (parts[0].type !== 'text' || parts.length > 9 ||
      (parts.length === 1 && !parts[0].text.trim())) throw new Rejection('unsupported_semantics');
  const text = parts[0].text;
  if (Buffer.byteLength(text) > 65536) throw new Rejection('payload_too_large');
  const images = [];
  const keys = new Set([parts[0].id]);
  let bytes = 0;
  for (const part of parts.slice(1)) {
    const media = x.resources?.[part.id];
    if (!imagesEnabled || part.type !== 'image' || keys.has(part.id) ||
        !Object.hasOwn(x.resources ?? {}, part.id) || !imageTypes.has(media?.media_type) ||
        typeof media.data !== 'string' || !media.data || media.data.length % 4 ||
        /[^A-Za-z0-9+/=]/.test(media.data) || /=./.test(media.data.replace(/==$/, '')))
      throw new Rejection('unsupported_semantics');
    // Content digests, image decoding and ownership are checked by Gateway.
    const size = Buffer.byteLength(media.data, 'base64');
    bytes += size;
    if (!size || size > maxImage || bytes > maxImage * 2) throw new Rejection('payload_too_large');
    keys.add(part.id);
    images.push({ data:media.data, mimeType:media.media_type });
  }
  if (Object.keys(x.resources ?? {}).length !== images.length) throw new Rejection('invalid_request');
  return { text, images };
}

const show = value => typeof value === 'string' &&
  toolArguments(value, true).arguments_state === 'available' ? value : undefined;
const unsigned = value => Number.isSafeInteger(value) && value >= 0;

export class Turn {
  #parts = [];
  #bytes = 0;
  #truncated = false;
  #replay;
  #tools = new Map();
  #order = 0;
  #split = false;
  #changes;
  #usage;
  #plan;
  #closed = false;
  abort = new AbortController();

  constructor({peer, attempt, turn, root, changed, nativeHistory, agent}) {
    if (nativeHistory) this.#replay = { length:0, hermes:agent === 'hermes' };
    this.peer = peer;
    this.window = new TurnWindow(attempt, turn);
    this.interactions = new Interactions(this.window, changed);
    this.#changes = new Changes(root, turn);
    this.changed = changed;
  }

  matches(x, peer) {
    return peer === this.peer && x.if_match.turn_id === this.window.turn &&
      x.if_match.attempt_id === this.window.attempt;
  }

  get plan() { return this.#plan; }

  // Hash replayable answers. A bounded display can omit entire chunks.
  // Preserve JS code units across deltas, even a split surrogate pair.
  #track(text, tagged = false, notice = false) {
    const r = this.#replay;
    if (!r) return;
    if (notice) {
      r.notice = true;
      return;
    }
    if (r.length && r.tagged !== tagged) r.mixed = true;
    if (!tagged && r.tagged) return;
    if (!r.hash || r.tagged !== tagged) {
      r.tagged = tagged;
      r.hash = createHash('sha256');
      r.length = 0;
    }
    if (r.hermes) {
      // Keep a second hash only while whitespace may still be internal.
      // Dropping it at a tool boundary or turn end also bounds memory for
      // arbitrarily long runs of whitespace beyond the display limit.
      const {body, tail} = hermesContent(text, !r.inMessage);
      if (body) {
        if (r.pending) {
          r.hash = r.pending.hash;
          r.length = r.pending.length;
          r.pending = undefined;
        }
        r.hash.update(body, 'utf16le');
        r.length += body.length;
        r.inMessage = true;
      }
      if (tail) {
        r.pending ??= {hash:r.hash.copy(), length:r.length};
        r.pending.hash.update(tail, 'utf16le');
        r.pending.length += tail.length;
      }
      return;
    }
    r.hash.update(text, 'utf16le');
    r.length += text.length;
  }

  event(update) {
    if (this.#closed) return;
    const w = this.window;
    const {type, text} = update;
    if (type === 'text' || type === 'reasoning') {
      if (typeof text !== 'string' || !text) return;
      if (type === 'text') this.#track(text, update.tagged, update.notice);
      const last = this.#parts.at(-1);
      const append = !this.#split && last?.kind === type;
      const id = append ? last.id : this.#parts.length
        ? alias(w.turn, type, this.#parts.length) : w.turn;
      this.#split = false;
      w.text(id, type, text);
      if (this.#truncated || (!append && this.#parts.length >= 192) ||
          (this.#bytes += Buffer.byteLength(JSON.stringify(text)) - 2) > 384 * 1024) {
        this.#truncated = true;
        return;
      }
      if (last?.id === id) last.text += text;
      else this.#parts.push({ id, kind:type, text, index:this.#order++ });
    } else if (type === 'tool') {
      if (this.#replay?.hermes) {
        this.#replay.inMessage = false;
        this.#replay.pending = undefined;
      }
      const id = alias(w.turn, 'tool', update.id);
      const final = ['completed','failed','cancelled'].includes(update.status);
      const state = final ? update.status : update.status === 'pending' ? 'proposed' : 'running';
      const previous = this.#tools.get(id);
      const phase = final ? 'end' : previous ? 'update' : 'start';
      const name = show(update.name) ?? previous?.name ?? 'tool';
      this.#split = true;
      if (previous || this.#tools.size < 256)
        this.#tools.set(id, {name, index:previous?.index ?? this.#order++});
      const input = show(update.input);
      const restricted = update.inputRestricted || update.input != null && input === undefined;
      w.tool(id, name, phase, state, {
        ...(restricted ? {arguments_state:'restricted'} : {arguments:input}),
        output:show(update.output),
      });
    } else if (type === 'diff') {
      this.#changes.add(update);
    } else if (type === 'plan' && Array.isArray(update.items)) {
      const items = update.items.slice(0, 128).filter(item => typeof item?.text === 'string' &&
        item.text.trim() && ['pending','in_progress','completed'].includes(item.state))
        .map(item => ({ text:item.text.slice(0,1024), state:item.state }));
      // Only an explicit empty list removes a plan inherited from an earlier turn.
      if (update.items.length && !items.length) return;
      this.#plan = items.length ? { plan_id:w.turn, revision:alias(items), items } : null;
      this.changed();
    } else if (type === 'usage' && unsigned(update.used)) {
      const id = alias(w.turn, 'usage');
      this.#usage = { usage_id:id, subject_id:w.turn, scope:'session', aggregation:'last',
        revision:alias(update.used, update.total), tokens:{total:String(update.used)},
        accounting:{input_cache:'unknown',output_reasoning:'unknown'},
        ...(unsigned(update.total) && {model_context_window:String(update.total)}) };
      w.event(id, 'usage.updated', this.#usage);
    }
  }

  settle(journal, session, outcome, gap, local = false) {
    const turn = this.window.turn;
    const baseline = this.window.baseline();
    // Keep each final tool snapshot once. Arguments and outputs were bounded
    // and scrubbed on ingress. Text and reasoning retain their stream order.
    const parts = [];
    for (const {id, text, kind, index} of this.#parts) {
      for (const block of textBlocks(id, text, kind)) parts.push({index, block});
    }
    const tools = baseline.blocks.filter(b => b.tool);
    for (const block of tools)
      parts.push({index:this.#tools.get(block.block_id)?.index ?? Number(block.order), block});
    parts.sort((a,b) => a.index - b.index);
    if (parts.length > 256 || tools.length !== this.#tools.size || tools.some(b => b.truncated))
      this.#truncated = true;
    if (parts.length) {
      const message_id = alias(turn, 'assistant');
      journal.event(session, 'message.committed', message_id, {
        message_id, role:'assistant', blocks:parts.slice(0,256).map(({block}, i) => ({...block, order:String(i)})),
      });
    }
    if (this.#usage) journal.event(session, 'usage.updated', this.#usage.usage_id, this.#usage);
    if (this.#plan === null) delete session.plan;
    else if (this.#plan !== undefined) session.plan = this.#plan;
    const changes = this.#changes.snapshot();
    if (changes) {
      journal.remember(changes, 'changes', session.id, turn);
      journal.event(session, 'changes.updated', changes.summary.change_id, changes.summary);
    }
    if (gap || this.#truncated) {
      journal.event(session, 'gap.recorded', turn, {
        code:gap ?? 'window_limit', path:'/assistant', disposition:gap ? 'not_recorded' : 'truncated',
        required:false, recoverable:gap !== 'provider_ineligible',
      });
    }
    const r = this.#replay;
    if (r && local) journal.remember({local:true}, 'local-turn', session.id, turn);
    else if (r?.notice && !r.length) journal.remember({noticesOnly:true}, 'local-turn', session.id, turn);
    else if (r?.length && (r.notice || r.mixed || this.#truncated)) {
      journal.remember({length:r.length, digest:r.hash.digest('hex')}, 'local-turn', session.id, turn);
    }
    journal.end(session, outcome);
    return !!changes;
  }

  cancel() {
    this.abort.abort();
    this.interactions.endTurn(false);
  }

  close(completed = false) {
    this.#closed = true;
    this.interactions.endTurn(completed);
    this.window.close();
    this.#parts.length = 0;
    this.#tools.clear();
    this.#changes = undefined;
  }
}
