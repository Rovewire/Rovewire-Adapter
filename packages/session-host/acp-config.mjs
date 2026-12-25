// Keep wire selectors separate from their presentation. The same ACP "mode"
// field can be a workflow selector in one agent and an access preset in another.
const lists = { model:'models', reasoning:'reasoningOptions', permission:'permissions', mode:'modes' };
const key = value => typeof value === 'string' ? value.toLowerCase().replace(/[_ -]/g, '') : '';
const stringId = value => typeof value === 'string' && value.length > 0;
const accessModes = new Set(['yolo','bypasspermissions','acceptedits','dontask','autoapprove','allowall','fullaccess']);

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
      ...(typeof item.description === 'string' && { description:item.description }) });
  }
  return result;
}

function selectors(agent, fields) {
  const result = new Map();
  const seen = new Map();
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
      options = choices(field.options.flatMap(o => Array.isArray(o?.options) ? o.options : [o]), 'value');
    } else continue;
    const kind = selectorKind(agent, field, options);
    if (!kind) continue;
    if (!result.has(kind)) {
      result.set(kind, new Map());
      seen.set(kind, new Set());
    }
    // The host selects by native value alone. Keep separately addressable
    // values and use ACP's declared order to break ties, without making up IDs.
    const group = result.get(kind);
    if (group.has(field.id)) continue;
    const ids = seen.get(kind);
    options = options.filter(option => !ids.has(option.id));
    // An empty picker can report a current value, but should not hide a
    // later picker that actually offers choices.
    if (!options.length && group.size) continue;
    if (options.length && group.size && !ids.size) group.clear();
    for (const option of options) ids.add(option.id);
    group.set(field.id, { configId:field.id, boolean, options,
      isMode:key(field.category) === 'mode' || key(field.id) === 'mode',
      current:boolean ? String(field.currentValue) : field.currentValue });
  }
  return result;
}

export class SessionConfig {
  #modern = new Map();
  #legacy = new Map();
  #focus = new Map();
  #commands;
  constructor(agent) { this.agent = agent; }

  get snapshot() {
    const config = {};
    for (const [kind, field] of Object.entries(lists)) {
      const control = this.control(kind);
      const group = this.#modern.get(kind);
      config[field] = group?.size > 1 ? [...group.values()].flatMap(c => c.options) : control?.options ?? [];
      if (stringId(control?.current)) config[kind] = control.current;
    }
    if (this.#commands) config.commands = this.#commands;
    return config;
  }

  control(kind, id) {
    const group = this.#modern.get(kind);
    if (!group) return this.#legacy.get(kind);
    if (id !== undefined) {
      for (const field of group.values()) if (field.options.some(v => v.id === id)) return field;
      return;
    }
    return group.get(this.#focus.get(kind)) ?? group.values().next().value;
  }

  // A configOptions array is a complete replacement. Some agents also supply
  // independent legacy controls, e.g. a plan mode alongside a permission picker.
  apply(state) {
    if (Array.isArray(state?.configOptions)) {
      this.#modern = selectors(this.agent, state.configOptions);
      for (const [kind, id] of this.#focus) if (!this.#modern.get(kind)?.has(id)) this.#focus.delete(kind);
    }
    if (state?.models) {
      this.#legacy.set('model', { current:state.models.currentModelId,
        options:choices(state.models.availableModels, 'modelId'), legacy:'model' });
    }
    if (state?.modes) {
      const options = choices(state.modes.availableModes, 'id');
      const kind = modeKind(this.agent, options);
      this.#legacy.set(kind, { current:state.modes.currentModeId, options, legacy:'mode' });
    }
    // Once a modern picker supersedes a legacy mirror, a later complete
    // snapshot can remove it. Do not resurrect the original stale choices.
    for (const kind of this.#modern.keys()) this.#legacy.delete(kind);
    if (Array.isArray(state?.availableCommands)) this.#commands = choices(state.availableCommands, 'name');
    if (stringId(state?.currentModeId)) this.#update('mode', state.currentModeId);
    if (stringId(state?.currentModelId)) this.#update('model', state.currentModelId);
  }

  #update(target, current) {
    const modes = target === 'mode'
      ? [...(this.#modern.get('permission')?.values() ?? [])].filter(c => c.isMode) : [];
    const permissionMode = modes.find(c => c.options.some(v => v.id === current)) ?? modes[0];
    const kind = permissionMode || target === 'mode' && this.#legacy.get('permission')?.legacy === 'mode'
      ? 'permission' : target;
    const before = permissionMode || this.control(kind, current) || this.control(kind);
    if (!before) return;
    if (target === 'mode' && this.agent === 'hermes' && before.configId === 'edit_approval_policy') {
      const aliases = new Map([['default','ask'], ['accept_edits','workspace_session'], ['dont_ask','session']]);
      current = aliases.get(current) ?? current;
      if (!before.options.some(v => v.id === current)) return;
    }
    if (before.legacy) this.#legacy.set(kind, { ...before, current });
    else {
      this.#modern.get(kind).set(before.configId, { ...before, current });
      this.#focus.set(kind, before.configId);
    }
  }

  async select(kind, id, call) {
    const control = this.control(kind, id);
    if (!control || !control.options.some(item => item.id === id)) {
      throw failure(kind === 'model' ? 'model_unavailable' : 'unsupported_capability');
    }
    const { legacy, configId, boolean } = control;
    let received = false;
    const onResult = result => {
      received = true;
      this.apply(result);
      // Only legacy setters have an empty success response. An explicit
      // native update wins over this implicit acknowledgement.
      if (legacy && this.control(kind) === control && result && typeof result === 'object' &&
          !Array.isArray(result) && Object.keys(result).every(k => k === '_meta')) {
        this.#update(legacy, id);
      }
      // The host projects one current value per kind. Focus a confirmed
      // selector at this frame, so a later mode or model update wins.
      const confirmed = this.control(kind, id);
      if (configId && confirmed !== control && confirmed?.configId === configId && confirmed.current === id) {
        this.#focus.set(kind, configId);
      }
    };
    const method = legacy ? 'session/set_' + legacy : 'session/set_config_option';
    const params = legacy ? { [legacy + 'Id']:id } : { configId,
      ...(boolean ? { type:'boolean', value:id === 'true' } : { value:id }) };
    const result = await call(method, params, onResult);
    // StdioRpc already applied the response before later notifications. A
    // simple request/response caller can instead return the snapshot directly.
    if (!received) onResult(result);
    const after = this.control(kind, id);
    if (after === control || !stringId(after?.current) || after.configId !== configId) {
      throw failure('outcome_unknown');
    }
    if (after.current !== id) {
      throw failure(kind === 'model' ? 'model_unavailable' : 'execution_failed');
    }
    if (this.control(kind) !== after) throw failure('outcome_unknown');
    return this.snapshot;
  }
}

export function failure(code) {
  return Object.assign(new Error(code), { code });
}
