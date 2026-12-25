import { toolArguments } from '@rovewire-labs/common/session-exchange';
import { failure } from './zcode-rpc.mjs';

const option = (id, label = id, description) =>
  ({ id, label, ...(typeof description === 'string' && { description }) });
const choices = items => items.map(v => option(v.value, v.name, v.description));
const unique = items => [...new Map(items.map(v => [v.id, v])).values()];

export function configuration(state, catalog, modelChoices = [], modelInput) {
  const values = id => catalog.configOptions.find(v => v.id === id)?.options ?? [];
  const model = state.provider && state.model ? state.provider + '/' + state.model : undefined;
  const available = values('model');
  const models = choices(available.length ? available : modelChoices);
  // Model IDs may contain slashes. Match the complete native selection on
  // every snapshot and config change, without inferring support from a name.
  const selected = model && available.find(v => v.value === model &&
    (v.modelProviderId === undefined || v.modelProviderId === state.provider));
  const imageInput = modelInput ? modelInput.imageInput : selected?.properties?.inputFormat?.supportsImage;
  // Some app-server versions expose only the current model. Never read a
  // personal provider file or send a model just because it exists in a preset.
  if (model && !models.some(v => v.id === model)) models.push(option(model, state.model));
  const modes = choices(values('mode'));
  const plan = modes.find(v => v.id === 'plan');
  const permissions = modes.filter(v => v.id !== 'plan');
  const permission = state.mode === 'plan' ? undefined : state.mode;
  // An effective preset can outlive its catalog entry. Leaving the plan
  // overlay may re-select it only while the server still offers it.
  const underlying = permissions.find(v => v.id === permission);
  const planning = state.planEnabled ?? state.mode === 'plan';
  const levels = state.thoughtLevels?.length ? state.thoughtLevels.map(v => option(v))
    : choices(values('thought_level'));
  return {
    models: unique(models), ...(model && { model }),
    ...(typeof imageInput === 'boolean' && { imageInput }),
    reasoningOptions: unique(levels), ...(state.thought && { reasoning: state.thought }),
    permissions: unique(permissions), ...(permission && { permission }),
    modes: plan ? [plan, ...(underlying ? [underlying] : [])] : [],
    ...(plan && { mode: planning ? 'plan' : permission }),
    commands: unique(catalog.slashCommands.map(v => option(v.name, v.name, v.description))),
  };
}

export function configCommand(config, kind, id) {
  const field = { permission: 'permissions', mode: 'modes', model: 'models', reasoning: 'reasoningOptions' }[kind];
  if (!field || !config[field]?.some(v => v.id === id)) {
    throw failure(kind === 'model' ? 'model_unavailable' : 'unsupported_capability');
  }
  if (kind === 'permission' || kind === 'mode') {
    return { type: 'switchCollaborationMode', payload: { mode: id } };
  }
  const value = kind === 'model' ? id : config.model;
  const split = value?.indexOf('/') ?? -1;
  if (split <= 0 || split === value.length - 1) throw failure('model_unavailable');
  return {
    type: 'switchModelConfig',
    payload: {
      provider: value.slice(0, split), model: value.slice(split + 1),
      thought: kind === 'reasoning' ? id : '',
    },
  };
}

// Keep the tail by row identity. A state patch replaces individual top-level
// fields, never the whole view. A delta for a row outside the tail is legal.
export function conversation(snapshot) {
  const { rows, ...state } = snapshot;
  if (!Number.isSafeInteger(state.revision) || !state.config || !state.control ||
      !Array.isArray(rows?.window)) throw failure('invalid_response');
  return { ...state, rows: new Map(rows.window.map(row => [row.rowId, row])), total: rows.totalCount };
}

export function applyDeltas(state, deltas) {
  for (const delta of deltas) {
    switch (delta.op) {
      case 'row.appended':
      case 'row.upserted': {
        const { row } = delta;
        if (delta.op === 'row.appended') state.total++;
        else if (!state.rows.has(row.rowId)) break;
        state.rows.set(row.rowId, row);
        break;
      }
      case 'row.removed':
        for (const id of state.rows.keys()) {
          if (id >= delta.fromRowId) {
            state.rows.delete(id);
            state.total--;
          }
        }
        break;
      case 'row.delta': {
        const row = state.rows.get(delta.rowId);
        if (!row) break;
        if (typeof delta.append !== 'string') throw failure('invalid_response');
        if (delta.path === 'text' && ['assistantText', 'reasoning'].includes(row.kind)) {
          row.text += delta.append;
        } else if (row.kind === 'toolCall') {
          if (delta.path === 'inputText') row.inputText += delta.append;
          if (delta.path === 'output.text') row.output = { ...row.output, text: (row.output?.text ?? '') + delta.append };
        }
        break;
      }
      case 'state.updated':
        // Title notifications can be separate from their revision patch.
        // An explicitly older revision must not undo a confirmed rename.
        if (delta.patch.revision === undefined ||
            (Number.isSafeInteger(delta.patch.revision) && delta.patch.revision >= state.revision)) {
          if (Object.hasOwn(delta.patch, 'meta')) state.meta = delta.patch.meta;
          if (delta.patch.revision !== undefined) state.revision = delta.patch.revision;
        }
        for (const key of ['runtimeInitialization', 'config', 'control', 'inputRouting',
          'usage', 'pendingInteractions', 'plan', 'availability', 'queue']) {
          if (Object.hasOwn(delta.patch, key)) state[key] = delta.patch[key];
        }
        break;
    }
  }
}

