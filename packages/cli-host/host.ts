import {sameWorkspace} from '@rovewire-labs/common/workspace';
import {claudeHistory,antigravityHistory,type NativeThread} from './native-history.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Installation } from './installation.js';
import { Journal, type Decision, type Session } from './journal.js';
import { idle, TurnWindow } from '@rovewire-labs/common/live-window';
import { lanes, manifest, reads } from '@rovewire-labs/common/manifest';
import {
  alias, entry, exchange, isWrite, receipt, Rejection, respond, row, status,
  type LocalExchange, type Row,
} from '@rovewire-labs/common/session-exchange';

export type RunTurn = (options: {
  executable: string; cwd: string; env: NodeJS.ProcessEnv; prompt: string;
  permissionMode?: string; onPermissionMode?: (mode: string) => void;
  model?: string; conversationId?: string; signal: AbortSignal;
  onText: (delta: string) => void; onConversation: (id: string) => void;
}) => Promise<{ conversationId: string; text: string; model?: string }>;

type Binding = { session: string; workspace: string; mode: string };
type Active = {
  peer: string; abort: AbortController; window: TurnWindow; done: Promise<void>;
};
const maximumWriters = 4;
const maximumText = 64 * 1024;
const head = (s: Session) => alias(s.id, s.sequence);
const occupancy = (s: Session) => s.uncertain ? 'external_unknown' : s.active ? 'managed_active' : 'detached_idle';
const stateKinds = ['session.state', 'session.controls', 'session.permissions'];

function permissionItems(name: string) {
  const modes = name === 'claude-code' ? [
    ['manual', 'Manual', '由 Claude Code 判断哪些工具需要确认。'],
    ['acceptEdits', 'Accept edits', '自动允许文件编辑，其他操作仍按宿主规则处理。'],
    ['plan', 'Plan', '先调研和制定计划，限制修改。'],
    ['dontAsk', "Don't ask", '拒绝需要询问的工具调用。'],
    ['auto', 'Auto', '由宿主自动评估工具风险，需要宿主和账号支持。'],
    ['bypassPermissions', 'Bypass permissions', '跳过工具权限确认，仅用于可信隔离环境。'],
  ] : [
    ['request-review', 'Request review', '按 Antigravity 的审核规则执行。'],
    ['always-proceed', 'Always proceed', '跳过权限确认，仅用于可信环境。'],
  ];
  modes.unshift(['default', 'Host default', '清除本会话的选择，下一回合使用宿主默认设置，随后显示宿主报告的实际模式。']);
  return modes.map(([id, label, description]) => ({ id, label, description, selectable: true }));
}

function permissions(s: Session) {
  const preset_id = s.permissionMode ?? s.observedMode ?? 'default';
  // The revision guards the session selection. Observing the inherited mode
  // on the next turn changes the label but does not write a new selection.
  const revision = s.permissionRevision ?? alias(s.id, s.permissionMode ?? 'default');
  return { preset_id, revision, live: true,
    sandbox: null, approval_policy: null, approvals_reviewer: null,
    source: s.observedMode === preset_id ? 'effective' : s.permissionMode ? 'cached' : 'unknown' };
}

export class Host {
  readonly capabilities;
  private readonly journal: Journal;
  private readonly writers = new Map<string, Active>();
  private closing = false;

  constructor(readonly install: Installation, private readonly runTurn: RunTurn) {
    this.journal = new Journal(join(install.state, alias(install.name, install.host, install.home) + '.sqlite'));
    const models = Boolean(install.models?.length);
    this.capabilities = manifest({
      host: install.host, version: install.version, adapter: '0.0.1', content: ['text'],
      enabled: [...reads, 'permission.list', 'permission.select', 'session.create', 'message.submit', 'attempt.cancel', ...(models ? ['model.list','model.select'] : [])],
      features: { 'message.submit': lanes(), 'state.read': { kinds: models ? [...stateKinds,'session.model'] : stateKinds },
        'permission.select': { scopes: ['session'] },
        'model.select': { scopes: ['session'] } },
    });
  }

