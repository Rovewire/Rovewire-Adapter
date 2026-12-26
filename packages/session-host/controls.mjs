import { alias, Rejection } from '@rovewire-labs/common/session-exchange';
import { lanes, manifest, reads, resources } from '@rovewire-labs/common/manifest';

export const identifier = value => typeof value === 'string' && !!value &&
  !/[\u0000-\u001f\u007f-\u009f]/u.test(value) && Buffer.byteLength(value) <= 256;

// Only explicit native flags affect availability. A name such as "custom"
// or "read-only" conveys no information about whether it can be chosen.
export const selectable = item => item.selectable !== false && item.available !== false && item.disabled !== true;

const optionKeys = {
  model: 'models', reasoning: 'reasoningOptions', permission: 'permissions', mode: 'modes',
};
const label = (text, fallback = '') => typeof text === 'string' ? text.slice(0, 1024) : fallback;

// Project only presentation fields from native options. Their extensions may
// contain provider URLs and credentials which must never enter a peer's view.
export function normalize(config = {}) {
  const result = {};
  for (const [kind, field] of Object.entries({ ...optionKeys, command: 'commands' })) {
    const seen = new Set();
    const options = [];
    for (const item of Array.isArray(config[field]) ? config[field] : []) {
      if (!identifier(item?.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      if (kind === 'command' && !selectable(item)) continue;
      options.push({ id:item.id, label:label(item.label, item.id), description:label(item.description),
        ...(!selectable(item) && {selectable:false}) });
    }
    result[field] = options;
    if (identifier(config[kind])) result[kind] = config[kind];
  }
  if (['rename','title'].includes(config.commandRename)) result.commandRename = config.commandRename;
  if (identifier(config.provider)) result.provider = config.provider;
  // Private comparison data from SessionConfig, never an R3 field or option ID.
  if (typeof config.selectorState === 'string' && config.selectorState) result.selectorState = config.selectorState;
  if (result.model && typeof config.imageInput === 'boolean') result.imageInput = config.imageInput;
  return result;
}

function selectorEntry(row) {
  return Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' &&
    (row[1] === 'select' || row[1] === 'boolean') && (row[2] === null || typeof row[2] === 'string');
}

// Only a recognized group can supersede its single projected current value.
// Keep an opaque state comparable even if its format is unknown.
function selectorGroups(config) {
  if (!config.selectorState) return {};
  try {
    const groups = JSON.parse(config.selectorState);
    if (!groups || typeof groups !== 'object' || Array.isArray(groups)) return null;
    for (const [kind, entries] of Object.entries(groups)) {
      if (!Object.hasOwn(optionKeys,kind) || !Array.isArray(entries) ||
          entries.length < 2 || !entries.every(selectorEntry)) return null;
    }
    return groups;
  } catch { return null; }
}

export function changedSettings(before, after) {
  if (!before) return false;
  if (before.provider !== undefined && before.provider !== after.provider) return true;
  if (before.selectorState && before.selectorState !== after.selectorState) return true;
  const groups = selectorGroups(after);
  // An identical group can reopen focused on another picker. A previously
  // observed single picker gaining a second one needs a fresh observation.
  return Object.keys(optionKeys).some(kind => before[kind] !== undefined &&
    (groups?.[kind] ? !before.selectorState : before[kind] !== after[kind]));
}

// A workflow or a skill with the same name does not establish native
// compaction. Kimi resolves skill:compact before its built-in command.
// Kimi consumes the leading text block before materializing any attachments.
// A user skill wins over the same built-in, even without the skill: prefix.
export function kimiBuiltin(agent, version, config, text) {
  if (agent !== 'kimi-code' || version !== '2.11.0' || !text.startsWith('/')) return;
  const name = text.slice(1).trim().split(' ', 1)[0];
  if (!['help','status','usage','mcp','tasks','compact'].includes(name)) return;
  const commands = config?.commands ?? [];
  if (commands.some(item => item.id === name) && !commands.some(item => item.id === 'skill:' + name))
    return name;
}

export function compactCommand(agent, version, config) {
  const commands = config?.commands ?? [];
  if (agent === 'zcode') return commands.find(item => /^\/?(?:compact|compress)$/i.test(item.id))?.id;
  let name;
  if (agent === 'kimi-code') return kimiBuiltin(agent, version, config, '/compact');
  if (agent === 'minimax-code' && version === '0.9.2') name = 'compact';
  if (agent === 'hermes' && version === '0.22.7+395.g36b29e8') name = 'compress';
  if (agent === 'copilot' && version === '1.0.129') name = 'compact';
  if (name && commands.some(item => item.id === name)) return name;
}

export function page(items, body, revision) {
  const cursor = body.page ?? '';
  const offset = Number(cursor.split('.')[0]);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length ||
      (cursor && cursor !== offset + '.' + alias(revision, offset))) throw new Rejection('stale_cursor');
  const end = Math.min(items.length, offset + Math.min(body.limit ?? 64, 256));
  return {
    items:items.slice(offset, end), has_more:end < items.length,
    ...(end < items.length && { next:end + '.' + alias(revision, end) }),
  };
}

function nativeModel(agent, config, id = config.model) {
  if (agent === 'cline' && config.provider) {
    return { provider_id:config.provider, model_id:id ?? null };
  }
  if (!id) return { provider_id:null, model_id:null };
  // A slash is not universally a provider separator. Preserve the opaque ID
  // for agents whose model aliases themselves contain a slash.
  if (['opencode', 'kilo', 'kimi-code', 'zcode'].includes(agent)) {
    const slash = id.indexOf('/');
    if (slash > 0 && slash < id.length - 1) {
      return { provider_id:id.slice(0, slash), model_id:id.slice(slash + 1) };
    }
  }
  return { provider_id:agent, model_id:id };
}

export function choices(agent, session, live) {
  const c = session.config ?? normalize();
  const source = id => !id ? 'unknown' : live ? 'effective' : 'cached';
  const groups = selectorGroups(c);
  const revision = (kind, ...values) => {
    // Reasoning and model share one R3 revision. An independent permission
    // change should not invalidate their selection or catalog cursor.
    if (!groups) values.push(c.selectorState);
    else if (groups[kind] || kind === 'model' && groups.reasoning) {
      values.push(groups[kind], kind === 'model' ? groups.reasoning : undefined);
    }
    return alias(session.id, session.settingsRevisions?.[kind] ?? session.settingsRevision, ...values);
  };
  const result = {};
  if (c.models.length || c.model) {
    const modelKey = agent === 'cline' && c.provider ? [c.provider, c.model] : c.model;
    result.model = {
      ...nativeModel(agent, c), source:source(c.model),
      revision:revision('model', modelKey, c.reasoning, c.models, c.reasoningOptions, c.imageInput),
      ...(typeof c.imageInput === 'boolean' && {image_input:c.imageInput}),
      thinking_level:null, reasoning_effort:c.reasoning ?? null,
    };
  }
  if (c.permissions.length || c.permission) {
    result.permissions = { revision:revision('permission', c.permission, c.permissions), preset_id:c.permission ?? null,
      sandbox:null, approval_policy:null, approvals_reviewer:null, live:live && !!c.permission, source:source(c.permission) };
  }
  if (c.modes.length || c.mode) {
    result.mode = { revision:revision('mode', c.mode, c.modes), mode_id:c.mode ?? null, source:source(c.mode) };
  }
  return result;
}

const currentField = { model:'model', reasoning:'model', permission:'permissions', mode:'mode' };

export function directory(agent, session, live, op, body) {
  const c = session.config ?? normalize();
  const kind = op.split('.')[0];
  const current = choices(agent, session, live)[currentField[kind]];
  if (op === 'input.candidates') {
    if (body.kind !== 'command') throw new Rejection('unsupported_semantics');
    const query = body.query.toLowerCase().replace(/^\//, '');
    const items = c.commands.filter(v => v.id.toLowerCase().includes(query))
      .map(v => ({...v, kind:'command'}));
    return page(items, body, alias(session.id, query, items));
  }
  if (!current) throw new Rejection('unsupported_capability');
  if (kind === 'model') {
    const providers = new Map();
    const models = [];
    for (const item of c.models) {
      const pair = nativeModel(agent, c, item.id);
      const { provider_id } = pair;
      if (body.provider_id && body.provider_id !== provider_id) continue;
      providers.set(provider_id, { provider_id, label:provider_id, configured:true,
        is_default:provider_id === current.provider_id });
      const active = item.id === c.model;
      models.push({ ...pair, label:item.label, available:selectable(item),
        efforts:active ? c.reasoningOptions.filter(selectable).map(v => v.id) : [] });
    }
    const {items, ...rest} = page(models, body, alias(current.revision, body.provider_id));
    return { ...rest, providers:[...providers.values()], models:items, failures:[] };
  }
  const items = c[optionKeys[kind]].map(item => ({ ...item, selectable:selectable(item) }));
  return { current, ...page(items, body, current.revision) };
}

// Resolve only IDs actually returned by the agent. In particular, an ACP
// collaboration mode is not a substitute for an independent permission flag.
export function selection(agent, session, x) {
  const { body, if_match:match } = x;
  const kind = x.op.split('.')[0];
  const field = currentField[kind];
  const current = choices(agent, session, true)[field];
  if (body.scope !== 'session') throw new Rejection('unsupported_semantics');
  if (!current) throw new Rejection('unsupported_capability');
  if (current.revision !== match.entity_revision) throw new Rejection('stale_revision');
  const c = session.config;
  let id;
  switch (kind) {
    case 'model':
      id = c.models.find(item => {
        const model = nativeModel(agent, c, item.id);
        return model.provider_id === body.provider_id && model.model_id === body.model_id;
      })?.id;
      break;
    case 'reasoning':
      if (body.provider_id !== current.provider_id || body.model_id !== current.model_id)
        throw new Rejection('model_unavailable');
      id = body.reasoning_effort ?? body.thinking_level;
      break;
    case 'mode': id = body.mode_id; break;
    case 'permission': id = body.selection.preset_id; break;
  }
  if (!c[optionKeys[kind]].some(item => item.id === id && selectable(item))) {
    throw new Rejection(kind === 'model' ? 'model_unavailable' : 'unsupported_semantics');
  }
  return { kind, field, id };
}

export function profile(install, flags) {
  const keys = ['session.state','session.controls','session.interactions','session.pending_kinds'];
  const enabled = [...reads, 'state.wait', 'session.create', 'message.submit', 'attempt.cancel',
    'interaction.read', 'interaction.respond'];
  const features = {
    'message.submit':lanes(...(flags.steer ? ['steer'] : [])),
    'state.read':{ kinds:keys }, 'state.wait':{ kinds:keys },
    'interaction.read':{ kinds:['approval','request_user_input','select'] },
    'interaction.respond':{ kinds:['approval','request_user_input','select'] },
  };
  for (const key of Object.keys(optionKeys)) {
    if (!flags[key]) continue;
    if (key !== 'reasoning') {
      keys.push(key === 'permission' ? 'session.permissions' : 'session.' + key);
      enabled.push(key + '.list');
    }
    if (key === 'mode' && flags.fixedMode) continue;
    enabled.push(key + '.select');
    features[key + '.select'] = { scopes:['session'] };
  }
  if (flags.resume || flags.load) enabled.push('session.resume', 'session.release');
  if (flags.fork) enabled.push('session.fork_latest');
  if (flags.rename || flags.commandRename) enabled.push('session.rename');
  if (flags.commands) {
    enabled.push('input.candidates','command.invoke');
    features['input.candidates'] = { kinds:['command'] };
  }
  if (flags.compact) enabled.push('context.compact');
  if (flags.changes) enabled.push('changes.summary','changes.diff');
  const content = ['text'];
  if (flags.images) {
    content.push('image');
    enabled.push(...resources);
  }
  return manifest({ host:install.host, version:install.version, adapter:install.adapterVersion,
    enabled, features, content, release:enabled.includes('session.release') });
}
