import { watch } from 'node:fs';
import { workspaceIdentity } from '@rovewire-labs/common/workspace';
import { StdioRpc } from './rpc.mjs';
import { kimiBuiltin } from './controls.mjs';
import { SessionConfig, failure } from './acp-config.mjs';
import { messageText, TurnEvents } from './acp-events.mjs';
import { invalidParams, respond } from './acp-interactions.mjs';

const supported = flag => flag === true || !!flag && typeof flag === 'object' && !Array.isArray(flag);
const stringId = value => typeof value === 'string' && value.length > 0;
const settings = new Set(['config_option_update','current_mode_update','current_model_update','available_commands_update']);
// An omitted title leaves the prior value intact. An explicit null clears it.
const titleUpdate = update => update.sessionUpdate === 'session_info_update' &&
  (update.title === null || stringId(update.title));
const textBlock = text => ({ type:'text', text });

// Never copy a provider diagnostic into assistant history. Older clients
// receive the same Kimi retry as an untagged text block.
function kimiNotice(update) {
  const notice = update.sessionUpdate === 'notice';
  if (!notice && (update.sessionUpdate !== 'agent_message_chunk' || update.messageId != null)) return;
  const text = notice ? update.title : messageText(update);
  if (typeof text !== 'string') return;
  const retry = /^(?:\n\n)?(Model request failed; retrying \(attempt [0-9]+\))(?: · |$)/u.exec(text);
  if (retry) return retry[1];
  if (notice && text === 'Tool approval review unavailable') return text;
}

// Qoder can spend over 30 s initializing. Hermes can then take over 60 s
// opening a session. Use the remaining time at each step and reserve room
// for child shutdown and the final receipt. A zero RPC timeout is unbounded.
function startupBudget(deadlineMs, fallback) {
  if (!Number.isFinite(deadlineMs)) return fallback;
  const ms = Math.floor(deadlineMs - performance.now() - 5_000);
  if (ms <= 0) throw failure('timeout');
  return ms;
}

function translate(error, method, kind) {
  const code = error?.code;
  if (['cancelled','invalid_host_binary','payload_too_large','backpressure'].includes(code)) return failure(code);
  if (code === 'timeout' && ['initialize','session/list','session/load','session/resume'].includes(method))
    return failure('timeout');
  const rpcCode = error?.rpcCode;
  if (rpcCode === -32601) return failure('unsupported_capability');
  if (rpcCode === -32800) return failure('cancelled');
  // Error text is native diagnostics, possibly including a provider response.
  // Use it for classification only, never as a message, cause, or log field.
  const detail = [error?.data?.code, error?.data?.message, error?.rpcMessage]
    .filter(s => typeof s === 'string').map(s => s.slice(0, 1024)).join(' ');
  if (rpcCode === -32000 || /auth(?:entication)?[_ ]required|unauthenticated|not logged in|unauthorized|\b401\b/i.test(detail)) {
    return failure('authentication_required');
  }
  if (/rate[_ ]limit|\b429\b/i.test(detail)) return failure('rate_limited');
  if (/provider_denied|forbidden|\b403\b/i.test(detail)) return failure('provider_denied');
  if (/unknown model|model[_ ](?:not found|unavailable|not configured)|invalid model/i.test(detail) ||
      kind === 'model' && rpcCode === -32602) return failure('model_unavailable');
  if (rpcCode === -32002 || /unknown session|session not found/i.test(detail)) return failure('not_found');
  if (rpcCode === -32602) return failure('unsupported_semantics');
  if (Number.isInteger(rpcCode)) return failure('execution_failed');
  if (['initialize','session/list','session/load','session/resume'].includes(method)) return failure('unavailable');
  return failure('outcome_unknown');
}

function negotiate(result) {
  if (result?.protocolVersion !== 1) throw failure('unsupported_version');
  const caps = result.agentCapabilities ?? {};
  const session = caps.sessionCapabilities ?? {};
  const steering = result._meta?.steering ?? caps._meta?.steering;
  return {
    list:supported(session.list), load:caps.loadSession === true, resume:supported(session.resume),
    readOnlyReplay:caps.loadSession === true,
    fork:supported(session.fork), close:supported(session.close), rename:supported(session.title),
    images:caps.promptCapabilities?.image === true,
    steer:steering?.supported === true || steering === true,
  };
}