  private readonly discovered = new Map<string,NativeThread>();
  get busy(){return this.writers.size>0}
  async discoverHistory() {
    const roots=new Set(Object.values(this.install.workspaces).map(w=>w.root));
    if(!roots.size)return;
    const items=this.install.name==='antigravity'?await antigravityHistory(this.install,roots):claudeHistory(this.install.home,roots,this.install.env.CLAUDE_CONFIG_DIR);
    for(const [workspace,ws] of Object.entries(this.install.workspaces)){
      const known=new Map(Array.from(this.journal.sessions(ws.root))
        .filter(s=>s.workspace===workspace).map(s=>[s.native,s]));
      for(const item of items){
        if(!sameWorkspace(item.cwd,ws.root))continue;
        const previous=known.get(item.id);
        if(previous){
          // The installation's journal survives changes to the host generation.
          if(!previous.sequence)this.discovered.set(previous.id,item);
          continue;
        }
        const id=alias(this.install.host,workspace,item.id);
        this.discovered.set(id,item);
        const session={id,native:item.id,workspace,root:ws.root,title:item.title,sequence:0};
        this.journal.save(session);
        known.set(item.id,session);
      }
    }
  }

  private async loadHistory(id:string,root:string){
    const session=this.journal.session(id,root);
    if(!session.native||session.sequence)return;
    const item=this.discovered.get(id);
    if(!item||!sameWorkspace(item.cwd,root)||item.id!==session.native)throw new Rejection('history_unavailable');
    const messages=await item.read();
    this.journal.atomic(()=>{
      const fresh=this.journal.session(id,root);
      if(fresh.sequence)return;
      for(const message of messages)this.journal.message(fresh,message.role,message.text);
      this.journal.save(fresh);
    });
    this.discovered.delete(id);
  }

  private workspace(peer: string, key: string) {
    const ws = Object.hasOwn(this.install.workspaces, key) && this.install.workspaces[key];
    if (!ws || !ws.read.includes(peer)) throw new Rejection('grant_denied');
    return ws;
  }

  private binding(peer: string, key: string, workspace: string) {
    const b = this.journal.find<Binding>('binding', peer, key);
    if (!b || b.workspace !== workspace) throw new Rejection('grant_denied');
    return b;
  }

