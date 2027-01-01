import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hostRpcBudgetMs } from '@rovewire-labs/common/gateway-wire';
import { alias, Rejection } from '@rovewire-labs/common/session-exchange';
import { selectable } from './controls.mjs';
import { ZCodeRpc, Subscription, failure, nativeFailure } from './zcode-rpc.mjs';
import {
  applyDeltas, configuration, configCommand, conversation, emitRows,
  fileDiff, historyOf, interactionCommand,
} from './zcode-projection.mjs';

const clientMode = 'desktop-continuous';
// Leave time for workspace verification, the durable receipt and framing.
const receiptReserveMs = 5_000;
// A normal open only needs the model observed in the conversation feed.
// The validated picker can enrich that selection after the session is usable.
const pickerGraceMs = 1_000;
const directoryGraceMs = 3_000;
const chunkSize = 512 * 1024;
const emptyCatalog = () => ({ configOptions: [], slashCommands: [] });
const validId = id => typeof id === 'string' && id.length > 0;
const targetOf = ({ rowId, entityId }) => ({ rowId, entityId });
const cas = state => ({ baseRevision: state.revision, baseLogEpoch: state.logEpoch });
const terminal = new Set(['completedSuccess', 'completedInterrupted', 'failed', 'error']);
const maxTextBytes = 64 * 1024;
const commandName = id => id.replace(/^\//, '').toLowerCase();

// V4 resolves init, workflow and published custom commands in its prompt
// resolver. Compact and goal, in contrast, require typed submissions. The
// CLI help includes forms that the app-server does not accept.
function publishedCommands(commands, availability) {
  return commands.flatMap(item => {
    if (!validId(item?.name) || !selectable(item) || !/^\/?[^\s/][^\s]*$/u.test(item.name)) return [];
    const name = commandName(item.name);
    if (item.source === 'custom') {
      // The custom resolver cannot claim reserved built-in names.
      return ['compact', 'compress', 'goal', 'target', 'init', 'workflow'].includes(name) ? [] : [item];
    }
    if (item.source !== undefined && item.source !== 'builtin') return [];
    if (name === 'compact' || name === 'compress') {
      if (availability?.compact?.allowed === false) return [];
      return [{ ...item, description: 'Compact the current conversation.' }];
    }
    if (name === 'goal' || name === 'target') {
      return [{ ...item, description: availability?.resumeGoal?.allowed
        ? 'Set or replace a goal with an objective, or use resume to continue the paused goal.'
        : 'Set or replace a goal with an objective.' }];
    }
    return name === 'init' || name === 'workflow' ? [item] : [];
  });
}

function slashCommand(id, args, text, config, state) {
  if (!validId(id) || typeof args !== 'string') throw failure('invalid_request');
  if (Buffer.byteLength(args) > maxTextBytes) throw failure('payload_too_large');
  if (!config.commands.some(item => item.id === id)) throw failure('unsupported_capability');
  const displayText = ('/' + id.replace(/^\//, '') + ' ' + args).trimEnd();
  if (displayText !== text) throw failure('invalid_request');
  if (state.inputRouting?.mode && state.inputRouting.mode !== 'startNow') throw failure('session_busy');
  const name = commandName(id);
  const input = args.trim();
  if (name === 'compact' || name === 'compress') {
    if (input) throw failure('unsupported_semantics');
    return { type: 'compact', payload: {} };
  }
  if (name !== 'goal' && name !== 'target') return { type: 'sendText', payload: { text } };

  const action = input.split(/\s+/, 1)[0].toLowerCase();
  if (action === 'resume') {
    if (input.length !== action.length) throw failure('unsupported_semantics');
    if (!state.availability?.resumeGoal?.allowed) throw failure('unsupported_capability');
    return { type: 'resumeGoal', payload: {}, base: cas(state) };
  }
  if (['pause', 'clear', 'show'].includes(action)) throw failure('unsupported_semantics');
  const objective = action === 'replace' ? input.slice(action.length).trim() : input;
  if (!objective) throw failure('invalid_request');
  // The native goal schema counts Unicode code points, not UTF-16 units.
  if (Array.from(objective).length > 4000) throw failure('payload_too_large');
  return { type: 'sendGoalCommand', payload: { text: objective, displayText } };
}

function withdrawRequests(turn, pending) {
  if (!turn.requests.size) return;
  const current = new Map((pending ?? []).map(item => [item.interactionId, item]));
  for (const [id, { item, controller }] of turn.requests) {
    if (isDeepStrictEqual(item, current.get(id))) continue;
    turn.requests.delete(id);
    controller.abort();
  }
}

async function upload(rpc, workspace, connectionId, sessionId, image, index, signal) {
  const { mimeType: mime, data } = image ?? {};
  if (typeof mime !== 'string' || typeof data !== 'string' || !data || data.length > 4 * Math.ceil(20 * 1024 * 1024 / 3) ||
      !/^image\/[a-z0-9][a-z0-9.+-]*$/i.test(mime)) throw failure('invalid_request');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > 20 * 1024 * 1024 || bytes.toString('base64') !== data) throw failure('invalid_request');
  const fileName = 'image-' + index + '.' + mime.slice(6);
  const uploadId = randomUUID();
  const key = { connectionId, sessionId, uploadId };
  const totalChunks = Math.ceil(bytes.length / chunkSize);
  const checksum = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  try {
    const start = await rpc.call('v4/attachment/begin', {
      ...key, workspace, mime, fileName, totalBytes: bytes.length, totalChunks, checksum,
    }, { signal });
    if (start?.uploadId !== uploadId || !Number.isInteger(start.nextChunkIndex) ||
        start.nextChunkIndex < 0 || start.nextChunkIndex > totalChunks) throw failure('invalid_response');
    let ref;
    if (start.state === 'committed') ref = start.ref;
    else if (start.state === 'staging') {
      for (let i = start.nextChunkIndex; i < totalChunks; i++) {
        const dataBase64 = bytes.subarray(i * chunkSize, (i + 1) * chunkSize).toString('base64');
        const result = await rpc.call('v4/attachment/chunk', { ...key, chunkIndex: i, dataBase64 }, { signal });
        if (result?.uploadId !== uploadId || result.nextChunkIndex !== i + 1) throw failure('invalid_response');
      }
      const committed = await rpc.call('v4/attachment/commit', key, { signal });
      ref = committed?.ref;
    }
    if (!validId(ref)) throw failure('invalid_response');
    return { ref, mime, fileName, bytes: bytes.length };
  } catch (error) {
    await rpc.call('v4/attachment/abort', key, { timeoutMs: 3000 }).catch(() => {});
    throw error;
  }
}

export async function connect(options) {
  const coldDeadlineMs = options.deadlineMs ?? performance.now() + hostRpcBudgetMs('session.create');
  const { cwd, onEvent, request, signal } = options;
  const workspace = { workspaceKey: cwd, workspacePath: cwd };
  const clientId = randomUUID(), connectionId = randomUUID();
  const topics = new Map();
  const rpc = new ZCodeRpc(options, wire => topics.get(wire?.topic)?.receive(wire), sessionUpdate);
  let closed = false, opening = false, sessionId, state, current, active, catalog = emptyCatalog();
  let conversationFeed, listing, modelChoices = [], passive = false, readLocked = false;
  let titleInfo, renaming = false, selecting = false;
  const sessions = new Map();
  const modelInputs = new Map();
  const modelKey = (provider, model) => JSON.stringify([provider, model]);

  function shutdown(error) {
    if (closed) return;
    closed = true;
    for (const topic of topics.values()) topic.close(error);
    topics.clear();
    if (active) settle(active, error);
    return rpc.close();
  }

  function close() {
    shutdown(failure('cancelled'));
    return rpc.exited;
  }

  rpc.exited.then(() => shutdown(failure(signal?.aborted ? 'cancelled' :
    active?.submitted ? 'outcome_unknown' : 'unavailable')));

  let native;
  try {
    native = await rpc.call('runtime/capabilities', {}, { timeoutMs: 60000 });
    if (!native || typeof native !== 'object' || Array.isArray(native)) throw failure('invalid_response');
  } catch (error) {
    await close();
    throw error;
  }
  const pluginDiscoveryUi = native.pluginDiscoveryUi === true;
  const capabilities = {
    list: true, load: true, resume: true, fork: true, rename: true, steer: true, images: true,
    readOnlyReplay: native.historyFirst === true && native.residentRowsRange === true,
    permission: true, mode: true, reasoning: true, model: true, commands: true, changes: true,
  };

  async function subscribe(topic, apply, extra) {
    const sub = new Subscription(rpc, { topic, connectionId, clientMode, workspace,
      ...(pluginDiscoveryUi && !passive && { pluginDiscoveryUi }), ...extra }, apply, shutdown);
    topics.set(topic, sub);
    try {
      await sub.refresh();
      return sub;
    } catch (error) {
      sub.close();
      topics.delete(topic);
      throw error;
    }
  }

  async function unsubscribe(sub) {
    sub.close();
    topics.delete(sub.params.topic);
    await rpc.call('v4/conversation/unsubscribe', sub.target);
  }

  async function command(type, payload, { id = sessionId, commandId = randomUUID(), base, onDispatch, signal:request, deadlineMs } = {}) {
    // Expiry can prevent a write. After dispatch the native ACK or inbox
    // decides its outcome, even if the original caller has gone away.
    if (request?.aborted) throw failure('cancelled');
    const envelope = {
      commandId, clientId, sessionId: id, workspace, issuedAt: Date.now(), type, payload,
      ...(pluginDiscoveryUi && { pluginDiscoveryUi }), ...base,
    };
    let ack;
    try {
      const remainingMs = Number.isFinite(deadlineMs)
        ? Math.floor(deadlineMs - performance.now() - receiptReserveMs) : undefined;
      ack = await rpc.command(envelope, {remainingMs, onDispatch});
    } catch (error) {
      if (error.code === 'unavailable' && !signal?.aborted) throw failure('outcome_unknown');
      throw error;
    }
    if (ack?.commandId !== commandId || !Number.isSafeInteger(ack.revisionAtDecision)) {
      throw failure('outcome_unknown');
    }
    if (ack.status === 'stale' || ack.status === 'rejected') {
      const error = ack.status === 'stale' ? failure('stale_revision') : nativeFailure(ack);
      throw Object.assign(error, {admissionRejected:true});
    }
    if (ack.status === 'failed') throw nativeFailure(ack);
    if (ack.status === 'noop' && ack.reasonCode !== 'config.unchanged' &&
        !['stop', 'resolveInteraction'].includes(type)) throw nativeFailure(ack);
    if (!['accepted', 'duplicate', 'noop'].includes(ack.status)) throw failure('outcome_unknown');
    return ack;
  }

  function indexUpdate({ snapshot, deltas }) {
    if (snapshot) {
      if (snapshot.workspaceId !== cwd) throw failure('invalid_response');
      sessions.clear();
    }
    const put = value => {
      if (value.workspaceId !== cwd || !validId(value.sessionId)) return;
      sessions.set(value.sessionId, { id: value.sessionId, cwd, title: value.title,
        updatedAt: value.lastActivityAt ?? value.createdAt });
    };
    if (snapshot) snapshot.sessions.forEach(put);
    else for (const d of deltas) {
      if (d.op === 'session.upserted') put(d.session);
      if (d.op === 'session.removed') sessions.delete(d.sessionId);
    }
  }

  async function list({ cursor, cwd: directory, all = false } = {}) {
    if (closed) throw failure('unavailable');
    if (all) {
      // The v4 index topic is workspace-scoped. The session service can
      // enumerate local roots before a user has picked any workspaces.
      const result = await rpc.call('session/list', { limit: 4096 });
      if (!Array.isArray(result?.sessions)) throw failure('invalid_response');
      const items = result.sessions.filter(item =>
        validId(item?.sessionId) && validId(item.workspace?.workspacePath)).map(item => ({
          id:item.sessionId, cwd:item.workspace.workspacePath, title:item.title, updatedAt:item.updatedAt,
        }));
      const partial = items.length !== result.sessions.length || result.sessions.length >= 4096 ||
        result.truncated || result.partial || result.complete === false || result.hasMore || result.nextCursor != null;
      return { items, ...(partial && {partial:true}) };
    }
    if (directory && resolve(directory) !== resolve(cwd)) return { items: [] };
    if (cursor) throw failure('stale_cursor');
    // The native index has a bounded tail and no pagination token.
    listing ??= subscribe('sessions-index/' + cwd, indexUpdate);
    try { await listing; }
    catch (error) { listing = undefined; throw error; }
    return { items: [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt) };
  }

  // The legacy settings revision is independent of the v4 conversation
  // revision. A current-only notification can race the full picker snapshot.
  function observeInputs({ available, current }, revision) {
    function record(ref, value) {
      if (!validId(ref?.providerId) || !validId(ref.modelId)) return;
      const key = modelKey(ref.providerId, ref.modelId);
      if (modelInputs.get(key)?.revision >= revision) return;
      modelInputs.set(key, { revision, imageInput: typeof value === 'boolean' ? value : undefined });
    }
    for (const item of available) record(item?.ref, item?.properties?.inputFormat?.supportsImage);
    // A selection can outlive its registry entry. Only that model loses
    // its evidence when the current-only picker returns no match.
    if (current && !available.some(item => item?.ref?.providerId === current.providerId &&
        item?.ref?.modelId === current.modelId)) record(current);
  }

  function sessionUpdate(event) {
    if (closed || passive || !sessionId || event?.type !== 'state.updated' ||
        event.scope !== 'session' || event.sessionId !== sessionId ||
        (event.workspace && event.workspace.workspaceKey !== workspace.workspaceKey) ||
        !Number.isSafeInteger(event.revision) || event.revision < 0) return;
    const turn = active;
    if (turn?.goal && turn.submitted && !turn.ending) {
      if (['goal_set', 'goal_replaced', 'goal_resumed'].includes(event.reason)) {
        turn.goalRevision = event.revision;
      } else if (['goal_continuation_completed', 'goal_continuation_failed'].includes(event.reason) &&
          turn.goalRevision !== undefined && event.revision > turn.goalRevision) {
        // A loop may yield to queued work without a final verifier. This
        // notification has no command ID. Reconcile the coalesced V4 rows
        // before considering it alongside our own terminal turn header.
        const failed = event.reason === 'goal_continuation_failed';
        void conversationFeed.refresh().then(() => {
          if (turn !== active || turn.ending) return;
          turn.loopEnded = failed ? 'failed' : 'completedSuccess';
          advance(turn);
        }).catch(() => {
          if (turn === active && !turn.ending) shutdown(failure('outcome_unknown'));
        });
      }
    }
    if (!Array.isArray(event.patch?.model?.available)) return;
    observeInputs(event.patch.model, event.revision);
    if (state?.sessionId === sessionId) updateConfig();
  }

  function updateConfig() {
    const { provider, model } = state.config;
    const slashCommands = publishedCommands(catalog.slashCommands, state.availability);
    const next = configuration(state.config, { ...catalog, slashCommands }, modelChoices,
      modelInputs.get(modelKey(provider, model)));
    if (JSON.stringify(current) === JSON.stringify(next)) return;
    current = next;
    if (!opening && !passive) onEvent({ type: 'config', config: next });
  }

  function catalogUpdate({ snapshot, deltas }) {
    if (snapshot) {
      if (snapshot.workspaceId !== cwd) throw failure('invalid_response');
      catalog = snapshot.config;
    } else {
      for (const d of deltas) if (d.op === 'config.updated') catalog = d.config;
    }
    updateConfig();
  }

  async function loadModelChoices(deadlineMs = Infinity, signal, requireModels = false) {
    if (!native.sessionLifecycleWorkspace || catalog.configOptions.some(v =>
      v.id === 'model' && v.options?.length)) return;
    // 0.18.x omits models from workspace-config. On an already activated
    // session, the compatibility resume endpoint reuses its live record
    // and includes the model picker (session/read limits it to the current
    // entry). The conversation feed still owns the effective selection.
    try {
      const remaining = deadlineMs - performance.now() - receiptReserveMs;
      await rpc.modelPicker({ sessionId, workspace }, {
        waitMs: requireModels ? remaining : Math.min(pickerGraceMs, remaining), signal, onResult: applyModelChoices,
      });
    } catch (error) {
      if (error.code === 'cancelled' || error.code === 'unavailable') throw error;
    }
  }

  function applyModelChoices(snapshot) {
    const available = snapshot?.settings?.model?.available;
    if (closed || passive || snapshot?.session?.sessionId !== sessionId || !Array.isArray(available)) return;
    const revision = snapshot.runtime?.stateRevision;
    observeInputs(snapshot.settings.model, Number.isSafeInteger(revision) ? revision : -1);
    modelChoices = available.filter(v => validId(v?.ref?.providerId) && validId(v.ref.modelId))
      .map(v => ({
        value: v.ref.providerId + '/' + v.ref.modelId, name: v.label ?? v.ref.modelId,
        description: v.description, modelDefaultThoughtLevel: v.reasoning?.defaultLevel,
        ...(!selectable(v) && {selectable:false}),
      }));
    updateConfig();
  }

  function updateTitle() {
    const { meta } = state;
    if (!validId(meta?.title) || !['generated', 'custom'].includes(meta.titleSource)) return;
    // A delayed automatic title must not replace a user-supplied one.
    if (titleInfo?.titleSource === 'custom' && meta.titleSource !== 'custom') return;
    const changed = titleInfo?.title !== meta.title;
    titleInfo = meta;
    if (!changed || opening || passive) return;
    const listed = sessions.get(sessionId);
    if (listed) sessions.set(sessionId, { ...listed, title: meta.title });
    onEvent({ type: 'title', title: meta.title });
  }

  function update({ snapshot, deltas }) {
    const previous = state?.meta;
    const revision = state?.revision;
    if (snapshot) {
      if (snapshot.sessionId !== sessionId) throw failure('invalid_response');
      state = conversation(snapshot);
      if (active) withdrawRequests(active, state.pendingInteractions);
    } else {
      applyDeltas(state, deltas);
      // Preserve intermediate evidence even when several state changes
      // share a frame. Removing and re-adding a request invalidates it.
      for (const delta of deltas) {
        if (delta.op !== 'state.updated') continue;
        if (Object.hasOwn(delta.patch, 'goal')) state.goal = delta.patch.goal;
        if (active?.goal) {
          const work = delta.patch.control?.activeWorks?.find(w => w.sourceCommandId === active.commandId);
          if (work?.foregroundExecutionId) active.executionId = work.foregroundExecutionId;
        }
        if (active?.requests.size && Object.hasOwn(delta.patch, 'pendingInteractions')) {
          withdrawRequests(active, delta.patch.pendingInteractions);
        }
      }
    }
    if (!renaming && state.meta !== previous && (opening || state.revision >= revision)) updateTitle();
    if (snapshot || deltas.some(d => d.patch?.config || d.patch?.availability)) updateConfig();
    if (!active?.submitted) return;
    const turn = active;
    if (snapshot && state.total > state.rows.size && state.rows.keys().next().value > turn.before &&
        (turn.goal || ![...state.rows.values()].some(row => row.sourceCommandId === turn.commandId))) {
      // A forced snapshot contains only the native tail. Restore any omitted
      // rows in this turn before emitting later text or a terminal outcome.
      const view = state;
      turn.recovering = view;
      void replayRows(turn).then(rows => {
        if (turn !== active || state !== view) return;
        const first = view.rows.keys().next().value;
        const earlier = rows.filter(row => row.rowId > turn.before && row.rowId < first);
        view.rows = new Map([...earlier.map(row => [row.rowId, row]), ...view.rows]);
        turn.recovering = undefined;
        advance(turn);
      }).catch(() => {
        if (turn === active && state === view) shutdown(failure('outcome_unknown'));
      });
    } else advance(turn);
  }

  async function attach(id) {
    modelInputs.clear();
    sessionId = id;
    titleInfo = undefined;
    conversationFeed = await subscribe('conversation/' + id, update, passive ? { historyFirst: true } : {});
    if (!passive && state.runtimeInitialization?.status === 'failed') throw nativeFailure(state.runtimeInitialization);
  }

  // A history-first snapshot already owns the newest rows. Pin the
  // exact revision while walking resident pages, never resume a runtime.
  function residentHistory() {
    const view=state, {revision,logEpoch,total}=view;
    const tail=[...view.rows.values()];
    const check=()=>{
      if (state!==view || state.logEpoch!==logEpoch || state.revision!==revision)
        throw new Rejection('stale_cursor');
    };
    return {
      head:alias(logEpoch,total,tail), epoch:logEpoch, check,
      async read(token) {
        check();
        const before=token===undefined?undefined:Number(token);
        let rows=tail, more=total>rows.length;
        if (before!==undefined) {
          if (!Number.isSafeInteger(before)) throw new Rejection('stale_cursor');
          const page=await rpc.call('v4/conversation/rowsRange',{
            workspace,sessionId,clientMode,limit:64,beforeRowId:before,residency:'resident-only',
          });
          check();
          if (page?.atLogEpoch!==logEpoch || page.atRevision!==revision)
            throw new Rejection('stale_cursor');
          rows=page.rows;
          more=page.hasMore;
          if(!Array.isArray(rows)||rows.length>64||typeof more!=='boolean')throw failure('invalid_response');
        }
        if ((more && !rows.length) || rows.some((r,i)=>!Number.isSafeInteger(r?.rowId) ||
            (before!==undefined && r.rowId>=before) || (i && r.rowId<=rows[i-1].rowId)))
          throw failure('invalid_response');
        return {
          messages:rows.flatMap(row=>historyOf([row]).map(message=>({...message,rowId:row.rowId}))),
          ...(more && {next:String(rows[0].rowId)}),
        };
      },
    };
  }

  async function replayRows(turn) {
    const view = state;
    const revision = view.revision;
    const tail = [...view.rows.values()];
    const pages = [tail];
    let before = tail[0]?.rowId;
    let more = view.total > tail.length;
    while (more) {
      const page = await rpc.call('v4/conversation/rowsRange', {
        workspace, sessionId, clientMode, limit: 200, beforeRowId: before,
        ...(passive && { residency: 'resident-only' }),
      });
      if (page?.atLogEpoch !== view.logEpoch || state.logEpoch !== view.logEpoch ||
          (!turn && !passive && (page.atRevision !== revision ||
          state !== view || state.revision !== revision))) {
        throw failure('stale_revision');
      }
      if (!Array.isArray(page.rows) || (page.hasMore && !page.rows.length) ||
          page.rows.some((row, i) => !Number.isSafeInteger(row.rowId) ||
            (before !== undefined && row.rowId >= before) || (i && row.rowId <= page.rows[i - 1].rowId))) {
        throw failure('invalid_response');
      }
      pages.push(page.rows);
      before = page.rows[0]?.rowId;
      if (turn && (active !== turn || state !== view || before <= turn.before ||
          (!turn.goal && page.rows.some(row => row.sourceCommandId === turn.commandId)))) break;
      more = page.hasMore;
    }
    return pages.reverse().flat();
  }

  // An absolute performance.now() deadline also accounts for waits before spawn.
  async function open({ id, replay = false, fork = false, readOnly, windowOnly = false, requireModels = false,
    signal, onDispatch, deadlineMs = coldDeadlineMs } = {}) {
    if (signal?.aborted) throw failure('cancelled');
    if (closed) throw failure('unavailable');
    if (opening || sessionId || (fork && !id) || (id !== undefined && !validId(id))) {
      throw failure('invalid_request');
    }
    if (readOnly && (!capabilities.readOnlyReplay || !id || !replay || fork)) {
      throw failure('unsupported_capability');
    }
    opening = true;
    let created = false;
    try {
      if (id && replay && !fork && readOnly !== false && capabilities.readOnlyReplay) {
        // historyFirst can publish the persisted rows before the server's
        // background runtime has validated its workspace. Verify membership
        // first. Import sends neither commands nor legacy resume/decisions.
        rpc.historyOnly = true;
        const scope = await rpc.call('session/list', { workspace, sessionIds: [id] });
        if (!scope?.sessions?.some(s => s.sessionId === id && s.workspace?.workspaceKey === cwd)) {
          throw failure('history_unavailable');
        }
        passive = true;
        readLocked = readOnly === true;
        await attach(id);
        if (windowOnly && readLocked && Number.isSafeInteger(state.total) && state.total>=512)
          return {id:sessionId, config:current, range:residentHistory()};
        const history = historyOf(await replayRows());
        return { id: sessionId, config: current, history };
      }
      if (!id) {
        // Session scope leaves the project's permission preference untouched.
        const ack = await command('createSession', { workspaceId: cwd, permissionScope: 'session' }, { id: null, onDispatch, signal, deadlineMs });
        created = true;
        id = ack.result?.sessionId;
        if (!validId(id)) throw failure('outcome_unknown');
      }
      await attach(id);
      if (fork) {
        const rows = await replayRows();
        const latest = rows.findLast(row => row.kind === 'assistantText');
        if (!latest?.actions?.canFork || !latest.entityId || state.availability?.fork?.allowed === false) {
          throw failure('unsupported_capability');
        }
        const ack = await command('forkAssistant', { target: targetOf(latest) }, { base: cas(state), onDispatch, signal, deadlineMs });
        created = true;
        const child = ack.result?.sessionId;
        if (!validId(child) || child === id) throw failure('outcome_unknown');
        await unsubscribe(conversationFeed);
        await attach(child);
      }
      await subscribe('workspace-config/' + cwd, catalogUpdate);
      const [, rows] = await Promise.all([
        loadModelChoices(deadlineMs, signal, requireModels),
        replay ? replayRows() : undefined,
      ]);
      const history = replay ? historyOf(rows) : undefined;
      return { id: sessionId, config: current, ...(replay && { history }) };
    } catch (error) {
      // The pool owns this process until exited. Start teardown without
      // consuming the remaining time for returning the original failure.
      void close().catch(() => {});
      if (created) throw failure('outcome_unknown');
      throw error;
    } finally {
      opening = false;
    }
  }

  async function requireSession(requireModels = false, signal) {
    if (closed || !sessionId || opening) throw failure('unavailable');
    if (readLocked) throw failure('unsupported_capability');
    if (!passive) return;
    // A caller can also replay on a continuing connection. Defer activation
    // until an explicit write, so inspecting history alone remains passive.
    opening = true;
    try {
      rpc.historyOnly = false;
      await unsubscribe(conversationFeed);
      passive = false;
      await attach(sessionId);
      await subscribe('workspace-config/' + cwd, catalogUpdate);
      await loadModelChoices(Infinity, signal, requireModels);
    } catch (error) {
      await close();
      throw error;
    } finally {
      opening = false;
    }
    onEvent({ type: 'config', config: current });
  }

  async function rename(title, {signal} = {}) {
    await requireSession();
    if (active || renaming || selecting || ['running', 'prewarming'].includes(state.control.phase)) {
      throw failure('session_busy');
    }
    if (!validId(title) || !title.trim()) throw failure('invalid_request');
    const { meta, revision, logEpoch } = state;
    renaming = true;
    try {
      const ack = await command('renameSession', { title }, {signal});
      if (ack.status === 'noop' || ack.revisionAtDecision < 0) throw failure('outcome_unknown');
      // The title frame can precede the ACK. Even an identical title needs
      // a fresh native observation, never the snapshot from before the write.
      const confirmed = () => !closed && state.logEpoch === logEpoch &&
        state.revision >= Math.max(revision, ack.revisionAtDecision) && state.meta !== meta &&
        state.meta?.titleSource === 'custom' && state.meta.title === title;
      if (!confirmed()) {
        try { await conversationFeed.refresh(); }
        catch { throw failure('outcome_unknown'); }
      }
      if (!confirmed()) throw failure('outcome_unknown');
      updateTitle();
      return state.meta.title;
    } finally { renaming = false; }
  }

  async function select(kind, id, {signal} = {}) {
    await requireSession(kind === 'model' || kind === 'reasoning', signal);
    if (renaming || selecting) throw failure('session_busy');
    selecting = true;
    try { return await selectConfig(kind, id, signal); }
    finally { selecting = false; }
  }

  async function selectConfig(kind, id, signal) {
    const { type, payload } = configCommand(current, kind, id);
    if (kind === 'model') {
      const options = catalog.configOptions.find(v => v.id === 'model')?.options;
      const chosen = (options?.length ? options : modelChoices).find(v => v.value === id);
      payload.thought = chosen?.modelDefaultThoughtLevel ?? '';
    }
    const matches = () => current[kind] === id &&
      !(kind === 'permission' && state.config.planEnabled === true);
    if (matches()) return current;
    const ack = await command(type, payload, { base: cas(state), signal });
    // The command may commit before its coalesced notification is delivered.
    if (!matches() || state.revision < ack.revisionAtDecision) {
      try { await conversationFeed.refresh(); }
      catch { throw failure('outcome_unknown'); }
    }
    if (!matches() || state.revision < ack.revisionAtDecision) throw failure('outcome_unknown');
    return current;
  }

  function settle(turn, error, stopReason = 'end_turn') {
    if (active !== turn) return;
    active = undefined;
    withdrawRequests(turn);
    clearTimeout(turn.deadline);
    clearTimeout(turn.stopDeadline);
    turn.signal?.removeEventListener('abort', turn.abort);
    if (error) turn.reject(error);
    else turn.resolve({ stopReason });
  }

  async function stop(turn) {
    if (active !== turn || !turn.submitted || turn.stopping || turn.ending) return;
    clearTimeout(turn.deadline);
    // Admission may precede the work projection. Bound both the wait for an
    // execution ID and confirmation of the stop, without extending on updates.
    turn.stopDeadline ??= setTimeout(() => {
      if (active === turn && !turn.ending) shutdown(failure('outcome_unknown'));
    }, 15000);
    if (!turn.accepted) return;
    const work = state.control.activeWorks?.find(w => ownsWork(turn, w) &&
      validId(w.foregroundExecutionId) && w.foregroundExecutionId.trim());
    if (!work) return;
    turn.stopping = true;
    try {
      await command('stop', { expectedForegroundExecutionId: work.foregroundExecutionId });
      if (active === turn && !turn.ending) await conversationFeed.refresh();
    } catch {
      if (active === turn && !turn.ending) shutdown(failure('outcome_unknown'));
    }
  }

  function interactions(turn) {
    for (const item of state.pendingInteractions ?? []) {
      if (turn.requests.has(item.interactionId)) continue;
      const controller = new AbortController();
      const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      turn.requests.set(item.interactionId, { item, controller });
      const present = () => active === turn && !turn.ending && !turn.signal?.aborted && !requestSignal.aborted;
      void interactionCommand(item, async input => {
        if (!present()) throw failure('cancelled');
        return request({ ...input, signal: requestSignal });
      }).then(async response => {
        if (!response || !present()) return;
        await command(response.type, response.payload);
      }).catch(error => {
        if (present()) shutdown(failure(error?.code === 'unsupported_capability'
          ? 'unsupported_capability' : 'execution_failed'));
      });
    }
  }

  async function finish(turn, header, outcome) {
    turn.ending = true;
    withdrawRequests(turn);
    clearTimeout(turn.deadline);
    clearTimeout(turn.stopDeadline);
    if (header?.entityId && header.fileChanges?.files > turn.diffPaths.size &&
        header.fileChanges.state !== 'reverted') {
      // Changes are supplementary. Never replay a write or read the live
      // workspace if the native history no longer has a matching version.
      const result = await rpc.call('v4/conversation/fileChanges', {
        workspace, sessionId, ...cas(state), target: targetOf(header),
      }).catch(() => null);
      if (active !== turn) return;
      if (result && result.state !== 'reverted') {
        for (const item of result.items ?? []) {
          if (item.discontinuous || turn.diffPaths.has(item.path)) continue;
          const diff = fileDiff(item.path, item.patches);
          if (diff) onEvent(diff);
        }
      }
    }
    if (outcome === 'failed' || outcome === 'error') settle(turn, nativeFailure(state.control.lastError));
    else settle(turn, null, outcome === 'completedInterrupted' ? 'cancelled' : 'end_turn');
  }

  function ownsWork(turn, work) {
    if (work.sourceCommandId === turn.commandId) return true;
    // The verifier shares the continuation loop's foreground execution,
    // but its projection omits sourceCommandId.
    return turn.goal && work.kind === 'goalVerifier' && !work.sourceCommandId &&
      validId(turn.executionId) && work.foregroundExecutionId === turn.executionId;
  }

  // Bound missing admission evidence and gaps between goal iterations,
  // never an active generation, verification or interaction.
  function waitForEvidence(turn) {
    if (turn.deadline || turn.signal?.aborted) return;
    const deadline = turn.deadline = setTimeout(async () => {
      try { await conversationFeed.refresh(); }
      catch { /* The accepted input can no longer be attributed. */ }
      if (active === turn && turn.deadline === deadline && !turn.ending) shutdown(failure('outcome_unknown'));
    }, 30000);
  }

  function advance(turn) {
    if (turn.ending || active !== turn || turn.recovering === state) return;
    const rows = [...state.rows.values()];
    // Setting a goal writes a completed controlOnly turn before any model
    // work begins. All subsequent continuations reuse the same input ID.
    const compact = turn.type === 'compact';
    const headers = turn.goal || compact ? rows.filter(row => row.kind === 'turnHeader' &&
      row.sourceCommandId === turn.commandId && row.executionKind !== 'controlOnly') : undefined;
    const source = headers ? headers.at(-1) : rows.find(row => row.sourceCommandId === turn.commandId ||
      row.rootSourceCommandId === turn.commandId);
    const marker = compact && rows.find(row => row.kind === 'timelineMarker' && row.marker?.type === 'compact' &&
      row.sourceCommandId === turn.commandId)?.marker;
    if (source) turn.id = source.turnId;
    const work = state.control.activeWorks?.find(w => ownsWork(turn, w));
    if (turn.goal && work?.foregroundExecutionId) turn.executionId = work.foregroundExecutionId;
    const running = !!work;
    if (!marker && !turn.id && !running && !turn.observed) return;
    turn.observed = true;
    if (headers?.length > 1) {
      // A single frame (including a resync) may contain several iterations.
      const groups = new Map(headers.map(h => [h.turnId, []]));
      for (const row of rows) groups.get(row.turnId)?.push(row);
      for (const [id, group] of groups) {
        turn.id = id;
        emitRows(turn, group, onEvent);
      }
    } else if (turn.id) emitRows(turn, rows, onEvent);

    const usage = state.usage?.contextWindow;
    if (usage && Number.isSafeInteger(usage.usedTokens) && usage.usedTokens >= 0 &&
        (turn.used !== usage.usedTokens || turn.total !== usage.maxTokens)) {
      turn.used = usage.usedTokens;
      turn.total = usage.maxTokens;
      onEvent({ type: 'usage', used: turn.used, total: turn.total });
    }
    if (state.plan?.updatedAt !== turn.planUpdatedAt) {
      turn.planUpdatedAt = state.plan?.updatedAt;
      onEvent({ type: 'plan', items: (state.plan?.items ?? []).map(v => ({
        text: v.content, state: v.status === 'inProgress' ? 'in_progress' : v.status,
      })) });
    }
    const header = headers ? source : rows.find(row => row.kind === 'turnHeader' && row.turnId === turn.id);
    const phase = state.control.phase;
    let outcome = terminal.has(header?.state) ? header.state : undefined;
    let waiting = false;
    if (turn.goal) {
      const status = state.goal?.status;
      waiting = !header && !running && status !== 'verifying';
      if (outcome === 'completedSuccess') {
        if (running || status === 'verifying') outcome = undefined;
        else if (status === 'failed') outcome = 'failed';
        else if (status === 'paused' && phase === 'completedInterrupted') outcome = phase;
        else if (status === 'active' || status === 'notSatisfied') {
          outcome = turn.loopEnded;
          waiting = !outcome;
        }
      }
    } else if (compact) {
      // A standalone manual compact may only have a timeline marker. Its
      // control phase can still describe the previous conversation turn.
      waiting = !header && !running && !marker;
      if (!header && !running && marker) {
        if (marker.status === 'success' || marker.status === 'noop') outcome = 'completedSuccess';
        if (marker.status === 'failed') outcome = 'failed';
        if (marker.status === 'cancelled') outcome = 'completedInterrupted';
      }
    } else if (!outcome && !running && terminal.has(phase) && header?.state !== 'running') {
      outcome = phase;
    }
    if (waiting && turn.accepted && !state.pendingInteractions?.length) waitForEvidence(turn);
    else {
      clearTimeout(turn.deadline);
      turn.deadline = undefined;
    }
    if (outcome && turn.accepted) {
      void finish(turn, header, outcome).catch(() => settle(turn, failure('execution_failed')));
    } else if (!outcome) {
      if (turn.signal?.aborted) void stop(turn);
      else interactions(turn);
    }
  }

  async function submit(turn, { type, payload, base }, images) {
    const attachments = [];
    for (const image of images) {
      attachments.push(await upload(rpc, workspace, connectionId, sessionId, image,
        attachments.length + 1, turn.signal));
    }
    if (active !== turn || turn.signal?.aborted) throw failure('cancelled');
    turn.submitted = true;
    turn.before = [...state.rows.keys()].at(-1) ?? -1;
    if (attachments.length) payload.attachments = attachments;
    const ack = await command(type, payload, { commandId: turn.commandId, onDispatch: turn.onDispatch, base });
    if (active !== turn) return;
    if (ack.result?.delivery && ack.result.delivery !== 'startNow') throw failure('outcome_unknown');
    turn.accepted = true;
    advance(turn);
    if (turn.signal?.aborted) await stop(turn);
    else if (!turn.observed) waitForEvidence(turn);
  }

  async function prompt({ text, images = [], commandId, commandArgs, signal: turnSignal, onDispatch }) {
    await requireSession();
    if (turnSignal?.aborted) throw failure('cancelled');
    if (active || renaming || ['running', 'prewarming'].includes(state.control.phase)) throw failure('session_busy');
    if (typeof text !== 'string' || !Array.isArray(images) || (!text.trim() && !images.length)) {
      throw failure('invalid_request');
    }
    if (Buffer.byteLength(text) > maxTextBytes) throw failure('payload_too_large');
    let submission = { type: 'sendText', payload: { text } };
    if (commandId !== undefined || commandArgs !== undefined) {
      if (images.length) throw failure('unsupported_semantics');
      submission = slashCommand(commandId, commandArgs, text, current, state);
    }
    const turn = active = {
      ...Promise.withResolvers(), commandId: randomUUID(), signal: turnSignal, onDispatch, sent: new Map(),
      type: submission.type, goal: submission.type === 'sendGoalCommand' || submission.type === 'resumeGoal',
      diffPaths: new Set(), requests: new Map(), planUpdatedAt: state.plan?.updatedAt,
    };
    turn.abort = () => {
      withdrawRequests(turn);
      void stop(turn);
    };
    turnSignal?.addEventListener('abort', turn.abort, { once: true });
    turn.admission = submit(turn, submission, images).catch(error => {
      if (active !== turn) return;
      if (error?.code === 'outcome_unknown') shutdown(error);
      else settle(turn, error);
    });
    return turn.promise;
  }

  async function steer(text, {signal} = {}) {
    await requireSession();
    const turn = active;
    if (turn?.submitted && !turn.accepted) await turn.admission;
    if (turn !== active || !turn?.accepted || turn.ending || turn.signal?.aborted ||
        !['guide', 'enqueue'].includes(state.inputRouting?.mode)) throw failure('unsupported_capability');
    if (typeof text !== 'string' || !text.trim()) throw failure('invalid_request');
    const id = randomUUID();
    const ack = await command('sendText', { text, requestedDelivery: 'guide' }, { commandId: id, signal });
    // Older 0.18 servers call both guided and queued admissions "queue".
    // Check the ledger or a promoted guided row before reporting success.
    if (ack.result?.delivery === 'guide') return {commandId:id};
    const delivered = () => [...state.rows.values()].some(row =>
      row.kind === 'userInput' && row.guided && (row.sourceCommandId === id || row.rootSourceCommandId === id)) ||
      state.queue?.items.some(item => item.sourceCommandId === id && item.delivery?.admitted === 'guide');
    if (!delivered()) {
      try { await conversationFeed.refresh(); }
      catch { throw failure('outcome_unknown'); }
    }
    if (!delivered()) throw failure('outcome_unknown');
    return {commandId:id};
  }

  // runtime/capabilities is a feature handshake, not a CLI version endpoint.
  // Keep the protocol identity distinct from the launcher's binary version.
  return {
    version: typeof native.version === 'string' && /^\d+\.\d+\.\d+$/.test(native.version) ? native.version : 'v4',
    capabilities, list, open, rename, select, prompt, steer, close, exited: rpc.exited,
    waitForModels:signal => rpc.waitForModels({signal, waitMs:directoryGraceMs}).catch(() => {}),
  };
}
