import { SessionPreview } from './session-preview.js';
import { createHash, randomUUID } from 'node:crypto';
import { dshSubmissionScope, GatewayTransport } from '@rovewire-labs/common/gateway-transport';
import { GatewayError } from '@rovewire-labs/common/gateway-wire';
import { isRecord, type JsonValue } from '@rovewire-labs/common/json';
import type { RemoteUiSettingsController } from './remote-ui.js';

type Fields = Record<string, JsonValue>;
type Session = { host: string; workspace: string; handle: string; title: string; mode: 'continue' | 'read' };
type Open = {head:string;current:Fields;epoch:string; features: Set<string>; preview?: SessionPreview; live: boolean; scope: string; target: Fields; session: Session; mode: string;
  attachmentLimits: ReturnType<typeof attachmentLimits>; uploads: Map<string, string>; resources: Map<string, string> };

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.length) throw new GatewayError('invalid_request', 'Missing session field');
  return value;
}
function fields(value: unknown): Fields {
  if (!isRecord(value)) throw new GatewayError('protocol_error', 'Invalid session record');
  return value as Fields;
}
function records(value: unknown): Fields[] {
  if (!Array.isArray(value)) throw new GatewayError('protocol_error', 'Missing session records');
  return value.map(fields);
}

const MIB = 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function attachmentLimits(manifest: Fields, mode: string) {
  const { content, limits } = manifest;
  if (mode === 'read' || !Array.isArray(content) || !isRecord(limits)) return null;
  const operations = fields(manifest.operations);
  for (const op of ['message.submit', 'resource.begin', 'resource.write', 'resource.finish']) {
    const rule = operations[op];
    if (!isRecord(rule) || rule.enabled !== true || !Array.isArray(rule.directions) || !rule.directions.includes('write')) return null;
  }
  const { kinds } = fields(operations['resource.begin']);
  const { modes } = fields(operations['message.submit']);
  if (!Array.isArray(kinds) || !Array.isArray(modes) || !modes.includes(mode)) return null;
  // transfer_count limits concurrent transfers. The composer sends resources sequentially.
  const { transfer_bytes: bytes, transfer_count: count } = limits;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 ||
      typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0) return null;
  const allowed = (kind: string) => content.includes(kind) && kinds.includes(kind);
  return { image: allowed('image'), file: allowed('file'), transferBytes: Math.min(8 * MIB, bytes) };
}

function checkAttachments(items: Fields[], limits: Open['attachmentLimits']) {
  function reject(code: GatewayError['code'], message: string): never {
    throw Object.assign(new GatewayError(code, message), { effect: 'none' });
  }
  if (items.length > 8) reject('payload_too_large', 'At most 8 attachments per message');
  let total = 0;
  for (const { bytes, media_type: media } of items) {
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
      reject('invalid_request', 'Invalid attachment size');
    }
    const image = typeof media === 'string' && IMAGE_TYPES.has(media);
    if (!limits || !(image ? limits.image : media === 'application/octet-stream' && limits.file)) {
      reject('unsupported_capability', 'This session does not accept this attachment type');
    }
    if (bytes > limits.transferBytes) reject('payload_too_large', 'Attachment exceeds the session transfer limit');
    total += bytes;
    if (total > 16 * MIB) reject('payload_too_large', 'Attachments exceed 16 MiB per message');
  }
}

/** Independent of the native DSH renderer. Keep cursor and resource identifiers as strings. */
export class ExchangeClient {
  constructor(readonly gateway: GatewayTransport) {}

  async call(op: string, target: Fields, body: Fields, requestId: string = randomUUID(), scope?: string, match?: Fields): Promise<Fields> {
    const reply = await this.gateway.hostExchange({ op, request_id: requestId, target, body, ...(match ? { if_match: match } : {}) },
      scope === undefined ? {} : { submissionScope: scope });
    const result = fields(reply.result);
    return reply.gaps === undefined ? result : { ...result, gaps: reply.gaps };
  }