  async exchange(peer: string, value: unknown, signal?: AbortSignal) {
    const x = exchange(value);
    return respond(x, async () => {
      if (this.closing || signal?.aborted) throw new Rejection('gateway_unavailable');
      if (x.resources && Object.keys(x.resources).length) throw new Rejection('unsupported_semantics');
      const { op, target, body } = x;
      if (!this.capabilities.operations[op]?.enabled) throw new Rejection('unsupported_capability');
      if (op === 'host.describe') return { hosts: [this.capabilities], failures: [] };
      if ('host_ref' in target && target.host_ref !== this.install.host) throw new Rejection('grant_denied');
      if (x.if_match && x.if_match.profile_epoch !== this.capabilities.profile_epoch) throw new Rejection('stale_revision');
      if (op === 'request.lookup') {
        const prior = this.journal.find<Decision>('receipt', peer, String(body.original_request_id));
        if (!prior) return { found: false };
        this.workspace(peer, prior.workspace);
        if (prior.digest !== x.route?.digest || !prior.binding || prior.binding !== x.route?.session) {
          throw new Rejection('conflict');
        }
        return { found: true, receipt: prior.result.receipt, result: prior.result };
      }
      if (op === 'catalog.list' || op === 'catalog.search') return this.catalog(peer, x);

      const workspace = target.workspace_id;
      const ws = this.workspace(peer, workspace);
      const open = op === 'session.create' || op === 'session.bind';
      const write = open ? op === 'session.create' || body.mode === 'continue'
        : isWrite(op);
      if (write && !ws.write.includes(peer) || op === 'session.create' && !ws.create.includes(peer)) {
        throw new Rejection('grant_denied');
      }

      if(op==='session.bind')await this.loadHistory(String(body.native_handle),ws.root);
      if (open) return this.decide(peer, x, () => this.open(peer, x, ws.root));
      const binding = this.binding(peer, target.session_id, workspace);
      const writable = ws.write.includes(peer) && binding.mode === 'continue' && x.route?.mode === 'continue';
      if (write && !writable) throw new Rejection('grant_denied');
      const session = this.journal.session(binding.session, ws.root);
      const writer = this.writers.get(session.id);
      if (x.route?.import === true && ['history.page', 'sync.snapshot', 'sync.pull'].includes(op)) {
        return this.journal.history(session, x.route);
      }
      if (op === 'live.baseline') return writer?.window.baseline() ?? idle();
      if (op === 'live.pull') {
        if (!writer) return { rebaseline_required: true, reason: 'turn_ended' };
        return writer.window.wait(body, signal);
      }
      const provider_id = this.install.name;
      const choices = this.install.models ?? [];
      const current = () => {
        const model_id = session.model ?? this.install.env.ANTHROPIC_MODEL ?? null;
        return { provider_id, model_id, revision: alias(session.id, model_id),
          source: model_id ? 'cached' : 'unknown', thinking_level: null, reasoning_effort: null };
      };
      if (op === 'model.list') return {
        providers: [{ provider_id, label: provider_id, configured: true, is_default: true }],
        models: choices.map(model_id => ({ provider_id, model_id, label: model_id, available: true, efforts: [] })),
        has_more: false, failures: [],
      };
      if (op === 'model.select') return this.decide(peer, x, () => {
        if (writer || session.uncertain) throw new Rejection('session_busy');
        if (x.if_match?.entity_revision !== current().revision) throw new Rejection('stale_revision');
        if (body.scope !== 'session' || body.provider_id !== provider_id ||
            typeof body.model_id !== 'string' || !choices.includes(body.model_id)) throw new Rejection('model_unavailable');
        session.model = body.model_id;
        this.journal.save(session);
        return { result: { receipt: receipt(x, 'completed'), scope_effect: 'session',
          current: current(), revision: current().revision } };
      });
      if (op === 'permission.list') {
        return { items: permissionItems(provider_id), current: permissions(session), has_more: false };
      }
      if (op === 'permission.select') return this.decide(peer, x, () => {
        if (writer || session.uncertain) throw new Rejection('session_busy');
        if (x.if_match?.entity_revision !== permissions(session).revision) throw new Rejection('stale_revision');
        const id = row(body.selection) ? body.selection.preset_id : undefined;
        if (body.scope !== 'session' || typeof id !== 'string' ||
            !permissionItems(provider_id).some(item => item.id === id && item.selectable)) {
          throw new Rejection('unsupported_semantics');
        }
        if (id === 'default') delete session.permissionMode;
        else session.permissionMode = id;
        delete session.observedMode;
        session.permissionRevision = alias(session.id, peer, x.request_id, id);
        this.journal.save(session);
        const current = permissions(session);
        return { result: { receipt: receipt(x, 'completed'), scope_effect: 'session',
          current, revision: current.revision } };
      });
      if (op === 'state.read') {
        if (Array.isArray(body.keys) && body.keys.some(key => !(this.capabilities.operations['state.read']?.kinds as string[]).includes(key))) {
          throw new Rejection('unsupported_capability');
        }
        const own = writer && writer.peer === peer && writable;
        return status(this.capabilities, head(session), occupancy(session), writable && !session.uncertain, { permissions: permissions(session), ...(choices.length && { model: current() }) }, {
          ...(own ? { source: 'panel', can_cancel: true, active_attempt_id: writer.window.attempt, turn_id: writer.window.turn } : {}),
        });
      }
      if (op === 'attempt.cancel') {
        return this.decide(peer, x, () => {
          if (!writer || writer.peer !== peer || writer.window.attempt !== body.attempt_id ||
              writer.window.turn !== x.if_match?.turn_id || writer.window.attempt !== x.if_match?.attempt_id) {
            throw new Rejection('stale_revision');
          }
          return {
            result: { receipt: receipt(x, 'accepted', { attempt_id: writer.window.attempt, turn_id: writer.window.turn }) },
            afterCommit: () => writer.abort.abort(),
          };
        });
      }
      if (op !== 'message.submit') throw new Rejection('unsupported_capability');
      return this.decide(peer, x, () => this.submit(peer, x, session));
    });
  }