// Collect only user-visible messages while session/load owns the stream.
// Some agents omit messageId and split a single message across many chunks.
class Replay {
  items = [];
  #id;
  #wholeMessages;
  #size = 0;
  overflow = false;
  summary = false;

  constructor(agent) {
    // Hermes emits a whole stored message per replay chunk. Adjacent
    // messages of one role must remain separate, including summaries.
    this.#wholeMessages = agent === 'hermes';
  }

  append(update) {
    if (this.overflow) return;
    const role = ['user_message_chunk','user_message_delta'].includes(update.sessionUpdate) ? 'user' :
      ['agent_message_chunk','agent_message_delta'].includes(update.sessionUpdate) ? 'assistant' : undefined;
    if (!role) return;
    const text = messageText(update);
    if (!text) {
      // An image-only prompt can separate two otherwise anonymous replies.
      if (role === 'user' && this.items.at(-1)?.role === 'assistant') this.#id = Symbol();
      return;
    }
    const meta = update._meta?.hermes;
    if (meta?.compactionSummary === true || meta?.containsCompactionSummary === true) this.summary = true;
    const last = this.items.at(-1);
    const same = !this.#wholeMessages && last?.role === role && this.#id === update.messageId;
    this.#size += Buffer.byteLength(text);
    if (this.#size > 16 * 1024 * 1024 || !same && this.items.length >= 8192) {
      this.overflow = true;
      return;
    }
    if (same) last.text += text;
    else this.items.push({ role, text });
    this.#id = update.messageId;
  }
}

// Kimi 2.11.0 acknowledges /compact before its background operation ends.
// Keep the same prompt slot until its local, untagged completion arrives.
// A normal model message, a different session or a transport exit cannot
// establish success. Never forward the diagnostic from a failed provider.
function kimiCompaction() {
  const terminal = Promise.withResolvers();
  const header = 'Compaction completed.\n- Messages compacted: ';
  let report = '';
  let accepted = false;

  // A local report can span several ACP chunks, even inside its heading.
  // Only start at a chunk boundary and keep the complete format anchored.
  function completed(text) {
    if (header.startsWith(text) || text.startsWith(header)) report = '';
    else if (!report) return false;
    report = report.length + text.length <= 256 ? report + text : '';
    return report.startsWith(header) &&
      /^\d+(?:,\d{3})*\n- Tokens before: \d+(?:,\d{3})*\n- Tokens after: \d+(?:,\d{3})*$/.test(report.slice(header.length));
  }

  return {
    receive(update) {
      if (update.sessionUpdate !== 'agent_message_chunk' || update.messageId != null ||
          update.content?.type !== 'text' || typeof update.content.text !== 'string') {
        report = '';
        return update;
      }
      const text = update.content.text;
      if (/^Context compaction (started|scheduled) — /.test(text)) {
        accepted = true;
        report = '';
      } else if (text === 'Compaction cancelled.') terminal.resolve('cancelled');
      else if (/^(?:\/compact|Compaction) failed:/.test(text)) {
        accepted = true;
        terminal.resolve('failed');
        return {...update, content:textBlock('Compaction failed.')};
      } else if (accepted && text && completed(text)) terminal.resolve('end_turn');
      return update;
    },
    disconnected() { terminal.resolve(); },
    async finish() {
      if (!accepted) throw failure('outcome_unknown');
      const deadline = setTimeout(() => terminal.resolve(), 180_000).unref();
      try {
        const stopReason = await terminal.promise;
        if (!stopReason) throw failure('outcome_unknown');
        return {stopReason};
      } finally { clearTimeout(deadline); }
    },
  };
}

