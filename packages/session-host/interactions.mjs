import { randomUUID } from 'node:crypto';
import { limits, summary } from '@rovewire-labs/common/manifest';
import { fits, Rejection } from '@rovewire-labs/common/session-exchange';
import { identifier } from './controls.mjs';

const reject = () => { throw new Rejection('unsupported_semantics'); };

function choices(values) {
  const ids = new Set();
  return values.map(v => {
    if (!identifier(v.id) || ids.has(v.id) || typeof v.label !== 'string') reject();
    ids.add(v.id);
    return { id:v.id, label:v.label };
  });
}

function question(card, input) {
  if (!input.questions?.length) reject();
  const ids = new Set();
  card.kind = 'request_user_input';
  if (input.allowDecline === true) card.available_decisions = ['decline', 'cancel'];
  card.questions = input.questions.map(q => {
    if (!identifier(q.id) || ids.has(q.id) || typeof q.label !== 'string') reject();
    ids.add(q.id);
    const options = choices(q.options ?? []);
    return { id:q.id, text:q.label, options, multiple:q.multiple === true,
      allow_custom:q.allowCustom ?? !options.length, is_secret:false };
  });
  return answer => {
    if (answer.decision === 'cancel') return null;
    if (answer.decision === 'decline' && input.allowDecline === true) return { decision:'decline' };
    if (!Array.isArray(answer.answers)) reject();
    const byId = new Map(answer.answers.map(a => [a.id, a]));
    if (byId.size !== answer.answers.length || answer.answers.some(a => !ids.has(a.id))) reject();
    return { answers:card.questions.map((q, index) => {
      // Form rules stay local to this request. Keep an empty row in native
      // field order for an omitted optional answer, distinct from an empty string.
      const { required = true, validate } = input.questions[index];
      const value = byId.get(q.id);
      if (!value && !required) return [];
      if (!value || !Array.isArray(value.selected_ids)) reject();
      const selected = value.selected_ids;
      if (new Set(selected).size !== selected.length ||
          selected.some(id => !q.options.some(o => o.id === id))) reject();
      if (value.custom !== undefined && (!q.allow_custom || typeof value.custom !== 'string')) reject();
      const result = value.custom === undefined ? selected : [...selected, value.custom];
      if ((required && !result.length) || (!q.multiple && result.length > 1) ||
          (validate && !result.every(validate))) reject();
      return result;
    }) };
  };
}

function approval(card, input) {
  if (!input.options?.length) reject();
  card.choices = choices(input.options);
  // "Always" need not mean "for this session". Preserve every original
  // label and ID instead of silently widening or narrowing the user's choice.
  const decisions = new Map();
  for (const option of input.options) {
    const key = option.kind === 'allow_once' ? 'allow_once' :
      option.kind === 'reject_once' ? 'decline' : undefined;
    if (key && !decisions.has(key)) decisions.set(key, option.id);
    else if (key) decisions.set(key, null);
  }
  card.available_decisions = [...decisions.keys()].filter(k => decisions.get(k));
  card.kind = card.available_decisions.length === card.choices.length ? 'approval' : 'select';
  card.available_decisions.push('cancel');
  return answer => {
    if (answer.decision === 'cancel') return null;
    const id = answer.value ?? decisions.get(answer.decision);
    if (!card.choices.some(o => o.id === id)) reject();
    return id;
  };
}

// Each native reverse request stays attached to its live attempt. There are
// no remembered decisions here. The agent interprets its own option IDs.
export class Interactions {
  #pending = new Map();
  #cardBytes = 0;
  constructor(window, changed) {
    this.window = window;
    this.changed = changed;
  }
  get cards() { return [...this.#pending.values()].map(v => v.card); }
  get ids() { return [...this.#pending.keys()]; }
  get summary() { return summary(this.cards); }

  offer({signal, ...input}) {
    if (signal?.aborted || !this.window) return Promise.resolve(null);
    if (this.#pending.size >= limits.pending_count) throw new Rejection('backpressure');
    if (!fits(input, limits.pending_bytes)) throw new Rejection('payload_too_large');
    const id = randomUUID();
    const card = {
      interaction_id:id, revision:randomUUID(), state:'open', scope:'once',
      is_blocking:!(input.kind === 'question' && input.background === true),
      available_decisions:['cancel'], attempt_id:this.window.attempt, turn_id:this.window.turn,
      prompt:[input.title, input.description].filter(v => typeof v === 'string' && v).join('\n'),
    };
    const parse = input.kind === 'question' ? question(card, input) : input.kind === 'approval'
      ? approval(card, input) : reject();
    // The wire budget covers the whole pending array. A large edit preview
    // may use spare space, but every prompt and every option must fit intact.
    const bytes = Buffer.byteLength(JSON.stringify(card));
    if (bytes + 2 > limits.pending_bytes) throw new Rejection('payload_too_large');
    if (this.#cardBytes + bytes + 2 + this.#pending.size > limits.pending_bytes)
      throw new Rejection('backpressure');
    const {promise, resolve} = Promise.withResolvers();
    const item = {card, parse, resolve, bytes};
    if (signal) {
      const withdraw = () => this.#finish(item, null, 'withdrawn');
      signal.addEventListener('abort', withdraw, {once:true});
      item.detach = () => signal.removeEventListener('abort', withdraw);
    }
    this.#pending.set(id, item);
    this.#cardBytes += bytes;
    this.window.event(id, 'interaction.changed', this.summary);
    this.changed();
    return promise;
  }

  prepare({body, if_match:match}) {
    const { interaction_id:id, revision, answer } = body;
    const item = this.#pending.get(id);
    const requireCurrent = () => {
      if (!item || this.#pending.get(id) !== item || item.card.revision !== revision ||
          match?.interaction_revision !== revision) throw new Rejection('stale_revision');
    };
    requireCurrent();
    if (body.claim_id !== undefined || (answer.decision !== undefined && Object.keys(answer).length !== 1)) reject();
    const value = item.parse(answer);
    return () => {
      // A native withdrawal may arrive while the host commits the receipt.
      requireCurrent();
      this.#finish(item, value, 'answered');
    };
  }

  #finish(item, value, reason) {
    const id = item.card.interaction_id;
    if (!this.#pending.delete(id)) return;
    this.#cardBytes -= item.bytes;
    item.detach?.();
    this.window?.event(id, 'interaction.closed', { interaction_id:id, reason });
    item.resolve(value);
    this.changed();
  }

  // Older detached questions retain their own attempt IDs. Cancelling
  // the next turn must not dismiss them or replay a prior answer.
  endTurn(completed) {
    if (!this.window) return;
    for (const item of this.#pending.values()) {
      if (item.card.attempt_id === this.window.attempt && (!completed || item.card.is_blocking))
        this.#finish(item, null, 'withdrawn');
    }
    this.window = undefined;
  }

  close() {
    for (const item of this.#pending.values()) this.#finish(item, null, 'withdrawn');
  }
}