  private catalog(peer: string, x: LocalExchange) {
    const { body } = x;
    const offset = Number(body.page ?? 0);
    const limit = Math.min(64, Number(body.limit ?? 50));
    const query = String(body.query ?? '').toLowerCase();
    if (!Number.isSafeInteger(offset) || offset < 0 || String(offset) !== (body.page ?? '0')) {
      throw new Rejection('stale_cursor');
    }
    const sessions = [];
    const workspaces = [];
    let count = 0;
    for (const [key, ws] of Object.entries(this.install.workspaces)) {
      if (!ws.read.includes(peer) || Array.isArray(body.workspace_ids) && !body.workspace_ids.includes(key)) continue;
      workspaces.push({ workspace_id: key, label: key });
      if (sessions.length > limit) continue;
      for (const s of this.journal.sessions(ws.root)) {
        if (s.workspace !== key || !s.title.toLowerCase().includes(query)) continue;
        if (count++ < offset) continue;
        sessions.push(entry(s.id, key, s.title, s.uncertain || !ws.write.includes(peer), occupancy(s)));
        if (sessions.length > limit) break;
      }
    }
    if (offset > count) throw new Rejection('stale_cursor');
    const more = sessions.length > limit;
    return { sessions: sessions.slice(0, limit), workspaces, has_more: more, ...(more ? { next: String(offset + limit) } : {}) };
  }

  // The receipt, local binding and admission are committed in one transaction.
  // A native process can only start after commit and can never start on replay.
  private decide(peer: string, x: LocalExchange, create: () => { result: Row; afterCommit?: () => void }) {
    const digest = typeof x.route?.digest === 'string' ? x.route.digest : alias(x);
    const prior = this.journal.find<Decision>('receipt', peer, x.request_id);
    if (prior) {
      if (digest !== prior.digest || prior.workspace !== x.target.workspace_id || prior.binding !== x.route?.session) {
        throw new Rejection('conflict');
      }
      return prior.result;
    }
    const decision = this.journal.atomic(() => {
      const next = create();
      this.journal.remember({
        digest, result: next.result, workspace: x.target.workspace_id, binding: x.route?.session,
      }, 'receipt', peer, x.request_id);
      return next;
    });
    decision.afterCommit?.();
    return decision.result;
  }

  private open(peer: string, x: LocalExchange, root: string) {
    const workspace = x.target.workspace_id;
    const create = x.op === 'session.create';
    const mode = create ? 'continue' : String(x.body.mode);
    if (create && (x.body.provider_id || x.body.model_id ||
        row(x.body.profile) && Object.keys(x.body.profile).length > 0)) throw new Rejection('unsupported_semantics');
    const session: Session = create
      ? { id: randomUUID(), root, workspace, title: 'New conversation', sequence: 0 }
      : this.journal.session(String(x.body.native_handle), root);
    if (session.workspace !== workspace) throw new Rejection('grant_denied');
    if (session.uncertain && mode !== 'read') throw new Rejection('outcome_unknown');
    if (create) this.journal.save(session);
    const bindingId = alias(peer, session.id, workspace, mode);
    this.journal.remember({ session: session.id, workspace, mode }, 'binding', peer, bindingId);
    return { result: {
      receipt: receipt(x), session_id: session.id, binding_id: bindingId, mode,
      session: entry(session.id, workspace, session.title, mode === 'read', occupancy(session)),
      // The journal commits this session and binding before reply, even before the first native turn.
      manifest: this.capabilities, view_id: alias(session.id, peer), persisted: true, head: head(session),
    } };
  }