  async scope(): Promise<string> {
    const scope = dshSubmissionScope(await this.gateway.connect());
    if (!scope) throw new GatewayError('authentication', 'Missing authenticated endpoint pair');
    return scope;
  }
}

function render(events: Fields[]): Fields[] {
  const rows: Fields[] = [];
  for (const e of events) {
    const p = fields(e.payload);
    const location: Fields = { cursor: string(e.cursor), occurredAt: Math.floor(Number(e.occurred_at) / 1000) };
    if (typeof p.task_id === 'string') location.taskId = p.task_id;
    if (e.kind === 'message.committed') {
      location.messageId = p.message_id ?? '';
      location.revision = e.entity_revision ?? '';
      const role = p.role === 'user' ? 'user' : 'agent';
      const parts = records(p.blocks);
      const text = parts.map(part => {
        if (part.kind === 'text') return stringOrEmpty(part.text);
        if (part.kind === 'image') return '[Image]';
        if (part.kind === 'file') return '[File]';
        if (part.kind === 'tool_call' || part.kind === 'reasoning') return '';
        return '[Unavailable]';
      }).join('');
      for (const part of parts) if (part.kind === 'reasoning' && typeof part.text === 'string') {
        rows.push({ ...location, kind: 'reasoning', text: part.text });
      }
      if (text || !parts.length) rows.push({ ...location, kind: role, text: text || '[Unavailable]' });
    } else if (e.kind === 'tool.changed' || e.kind === 'tool.result') {
      rows.push({ ...location, kind: 'tool', callId: p.call_id ?? '', name: p.name ?? 'Tool',
        status: p.status ?? 'unknown', summary: p.summary ?? '', hasDetail: false });
    } else if (e.kind === 'gap.recorded') rows.push({ ...location, kind: 'unavailable', eventKind: p.code ?? 'gap' });
  }
  return rows;
}
function stringOrEmpty(value: unknown): string { return typeof value === 'string' ? value : ''; }

