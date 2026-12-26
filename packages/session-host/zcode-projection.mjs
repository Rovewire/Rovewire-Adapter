import { toolArguments } from '@rovewire-labs/common/session-exchange';
import { failure } from './zcode-rpc.mjs';
import { selectable } from './controls.mjs';

const option = (id, label = id, description) =>
  ({ id, label, ...(typeof description === 'string' && { description }) });
const choices = items => items.map(v => ({
  ...option(v.value, v.name, v.description), ...(!selectable(v) && {selectable:false}),
}));
const unique = items => [...new Map(items.map(v => [v.id, v])).values()];

export function configuration(state, catalog, modelChoices = [], modelInput) {
  const values = id => {
    const field = catalog.configOptions.find(v => v.id === id);
    if (!field?.options) return [];
    return selectable(field) ? field.options : field.options.map(v => ({...v, selectable:false}));
  };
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
  const offered = choices(values('thought_level'));
  const levels = state.thoughtLevels?.length
    ? state.thoughtLevels.map(id => offered.find(v => v.id === id) ?? option(id)) : offered;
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
  if (!field || !config[field]?.some(v => v.id === id && selectable(v))) {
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
    if (row.kind === 'userInput' && row.origin === 'realUser') {
      const guide = row.guided === true && (row.sourceCommandId ?? row.rootSourceCommandId);
      history.push({ role:'user', text:row.text, ...(guide && {guide}) });
    }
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
    // ZCode can continue a length-limited response in the same row under
    // a new message ID. A single message can also contain several rows.
    const textRow = row.kind === 'assistantText' || row.kind === 'reasoning';
    const key = row.kind + '/' + (textRow ? row.rowId : row.entityId ?? row.rowId);
    const last = turn.sent.get(key);
    if (textRow) {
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

function permissionRequest(p) {
  const options = p.options.map(approvalOption);
  // V4 advertises these grants separately from the ordinary decision list.
  // The broker commits the mode change and resolves the current request.
  const modes = [];
  function includeMode(id, label) {
    const supplied = options.find(v => v.id === id);
    if (!supplied) options.push({ id, label, kind: 'custom' });
    modes.push(supplied?.label ?? label);
  }
  if (p.modeSwitch === 'choose') includeMode('allowAndSwitchGuarded', 'Autonomous mode');
  if (p.fullAccessOption) {
    includeMode(p.fullAccessOption.optionId, p.fullAccessOption.label);
  } else if (p.modeSwitch === 'choose' || p.modeSwitch === 'fullAccessOnly') {
    includeMode('fullAccess', 'Full access');
  }
  const notes = [display(p.detail)];
  if (modes.length) notes.push(`Choosing ${modes.join(' or ')} approves this request and changes ` +
    'the permission mode for this session and its queued inputs.');
  return { kind: 'approval', title: p.summary || p.toolName, options,
    description: notes.filter(Boolean).join('\n') || undefined };
}

// Match the field order used by the native elicitation broker. Unrecognized
// schema properties do not consume a question index.
function mcpFields(schema) {
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  return Object.entries(schema?.properties ?? {})
    .filter(([, field]) => Array.isArray(field?.enum) ||
      ['string', 'boolean', 'integer', 'number'].includes(field?.type))
    .map(([name]) => ({ required: required.has(name) }));
}

async function question(p, request) {
  const plan = p.schema?.interaction === 'plan_approval';
  const mcp = p.schema?.interaction === 'mcp_elicitation';
  const items = p.questions?.length ? p.questions : [{ question: p.prompt, options: p.options }];
  const fields = mcp ? mcpFields(p.schema.requestedSchema) : [];
  const questions = items.map((q, i) => {
    const options = q.options ?? [];
    // A text field's placeholder is ignored by the broker if sent as a value.
    const choices = mcp ? options.filter(o => o.value !== '__zcode_free_text__') : options;
    const showHeader = mcp && q.header && q.header !== q.question && !q.question.endsWith('\n' + q.header);
    return {
      id: 'answer_' + i, multiple: Boolean(q.multiSelect),
      label: showHeader ? q.header + '\n' + q.question : q.question,
      allowCustom: p.freeText === true || choices.length < options.length,
      ...(fields.length === items.length && fields[i]),
      options: choices.map(o => ({ id: o.value ?? o.optionId, label: o.label })),
    };
  });
  const input = { kind: 'question', title: p.prompt, questions };
  if (plan) {
    const details = items.flatMap(q => q.options ?? []).filter(o => o.description)
      .map(o => o.label + ' — ' + o.description);
    input.description = [p.input?.plan, ...details].filter(v => typeof v === 'string' && v).join('\n\n');
  }
  if (mcp) input.allowDecline = true;
  const result = await request(input);
  if (result === null) return { action: 'cancel' };
  if (mcp && result?.decision === 'decline') return { action: 'decline' };
  if (!Array.isArray(result?.answers) || result.answers.length !== questions.length) {
    throw failure('invalid_response');
  }
  // Plan approval uses a fixed broker key independent of the displayed
  // prompt. MCP field descriptions can repeat. Both accept answer_N directly.
  const positional = plan || mcp;
  const entries = [];
  for (const [i, q] of questions.entries()) {
    const row = result.answers[i];
    if (!Array.isArray(row) || !row.every(v => typeof v === 'string') ||
        (!row.length && q.required !== false) || (!q.multiple && row.length > 1)) {
      throw failure('invalid_response');
    }
    if (row.length) entries.push([positional ? q.id : items[i].question, q.multiple ? row : row[0]]);
  }
  const answers = Object.fromEntries(entries);
  return { action: 'accept', content: positional ? answers : { answers } };
}

export async function interactionCommand(interaction, request) {
  const { interactionId, payload: p } = interaction;
  let answer;
  if (p.kind === 'userInput') {
    answer = await question(p, request);
  } else if (p.kind === 'permission') {
    const input = permissionRequest(p);
    const { options } = input;
    const selected = await request(input);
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
