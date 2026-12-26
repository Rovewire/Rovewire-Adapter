import { alias } from '@rovewire-labs/common/session-exchange';
import { selectable } from './controls.mjs';

// Keep wire selectors separate from their presentation. The same ACP "mode"
// field can be a workflow selector in one agent and an access preset in another.
const lists = { model:'models', reasoning:'reasoningOptions', permission:'permissions', mode:'modes' };
const key = value => typeof value === 'string' ? value.toLowerCase().replace(/[_ -]/g, '') : '';
const stringId = value => typeof value === 'string' && value.length > 0;
const accessModes = new Set(['yolo','bypasspermissions','acceptedits','dontask','autoapprove','allowall','fullaccess']);
const hermesModes = new Map([['default','ask'], ['accept_edits','workspace_session'], ['dont_ask','session']]);

function modeKind(agent, options) {
  // OpenCode and Kilo also put custom agent names in this field.
  if (agent === 'opencode' || agent === 'kilo') return 'mode';
  if (agent === 'kimi-code' || options.some(o => accessModes.has(key(o.id)))) return 'permission';
  return 'mode';
}

function selectorKind(agent, field, options) {
  // Hermes labels edit_approval_policy as a mode, and reports the same
  // setting with different legacy IDs in availableModes.
  if (agent === 'hermes' && field.id === 'edit_approval_policy') return 'permission';
  for (const name of [key(field.category), key(field.id)]) {
    switch (name) {
      case 'model': return 'model';
      case 'thoughtlevel': case 'thinkinglevel': case 'thinking': case 'thinkingeffort': case 'effort':
      case 'reasoning': case 'reasoningeffort': case 'reasoninglevel': return 'reasoning';
      case 'permission': case 'permissions': case 'permissionmode': case 'approvalmode':
      case 'editapprovalpolicy': case 'approvalpolicy': case 'autoapprove': case 'allowall': case 'bravemode': return 'permission';
      case 'mode': case 'sessionmode': return modeKind(agent, options);
    }
  }
}

function choices(values, idKey) {
  if (!Array.isArray(values)) return [];
  const result = [];
  const seen = new Set();
  for (const item of values) {
    const id = item?.[idKey];
    if (!stringId(id) || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, label:stringId(item.name) ? item.name : id,
      ...(!selectable(item) && {selectable:false}),
      ...(typeof item.description === 'string' && { description:item.description }) });
  }
  return result;
}

// ACP addresses an option by (configId, value). The host has one ID per
// choice. Reserve every native ID before allocating handles for collisions.
function distinguish(kind, group) {
  if (group.size < 2) return;
  const reserved = new Set(), shared = new Set();
  for (const field of group.values()) {
    for (const {id} of field.options) {
      if (reserved.has(id)) shared.add(id);
      reserved.add(id);
    }
  }
  for (const field of group.values()) {
    for (const {id} of field.options) {
      if (!shared.has(id)) continue;
      let handle, nonce = 0;
      do {
        handle = 'acp:' + alias(kind, field.configId, id, nonce++);
      } while (reserved.has(handle));
      reserved.add(handle);
      field.handles ??= new Map();
      field.handles.set(id, handle);
    }
  }
}

const publicId = (control, value) => control.handles?.get(value) ?? value;
function presented(control) {
  if (!control.handles) return control.options;
  return control.options.map(option => {
    const id = publicId(control, option.id);
    if (id === option.id) return option;
    if (control.boolean) return { ...option, id };
    return { ...option, id, description:[control.name, option.description].filter(Boolean).join('\n') };
  });
}

function selectors(agent, fields) {
  const result = new Map();
  for (const field of fields) {
    if (!stringId(field?.id)) continue;
    const boolean = field.type === 'boolean';
    let options;
    if (boolean && typeof field.currentValue === 'boolean') {
      options = [false,true].map(value => ({
        id:String(value), label:(field.name || field.id) + (value ? ' (On)' : ' (Off)'),
        ...(typeof field.description === 'string' && { description:field.description }),
      }));
    } else if ((field.type === 'select' || field.type == null) && Array.isArray(field.options)) {
      options = choices(field.options.flatMap(o => {
        if (!Array.isArray(o?.options)) return [o];
        return selectable(o) ? o.options : o.options.map(v => ({...v, selectable:false}));
      }), 'value');
    } else continue;
    if (!selectable(field)) for (const option of options) option.selectable = false;
    const kind = selectorKind(agent, field, options);
    if (!kind) continue;
    if (!result.has(kind)) result.set(kind, new Map());
    const group = result.get(kind);
    if (group.has(field.id)) continue;
    group.set(field.id, { configId:field.id, boolean, options, name:stringId(field.name) ? field.name : field.id,
      isMode:key(field.category) === 'mode' || key(field.id) === 'mode' ||
        agent === 'hermes' && field.id === 'edit_approval_policy',
      current:boolean ? String(field.currentValue) : field.currentValue });
  }
  for (const [kind, group] of result) distinguish(kind, group);
  return result;
}

