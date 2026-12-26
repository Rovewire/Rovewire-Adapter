import { isAbsolute, relative, resolve, sep } from 'node:path';
import { alias, Rejection, toolArguments } from '@rovewire-labs/common/session-exchange';
import { page } from './controls.mjs';

const maxBytes = 512 * 1024;
const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const render = (side, line) => side + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n');

// Build a single exact hunk from the two versions supplied by the agent.
// Never read the working tree, which may have changed since the tool ran.
function unified(path, before, after) {
  const left = lines(before), right = lines(after);
  let start = 0, end = 0;
  const count = Math.min(left.length, right.length);
  while (start < count && left[start] === right[start]) start++;
  while (start + end < count && left[left.length - 1 - end] === right[right.length - 1 - end]) end++;
  const oldLines = left.slice(start, left.length - end);
  const newLines = right.slice(start, right.length - end);
  const range = values => (start + Number(values.length > 0)) + ',' + values.length;
  const diff = '--- a/' + path + '\n+++ b/' + path + '\n@@ -' + range(oldLines) +
    ' +' + range(newLines) + ' @@\n' + oldLines.map(s => render('-',s)).join('') +
    newLines.map(s => render('+',s)).join('');
  return { diff, added:newLines.length, deleted:oldLines.length };
}

export class Changes {
  #files = new Map();
  #bytes = 0;
  #partial = false;

  constructor(root, turn) {
    this.root = root;
    this.turn = turn;
  }

  add({path, oldText, newText}) {
    if (typeof path !== 'string' || !path || /[\x00-\x1f]/.test(path) || path.length > 4096 ||
        typeof oldText !== 'string' && oldText !== null ||
        typeof newText !== 'string' && newText !== null) return;
    const local = relative(this.root, resolve(this.root, path));
    if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return;
    const name = local.split(sep).join('/');
    const previous = this.#files.get(name);
    if (previous?.newText === newText) return;
    if (previous && previous.newText !== oldText) {
      this.#partial = true;
      return;
    }
    const before = previous ? previous.oldText : oldText;
    const size = Buffer.byteLength(before ?? '') + Buffer.byteLength(newText ?? '');
    if (size > 32768 || this.#bytes - (previous?.size ?? 0) + size > maxBytes ||
        (!previous && this.#files.size >= 256) ||
        toolArguments([before, newText], true).arguments_state !== 'available') {
      this.#partial = true;
      return;
    }
    this.#bytes -= previous?.size ?? 0;
    if (before === newText) {
      this.#files.delete(name);
      return;
    }
    this.#bytes += size;
    this.#files.set(name, {oldText:before, newText, size});
  }

  snapshot() {
    if (!this.#files.size && !this.#partial) return;
    const files = [];
    for (const [path, {oldText, newText}] of this.#files) {
      const kind = oldText === null ? 'add' : newText === null ? 'delete' : 'update';
      files.push({file_id:alias(this.turn, path), path, kind, ...unified(path, oldText ?? '', newText ?? '')});
    }
    const change_id = alias(this.turn, files, this.#partial);
    return { summary:{ turn_id:this.turn, change_id, revision:change_id, lifetime:'durable',
      availability:files.length ? 'available' : 'unavailable',
      ...(this.#partial && { reason:'adaptation_incomplete' }) }, files };
  }
}

export function readChanges(journal, session, {op, body}) {
  const change = journal.find('changes', session.id, body.turn_id);
  if (!change) throw new Rejection('not_found');
  const {summary, files} = change;
  if (op === 'changes.summary') {
    const {items, ...rest} = page(files, body, summary.revision);
    return { ...summary, ...rest, files:items.map(({diff, ...file}) => file) };
  }
  if (body.change_id !== summary.change_id) throw new Rejection('stale_revision');
  const selected = body.file_id ? files.filter(f => f.file_id === body.file_id) : files;
  if (!selected.length) throw new Rejection('not_found');
  const bytes = Buffer.from(selected.map(f => f.diff).join(''));
  const start = Number(body.offset ?? '0');
  if (!Number.isSafeInteger(start) || start < 0 || start > bytes.length || (bytes[start] & 192) === 128)
    throw new Rejection('stale_cursor');
  let end = Math.min(bytes.length, start + (body.max_bytes ?? 262144));
  while (end > start && (bytes[end] & 192) === 128) end--;
  if (end === start && start < bytes.length) throw new Rejection('payload_too_large');
  return { ...summary, diff:bytes.toString('utf8', start, end), truncated:end < bytes.length,
    ...(end < bytes.length && { next_offset:String(end) }) };
}