export function historyOf(rows) {
  const history = [];
  for (const row of rows) {
    if (!row.text || typeof row.text !== 'string') continue;
    if (row.kind === 'userInput' && row.origin === 'realUser') history.push({ role: 'user', text: row.text });
    if (row.kind === 'assistantText') history.push({ role: 'assistant', text: row.text });
  }
  return history;
}

function display(value) {
  const safe = toolArguments(value, true).arguments;
  return typeof safe === 'string' ? safe : JSON.stringify(safe);
}

const toolStates = {
  inputStreaming: 'pending', pendingApproval: 'pending', running: 'running',
  success: 'completed', error: 'failed', cancelled: 'cancelled',
};

// The native presentation contains unified hunks, not full working files.
// Only join contiguous hunks whose line numbers can be represented faithfully.
export function fileDiff(path, patches) {
  if (!path || !patches?.length) return;
  const left = [], right = [];
  for (const hunk of patches) {
    // Unified patches may express an empty side at line zero or at the
    // one-based insertion point, depending on the native diff renderer.
    if ((hunk.oldStart !== left.length + 1 && !(hunk.oldLines === 0 && hunk.oldStart === left.length)) ||
        (hunk.newStart !== right.length + 1 && !(hunk.newLines === 0 && hunk.newStart === right.length))) return;
    const oldLength = left.length, newLength = right.length;
    let previous;
    for (const line of hunk.lines) {
      const marker = line[0];
      if (marker === '\\' && previous) {
        if (previous !== '+') left[left.length - 1] = left.at(-1).slice(0, -1);
        if (previous !== '-') right[right.length - 1] = right.at(-1).slice(0, -1);
        previous = undefined;
        continue;
      }
      if (![' ', '+', '-'].includes(marker)) return;
      if (marker !== '+') left.push(line.slice(1) + '\n');
      if (marker !== '-') right.push(line.slice(1) + '\n');
      previous = marker;
    }
    if (left.length - oldLength !== hunk.oldLines || right.length - newLength !== hunk.newLines) return;
  }
  const oldText = left.join(''), newText = right.join('');
  if (oldText !== newText && toolArguments([oldText, newText], true).arguments_state === 'available') {
    return { type: 'diff', path, oldText, newText };
  }
}

// Coalescing may deliver a final upsert instead of intermediate appends.
// Compare cumulative rows against what was already sent, including on resync.
export function emitRows(turn, rows, emit) {
  for (const row of rows) {
    if (row.turnId !== turn.id) continue;
    const key = row.kind + '/' + (row.entityId ?? row.rowId);
    const last = turn.sent.get(key);
    if (row.kind === 'assistantText' || row.kind === 'reasoning') {
      if (typeof row.text !== 'string' || row.text === last) continue;
      if (last && !row.text.startsWith(last)) {
        if (last.startsWith(row.text)) continue;
        throw failure('outcome_unknown');
      }
      const text = row.text.slice(last?.length ?? 0);
      if (text) emit({ type: row.kind === 'assistantText' ? 'text' : 'reasoning', text });
      turn.sent.set(key, row.text);
    } else if (row.kind === 'toolCall') {
      const status = toolStates[row.status];
      if (!status || !row.toolCallId || !row.toolName) continue;
      if (last?.row === row && last.status === status &&
          last.inputText === row.inputText && last.outputText === row.output?.text) continue;
      const input = display(row.input ?? row.inputText);
      const output = display(row.output?.text);
      turn.sent.set(key, { row, inputText: row.inputText, outputText: row.output?.text, status, input, output });
      if (last?.status === status && last.input === input && last.output === output) continue;
      const event = { type: 'tool', id: row.toolCallId, name: row.toolName, status,
        ...(input && { input }), ...(output && { output }) };
      emit(event);
      const diff = row.output?.display;
      if (status === 'completed' && diff?.kind === 'file_diff' && !diff.truncated) {
        const change = fileDiff(diff.filePath, diff.structuredPatch);
        if (change) {
          turn.diffPaths.add(change.path);
          emit(change);
        }
      }
    }
  }
}