// An empty picker may still report an effective value. Keep it for comparison
// while giving pickers with choices priority for display and sparse updates.
function activeSelectors(group) {
  if (!group) return [];
  const fields = [...group.values()];
  const pickers = fields.filter(field => field.options.length);
  return pickers.length ? pickers : fields.slice(0, 1);
}

// Only a multi-selector kind needs more than its public current ID. Sort the
// native IDs using code-unit order, independently of focus, labels and locale.
// Keep the wire type so a boolean and a select named "false" stay distinct.
function selectorState(groups) {
  const state = {};
  for (const kind of [...groups.keys()].sort()) {
    const group = groups.get(kind);
    if (group.size < 2) continue;
    state[kind] = [...group.keys()].sort().map(id => {
      const { boolean, current } = group.get(id);
      return [id, boolean ? 'boolean' : 'select', stringId(current) ? current : null];
    });
  }
  if (Object.keys(state).length) return JSON.stringify(state);
}

export class SessionConfig {
  #modern = new Map();
  #legacy = new Map();
  #focus = new Map();
  #unconfirmed = new Map();
  #commands;
  #provider;
  constructor(agent) { this.agent = agent; }

  get snapshot() {
    const config = {};
    for (const [kind, field] of Object.entries(lists)) {
      const control = this.control(kind);
      const group = this.#modern.get(kind);
      config[field] = group?.size > 1 ? [...group.values()].flatMap(presented) : control?.options ?? [];
      if (stringId(control?.current)) config[kind] = publicId(control, control.current);
    }
    const state = selectorState(this.#modern);
    if (state) config.selectorState = state;
    if (this.#provider) config.provider = this.#provider;
    if (this.#commands) config.commands = this.#commands;
    return config;
  }

  control(kind, id) {
    const group = this.#modern.get(kind);
    if (!group) return this.#legacy.get(kind);
    if (id !== undefined) {
      for (const field of group.values()) if (field.options.some(v => publicId(field, v.id) === id)) return field;
      return;
    }
    if (this.#unconfirmed.has(kind)) return this.#unconfirmed.get(kind);
    const fields = activeSelectors(group);
    return fields.find(field => field.configId === this.#focus.get(kind)) ?? fields[0];
  }

  // A configOptions array is a complete replacement. Some agents also supply
  // independent legacy controls, e.g. a plan mode alongside a permission picker.
  apply(state) {
    if (Array.isArray(state?.configOptions)) {
      // Cline lists authentication methods here, but builds the model picker
      // only for currentValue. A pinned provider can be absent from options.
      if (this.agent === 'cline') {
        const provider = state.configOptions.find(field =>
          field?.id === 'provider' && field.category === '_provider' && field.type === 'select');
        this.#provider = stringId(provider?.currentValue) ? provider.currentValue : undefined;
      }
      this.#modern = selectors(this.agent, state.configOptions);
      this.#unconfirmed.clear();
      for (const [kind, id] of this.#focus) if (this.control(kind)?.configId !== id) this.#focus.delete(kind);
    }
    if (state?.models) {
      this.#legacy.set('model', { current:state.models.currentModelId,
        options:choices(state.models.availableModels, 'modelId'), legacy:'model' });
    }
    if (state?.modes) {
      const options = choices(state.modes.availableModes, 'id');
      const kind = modeKind(this.agent, options);
      for (const [name, control] of this.#legacy) if (control.legacy === 'mode') this.#legacy.delete(name);
      this.#legacy.set(kind, { current:state.modes.currentModeId, options, legacy:'mode' });
    }
    // Once a modern picker supersedes a legacy mirror, a later complete
    // snapshot can remove it. Do not resurrect the original stale choices.
    for (const kind of this.#modern.keys()) this.#legacy.delete(kind);
    const mode = this.#legacy.get('mode');
    if (mode && this.agent === 'hermes' &&
        activeSelectors(this.#modern.get('permission')).some(c => c.configId === 'edit_approval_policy') &&
        hermesModes.has(mode.current) && mode.options.every(o => hermesModes.has(o.id))) this.#legacy.delete('mode');
    if (Array.isArray(state?.availableCommands)) this.#commands = choices(state.availableCommands, 'name').filter(selectable);
    if (stringId(state?.currentModeId)) this.#update('mode', state.currentModeId);
    if (stringId(state?.currentModelId)) this.#update('model', state.currentModelId);
  }

  #update(target, current) {
    const modes = target === 'mode'
      ? activeSelectors(this.#modern.get('permission')).filter(c => c.isMode) : [];
    const kind = modes.length || target === 'mode' && this.#legacy.get('permission')?.legacy === 'mode'
      ? 'permission' : target;
    // Sparse notifications carry native values, never public handles. If a
    // value is shared, only the matching named selector can disambiguate it.
    const fields = modes.length ? modes : activeSelectors(this.#modern.get(kind));
    const matches = fields.filter(c => c.options.some(v => v.id === current));
    const candidates = matches.length ? matches : fields;
    const before = !fields.length ? this.#legacy.get(kind) : candidates.length === 1 ? candidates[0]
      : candidates.find(c => c.configId === target);
    if (!before) return;
    if (target === 'mode' && this.agent === 'hermes' && before.configId === 'edit_approval_policy') {
      current = hermesModes.get(current) ?? current;
      if (!before.options.some(v => v.id === current)) return;
    }
    if (before.legacy) this.#legacy.set(kind, { ...before, current });
    else {
      this.#modern.get(kind).set(before.configId, { ...before, current });
      this.#unconfirmed.delete(kind);
      this.#focus.set(kind, before.configId);
    }
  }

  // Invalidate only the observation that preceded the setter. A newer
  // native frame, including a contradictory one, remains authoritative.
  #forget(kind, before, projected = before) {
    if (!before || this.control(kind) !== projected) return;
    const unknown = { ...before, current:undefined };
    if (before.legacy) this.#legacy.set(kind, unknown);
    else {
      this.#modern.get(kind).set(before.configId, unknown);
      // An unconfirmed write to a different selector must hide the public
      // current value without erasing the last confirmed focus or its value.
      this.#unconfirmed.set(kind, unknown);
    }
  }

  async select(kind, id, call) {
    const control = this.control(kind, id);
    const value = control?.options.find(item => publicId(control, item.id) === id && selectable(item))?.id;
    if (value === undefined) {
      throw failure(kind === 'model' ? 'model_unavailable' : 'unsupported_capability');
    }
    const { legacy, configId, boolean } = control;
    const previous = this.control(kind);
    const provider = this.#provider;
    const reasoning = kind === 'model' && this.control('reasoning');
    const unconfirmed = () => {
      if (this.control(kind) !== previous) return;
      this.#forget(kind, control, previous);
      if (reasoning) this.#forget('reasoning', reasoning);
    };
    let received = false;
    const onResult = result => {
      received = true;
      this.apply(result);
      // Only legacy setters have an empty success response. An explicit
      // native update wins over this implicit acknowledgement.
      if (legacy && this.control(kind) === control && result && typeof result === 'object' &&
          !Array.isArray(result) && Object.keys(result).every(k => k === '_meta')) {
        this.#update(legacy, value);
      }
      // The host projects one current value per kind. Focus a confirmed
      // selector at this frame, so a later mode or model update wins.
      const confirmed = this.control(kind, id);
      if (configId && confirmed !== control && confirmed?.configId === configId && confirmed.current === value) {
        this.#focus.set(kind, configId);
      }
      // Apply this in wire order, before a command-only update in the same
      // read can republish the previous model, effort or permission.
      if (confirmed === control) unconfirmed();
    };
    const method = legacy ? 'session/set_' + legacy : 'session/set_config_option';
    const params = legacy ? { [legacy + 'Id']:value } : { configId,
      ...(boolean ? { type:'boolean', value:value === 'true' } : { value }) };
    let result;
    try { result = await call(method, params, onResult); }
    catch (error) {
      if (error?.code === 'outcome_unknown' || error?.code === 'host_unavailable') unconfirmed();
      throw error;
    }
    // StdioRpc already applied the response before later notifications. A
    // simple request/response caller can instead return the snapshot directly.
    if (!received) onResult(result);
    // The same opaque model ID can be valid under a different provider.
    if ((kind === 'model' || kind === 'reasoning') && this.#provider !== provider) {
      throw failure('outcome_unknown');
    }
    const after = this.control(kind, id);
    if (after === control || !stringId(after?.current) || after.configId !== configId) {
      throw failure('outcome_unknown');
    }
    if (after.current !== value) {
      throw failure(kind === 'model' ? 'model_unavailable' : 'execution_failed');
    }
    if (this.control(kind) !== after) throw failure('outcome_unknown');
    return this.snapshot;
  }
}

export function failure(code) {
  return Object.assign(new Error(code), { code });
}