// Kimi waits for its project watchers before replying to session/new.
// Windows redirectors can lack notifications. Linux (including WSL) can
// exhaust its per-user inotify quota even with plenty of file descriptors.
export function sessionEnvironment(agent, cwd, env, monitor = watch) {
  if (agent !== 'kimi-code' || Object.keys(env).some(k => k.toUpperCase() === 'KIMI_CODE_WATCH')) return env;
  const share = cwd.startsWith('\\\\');
  if (!share && !(process.platform === 'linux' && cwd.startsWith('/'))) return env;
  try {
    // Existing skill trees use recursive watches. Missing trees require
    // a non-recursive watch on their parent before Kimi reports ready.
    // Avoid traversing project trees on Linux. A non-recursive watch
    // exercises the same inotify resource that Kimi needs during startup.
    for (const recursive of share ? [true, false] : [false]) {
      const handle = monitor(cwd, {persistent:false, recursive});
      handle.on('error', () => {});
      handle.close();
    }
  } catch (error) {
    if (['EMFILE','ENFILE','ENOSPC','EISDIR','ENOSYS','ENOTSUP','EINVAL'].includes(error.code))
      return {...env, KIMI_CODE_WATCH:'0'};
  }
  return env;
}

// The native Windows Hermes process checks /proc/version at startup.
// With a WSL share as process cwd this resolves inside the distro, and
// Hermes rewrites the ACP project to a Linux path its Windows gateway
// cannot open. Bootstrap on the verified local profile. Keep the real
// project on every ACP new/load/fork/list request.
export function startupDirectory(agent, cwd, env) {
  return agent === 'hermes' && /^\\\\wsl(?:\.localhost|\$)\\/i.test(cwd) &&
    /^[a-z]:[\\/]/i.test(env.USERPROFILE) ? env.USERPROFILE : cwd;
}

// Some agents expose local title changes before adopting session/set_title.
// Require a qualified built-in and a native listing for confirmation.
function titleCommand(agent, installed, reported, capabilities) {
  if (!capabilities.list || capabilities.rename) return;
  if (agent === 'copilot' && reported === '1.0.129')
    return {id:'rename',description:'Rename the current session'};
  if (agent === 'hermes' && installed === '0.22.7+395.g36b29e8' && reported === '0.22.7')
    return {id:'title',description:'Show or set the session title'};
}