function approvalOption(v) {
  // Only native decision kinds can back generic shortcuts. Custom actions
  // must be selected by their own option ID, even if one looks like a deny.
  let kind = 'custom';
  if (v.kind === 'allowOnce') kind = 'allow_once';
  if (v.kind === 'allowAlways') kind = 'allow_always';
  if (v.kind === 'deny') kind = v.optionId === 'rejectAlways' ? 'reject_always' : 'reject_once';
  return { id: v.optionId, label: v.label, kind };
}

async function question(p, request) {
  const items = p.questions?.length ? p.questions : [{ question: p.prompt, options: p.options }];
  const questions = items.map((q, i) => ({
    id: 'answer_' + i, label: q.question, multiple: Boolean(q.multiSelect),
    allowCustom: p.freeText === true,
    options: (q.options ?? []).map(o => ({ id: o.value ?? o.optionId, label: o.label })),
  }));
  const result = await request({ kind: 'question', title: p.prompt, questions });
  if (result === null) return { action: 'cancel' };
  if (!Array.isArray(result?.answers) || result.answers.length !== questions.length ||
      !result.answers.every(row => Array.isArray(row) && row.length && row.every(v => typeof v === 'string'))) {
    throw failure('invalid_response');
  }
  // Native AskUserQuestion indexes answers by the exact question text.
  // MCP and plan approval also consume these keys via the same broker.
  const answers = Object.fromEntries(items.map((q, i) => [q.question,
    q.multiSelect ? result.answers[i] : result.answers[i][0]]));
  return { action: 'accept', content: { answers } };
}

export async function interactionCommand(interaction, request) {
  const { interactionId, payload: p } = interaction;
  let answer;
  if (p.kind === 'userInput') {
    answer = await question(p, request);
  } else if (p.kind === 'permission') {
    const options = p.options.map(approvalOption);
    if (p.fullAccessOption && !options.some(v => v.id === p.fullAccessOption.optionId)) {
      options.push(approvalOption(p.fullAccessOption));
    }
    const selected = await request({ kind: 'approval', title: p.summary || p.toolName,
      description: display(p.detail), options });
    if (selected !== null && !options.some(v => v.id === selected)) throw failure('invalid_response');
    answer = selected === null ? { action: 'cancel' } : { optionId: selected };
    if (selected === 'workflowRefine') {
      const response = await request({ kind: 'question', title: p.summary,
        questions: [{ id: 'feedback', label: options.find(v => v.id === selected).label }] });
      answer = response === null ? { action: 'cancel' } : { optionId: selected, freeText: response.answers[0][0] };
    }
  } else if (p.kind === 'pluginInstall') {
    const selected = await request({ kind: 'approval', title: p.displayName ?? p.name,
      description: [p.pluginId, p.scope, p.reason].join('\n'), options: [
        { id: 'install', label: p.action, kind: 'allow_once' },
        { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
      ] });
    if (selected !== null && !['install', 'cancel'].includes(selected)) throw failure('invalid_response');
    answer = selected === 'install' ? { optionId: selected } : { action: 'cancel' };
  } else if (p.kind === 'workspaceHookReview') {
    // Native trust is persistent and bound to this exact bundle and flow.
    // The review protocol has no decline command. Dismissal grants nothing.
    const options = p.items.map(item => ({
      id: item.reviewItemId,
      label: [item.event, item.displayName, item.displayCommand, item.sourcePath].join(' · '),
    }));
    const response = await request({ kind: 'question', title: p.workspaceLabel, questions: [{
      id: 'hooks', label: 'Persistently trust selected workspace hooks to execute code',
      multiple: true, options,
    }] });
    if (response === null) return null;
    const ids = response?.answers?.[0];
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !options.some(v => v.id === id))) {
      throw failure('invalid_response');
    }
    const { sessionId, taskId, runId, remoteSessionId, workspaceIdentity, bundleDigest,
      reviewFlowId, generation } = p;
    return { type: 'respondWorkspaceHookReview', payload: {
      sessionId, taskId, runId, remoteSessionId, workspaceIdentity, bundleDigest,
      reviewFlowId, generation, interactionId,
      decision: { action: 'trust_selected', reviewItemIds: ids },
    } };
  } else {
    throw failure('unsupported_capability');
  }
  return { type: 'resolveInteraction', payload: { interactionId, answer } };
}