/** Optional recent-window panel. It never acknowledges an ephemeral UI read as a durable replica. */
export class ExchangePanel {
  readonly revision = 3;
  readonly #client: ExchangeClient;
  readonly #targets = new Map<string, Session>();
  readonly #epochs=new Map<string,string>();
  readonly #workspaces = new Map<string, { host: string; workspace: string }>();
  readonly #open = new Map<string, Open>();
  #route?: { scope: string; token: string; changed: boolean };
  constructor(gateway: GatewayTransport, private readonly settings: RemoteUiSettingsController) {
    this.#client = new ExchangeClient(gateway);
  }
  // Negotiate before discovery. A route cannot silently change under an
  // in-flight command, even after the connection is re-established.
  private async route(discover = false) {
    const session = await this.#client.gateway.connect();
    const scope = dshSubmissionScope(session);
    if (!scope) throw new GatewayError('authentication', 'Missing authenticated endpoint pair');
    const r3 = session.capabilities.includes('host_session_v1_r3');
    if (!r3) {
      throw new GatewayError('unsupported_capability', 'Session protocol is unavailable');
    }
    if (this.#route?.scope === scope) return this.#route;
    if (this.#route && !discover) throw this.routeChanged();
    this.#targets.clear();
    this.#workspaces.clear();
    this.#open.clear();
    this.#route = { scope, token: randomUUID(), changed: !!this.#route };
    return this.#route;
  }

  private routeChanged() {
    return new GatewayError('outcome_unknown', 'Session route changed. Refresh the session list and reopen the session.');
  }

  failure(error: unknown): object {
    return { status: 'error', code: isRecord(error) ? error.code : 'execution_failed',
      message: error instanceof Error ? error.message : 'Host exchange failed' };
  }
  async state(): Promise<Record<string, unknown>> {
    const route = await this.route(true);
    const { scope, token: sessionRoute } = route;
    const description = await this.#client.call('host.describe', {}, {}, undefined, scope);
    const workspaces = new Map<string, { host: string; workspace: string }>();
    const targets = new Map<string, Session>();
    const groups = [];
    const sessions = [];
    for (const hostInfo of records(description.hosts)) {
      const host = string(hostInfo.host_ref);
      this.#epochs.set(host,string(hostInfo.profile_epoch));
      let page: string | undefined;
      const seen = new Set<string>();
      do {
        const data: Fields = await this.#client.call('catalog.list', { host_ref: host },
          { limit: 256, ...(page ? { page } : {}) }, undefined, scope);
        const available = records(data.workspaces);
        for (const w of available) {
          const workspace = string(w.workspace_id);
          const id = JSON.stringify([host, workspace]);
          if (workspaces.has(id)) continue;
          workspaces.set(id, { host, workspace });
          const features=fields(hostInfo.operations);
          groups.push({id,label:host+' / '+string(w.label),canRead:true,canContinue:true,canCreate:fields(features['session.create']).enabled===true});
        }
        for (const item of records(data.sessions)) {
          const handle = string(item.native_handle);
          const workspace = string(item.workspace_id);
          const title = stringOrEmpty(item.title) || 'Session';
          targets.set(handle, { host, workspace, handle, title, mode: item.read_only===false ? 'continue' : 'read' });
          sessions.push({ sessionId: handle, title, deviceId: host, workspaceId: JSON.stringify([host, workspace]),
            pending: item.state === 'busy' });
        }
        const next = data.has_more ? string(data.next) : undefined;
        if (next && (seen.has(next) || seen.size >= 4096)) throw new GatewayError('stale_cursor', 'Catalog did not advance');
        if (next) seen.add(next);
        page = next;
      } while (page);
    }
    const settings = await this.settings.read();
    if (this.#route !== route) throw this.routeChanged();
    this.#targets.clear();
    this.#workspaces.clear();
    for (const [k, v] of targets) this.#targets.set(k, v);
    for (const [k, v] of workspaces) this.#workspaces.set(k, v);
    return { sessionRoute, device: { id: scope, label: 'Rovewire', workspaces: groups }, presets: [], settings,
      r3Sessions: true, hostStatus: { kind: 'ready' }, sessions };
  }

  async action(body: Record<string, unknown>): Promise<object> {
    const route = await this.route();
    const { scope } = route;
    // Older callers did not echo a route token. Accept them only until the
    // first route change, never against a newly negotiated reader.
    if (this.#route !== route || ((route.changed || body.sessionRoute !== undefined) && body.sessionRoute !== route.token)) {
      throw this.routeChanged();
    }
    let key = stringOrEmpty(body.sessionId);
    if (body.type === 'open' || body.type === 'create') {
      let session: Session;
      let opened: Fields;
      if (body.type === 'create') {
        const w = this.#workspaces.get(string(fields(body.selection).workspaceId));
        if (!w) throw new GatewayError('not_found', 'Unknown workspace');
        opened = await this.#client.call('session.create', { host_ref: w.host, workspace_id: w.workspace }, {profile:{}},undefined,scope,{profile_epoch:this.#epochs.get(w.host)!});
        key = string(fields(opened.session).native_handle);
        session = { ...w, handle: key, title: 'Session', mode: 'continue' };
      } else {
        const selection = this.#targets.get(key);
        if (!selection) throw new GatewayError('not_found', 'Unknown session');
        session = selection;
        opened = await this.#client.call('session.bind', { host_ref: session.host, workspace_id: session.workspace },
          {native_handle:key,mode:session.mode},undefined,scope,{profile_epoch:this.#epochs.get(session.host)!});
      }
      const binding=opened,profile=fields(opened.manifest);
      const features=new Set(Object.entries(fields(profile.operations)).filter(([,value])=>fields(value).enabled).map(([name])=>name));
      const mode=session.mode==='continue'&&features.has('message.submit')?'start':'read';
      const target={session_id:string(binding.session_id),binding_id:string(binding.binding_id)};
      const live=features.has('live.baseline');
      const entry:Open={head:string(opened.head),current:{},epoch:string(profile.profile_epoch),features, live, scope, target, session, mode,
        attachmentLimits: attachmentLimits(profile, mode), uploads: new Map(), resources: new Map() };
      if (this.#route !== route) throw this.routeChanged();
      const view = await this.view(key, entry);
      if (this.#route !== route) throw this.routeChanged();
      this.#open.set(key, entry);
      // Keep catalog routing separate from the durable Core session identity.
      return { status: 'ok', view, submissionSessionId: target.session_id, features: [...features], submissionScope: scope,
        summary: { sessionId: key, deviceId: session.host,
        workspaceId: JSON.stringify([session.host, session.workspace]), title: session.title, pending: view.running } };
    }
    const entry = this.#open.get(key);
    if (!entry || scope !== entry.scope) throw new GatewayError('not_found', 'Open the session on this connection');
    if (body.submissionSessionId !== undefined && body.submissionSessionId !== entry.target.session_id) {
      throw this.routeChanged();
    }
    const call=(op:string,input:Fields,id?:string)=>{
      const match:Fields={profile_epoch:entry.epoch};
      if(['command.invoke','session.fork','context.compact'].includes(op))match.head=entry.head;
      if(op==='attempt.cancel')Object.assign(match,{attempt_id:input.attempt_id,turn_id:fields(entry.current.controls).turn_id});
      if(op==='model.select')match.entity_revision=string(fields(entry.current.model).revision);
      return this.#client.call(op,op==='request.lookup'?{}:entry.target,input,id,entry.scope,id?match:undefined);
    };
    if (body.type === 'sync') return { status: 'ok', view: await this.view(key, entry) };
    if (body.type === 'history') {
      const result = await call('history.page', { before: string(body.before), through: string(body.through), limit: 50 });
      return { status: 'ok', rows: render(records(result.records)), cut: result.cut, next: result.next };
    }
    if (body.type === 'models') return { status: 'ok', ...await call('model.list', body.page ? { page: string(body.page) } : {}) };
    if (body.type === 'inputCandidates') {
      const result = await call('input.candidates', { kind: string(body.kind), query: stringOrEmpty(body.query) });
      return { status: 'ok', candidates: result.items };
    }
    if (scope !== body.submissionScope) throw new GatewayError('invalid_request', 'Session endpoints changed');
    if (body.type === 'controls' || body.type === 'interactions') {
      const stateKey = body.type === 'controls' ? 'session.controls' : 'session.interactions';
      const result = await this.#client.call('state.read', entry.target, { keys: [stateKey] }, undefined, scope,
        { profile_epoch: entry.epoch });
      return { status: 'ok', ...result };
    }
    if (body.type === 'control') {
      const op = string(body.operation);
      if (!['interaction.respond', 'attempt.retry', 'session.archive', 'session.clone', 'agent.list', 'agent.start',
        'agent.send', 'agent.interrupt', 'job.list', 'job.cancel', 'plan.update', 'extension.invoke'].includes(op) ||
          !entry.features.has(op)) throw new GatewayError('unsupported_capability', 'Unavailable session control');
      const input = fields(body.input);
      const read = op === 'agent.list' || op === 'job.list';
      const match = op === 'interaction.respond' ? { interaction_revision: string(input.revision) } :
        op === 'plan.update' ? { entity_revision: string(input.revision) } : undefined;
      const result = await this.#client.call(op, entry.target, input, read ? undefined : string(body.requestId), scope,
        { profile_epoch: entry.epoch, ...match });
      return { status: 'ok', ...result };
    }
    if (body.type === 'attachmentChunk') {
      if (entry.mode === 'read') throw new GatewayError('grant_denied', 'Read-only session');
      const a = fields(body.attachment);
      checkAttachments([a], entry.attachmentLimits);
      const hash = string(a.sha256);
      const data = typeof body.data === 'string' ? body.data : '';
      const offset = body.offset;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || data.length > 44000) {
        throw new GatewayError('invalid_request', 'Invalid attachment chunk');
      }
      const kind = string(a.media_type).startsWith('image/') ? 'image' : 'file';
      const tag = JSON.stringify([a.transfer_id, hash, a.name, a.media_type, a.bytes]);
      const transfer = (op: string, data: Fields) => this.#client.gateway.transfer(op, data, scope);
      if (entry.resources.has(tag)) return { status: 'ok', nextOffset: offset + Buffer.from(data, 'base64').length };
      let delivered = false;
      if (!entry.uploads.has(tag)) {
        const result = await transfer('begin', { transfer_id: string(a.transfer_id), kind, media_type: string(a.media_type), bytes: String(a.bytes), name: string(a.name), sha256: hash });
        delivered = result.offset === String(a.bytes);
        entry.uploads.set(tag, string(result.upload_id));
      }
      const upload_id = string(entry.uploads.get(tag));
      const publish = async () => {
        entry.uploads.delete(tag);
        const finished = await transfer('finish', { upload_id });
        const resource_id = string(finished.resource_id);
        await transfer('grant', { ...entry.target, resource_id });
        entry.resources.set(tag, resource_id);
      };
      if (delivered) {
        await publish();
        return { status: 'ok', nextOffset: offset + Buffer.from(data, 'base64').length };
      }
      const chunk_sha256 = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex');
      const nextOffset = data ? Number((await transfer('write', { upload_id, data, offset: String(offset), chunk_sha256 })).next_offset) : 0;
      if (nextOffset === a.bytes) await publish();
      return { status: 'ok', nextOffset };
    }
    const id = string(body.requestId);
    if (body.type === 'queueUpdate') {
      const update: Fields = { action: string(body.action), item_id: string(body.itemId) };
      if (body.content !== undefined) update.content = records(body.content);
      return { status: 'ok', ...await this.#client.call('queue.update', entry.target, update, id, entry.scope,
        {profile_epoch:entry.epoch,queue_revision:string(body.queueRevision)}) };
    }
    if (body.type === 'compact') return { status: 'ok', ...await call('context.compact',
      body.instructions === undefined ? {} : { instructions: string(body.instructions) }, id) };
    if (body.type === 'command') {
      if (body.arguments !== undefined && typeof body.arguments !== 'string') {
        throw new GatewayError('invalid_request', 'Expected text arguments');
      }
      return { status: 'ok', ...await call('command.invoke',
        { command_id: string(body.commandId), arguments: body.arguments ?? '' }, id) };
    }
    if (body.type === 'rename') {
      const result = await call('session.rename', { title: string(body.title) }, id);
      entry.session.title = string(result.title);
      return { status: 'ok', ...result };
    }
    if (body.type === 'resume') return { status: 'ok', ...await call('session.resume', {}, id) };
    if (body.type === 'selectModel') return { status: 'ok',
      ...await call('model.select', {scope:'session',...fields(body.model)}, id) };
    if (body.type === 'fork') return { status: 'ok',
      ...await call('session.fork', { anchor: fields(body.anchor), allow_migration: false }, id) };
    if (body.type === 'cancel') return { status: 'ok',
      ...await call('attempt.cancel', { attempt_id: string(body.attemptId) }, id) };
    let receipt: Fields;
    if (body.type === 'submit') {
      if (entry.mode === 'read') throw new GatewayError('grant_denied', 'Read-only session');
      const content: Fields[] = [{ id: 'text', type: 'text', text: string(body.prompt) }];
      const attachments = records(body.attachments ?? []);
      checkAttachments(attachments, entry.attachmentLimits);
      // Executor input requires images before files. Stable-sort the local copy before assigning part IDs.
      attachments.sort((a, b) => Number(a.media_type === 'application/octet-stream') - Number(b.media_type === 'application/octet-stream'));
      for (const a of attachments) {
        const tag = JSON.stringify([a.transfer_id, a.sha256, a.name, a.media_type, a.bytes]);
        content.push({ id: String(content.length), type: string(a.media_type).startsWith('image/') ? 'image' : 'file',
          resource_id: string(entry.resources.get(tag)) });
      }
      const mode = body.mode === undefined ? entry.mode : string(body.mode);
      const match={profile_epoch:entry.epoch,head:entry.head,...(body.attemptId===undefined?{}:{attempt_id:string(body.attemptId),turn_id:string(fields(entry.current.controls).turn_id)})};
      receipt = await this.#client.call('message.submit', entry.target, { client_message_id: id, mode, content }, id, entry.scope, match);
    } else if (body.type === 'recoverTurn') {
      const lookup = await call('request.lookup', { original_request_id: id });
      if (!lookup.found) return { status: 'error', receiptMissing: true, code: 'not_found', message: 'Receipt unavailable' };
      const outcome=lookup;
      if (outcome.error) {
        const reason = fields(outcome.error);
        return { status: 'error', code: reason.code, message: reason.message, settled: reason.effect === 'none' };
      }
      receipt = outcome;
    } else throw new GatewayError('unsupported_capability', 'Unsupported session operation');
    receipt=fields(receipt.receipt);
    const state=string(receipt.state);
    if (state === 'outcome_unknown') return { status: 'error', code: state, settled: false, message: state };
    if (['failed', 'cancelled'].includes(state)) return { status: 'error', code: state, settled: true, message: state };
    return { status: 'ok', turnState: state, taskId:receipt.entity_id, attemptId: receipt.attempt_id, settled: state === 'completed',
      ...(state === 'queued' ? { admittedOnly: true } : {}) };
  }
  private async view(key: string, entry: Open) {
    const call = (op: string, body: Fields) => this.#client.call(op, entry.target, body, undefined, entry.scope);
    const current = await call('state.read', {});
    // Only a fresh binding can authorize uploads under a different manifest.
    if (current.profile_epoch !== entry.epoch) entry.attachmentLimits = null;
    entry.head=string(current.head);entry.current=current;entry.epoch=string(current.profile_epoch);
    const projection={key:'session.state',value:current.state};
    const busy = projection?.value === 'busy';
    if (entry.live) {
      // Binding starts the host's live window. After a pause, resume from a fresh
      // baseline rather than replaying deltas collected while drafts were hidden.
      const opening = !entry.preview;
      const preview = entry.preview ??= new SessionPreview();
      try {
        if (opening || (busy && !preview.hasBaseline)) {
          preview.baseline(await call('live.baseline', {}));
        }
        if (busy&&preview.hasBaseline) {
          preview.apply(await call('live.pull', { ...preview.position, limit: 256 }));
        } else {
          preview.pause();
        }
      } catch (error) {
        preview.pause();
        if (isRecord(error) && ['grant_denied', 'revoked', 'authentication'].includes(String(error.code))) throw error;
      }
    }
    const data = await call('history.page', { limit: 50 });
    const events = records(data.records);
    for (const event of events) {
      if (event.kind === 'message.committed') {
        const message = fields(event.payload);
        entry.preview?.commit(string(message.message_id),...records(message.blocks).map(b=>string(b.block_id)));
      }
    }
    const rows = render(events);
    return { kind: 'host', revision: 3, sessionId: key, workspaceId: entry.session.workspace,
      attachmentLimits: entry.attachmentLimits,
      queue: current.queue, queueRevision: current.queue_revision,
      projections:[projection], pending: current.pending, next: data.next,
      usage: events.filter(e => e.kind === 'usage.updated').map(e => e.payload),
      confirmedCursor: string(data.cut), partial: data.has_more === true, rows, tasks: [], drafts: busy ? entry.preview?.drafts() ?? [] : [], runningTools: [],
      running: busy || projection?.value === 'waiting' };
  }
}
