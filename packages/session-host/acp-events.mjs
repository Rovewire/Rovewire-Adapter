import { toolArguments } from '@rovewire-labs/common/session-exchange';

const nonempty = value => typeof value === 'string' && value.length > 0;
const available = value => toolArguments(value, true).arguments_state === 'available';

// Apply the same presentation boundary as the journal. Never forward native
// extension objects, signatures, credentials or binary content as tool text.
function display(value) {
  if (value == null || !available(value)) return;
  if (typeof value === 'string') return value;
  const rendered = JSON.stringify(value, (k, v) =>
    /^(?:_meta|signature|headers|authorization|credentials|token|api[_-]?key|env|base64)$/i.test(k) ? undefined : v);
  // Escaping the rendered JSON as tool text can exceed the wire budget.
  return available(rendered) ? rendered : undefined;
}

function toolInput(raw, previous) {
  // ACP treats both null and omission as an unchanged field. A replacement
  // that cannot cross the presentation boundary must overwrite the previous
  // string in the live window as well as in the next approval prompt.
  if (raw == null) return previous;
  const input = display(raw);
  if (input === undefined) {
    return previous?.inputRestricted ? previous : { inputRestricted:true };
  }
  return previous?.input === input ? previous : { input };
}

function textOf(block) {
  if (typeof block === 'string') return block;
  if (!block || block.type && !['text','text_delta'].includes(block.type)) return;
  const text = block.text ?? block.delta;
  if (typeof text === 'string') return text;
  if (typeof block.delta?.text === 'string') return block.delta.text;
}

export function messageText(update) {
  return textOf(update.content) ?? textOf(update.delta) ?? textOf(update.text);
}

function toolContent(parts) {
  const lines = [];
  const diffs = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (part?.type === 'diff' && nonempty(part.path) && part.path.length <= 4096 &&
        (part.oldText == null || typeof part.oldText === 'string') &&
        (part.newText === null || typeof part.newText === 'string')) {
      if (available([part.oldText ?? null,part.newText])) {
        diffs.push({ type:'diff', path:part.path, oldText:part.oldText ?? null, newText:part.newText });
      }
    } else {
      const text = textOf(part?.type === 'content' ? part.content : part);
      if (text !== undefined) lines.push(text);
    }
  }
  return { diffs, text:lines.length ? lines.join('\n') : undefined };
}

function toolSnapshot(update, previous = {}) {
  const { diffs, text } = toolContent(update.content);
  const title = display(update.title) || previous.title;
  const name = display(update.name) || previous.name || title || display(update.kind) || 'tool';
  const status = update.status === 'in_progress' ? 'running' :
    ['pending','running','completed','failed','cancelled'].includes(update.status) ? update.status :
    previous.status ?? 'pending';
  const args = toolInput(update.rawInput, previous.args);
  // Kimi initially sends the arguments as content. Only a sparse patch
  // inherits that text. An empty or withheld replacement must also clear
  // the live window, which retains its previous output on omission.
  const output = Array.isArray(update.content) || update.rawOutput != null
    ? display(text ?? update.rawOutput) ?? '' : previous.output;
  const paths = Array.isArray(update.locations) && available(update.locations)
    ? update.locations.flatMap(v => nonempty(v?.path) ? [v.path] : []) : previous.paths;
  const hasDiff = Array.isArray(update.content) && update.content.some(part => part?.type === 'diff');
  return { title, name, status, args, output, paths, diffs:hasDiff ? diffs : previous.diffs };
}

// Tool updates are patches. In particular request_permission may carry only
// toolCallId, and a pending edit can include a preview before the user decides.
export class TurnEvents {
  #tools = new Map();
  #planId;
  #todos = new Map();
  constructor(emit) { this.emit = emit; }

  todos({ todos, merge }) {
    if (!Array.isArray(todos)) return;
    if (!merge) this.#todos.clear();
    for (const item of todos) {
      if (!nonempty(item?.id)) continue;
      if (item.status === 'cancelled') this.#todos.delete(item.id);
      else if (nonempty(item.content)) this.#todos.set(item.id, { content:item.content, status:item.status });
    }
    this.update({ sessionUpdate:'plan', entries:[...this.#todos.values()] });
  }

  approvalDetails(tool) {
    const previous = this.#tools.get(tool.toolCallId);
    const item = toolSnapshot(tool, previous);
    // Kilo and OpenCode may send a write's only diff with the permission
    // request, even before tool_call. Keep the sanitized preview separate
    // from the prompt text until a native status confirms completion.
    if (previous) previous.diffs = item.diffs;
    else if (item.diffs?.length && nonempty(tool.toolCallId) && this.#tools.size < 256) {
      this.#tools.set(tool.toolCallId, { diffs:item.diffs });
    }
    if (previous?.status && item.args !== previous.args) {
      // request_permission itself can carry a newer argument patch.
      previous.args = item.args;
      this.emit({ type:'tool', id:tool.toolCallId, name:previous.name, status:previous.status, ...item.args });
    }
    const title = item.title || item.name;
    const input = item.args?.inputRestricted ? '[Tool arguments withheld]' : item.args?.input;
    const details = [item.output, input, ...(item.paths ?? [])];
    for (const diff of item.diffs ?? []) {
      details.push(diff.path);
      if (diff.oldText !== null) details.push('Before\n' + diff.oldText);
      if (diff.newText !== null) details.push('After\n' + diff.newText);
    }
    const description = [...new Set(details.filter(v => nonempty(v) && v !== title && available(v)))].join('\n');
    return { title, ...(description && { description }) };
  }

  isBackgroundQuestion(id) {
    return this.#tools.get(id)?.backgroundQuestion === true;
  }

  #tool(update) {
    const id = update.toolCallId;
    if (!nonempty(id)) return;
    const previous = this.#tools.get(id);
    const item = toolSnapshot(update, previous);
    if (item.name === 'AskUserQuestion') item.backgroundQuestion = update.rawInput == null
      ? previous?.backgroundQuestion : update.rawInput.background === true;
    const { name, status, args, output } = item;
    this.emit({ type:'tool', id, name, status, ...args, ...(output !== undefined && {output}) });
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      this.#tools.delete(id);
      if (status === 'completed') for (const diff of item.diffs ?? []) this.emit(diff);
    } else if (this.#tools.has(id) || this.#tools.size < 256) {
      this.#tools.set(id, item);
    }
  }

  update(update, tagged = false) {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_message_delta':
      case 'agent_thought_chunk':
      case 'agent_thought_delta': {
        const text = messageText(update);
        const type = update.sessionUpdate.startsWith('agent_message_') ? 'text' : 'reasoning';
        if (text) this.emit({ type, text, ...(tagged && type === 'text' && {tagged}) });
        break;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.#tool(update);
        break;
      case 'plan':
      case 'plan_update': {
        const plan = update.plan ?? update;
        let items;
        if (Array.isArray(plan.entries)) {
          items = plan.entries.filter(v => nonempty(v?.content))
            .map(v => ({ text:v.content, state:v.status }));
          if (plan.entries.length && !items.length) break;
        } else if (nonempty(plan.content)) {
          items = [{ text:plan.content, state:'pending' }];
        } else break;
        this.#planId = plan.planId;
        this.emit({ type:'plan', items });
        break;
      }
      case 'plan_removed':
        if (update.planId && update.planId === this.#planId) {
          this.#planId = undefined;
          this.emit({ type:'plan', items:[] });
        }
        break;
      case 'usage_update': {
        const used = update.used, total = update.size ?? update.total;
        if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(total) && total >= 0) {
          this.emit({ type:'usage', used, total });
        }
        break;
      }
    }
  }
}