export async function connect({ agent, installedVersion, command, args, env, cwd, signal, deadlineMs, onEvent = () => {}, request }) {
  const config = new SessionConfig(agent);
  let sessionId, opening, reading, turn, closing, selecting;
  let rpc, renaming = false;

  function applyOpening(update) {
    if (titleUpdate(update)) opening.title = update.title;
    else config.apply(update);
  }

  function onNotification(method, params) {
    if (closing || !params) return;
    if (reading) {
      if (reading.replay && method === 'session/update' && params.sessionId === reading.id && params.update) {
        if (!reading.loaded) reading.replay.append(params.update);
        if (settings.has(params.update.sessionUpdate)) config.apply(params.update);
      }
      return;
    }
    if (agent === 'cursor' && method === 'cursor/update_todos' && (!params.sessionId || params.sessionId === sessionId)) {
      turn?.events.todos(params);
      return;
    }
    if (method !== 'session/update' || !stringId(params.sessionId) || !params.update) return;
    const { update } = params;
    if (opening) {
      if (opening.id && params.sessionId !== opening.id) return;
      if (settings.has(update.sessionUpdate) || titleUpdate(update)) {
        if (opening.loaded) return applyOpening(update);
        // Copilot can announce slash commands before session/new returns its ID.
        const early = opening.settings;
        if (!early.has(params.sessionId) && early.size < 16) early.set(params.sessionId, new Map());
        const pending = early.get(params.sessionId);
        // A replacement must also move to its new position relative to e.g.
        // a full config snapshot and a sparse current_mode_update.
        pending?.delete(update.sessionUpdate);
        pending?.set(update.sessionUpdate, update);
      } else if (!opening.loaded && params.sessionId === opening.id) opening.replay?.append(update);
      return;
    }
    if (params.sessionId !== sessionId) return;
    if (settings.has(update.sessionUpdate)) {
      config.apply(update);
      if (selecting) selecting.published = config.control(selecting.kind);
      onEvent({ type:'config', config:snapshot() });
    } else if (!renaming && titleUpdate(update)) {
      onEvent({type:'title', title:update.title});
    } else if (turn) {
      if (turn.compressionReport !== undefined && turn.compressionReport.length < 1024 &&
          ['agent_message_chunk','agent_message_delta'].includes(update.sessionUpdate)) {
        // Hermes prints its own short headline. A protocol chunk can end
        // anywhere, including inside the count or the status keyword.
        turn.compressionReport += (messageText(update) ?? '').slice(0,1024 - turn.compressionReport.length);
      }
      // In Kimi 2.11.0 model deltas carry an ID, unlike retry notices.
      const kimi = agent === 'kimi-code' && version === '2.11.0';
      const notice = kimi && kimiNotice(update);
      if (notice) return onEvent({type:'text',text:'\n\n' + notice + '\n\n',notice:true});
      const tagged = kimi && stringId(update.messageId);
      turn.events.update(turn.compaction?.receive(update) ?? update, tagged);
    }
  }

  async function onRequest(method, params, { signal:requestSignal }) {
    if (reading) {
      // A read import has no interactive owner. End this dedicated connection
      // without answering a permission, a question, or any client RPC.
      reading.interrupted = true;
      void rpc.close();
      return;
    }
    const cursor = agent === 'cursor' && ['cursor/ask_question','cursor/create_plan'].includes(method);
    if (!cursor && method !== 'session/request_permission' && method !== 'elicitation/create') return;
    const active = turn;
    // Cursor's connection-scoped extensions may omit the session ID. There
    // is only one active turn on this channel. Never accept a conflicting ID.
    const scoped = cursor && params?.sessionId == null || params?.sessionId === sessionId;
    if (!active || !params || !scoped) invalidParams();
    // Kimi detaches only explicit background forms. Their native RPC
    // remains live after end_turn, until answered, withdrawn or disconnected.
    const background = agent === 'kimi-code' && method === 'elicitation/create' &&
      active.events.isBackgroundQuestion(params.toolCallId);
    const scope = background ? requestSignal : AbortSignal.any([requestSignal, active.controller.signal]);
    return respond(method, params, active.events, async input => {
      if (scope.aborted) return null;
      // The interaction layer withdraws the card on abort. Also unblock the
      // protocol reply if a caller's pending promise ignores cancellation.
      // Detach answered cards before the turn ends.
      const card = new AbortController();
      const pending = Promise.withResolvers();
      const withdraw = () => {
        card.abort();
        pending.resolve(null);
      };
      scope.addEventListener('abort', withdraw, { once:true });
      try {
        const reply = await Promise.race([request({ ...input, ...(background && {background:true}), signal:card.signal }), pending.promise]);
        return card.signal.aborted ? null : reply;
      } finally {
        scope.removeEventListener('abort', withdraw);
      }
    });
  }

  async function call(method, params, options, kind) {
    try { return await rpc.call(method, params, options); }
    catch (err) { throw translate(err, method, kind); }
  }

  const timeoutMs = startupBudget(deadlineMs, 30_000);
  let initialized, capabilities;
  try {
    rpc = new StdioRpc({ command, args, env:sessionEnvironment(agent,cwd,env),
      cwd:startupDirectory(agent,cwd,env), signal, onNotification, onRequest });
    initialized = await call('initialize', {
      protocolVersion:1, clientInfo:{ name:'rovewire', version:'1.0.0' },
      clientCapabilities:{ elicitation:{ form:{} }, plan:{},
        session:{ configOptions:{ boolean:{} }, ...(agent === 'kimi-code' && {notices:{}}) } },
    }, { timeoutMs });
    capabilities = Object.freeze(negotiate(initialized));
    void rpc.exited.then(() => turn?.compaction?.disconnected());
  } catch (err) {
    await rpc?.close();
    if (!rpc) throw translate(err, 'initialize');
    throw err;
  }

  const version = initialized.agentInfo?.version;
  const commandTitle = titleCommand(agent, installedVersion, version, capabilities);
  function snapshot(value = config.snapshot) {
    const commands = value.commands ?? [];
    if (commandTitle && commands.some(c => c.id === commandTitle.id && c.description === commandTitle.description) &&
        !commands.some(c => c.id === 'skill:' + commandTitle.id)) return {...value, commandRename:commandTitle.id};
    return value;
  }

  async function list({ cursor, cwd:root, signal } = {}) {
    if (closing) throw failure('unavailable');
    if (reading) throw failure('unsupported_semantics');
    if (!capabilities.list) throw failure('unsupported_capability');
    const result = await call('session/list', { cursor, cwd:root }, {signal});
    if (!Array.isArray(result?.sessions)) throw failure('unavailable');
    const items = result.sessions.filter(s => stringId(s?.sessionId) && stringId(s.cwd)).map(s => ({
      id:s.sessionId, cwd:s.cwd, title:typeof s.title === 'string' ? s.title : '',
      ...(stringId(s.updatedAt) && { updatedAt:s.updatedAt }),
    }));
    const next = stringId(result.nextCursor);
    const partial = items.length !== result.sessions.length || result.truncated || result.partial ||
      result.complete === false || !next && (result.nextCursor != null || result.hasMore);
    return { items, ...(next && { next:result.nextCursor }), ...(partial && {partial:true}) };
  }

  // A read-only import permanently owns its connection. A live Hermes
  // session may also replay its own newly compressed text before it takes
  // another turn. Neither path forwards replay frames as new output.
  async function loadHistory(id, {compressedCount, signal, deadlineMs} = {}) {
    if (!capabilities.readOnlyReplay) throw failure('history_unavailable');
    const replay = new Replay(agent);
    reading = { id, replay };
    try {
      const result = await call('session/load', { sessionId:id, cwd, mcpServers:[] }, {
        timeoutMs:startupBudget(deadlineMs, 60_000), signal,
        onResult:state => {
          if (state?.sessionId != null && state.sessionId !== id) return;
          config.apply(state);
          reading.loaded = true;
        },
      });
      if (reading.interrupted || !result || typeof result !== 'object' || Array.isArray(result) ||
          result.sessionId != null && result.sessionId !== id) throw failure('history_unavailable');
      if (replay.overflow) throw failure('payload_too_large');
      // A partial replay cannot establish the new transcript boundary.
      // Accept only a marked, fully accounted-for prefix.
      if (compressedCount !== undefined && (!replay.summary || replay.items.length !== compressedCount))
        throw failure('history_unavailable');
      return { id, history:replay.items, config:snapshot() };
    } catch (error) {
      if (reading.interrupted) throw failure('history_unavailable');
      throw error;
    } finally {
      if (compressedCount !== undefined) reading = undefined;
      else reading.replay = undefined; // Imported connections never become writable.
    }
  }

  async function open({ id, readOnly = false, replay = readOnly, fork = false, signal, onDispatch, deadlineMs } = {}) {
    if (signal?.aborted) throw failure('cancelled');
    if (opening || sessionId || reading) throw failure('session_busy');
    if (closing) throw failure('unavailable');
    if ((fork || id !== undefined) && !stringId(id)) throw failure('invalid_request');
    if (readOnly) {
      if (!stringId(id) || !replay || fork) throw failure('invalid_request');
      return loadHistory(id, {signal, deadlineMs});
    }
    const method = fork ? 'fork' : !id ? 'new' : replay || !capabilities.resume ? 'load' : 'resume';
    if (method !== 'new' && !capabilities[method]) throw failure('unsupported_capability');
    opening = { id:fork ? undefined : id, settings:new Map() };
    try {
      const setup = async (name, target) => {
        opening.loaded = false;
        if (name === 'load' && replay) opening.replay = new Replay(agent);
        const onResult = result => {
          if (!result || typeof result !== 'object' || Array.isArray(result)) return;
          const creating = name === 'new' || name === 'fork';
          const actual = creating ? result.sessionId : result.sessionId ?? target;
          if (!stringId(actual) || name === 'fork' && actual === target || !creating && actual !== target) return;
          for (const update of opening.settings.get(actual)?.values() ?? []) applyOpening(update);
          opening.settings.clear();
          config.apply(result);
          opening.id = actual;
          opening.loaded = true;
        };
        const creating = name === 'new' || name === 'fork';
        await call('session/' + name, { cwd, mcpServers:[], sessionId:target },
          { timeoutMs:startupBudget(deadlineMs, 60_000), onResult, ...(creating && {onDispatch}) });
        if (!opening.loaded) throw failure('outcome_unknown');
        if (opening.replay?.overflow) throw failure('payload_too_large');
        return opening.id;
      };
      let actual;
      try {
        actual = await setup(method, id);
      } catch (error) {
        // An explicit method-not-found means resume was never run. A timeout
        // or lost reply is ambiguous and must not cause a second operation.
        if (method !== 'resume' || !capabilities.load || error.code !== 'unsupported_capability') throw error;
        opening.settings.clear();
        actual = await setup('load', id);
      }
      if (fork && replay && capabilities.load) {
        // session/fork activates the child but does not carry its history.
        opening.id = actual;
        try { await setup('load', actual); }
        catch {
          // The child already exists. Never retry the fork as if it had failed.
          await close();
          throw failure('outcome_unknown');
        }
      }
      sessionId = actual;
      return { id:sessionId, config:snapshot(), ...(Object.hasOwn(opening,'title') && {title:opening.title}),
        ...(opening.replay && { history:opening.replay.items }) };
    } finally {
      opening = undefined;
    }
  }

  function requireIdle() {
    if (reading) throw failure('unsupported_semantics');
    if (!sessionId || closing) throw failure('unavailable');
    if (turn || selecting || renaming) throw failure('session_busy');
  }

  async function listedSession(signal) {
    const seen = new Set();
    let cursor;
    do {
      seen.add(cursor);
      const {items, next} = await list({cwd, cursor, signal});
      const current = items.find(item => item.id === sessionId);
      if (current) {
        if (current.cwd === cwd) return current;
        const project = workspaceIdentity(cwd,[cwd]);
        if (project && workspaceIdentity(current.cwd,[cwd]) === project) return current;
        throw failure('unsupported_semantics');
      }
      cursor = next;
    } while (cursor && !seen.has(cursor) && seen.size < 16);
  }

  async function renameByCommand(title, signal) {
    if (!stringId(title) || !title.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) throw failure('invalid_request');
    if (!snapshot().commandRename) throw failure('unsupported_capability');
    // Some CLIs acknowledge renaming drafts that they never save.
    if (!await listedSession(signal)) throw failure('unsupported_semantics');
    if (!snapshot().commandRename) throw failure('stale_revision');
    const prompt = [textBlock('/' + commandTitle.id + ' ' + title.trim())];
    let sent = false;
    try {
      const result = await call('session/prompt', {sessionId, prompt}, {signal, onDispatch:() => { sent = true; }});
      if (result?.stopReason !== 'end_turn') throw failure('outcome_unknown');
      const current = await listedSession(signal);
      if (current?.title !== title.trim()) throw failure('outcome_unknown');
      return current.title;
    } catch (err) {
      if (sent) throw failure('outcome_unknown');
      throw err;
    }
  }

  async function rename(title, {signal} = {}) {
    requireIdle();
    renaming = true;
    try {
      if (commandTitle) return await renameByCommand(title, signal);
      if (signal?.aborted) throw failure('cancelled');
      const stored = await call('session/set_title', {sessionId, title});
      if (!stringId(stored?.title)) throw failure('outcome_unknown');
      return stored.title;
    } finally { renaming = false; }
  }

  async function select(kind, id, {signal} = {}) {
    requireIdle();
    if (signal?.aborted) throw failure('cancelled');
    const previous = config.control(kind);
    selecting = { kind, published:previous };
    try {
      return snapshot(await config.select(kind, id, (method, params, onResult) =>
        call(method, { sessionId, ...params }, { onResult }, kind)));
    } catch (error) {
      // A rejected choice can still come back with a different active model,
      // preset or picker list. Keep the host in sync with that native state.
      const current = config.control(kind);
      if (current !== selecting.published) onEvent({ type:'config', config:snapshot() });
      // The setter outcome may be unknown even though a later observation
      // already establishes the active setting. Carry no native data here.
      if (error.code === 'outcome_unknown' && current !== previous && stringId(current?.current)) {
        error.currentObserved = true;
      }
      throw error;
    } finally {
      selecting = undefined;
    }
  }

  async function prompt({ text, images = [], signal:cancel, onDispatch, compact, verifyCompression }) {
    requireIdle();
    if (cancel?.aborted) throw failure('cancelled');
    if (images.length && !capabilities.images) throw failure('unsupported_capability');
    const blocks = [textBlock(text), ...images.map(({ data, mimeType }) => ({ type:'image', data, mimeType }))];
    const active = { events:new TurnEvents(onEvent), controller:new AbortController() };
    if (agent === 'hermes' && verifyCompression) active.compressionReport = '';
    const builtin = kimiBuiltin(agent, version, config.snapshot, text);
    if (builtin === 'compact') active.compaction = kimiCompaction();
    else if (agent === 'kimi-code' && compact) throw failure('stale_revision');
    turn = active;
    let timer, uncertain = false;
    const abandon = () => {
      if (turn !== active) return;
      uncertain = true;
      void rpc.close();
    };
    const abort = () => {
      active.controller.abort();
      void rpc.notify('session/cancel', { sessionId }).catch(() => {
        // After exit stdin is closed, but stdout can still confirm this turn.
        if (!rpc.draining) abandon();
      });
      // Keep the prompt RPC live until the agent confirms its stop reason.
      // A non-responsive agent cannot safely take a subsequent prompt.
      timer = setTimeout(abandon, 5000);
      timer.unref();
    };
    cancel?.addEventListener('abort', abort, { once:true });
    try {
      const result = await call('session/prompt', { sessionId, prompt:blocks }, { timeoutMs:0, onDispatch });
      if (!stringId(result?.stopReason)) throw failure('outcome_unknown');
      const report = /Compressed(?: with fallback)?: [0-9]+ → ([0-9]+) messages\b/.exec(active.compressionReport ?? '');
      if (report && result.stopReason === 'end_turn') {
        // Capture exactly the newly summarized transcript on the same live
        // connection. A later external append must not become part of it.
        try {
          const loaded = await loadHistory(sessionId,{compressedCount:Number(report[1]), signal:cancel});
          onEvent({type:'config',config:loaded.config});
          return {stopReason:'end_turn',replay:'local',compressed:loaded.history};
        } catch { throw failure('outcome_unknown'); }
      }
      if (active.compaction && result.stopReason === 'end_turn') {
        const {stopReason} = await active.compaction.finish();
        return {stopReason, replay:stopReason === 'end_turn' ? 'compacted' : 'local'};
      }
      return { stopReason:result.stopReason, ...(builtin && {replay:'local'}) };
    } catch (err) {
      if (uncertain) throw failure('outcome_unknown');
      throw err;
    } finally {
      clearTimeout(timer);
      cancel?.removeEventListener('abort', abort);
      active.controller.abort();
      turn = undefined;
    }
  }

  async function steer(text) {
    if (!turn || turn.controller.signal.aborted || closing) throw failure('unsupported_semantics');
    const reply = await call('_session/steering', {
      sessionId, prompt:[textBlock(text)], _meta:{ steering:{ idleBehavior:'promptRequired' } },
    });
    if (reply?.outcome === 'promptRequired') throw failure('unsupported_semantics');
    if (reply?.outcome !== 'injected') throw failure('outcome_unknown');
  }

  function close() {
    return closing ??= (async () => {
      if (turn) turn.controller.abort();
      else if (sessionId && capabilities.close) {
        await rpc.call('session/close', { sessionId }, { timeoutMs:2000 }).catch(() => {});
      }
      await rpc.close();
    })();
  }

  return { version:stringId(version) ? version : '', capabilities, list, open, select, prompt,
    ...(capabilities.steer && { steer }), ...((capabilities.rename || commandTitle) && { rename }), close, exited:rpc.exited };
}
