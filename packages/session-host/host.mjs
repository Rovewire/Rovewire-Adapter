import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hostRpcBudgetMs } from '@rovewire-labs/common/gateway-wire';
import { Journal, textBlocks } from '@rovewire-labs/common/journal';
import { idle } from '@rovewire-labs/common/live-window';
import { Inventory, title, appendNativeHistory, recordCompression } from './inventory.mjs';
import {
  alias, entry, exchange, isWrite, receipt, record, recentWindow, Rejection, respond, status, toolView,
} from '@rovewire-labs/common/session-exchange';
import { changedSettings, choices, compactCommand, directory, identifier, kimiBuiltin, normalize, page, profile, selection, selectable } from './controls.mjs';
import { readChanges } from './changes.mjs';
import { SessionPool } from './pool.mjs';
import { prompt, Turn } from './turn.mjs';

const head = s => alias(s.id, s.nativeRange ?? s.sequence);
const validTitle = value => typeof value === 'string' && !!value.trim() && value.length <= 256 &&
  !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
const fault = (code, extra) => { throw new Rejection(code, extra); };
const checkDeadline = signal => { if (signal?.aborted) fault('timeout'); };
const inventorySlot = Symbol('inventory slot');
const inventoryExitMs = 4_000; // Stdio escalates to SIGKILL after 3.5 seconds.
const failures = new Set(['session_busy','unsupported_capability','unsupported_semantics',
  'model_unavailable','invalid_request','authentication_required','provider_denied','rate_limited',
  'outcome_unknown','execution_failed','backpressure','history_unavailable','not_found','external_locked','stale_revision',
  'unsupported_version','invalid_host_binary','incompatible_kernel','payload_too_large','cancelled','timeout']);
const codeOf = err => err instanceof Rejection ? err.message :
  failures.has(err?.code) ? err.code : 'host_unavailable';

export class Host {
  #journal;
  #pool;
  #flags = {};
  #profiles = new Map();
  #writes = new Map();
  #active = new Map();
  #signals = new Map();
  #operations = new Set();
  #closing = false;
  #scanning;
  #inventory = new Inventory();
  #sources = new Map();