  private submit(peer: string, x: LocalExchange, s: Session) {
    const { content, mode, client_message_id: client } = x.body;
    if (mode !== 'start' || !Array.isArray(content) || content.length !== 1 ||
        content[0]?.type !== 'text' || typeof content[0].text !== 'string' || !content[0].text.trim() ||
        x.body.acknowledged_queue_revision !== undefined) throw new Rejection('unsupported_semantics');
    const prompt: string = content[0].text;
    if (Buffer.byteLength(prompt) > maximumText) throw new Rejection('payload_too_large');
    if (s.uncertain) throw new Rejection('outcome_unknown');
    if (s.active || this.writers.has(s.id)) throw new Rejection('session_busy');
    if (x.if_match?.head !== head(s)) throw new Rejection('stale_revision');
    if (this.writers.size >= maximumWriters) throw new Rejection('backpressure');

    const attempt = randomUUID();
    const turn = randomUUID();
    if (s.sequence === 0) s.title = Array.from(prompt.trim().replace(/[\s\x00-\x1f\x7f-\x9f]+/gu, ' ')).slice(0, 64).join('');
    s.active = turn;
    this.journal.event(s, 'turn.changed', turn, { turn_id: turn, status: 'running' });
    this.journal.message(s, 'user', prompt, String(client));
    this.journal.save(s);
    const accepted = receipt(x, 'accepted', { client_message_id: client, attempt_id: attempt, turn_id: turn });
    return {
      result: { receipt: accepted },
      afterCommit: () => {
        const writer = { peer, abort: new AbortController(), window: new TurnWindow(attempt, turn), done: Promise.resolve() };
        this.writers.set(s.id, writer);
        writer.done = this.execute(writer, s, prompt);
      },
    };
  }

  private async execute(writer: Active, session: Session, prompt: string) {
    let outcome: 'completed' | 'failed' | 'interrupted' | 'unknown' = 'unknown';
    let gap: 'authentication' | 'provider_ineligible' | undefined;
    let bytes = 0;
    let text = '';
    try {
      const result = await this.runTurn({
        executable: this.install.exe, cwd: session.root, env: this.install.env,
        ...(session.permissionMode && { permissionMode: session.permissionMode }),
        onPermissionMode: mode => { session.observedMode = mode; },
        ...(session.model && { model: session.model }),
        prompt, signal: writer.abort.signal,
        ...(session.native ? { conversationId: session.native } : {}),
        onConversation: id => {
          if (!id || session.native && session.native !== id) throw new Rejection('outcome_unknown');
          session.native = id;
          this.journal.save(session);
        },
        onText: delta => {
          bytes += Buffer.byteLength(delta);
          if (bytes > maximumText) throw new Rejection('outcome_unknown');
          text += delta;
          writer.window.text(writer.window.turn, 'text', delta);
        },
      });
      if (session.native && session.native === result.conversationId && result.text === text) outcome = 'completed';
    } catch (error) {
      const code = row(error) ? error.code : undefined;
      if (code === 'cancelled') outcome = 'interrupted';
      if (code === 'authentication' || code === 'provider_ineligible') gap = code;
      if (gap || code === 'execution_failed') outcome = 'failed';
    }
    try {
      this.journal.atomic(() => {
        if (outcome === 'completed') this.journal.message(session, 'assistant', text);
        if (gap) {
          this.journal.event(session, 'gap.recorded', writer.window.turn, {
            code: gap, path: '/assistant', disposition: 'not_recorded', required: false, recoverable: gap === 'authentication',
          });
        }
        this.journal.end(session, outcome);
      });
    } catch {
      // Durable state still identifies the interrupted writer. Recovery fences it.
      this.closing = true;
    } finally {
      writer.window.close();
      this.writers.delete(session.id);
    }
  }

  async close() {
    this.closing = true;
    const active = [...this.writers.values()];
    for (const writer of active) writer.abort.abort();
    await Promise.all(active.map(writer => writer.done));
    this.journal.close();
  }
}