  #source(s) {
    const current=this.#sources.get(s.id);
    if (!current || current.root!==s.root || current.native!==s.native ||
        current.workspace!==s.workspace || !s.nativeTail) return;
    this.#sources.delete(s.id);
    this.#sources.set(s.id,current);
    return current.source;
  }

  #cache(s,source) {
    if (!source) return;
    this.#sources.delete(s.id);
    this.#sources.set(s.id,{workspace:s.workspace,root:s.root,native:s.native,source});
    let bytes=0;
    for (const item of this.#sources.values()) bytes+=item.source.bytes;
    for (const [id,item] of this.#sources) {
      if (bytes<=32*1024*1024 && this.#sources.size<=8) break;
      // Active processes have a separate hard pool limit. Never displace
      // text needed for an active operation or a pending compaction.
      if (id===s.id || this.#pool.owns(id) || this.#locks.has(id) || this.#active.has(id)) continue;
      this.#sources.delete(id);
      bytes-=item.source.bytes;
    }
  }

  constructor(install, connect, {idleMs} = {}) {
    this.install = install;
    this.connect = connect;
    // Installation identity is stable across Gateway generations. An old
    // binding, in contrast, must not be able to address a replacement host.
    const key = alias(install.agent, install.installationId);
    this.#journal = new Journal(join(install.state, key + '.sqlite'));
    this.#pool = new SessionPool((slot, deadlineMs) => this.#connect(slot, deadlineMs), slot => {
      slot.pending?.interactions.close();
      this.#notify(slot.id);
      if (this.#scanning) this.#notify(inventorySlot);
    }, idleMs);
    this.#flags = this.#journal.find('features', install.version) ?? {};
    if (!this.#acceptsImageBlocks) delete this.#flags.images;
    this.capabilities = profile(install, this.#flags);
  }

  get busy() { return !!(this.#active.size || this.#writes.size || this.#scanning); }
  get processCount() { return this.#pool.size; }

  get #acceptsImageBlocks() {
    // This Cline release advertises ACP images, but forwards only text
    // to the native task. Do not silently strip a user's attachment.
    return this.install.agent !== 'cline' || this.install.version !== '3.0.77';
  }

  #compactCommand(config) {
    return compactCommand(this.install.agent, this.install.version, config);
  }

  #controls(config) {
    return {
      model:!!config.models.length,
      reasoning:config.reasoningOptions.some(selectable) && config.models.some(m => m.id === config.model),
      permission:!!config.permissions.length,
      mode:!!config.modes.length,
      commands:!!config.commands.length,
      commandRename:!!config.commandRename,
      compact:!!this.#compactCommand(config),
    };
  }

  // Discovery is the union observed in this installation. Individual
  // conversations may have different selectors or withdraw a command.
  // Writes still match the installation epoch plus the setting revision.
  #profile(s) {
    if (!s.config) return this.capabilities;
    const controls = this.#controls(s.config);
    if (!s.native || !s.sequence) controls.commandRename = false;
    const missing = Object.keys(controls).filter(k => this.#flags[k] && !controls[k]);
    // In Cline 3.0.77 first prompt and load both start the core task.
    // A later mode setter only changes the picker. Tool approval and
    // model setters, in contrast, still reach the running task.
    const fixedMode = this.install.agent === 'cline' && this.install.version === '3.0.77' && !!s.native;
    if (!missing.length && !fixedMode) return this.capabilities;
    const key = (fixedMode ? 'fixedMode:' : '') + missing.join(',');
    if (!this.#profiles.has(key)) {
      const flags = {...this.#flags, fixedMode};
      for (const k of missing) delete flags[k];
      this.#profiles.set(key, {...profile(this.install, flags),
        profile_epoch:this.capabilities.profile_epoch});
    }
    return this.#profiles.get(key);
  }

  #observe(features, config) {
    const updates = { ...this.#flags };
    for (const key of ['load','resume','fork','rename','steer','images','changes']) {
      if (key === 'images' && !this.#acceptsImageBlocks) continue;
      if (features?.[key] === true) updates[key] = true;
    }
    if (config) {
      for (const [key, enabled] of Object.entries(this.#controls(config)))
        if (enabled) updates[key] = true;
    }
    if (Object.keys(updates).length === Object.keys(this.#flags).length) return;
    this.#flags = updates;
    this.#profiles.clear();
    this.capabilities = profile(this.install, updates);
    this.#journal.remember(updates, 'features', this.install.version);
  }

  #options(cwd) {
    const {agent, command, args, env, verify} = this.install;
    verify?.({project:cwd});
    return { agent, installedVersion:this.install.version, command, args, env, cwd };
  }

  async #connect(slot, deadlineMs) {
    const current = () => !slot.lifetime.signal.aborted && this.#pool.get(slot.id) === slot;
    const driver = await this.connect({
      ...this.#options(slot.cwd), signal:slot.lifetime.signal, deadlineMs,
      onEvent:event => {
        if (!current()) return;
        if (event.type === 'title') {
          if (event.title !== null && !validTitle(event.title)) return;
          if (!slot.session) { slot.pendingTitle = event.title; return; }
          slot.session.title = event.title ?? title();
          slot.session.nativeTitle = true;
          this.#journal.save(slot.session);
          this.#notify(slot.id);
        } else if (event.type === 'config') {
          slot.config = normalize(event.config);
          if (slot.session) {
            slot.session.config = slot.config;
            this.#observe(null, slot.config);
            this.#journal.save(slot.session);
            this.#notify(slot.id);
          }
        } else this.#active.get(slot.id)?.event(event);
      },
      request:input => {
        const run = this.#active.get(slot.id);
        if (!current() || !run || run.abort.signal.aborted || this.#closing) return Promise.resolve(null);
        return run.interactions.offer(input);
      },
    });
    return driver;
  }

  #workspace(peer, key, write, create = false) {
    const {workspaces} = this.install;
    const ws = Object.hasOwn(workspaces, key) && workspaces[key];
    if (!ws || !ws.read.includes(peer) || write && !ws.write.includes(peer) ||
        create && !ws.create.includes(peer)) fault('grant_denied');
    return ws;
  }

  #notify(id) {
    const slot = this.#pool.get(id);
    if (slot?.pending && !slot.pending.interactions.summary.count) {
      delete slot.pending;
      if (!slot.busy) this.#pool.idle(slot);
    }
    for (const resolve of this.#signals.get(id) ?? []) resolve();
  }

  #wait(id, signal, ms) {
    if (signal?.aborted || this.#closing || !ms) return;
    const listeners = this.#signals.get(id) ?? new Set();
    if (listeners.size >= 16) fault('backpressure');
    this.#signals.set(id, listeners);
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        listeners.delete(done);
        if (!listeners.size) this.#signals.delete(id);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(ms, 25000));
      listeners.add(done);
      signal?.addEventListener('abort', done, {once:true});
    });
  }

  get #creatingNative() {
    // A just-created native ID can already be visible in session/list while
    // its requested model is still being confirmed. Only its creator may
    // commit the first local identity and writer for that conversation.
    for (const op of this.#writes.values()) {
      if (op === 'session.create' || op === 'session.fork_latest') return true;
    }
    return false;
  }

  #inventoryWorkspaces() {
    // Always check the installation, profile, state and token. A single
    // unavailable project must not block discovery in the other projects.
    const workspaces = this.install.workspaces;
    const catalog = new Set(Object.keys(workspaces));
    const available = this.install.verify?.({catalog}) ?? catalog;
    return Object.fromEntries(Object.entries(workspaces).filter(([id]) => available.has(id)));
  }

  abortInventory() { this.#inventory.abort(); }

  // Discovery lists native handles without opening a session or sending a
  // prompt. Only an exact, authorized workspace can import a native record.
  async inventory() {
    if (this.#scanning) return this.#scanning;
    const scan = async () => {
      if (this.#closing || this.#active.size || this.#creatingNative) fault('session_busy');
      // A cold bind or resume holds its session lock through replay. A new
      // Hermes listing could change the replay version underneath that load.
      if (this.install.agent === 'hermes' && [...this.#locks].some(id => !this.#pool.get(id)?.session))
        fault('session_busy');
      const features = await this.#pool.inventory(() => this.#inventory.scan(this.install.state, options =>
        this.connect({...this.#options(options.cwd), ...options}), this.#inventoryWorkspaces()));
      if (this.#closing) fault('gateway_unavailable');
      if (this.#creatingNative) fault('session_busy');
      this.#observe(features);
      // Listing can outlive a directory change. Recheck before importing any rows.
      return this.#inventory.reconcile(this.#journal, this.#inventoryWorkspaces());
    };
    this.#scanning = scan().finally(() => {
      this.#scanning = undefined;
      this.#notify(inventorySlot);
    });
    return this.#scanning;
  }

  async update(workspaces) {
    if (this.#closing) fault('gateway_unavailable');
    const revoked = new Set();
    for (const [id, ws] of Object.entries(this.install.workspaces)) {
      const next = Object.hasOwn(workspaces, id) && workspaces[id];
      if (!next || ws.root !== next.root ||
          ['read', 'write', 'create'].some(key => ws[key].some(peer => !next[key].includes(peer))))
        revoked.add(id);
    }
    if (revoked.size) {
      if (this.busy) fault('session_busy');
      // An unrelated mount disappearing must not withdraw a native question
      // that is still live on an unchanged grant.
      await this.#pool.prune(slot => slot.session && !revoked.has(slot.session.workspace));
      for (const [id,item] of this.#sources) if (revoked.has(item.workspace)) this.#sources.delete(id);
    }
    if (this.#creatingNative) fault('session_busy');
    this.#inventory.reconcile(this.#journal, workspaces);
    this.install.workspaces = workspaces;
  }

  #occupancy(s) {
    if (s.uncertain) return 'external_unknown';
    if (s.active || this.#active.has(s.id)) return 'managed_active';
    if (this.#pool.owns(s.id)) return 'managed_cooling';
    return s.imported ? 'external_unknown' : 'detached_idle';
  }

  #entry(s, readOnly) {
    const result = entry(s.id, s.workspace, s.title, readOnly || !!s.uncertain, this.#occupancy(s));
    if (s.origin) result.forked_from = s.origin;
    const owner = this.#active.get(s.id) ?? this.#pool.get(s.id)?.pending;
    if (owner) result.pending_interactions_summary = owner.interactions.summary;
    return result;
  }

  #catalog(peer, body) {
    const workspaces = [];
    const sessions = [];
    const query = (body.query ?? '').toLowerCase();
    const selected = Object.entries(this.install.workspaces).filter(([id, ws]) =>
      ws.read.includes(peer) && (!body.workspace_ids || body.workspace_ids.includes(id)));
    const catalog = new Set(selected.map(([id]) => id));
    const available = this.install.verify?.({catalog}) ?? catalog;
    if (catalog.size && !available.size) fault('workspace_unavailable');
    for (const [id, ws] of selected) {
      if (!available.has(id)) continue;
      workspaces.push({workspace_id:id, label:id});
      for (const s of this.#journal.sessions(ws.root)) {
        if (!s.inventoryMissing && s.workspace === id && s.title.toLowerCase().includes(query)) {
          sessions.push(this.#entry(s, !ws.write.includes(peer)));
        }
      }
    }
    const {items, ...rest} = page(sessions, body, alias(peer, workspaces, query, sessions.map(s => s.native_handle)));
    return {workspaces, sessions:items, ...rest};
  }

  #state(s, writable, peer) {
    const run = this.#active.get(s.id);
    const slot = this.#pool.get(s.id);
    const own = writable && run?.peer === peer;
    const plan = run?.plan === undefined ? s.plan : run.plan;
    const owner = run ?? slot?.pending;
    const waiting = owner?.interactions;
    const supported = !!slot || (!this.#pool.owns(s.id) && (!s.native || !!this.#flags.load || !!this.#flags.resume));
    const ready = writable && !s.uncertain && supported && !this.#locks.has(s.id) &&
      (!slot?.pending || slot.pending.peer === peer);
    return status(this.#profile(s), head(s), this.#occupancy(s), ready, {
      ...choices(this.install.agent, s, !!slot?.session),
      ...(s.origin && {forked_from:s.origin}),
      ...(waiting && {pending_interactions_summary:waiting.summary}),
      ...(plan && {plan}),
    }, {
      ...(own && {active_attempt_id:run.window.attempt, turn_id:run.window.turn,
        can_cancel:!run.abort.signal.aborted,
        can_steer:!run.compact && !!slot?.session && !!slot.driver.capabilities.steer && !this.#locks.has(s.id) &&
          !waiting.summary.blocking && !run.abort.signal.aborted}),
      can_respond:!!(writable && owner?.peer === peer && waiting?.summary.count),
      can_release:!!(writable && slot?.recoverable && !slot.busy && !run &&
        (!slot.pending || slot.pending.peer === peer)),
    });
  }

  #locks = new Set();

  #lookup(peer, x) {
    const item = this.#journal.find('receipt', peer, x.body.original_request_id);
    if (!item) return {found:false};
    this.#workspace(peer, item.workspace, true);
    if (!item.binding || item.binding !== x.route?.session || item.digest !== x.route?.digest)
      fault('conflict');
    if (!item.result) fault('outcome_unknown');
    return {found:true, receipt:item.result.receipt, result:item.result};
  }

  // Reserve the operation ID before native I/O. Commit admission, local
  // changes and the response together. Replays return the original decision.
  async #decide(peer, x, sessionId, signal, action) {
    const key = alias(peer, x.request_id);
    const fact = {workspace:x.target.workspace_id, binding:x.route?.session,
      digest:x.route?.digest ?? alias(x)};
    const prior = this.#journal.find('receipt', peer, x.request_id);
    if (prior) {
      if (prior.digest !== fact.digest || prior.workspace !== fact.workspace || prior.binding !== fact.binding)
        fault('conflict');
      if (prior.result) return prior.result;
      if (prior.error) fault(prior.error);
      fault('outcome_unknown');
    }
    if (this.#writes.has(key) || (sessionId && this.#locks.has(sessionId))) fault('session_busy');
    if (this.#writes.size >= 16) fault('backpressure');
    this.#writes.set(key, x.op);
    if (sessionId) this.#locks.add(sessionId);
    const remember = data => this.#journal.remember({...fact, ...data}, 'receipt', peer, x.request_id);
    try {
      remember({});
      const decision = await action();
      const result = this.#journal.atomic(() => {
        const result = decision.commit();
        remember({result});
        return result;
      });
      decision.after?.();
      return result;
    } catch (error) {
      const code = signal?.aborted && codeOf(error) === 'cancelled' ? 'timeout' : codeOf(error);
      remember({error:code});
      fault(code);
    } finally {
      this.#writes.delete(key);
      if (sessionId) {
        this.#locks.delete(sessionId);
        this.#notify(sessionId);
      }
    }
  }

  #result(peer, x, s, mode, parent) {
    const binding_id = alias(this.install.host, peer, s.id, mode, s.workspace);
    this.#journal.remember({id:s.id, workspace:s.workspace, mode}, 'binding', this.install.host, peer, binding_id);
    return { receipt:receipt(x), session_id:s.id, binding_id, mode,
      session:this.#entry(s, mode === 'read'), manifest:this.#profile(s), persisted:true,
      view_id:alias(this.install.host, s.id, peer), head:head(s),
      ...(parent && {parent_session_id:parent}) };
  }

  #refresh(s) {
    if ((s.nativeHistory || s.nativeTail) && !s.active && !s.uncertain && !this.#pool.get(s.id)?.session)
      return this.#inventory.replayVersion(this.#journal, s.id) ?? (s.nativeTail && !this.#sources.has(s.id) ? 'restore' : undefined);
  }

  async #attach(s, {fork, initial, requireModels, allowRange=true, readOnly = false, signal, deadlineMs} = {}) {
    // A Hermes listing imports the same Python runtime as an interactive
    // start. Stop that work before another cold launch. The pool still
    // owns the process and its slot until the actual exit is observed.
    if (this.install.agent === 'hermes' && this.#scanning && !this.#pool.get(s.id) && !signal?.aborted) {
      this.abortInventory();
      // acquire() already waits for a closing session's own reservation.
      if (!this.#pool.owns(s.id) && this.#pool.full) {
        const deadline = deadlineMs ?? Infinity;
        const remaining = deadline - performance.now();
        if (remaining <= 0) fault('timeout');
        await this.#wait(inventorySlot, signal, Math.min(remaining, inventoryExitMs));
        if (signal?.aborted) fault('cancelled');
        if (this.#closing) fault('gateway_unavailable');
        if (performance.now() >= deadline) fault('timeout');
        if (this.#pool.full) fault(this.#scanning && remaining <= inventoryExitMs ? 'timeout' : 'backpressure');
      }
    }
    const slot = await this.#pool.acquire(s.id, s.root, signal, deadlineMs);
    if (slot.session) return slot;
    // Only this acquisition owns the opening process. A warm session must
    // remain usable if a new turn is cancelled before dispatch.
    // Stop a cold launch or a parent read on expiry. Once the native
    // create/fork has left the process, keep the channel for the receipt.
    const cancelOpen = () => slot.lifetime.abort();
    const onDispatch = () => signal?.removeEventListener('abort', cancelOpen);
    let created = false;
    signal?.addEventListener('abort', cancelOpen, {once:true});
    try {
      if (signal?.aborted) fault('cancelled');
      const {driver} = slot;
      const caps = driver.capabilities;
      const refresh = this.#refresh(s);
      const replay = !!(s.imported || s.nativeRange || fork || refresh);
      const windowOnly=allowRange && readOnly && this.install.agent==='zcode' &&
        !s.sequence && !!(s.imported || s.nativeRange);
      if (fork && !caps.fork || replay && !fork && !caps.load ||
          s.native && !caps.load && !caps.resume) fault('unsupported_capability');
      if (readOnly && !caps.readOnlyReplay) fault('history_unavailable');
      const creating = !!fork || !s.native;
      const opened = await driver.open({id:fork ?? s.native, replay, fork:!!fork, readOnly,
        ...(windowOnly && {windowOnly}), ...((initial || requireModels) && {requireModels:true}), ...(creating && {onDispatch}), signal, deadlineMs});
      created = creating;
      if (!creating && signal?.aborted) fault('cancelled');
      if (!identifier(opened.id) || s.native && opened.id !== s.native || opened.id === fork)
        fault('outcome_unknown');
      // These versions allocate a process-local ID on session/new. Only
      // unsent drafts can be recreated. Pin the native ID on first dispatch.
      const draft = this.install.agent === 'cline' ||
        (this.install.agent === 'copilot' && this.install.version === '1.0.129') ||
        (this.install.agent === 'minimax-code' && this.install.version === '0.9.2');
      if (draft && !s.native && !replay) slot.draftId = opened.id;
      else s.native = opened.id;
      slot.recoverable = !!(caps.resume || caps.load);
      slot.config = normalize(opened.config ?? slot.config);
      if (initial) {
        const proposed = selection(this.install.agent, {...s, config:slot.config}, {
          op:'model.select', body:{...initial, scope:'session'},
          if_match:{entity_revision:choices(this.install.agent, {...s, config:slot.config}, true).model?.revision},
        });
        if (slot.config.model !== proposed.id) {
          checkDeadline(signal);
          slot.config = normalize(await driver.select('model', proposed.id, {signal}));
          if (slot.config.model !== proposed.id) fault('outcome_unknown');
        }
      }
      if (this.#closing || this.#pool.get(s.id) !== slot) fault('outcome_unknown');
      this.install.verify?.({project:s.root});
      // A listing completed during load may already contain a newer tail.
      // Never consume a newer sighting with the previous load's response.
      if (refresh !== this.#refresh(s)) fault('stale_revision');
      const observed = Object.hasOwn(slot,'pendingTitle') ? slot.pendingTitle : opened.title;
      delete slot.pendingTitle;
      if (observed === null || validTitle(observed)) {
        s.title = observed ?? title();
        s.nativeTitle = true;
      }
      if (!refresh || !readOnly) s.config = slot.config;
      this.#observe(caps, s.config);
      let source;
      this.#journal.atomic(() => {
        if (replay) {
          if (windowOnly && opened.range) {
            slot.range=opened.range;
            s.nativeRange=opened.range.head;
          } else {
            source=appendNativeHistory(this.#journal, s, fork ? opened.history ?? [] : opened.history,
              this.install.agent, caps.readOnlyReplay && caps.load);
            delete s.nativeRange;
          }
          if (refresh) this.#inventory.replayed(this.#journal, s.id);
          if (s.imported) s.nativeHistory = true;
          delete s.imported;
        }
        // An external client can continue a session we created or forked.
        // Capture replay metadata from the first turn, before any import.
        if (caps.list && caps.load && caps.readOnlyReplay) s.nativeHistory = true;
        this.#journal.save(s);
      });
      this.#cache(s,source);
      slot.session = s;
      return slot;
    } catch (err) {
      // Retire the child now, but keep the slot reserved through exit.
      // A slow or failed shutdown cannot change the native decision.
      void this.#pool.discard(slot)?.catch(() => {});
      // Local validation or journal failure cannot undo a native child.
      if (created) fault('outcome_unknown');
      throw err;
    } finally {
      signal?.removeEventListener('abort', cancelOpen);
    }
  }

  async #open(peer, x, root, context, source) {
    const {signal} = context;
    const {body, op} = x;
    const workspace = x.target.workspace_id;
    const bind = op === 'session.bind';
    const mode = bind ? body.mode : 'continue';
    if (op === 'session.create' && (Object.keys(body.profile).length ||
        !!body.provider_id !== !!body.model_id)) fault('unsupported_semantics');
    const s = bind ? this.#session(body.native_handle, root) :
      {id:randomUUID(), workspace, root, title:source?.title ?? 'New conversation',
        sequence:0, config:normalize(), ...(source && {origin:{title:source.title}})};
    if (s.workspace !== workspace) fault('grant_denied');
    if (s.inventoryMissing) fault('not_found');
    if (s.uncertain && mode === 'continue') fault('outcome_unknown');
    if (source && (!source.native || source.uncertain)) fault('unsupported_semantics');
    if (source?.active) fault('session_busy');
    let slot;
    // Feature observations are version scoped. A new binary has no
    // capability cache on the first direct continuation after an upgrade.
    const probe = mode === 'continue' && s.native && !this.#pool.owns(s.id) &&
      !Object.keys(this.#flags).length;
    // A metadata-only read binding needs no process. Restore an evicted
    // replay on its first page unless a real listing requires a refresh.
    const refresh=this.#refresh(s);
    if (!bind || s.imported || (s.nativeRange && mode!=='read') || probe || refresh && (refresh!=='restore' || mode!=='read')) {
      slot = await this.#attach(s, {...context, fork:source?.native, readOnly:mode === 'read',
        initial:body.model_id ? body : undefined});
      if (mode === 'read') await this.#pool.discard(slot);
      else this.#pool.idle(slot);
    }
    if (bind) checkDeadline(signal);
    return { commit:() => this.#result(peer, x, s, mode, source?.id) };
  }

  #session(id, root) {
    const session = this.#pool.get(id)?.session ?? this.#journal.session(id, root);
    if (session.root !== root) fault('grant_denied');
    return session;
  }

  async #select(x, s, context) {
    const {signal} = context;
    const agent = this.install.agent;
    const {kind} = selection(agent, s, x);
    const slot = await this.#attach(s, {...context, requireModels:kind === 'model' || kind === 'reasoning'});
    try {
      checkDeadline(signal);
      const {kind, field, id} = selection(agent, s, x);
      const previous = slot.config;
      const revision = kind === 'reasoning' ? 'model' : kind;
      s.settingsRevisions ??= {};
      let config;
      try {
        config = normalize(await slot.driver.select(kind, id, {signal}));
        if (this.#pool.get(s.id) !== slot || config[kind] !== id) fault('outcome_unknown');
      } catch (err) {
        if (!['outcome_unknown','host_unavailable'].includes(codeOf(err))) throw err;
        // A new native observation can establish the current value without
        // establishing the outcome of this request. A command list alone
        // also replaces slot.config, so require evidence for this setting.
        const observed = err?.currentObserved === true && slot.config !== previous &&
          this.#pool.get(s.id) === slot && identifier(slot.config[kind]);
        if (!observed) {
          const unknown = {...slot.config};
          delete unknown[kind];
          if (kind === 'model') {
            delete unknown.reasoning;
            delete unknown.imageInput;
          }
          slot.config = s.config = unknown;
        }
        s.settingsRevisions[revision] = x.request_id;
        this.#journal.save(s);
        fault('outcome_unknown');
      }
      s.config = slot.config = config;
      s.settingsRevisions[revision] = x.request_id;
      this.#observe(null, config);
      const current = choices(agent, s, true)[field];
      return { commit:() => {
        this.#journal.save(s);
        return {receipt:receipt(x), scope_effect:'session', current, revision:current.revision};
      }};
    } finally {
      this.#pool.idle(slot);
    }
  }

  #start(peer, x, s) {
    const warm = this.#pool.get(s.id);
    if (warm?.pending && warm.pending.peer !== peer) fault('session_busy');
    const compact = x.op === 'context.compact';
    const command = compact || x.op === 'command.invoke';
    const commandId = compact ? this.#compactCommand(s.config) : x.body.command_id;
    const commandArgs = compact ? x.body.instructions ?? '' : x.body.arguments;
    if (compact && commandArgs && this.install.agent === 'zcode') fault('unsupported_semantics');
    if (x.if_match.head !== head(s)) fault('stale_revision');
    if (x.body.acknowledged_queue_revision !== undefined) fault('unsupported_semantics');
    if (this.#active.size >= 2) fault('backpressure');
    if (command && !s.config.commands.some(item => item.id === commandId))
      fault('unsupported_capability');
    const nativeCompact = compact || command && commandId === this.#compactCommand(s.config);
    const input = command
      ? {text:('/' + commandId.replace(/^\//,'') + ' ' + commandArgs).trimEnd(), images:[],
        commandId, commandArgs, compact:nativeCompact}
      : prompt(x, this.#flags.images && s.config?.imageInput !== false);
    if (!this.#pool.get(s.id) && s.native && !this.#flags.resume && !this.#flags.load)
      fault('history_unavailable');
    const attempt = randomUUID(), turn = randomUUID();
    const run = new Turn({peer, attempt, turn, root:s.root, agent:this.install.agent, nativeHistory:s.nativeHistory,
      changed:() => this.#notify(s.id)});
    run.compact = nativeCompact ||
      kimiBuiltin(this.install.agent, this.install.version, s.config, input.text) === 'compact';
    const ids = {attempt_id:attempt, turn_id:turn, client_message_id:x.body.client_message_id};
    if (command) delete ids.client_message_id;
    return {
      commit:() => {
        if (!compact && !s.sequence && !s.origin && !s.nativeTitle) s.title = title(input.text || 'Image');
        s.referenceFrom ??= s.sequence+1;
        s.active = turn;
        this.#journal.event(s, 'turn.changed', turn, { turn_id:turn, status:'running' });
        if (!compact) this.#journal.message(s, 'user', input.text, x.body.client_message_id);
        this.#journal.save(s);
        return { receipt:receipt(x,'accepted',ids), ...(x.op === 'command.invoke' && {command_id:commandId}) };
      },
      after:() => {
        if (warm?.pending) {
          run.interactions = warm.pending.interactions;
          run.interactions.window = run.window;
          delete warm.pending;
        }
        this.#active.set(s.id, run);
        run.done = this.#execute(s, input, run);
      },
    };
  }

  async #execute(s, input, run) {
    const before = s.config;
    let outcome = 'unknown', gap, slot, replay, compressed;
    let dispatched = false;
    try {
      // The caller already has its receipt. Budget only the cold attach,
      // not the lifetime of the accepted turn or its interactions.
      const deadlineMs = performance.now() + hostRpcBudgetMs('message.submit');
      slot = await this.#attach(s, {signal:run.abort.signal, deadlineMs});
      if (run.abort.signal.aborted) fault('cancelled');
      // Some agents reset settings on load (for example, Cline Plan to
      // Act). Publish the observed choices. Never silently restore them
      // or dispatch a pending prompt using different native settings.
      if (changedSettings(before, slot.config)) fault('stale_revision');
      if (input.commandId && !slot.config.commands.some(item => item.id === input.commandId)) fault('stale_revision');
      const nativeCompact = this.#compactCommand(slot.config);
      if (input.compact && nativeCompact !== input.commandId) fault('stale_revision');
      // These native commands display a reply but do not append it to
      // session/load. Keep it in our journal without expecting an echo.
      const command = !input.images.length && input.text.startsWith('/') && input.text.slice(1).split(' ',1)[0];
      const compact = input.compact || this.install.agent !== 'zcode' && !!nativeCompact && command === nativeCompact;
      const rename = slot.config.commandRename && command === slot.config.commandRename;
      if (input.images.length && (!slot.driver.capabilities.images || slot.config.imageInput === false))
        fault('unsupported_semantics');
      this.#workspace(run.peer, s.workspace, true);
      this.install.verify?.({project:s.root});
      const draft = slot.draftId;
      if (draft) {
        s.native = draft;
        this.#journal.save(s);
      }
      // Uploading an attachment or validating a frame cannot start a task.
      // Only the actual prompt write makes a lost response ambiguous.
      const verifyCompression = !!(s.nativeHistory && compact && this.install.agent === 'hermes');
      const reply = await slot.driver.prompt({...input, verifyCompression, signal:run.abort.signal, onDispatch:() => {
        dispatched = true;
        delete slot.draftId;
      }});
      replay = reply.replay ?? (compact || rename ? 'local' : undefined);
      if (verifyCompression) compressed = reply.compressed;
      if (reply.stopReason === 'end_turn') {
        outcome = 'completed';
        // Copilot acknowledges local commands on an empty session without
        // saving its ID. Keep the output, never replay the command. A lost
        // response or an ordinary prompt must retain the dispatched ID.
        if (draft && this.install.agent === 'copilot' && (compact || rename)) {
          delete s.native;
          slot.draftId = draft;
        }
      }
      else if (reply.stopReason === 'cancelled') outcome = 'interrupted';
      else if (['refusal','max_tokens','max_turn_requests','error','failed'].includes(reply.stopReason)) {
        gap = reply.stopReason === 'refusal' ? 'provider_denied' : 'execution_incomplete';
        outcome = 'failed';
      }
    } catch (err) {
      const code = codeOf(err);
      // A matching rejection ACK proves the command did not enter the
      // conversation. An error code alone cannot establish that.
      if (err?.admissionRejected === true) dispatched = false;
      if (!dispatched && slot?.draftId) delete s.native;
      if (!dispatched && run.abort.signal.aborted) outcome = 'interrupted';
      else if (code === 'cancelled') {
        // A lifetime abort tears down RPC even when native cancellation
        // never completed. Only an actual terminal response is conclusive.
        if (!dispatched || (!this.#closing && !slot.lifetime.signal.aborted)) outcome = 'interrupted';
      } else if (!dispatched || ['authentication_required','model_unavailable','provider_denied',
          'rate_limited','execution_failed','unsupported_semantics'].includes(code)) {
        gap = code === 'authentication_required' ? 'authentication' : code;
        outcome = 'failed';
      }
    }
    try {
      const changed = this.#journal.atomic(() => {
        // Local replies stay visible even when the agent stores no messages.
        const rejected = !dispatched && (outcome === 'failed' || outcome === 'interrupted');
        if (s.nativeTail && outcome==='completed' && (compressed || replay==='compacted')) {
          this.#journal.retainBeforeCompaction(s,this.#source(s));
          this.#sources.delete(s.id);
        }
        if (s.nativeHistory && replay === 'compacted' && outcome === 'completed') s.compactedThrough = s.sequence;
        const changed = run.settle(this.#journal, s, outcome, gap, rejected || replay === 'local' || replay === 'compacted');
        if (compressed && outcome === 'completed') recordCompression(this.#journal, s, compressed);
        return changed;
      });
      if (changed) this.#observe({changes:true});
    } catch {
      // Preserve the active marker for recovery. Never resubmit to reconstruct an answer.
      this.#closing = true;
    } finally {
      run.close(outcome === 'completed');
      this.#active.delete(s.id);
      if (run.interactions.summary.count) {
        if (slot && this.#pool.get(s.id) === slot && outcome !== 'unknown')
          slot.pending = {peer:run.peer, interactions:run.interactions};
        else run.interactions.close();
      }
      if (outcome === 'unknown') await this.#pool.discard(slot)?.catch(() => {});
      else this.#pool.idle(slot);
      this.#notify(s.id);
    }
  }

  async #mutate(peer, x, s, context) {
    const {signal} = context;
    const run = this.#active.get(s.id);
    const {op, body} = x;
    if (s.uncertain) fault('outcome_unknown');
    if (op === 'attempt.cancel') {
      if (!run?.matches(x, peer) || body.attempt_id !== run.window.attempt) fault('stale_revision');
      return {commit:() => ({receipt:receipt(x, 'accepted', {
        attempt_id:run.window.attempt, turn_id:run.window.turn,
      })}), after:() => run.cancel()};
    }
    if (op === 'interaction.respond') {
      const owner = run ?? this.#pool.get(s.id)?.pending;
      if (!owner || owner.peer !== peer) fault('stale_revision');
      const after = owner.interactions.prepare(x);
      const card = owner.interactions.cards.find(c => c.interaction_id === body.interaction_id);
      return {commit:() => ({receipt:receipt(x, 'accepted', {
        entity_id:body.interaction_id, attempt_id:card.attempt_id, turn_id:card.turn_id,
      })}), after};
    }
    if (op === 'message.submit' && body.mode !== 'start') {
      if (body.mode !== 'steer' || body.content.length !== 1 || body.acknowledged_queue_revision !== undefined)
        fault('unsupported_semantics');
      if (!run?.matches(x, peer) || x.if_match.head !== head(s)) fault('stale_revision');
      const driver = this.#pool.get(s.id)?.driver;
      if (run.compact || !driver?.capabilities.steer || !driver.steer) fault('unsupported_capability');
      const {text} = prompt(x, false);
      const guide = await driver.steer(text, {signal});
      return {commit:() => {
        // ZCode persists a guided row. It must not become a second public
        // message on later import. Never store the ephemeral steering text.
        if (s.nativeHistory && this.install.agent === 'zcode' && identifier(guide?.commandId))
          this.#journal.remember({guided:true}, 'zcode-guide', s.id, guide.commandId);
        return {
          receipt:receipt(x, 'accepted', {client_message_id:body.client_message_id,
            attempt_id:run.window.attempt, turn_id:run.window.turn}),
          placement:'next_step', persistence:'ephemeral',
        };
      }};
    }
    if (run || s.active) fault('session_busy');
    if (op === 'message.submit' || op === 'command.invoke' || op === 'context.compact') {
      if (this.#refresh(s)) {
        // An existing binding can outlive the native process. Reconcile
        // before admitting a prompt so an unseen tail invalidates its head.
        if (x.if_match.head !== head(s)) fault('stale_revision');
        const before = s.config;
        const slot = await this.#attach(s, context);
        this.#pool.idle(slot);
        checkDeadline(signal);
        if (this.#closing) fault('gateway_unavailable');
        if (changedSettings(before, slot.config)) fault('stale_revision');
      }
      return this.#start(peer, x, s);
    }
    if (op.endsWith('.select')) return this.#select(x, s, context);
    if (op === 'session.fork_latest') return this.#open(peer, x, s.root, context, s);
    if (op === 'session.rename') {
      if (!validTitle(body.title)) fault('invalid_request');
      const slot = await this.#attach(s, context);
      try {
        if (!slot.driver.rename || !(slot.driver.capabilities.rename || s.native && s.sequence && slot.config.commandRename))
          fault('unsupported_capability');
        checkDeadline(signal);
        const stored = await slot.driver.rename(body.title, {signal});
        if (this.#pool.get(s.id) !== slot || !validTitle(stored)) fault('outcome_unknown');
        return {commit:() => {
          s.title = stored;
          s.nativeTitle = true;
          this.#journal.save(s);
          return {receipt:receipt(x), title:stored};
        }};
      } finally { this.#pool.idle(slot); }
    }
    if (op === 'session.resume') {
      const slot = await this.#attach(s, context);
      this.#pool.idle(slot);
      return {commit:() => ({receipt:receipt(x), session:this.#entry(s, false)})};
    }
    if (op === 'session.release') {
      const pending = this.#pool.get(s.id)?.pending;
      if (pending && pending.peer !== peer) fault('session_busy');
      if (!await this.#pool.release(s.id)) fault('not_found');
      return {commit:() => ({receipt:receipt(x,'completed',{evidence:{
        kind:'process_exit', entity_id:s.id, revision:alias(s.id,x.request_id),
      }}), occupancy:'detached_idle'})};
    }
    fault('unsupported_capability');
  }

  async #route(peer, x, context) {
    const {signal} = context;
    if (this.#closing) fault('gateway_unavailable');
    checkDeadline(signal);
    const {op, target, body} = x;
    // Keep verification inside the reply boundary. A missing path or an
    // invalid installation must not tear down a healthy Gateway connection.
    const catalog = op === 'catalog.list' || op === 'catalog.search';
    if (!catalog) this.install.verify?.(x);
    const manifest = this.capabilities;
    if (!manifest.operations[op]?.enabled) fault('unsupported_capability');
    if (op !== 'message.submit' && Object.keys(x.resources ?? {}).length) fault('unsupported_semantics');
    if (op === 'host.describe') return {hosts:[manifest], failures:[]};
    if (target.host_ref && target.host_ref !== this.install.host) fault('grant_denied');
    if (op === 'request.lookup') return this.#lookup(peer, x);
    if (catalog) return this.#catalog(peer, body);
    const open = op === 'session.create' || op === 'session.bind';
    const write = open ? op === 'session.create' || body.mode === 'continue' : isWrite(op);
    const ws = this.#workspace(peer, target.workspace_id, write, op === 'session.create' || op === 'session.fork_latest');
    const check = () => {
      if (x.if_match && x.if_match.profile_epoch !== manifest.profile_epoch) fault('stale_revision');
    };
    if (open) return this.#decide(peer, x, body.native_handle, signal, () => {
      check();
      return this.#open(peer, x, ws.root, context);
    });

    const b = this.#journal.find('binding', this.install.host, peer, target.session_id);
    if (!b || b.workspace !== target.workspace_id) fault('grant_denied');
    const s = this.#session(b.id, ws.root);
    if (s.workspace !== b.workspace) fault('grant_denied');
    const writable = ws.write.includes(peer) && b.mode === 'continue' && x.route?.mode === 'continue';
    const sessionOperations = this.#profile(s).operations;
    const available = () => {
      if (!sessionOperations[op]?.enabled || x.requires?.some(name => !sessionOperations[name]?.enabled))
        fault('unsupported_capability');
    };
    if (write) {
      if (!writable) fault('grant_denied');
      // A native steer may wait for the current turn. Cancellation targets
      // its exact peer, turn and attempt and must not wait behind that write.
      const lock = op === 'attempt.cancel' ? undefined : s.id;
      return this.#decide(peer, x, lock, signal, () => {
        check();
        available();
        return this.#mutate(peer, x, s, context);
      });
    }
    available();
    if (x.route?.import === true && ['history.page','sync.snapshot','sync.pull'].includes(op)) {
      if (s.nativeRange) {
        if (s.inventoryMissing || s.uncertain || s.active) fault('history_unavailable');
        if (this.#locks.has(s.id)) fault('session_busy');
        this.#locks.add(s.id);
        let slot;
        try {
          const verify=()=>{
            checkDeadline(signal);
            if(this.#closing || this.#workspace(peer,target.workspace_id,false,false).root!==s.root)
              fault('grant_denied');
            slot?.range?.check();
          };
          slot=await this.#attach(s,{...context,readOnly:true,allowRange:x.route.native_window===4});
          verify();
          if (slot.range) {
            const scope=alias(s.id,peer,s.workspace,x.route.view_id,slot.range.epoch);
            const range=slot.range;
            const page=await recentWindow(x,{
              scope,check:verify,
              load:()=>this.#journal.find('zcode-window',scope),
              save:data=>this.#journal.remember(data,'zcode-window',scope),
              read:async cursor=>{
                const {messages,next}=await range.read(cursor);
                const records=messages.flatMap(({rowId,role,text,guide})=>{
                  if (identifier(guide) && this.#journal.find('zcode-guide',s.id,guide)?.guided) return [];
                  if (Buffer.byteLength(text)>384*1024) fault('payload_too_large');
                  const id=alias(s.id,'resident',rowId);
                  return [record(id,'message.committed',id,{message_id:id,role,blocks:textBlocks(id,text)})];
                });
                return {records,next};
              },
            });
            verify();
            return toolView(page,writable);
          }
        } finally {
          try {
            if(slot) await this.#pool.discard(slot);
            checkDeadline(signal);
            if(this.#closing || this.#workspace(peer,target.workspace_id,false,false).root!==s.root)
              fault('grant_denied');
          }
          finally {this.#locks.delete(s.id);this.#notify(s.id)}
        }
      }
      if (s.nativeTail && !this.#source(s)) {
        if (s.inventoryMissing || s.uncertain || s.active) fault('history_unavailable');
        if (this.#locks.has(s.id)) fault('session_busy');
        this.#locks.add(s.id);
        try {
          const slot=await this.#attach(s,{...context,readOnly:true});
          await this.#pool.discard(slot);
          checkDeadline(signal);
          const current=this.#workspace(peer,target.workspace_id,false,false);
          if(current.root!==s.root || this.#closing) fault('grant_denied');
        } finally {
          this.#locks.delete(s.id);
          this.#notify(s.id);
        }
      }
      return toolView(this.#journal.history(s, x.route, op, body, this.#source(s)), writable);
    }
    const run = this.#active.get(s.id);
    if (op === 'live.baseline') return run
      ? toolView(run.window.baseline(run.interactions.summary, writable && run.peer === peer ? run.interactions.ids : []), writable)
      : idle();
    if (op === 'live.pull') {
      if (!run) return {rebaseline_required:true, reason:'turn_ended'};
      const frames = await run.window.wait(body, signal);
      const current = this.#workspace(peer, target.workspace_id, false, false);
      return toolView(frames, writable && current.write.includes(peer));
    }
    if (op === 'state.read' || op === 'state.wait') {
      if (body.keys?.some(k => !sessionOperations[op].kinds.includes(k))) fault('unsupported_capability');
      const state = this.#state(s, writable, peer);
      if (op !== 'state.wait' || state.revision !== body.after || state.state !== 'busy' ||
          state.pending_interactions_summary.blocking) return state;
      await this.#wait(s.id, signal, body.timeout_ms);
      this.#workspace(peer, s.workspace, writable);
      return this.#state(this.#session(s.id, ws.root), writable, peer);
    }
    if (op === 'interaction.read') {
      const owner = run ?? this.#pool.get(s.id)?.pending;
      if (!writable || (owner && owner.peer !== peer)) fault('grant_denied');
      return {pending:(owner?.interactions.cards ?? []).filter(c =>
        !body.interaction_id || c.interaction_id === body.interaction_id)};
    }
    if (op === 'changes.summary' || op === 'changes.diff') return readChanges(this.#journal, s, x);
    if (['model.list','permission.list','mode.list','input.candidates'].includes(op)) {
      const slot = this.#pool.get(s.id);
      if (op === 'model.list' && !body.page && !run && slot?.session && slot.driver.waitForModels) {
        await slot.driver.waitForModels(signal);
        checkDeadline(signal);
        if (this.#closing) fault('gateway_unavailable');
        const grant = this.#workspace(peer, s.workspace, writable);
        if (this.#pool.get(s.id) !== slot) fault('stale_revision');
        return directory(this.install.agent, this.#session(s.id, grant.root), true, op, body);
      }
      const result = directory(this.install.agent, s, !!slot?.session, op, body);
      if (op === 'mode.list' && !sessionOperations['mode.select']?.enabled)
        for (const item of result.items) item.selectable = false;
      return result;
    }
    fault('unsupported_capability');
  }

  async exchange(peer, value, signal, deadlineMs) {
    const x = exchange(value);
    const task = respond(x, async () => {
      try { return await this.#route(peer, x, {signal, deadlineMs}); }
      catch (err) {
        if (err instanceof Rejection) throw err;
        fault(codeOf(err));
      }
    });
    this.#operations.add(task);
    try { return await task; }
    finally { this.#operations.delete(task); }
  }

  async close() {
    this.#closing = true;
    for (const id of this.#signals.keys()) this.#notify(id);
    for (const run of this.#active.values()) run.cancel();
    this.abortInventory();
    this.#pool.abort();
    await Promise.allSettled([...this.#operations, this.#scanning]);
    await Promise.allSettled([...this.#active.values()].map(run => run.done));
    try { await this.#pool.close(); }
    finally { this.#sources.clear(); this.#journal.close(); }
  }
}
