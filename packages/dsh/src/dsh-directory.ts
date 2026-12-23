import {alias,row, Rejection, type LocalExchange, type Row } from '@rovewire-labs/common/session-exchange';

type Event = { seq: number; type: string; data: unknown };
type ModelChoice = { provider: string; model: string; reasoningEffort?: string };
type Agent = { session: { id: string }; model?: { current(): ModelChoice | undefined } };
type Option = { value: string; name: string; description?: string };
type Services = {
  agents: { get(id: string): Agent | undefined };
  commands: {
    list(agent: Agent): { name: string; description: string }[];
    execute(agent: Agent, line: string, attachments: never[], signal: AbortSignal):
      Promise<{ commandId: string; result: { kind: string; text?: string } } | undefined>;
  };
  fileReferences: { list(agent: Agent, query: string, signal: AbortSignal): Promise<{ path: string; kind: string }[]> };
  permissionPresets: {
    current(session: Agent['session']): string;
    catalog(): { options: Option[] };
    set?(session: Agent['session'], name: string): void;
    setPreset?(request: { sessionId: string; preset: string }): { currentValue: string };
  };
  workspaceChanges: {
    summary(id: string, seq: number): Row | undefined;
    diff(id: string, seq: number, index: number, signal: AbortSignal): Promise<Row | undefined>;
  };
  sessionController: {
    selectModel?(input: { sessionId: string; provider: string; model: string }): Promise<{ selected: { provider: string; model: string } }>;
  };
};

export function directory(context: unknown, sessionId: string, events: Event[]) {
  const ctx = context as Partial<Services> & { get?(key: string): unknown };
  function get<K extends keyof Services>(key: K): Services[K] | undefined {
    return (ctx.get ? ctx.get(key) : ctx[key]) as Services[K] | undefined;
  }
  const agent = get('agents')?.get(sessionId);
  if (agent && agent.session.id !== sessionId) throw new Rejection('grant_denied');
  const last = (type: string) => {
    const data = events.findLast(e => e.type === type)?.data;
    return row(data) ? data : {};
  };
  const presets = get('permissionPresets');
  function permissions() {
    if (!presets?.catalog) return null;
    const current = agent ? presets.current(agent.session) : last('permission/preset').preset;
    const items = presets.catalog().options.map(o => ({ id: o.value, label: o.name,
      description: o.description ?? '', selectable: !!agent && !!(presets.set || presets.setPreset) }));
    if (typeof current === 'string' && !items.some(i => i.id === current)) {
      items.push({ id: current, label: current === 'custom' ? 'Custom' : current,
        description: current === 'custom' ? 'Current sandbox and approval settings do not match a preset.' : '',
        selectable: false });
    }
    return { items, current, sandbox: last('sandbox/mode').mode, approval: last('approval/policy').policy,
      live: !!agent };
  }
  const commands = get('commands');
  const files = get('fileReferences');
  const changes = get('workspaceChanges');
  const controller = get('sessionController');
  function status() {
    const live = agent?.model?.current();
    const recorded = last('model/selection');
    const model = live ?? recorded;
    const selected = model.model ? model : last('request/context');
    const effort = model.model ? model.reasoningEffort : recorded.reasoningEffort;
    return { model: selected.model ? { provider: selected.provider, model_id: selected.model,
      source: live ? 'effective' : 'cached' } : null,
      thinking_level: typeof effort === 'string' && effort ? effort : null,
      permissions: permissions(), capabilities: { commands: !!(agent && commands?.list && commands.execute),
        files: !!(agent && files?.list), changes: !!changes?.summary, modelSelect: !!controller?.selectModel } };
  }

  async function invoke(x: LocalExchange, signal: AbortSignal, busy: boolean) {
    const { body, request_id: receipt_id } = x;
    const receipt = { receipt_id, state: 'completed' };
    const unsupported = (): never => { throw new Rejection('unsupported_capability'); };
    const invalid = (): never => { throw new Rejection('unsupported_semantics'); };
    if (x.op === 'model.select') {
      if (!controller?.selectModel) return unsupported();
      const m = body.model;
      if (body.scope !== 'session_and_host_default' || !row(m) || Object.keys(m).length !== 2 ||
          typeof m.provider !== 'string' || typeof m.model_id !== 'string') return invalid();
      if (busy) throw new Rejection('session_busy');
      const { selected } = await controller.selectModel({ sessionId, provider: m.provider, model: m.model_id });
      const observed = get('agents')?.get(sessionId)?.model?.current();
      if (selected.provider !== m.provider || selected.model !== m.model_id ||
          observed?.provider !== m.provider || observed.model !== m.model_id) throw new Rejection('outcome_unknown');
      return { receipt: { ...receipt, scope_effect: body.scope }, session: { model: m, state: 'idle' } };
    }
    if (!agent) return unsupported();
    if (x.op === 'input.candidates') {
      const query = body.query ?? '';
      if (body.page !== undefined || typeof query !== 'string' || query.length > 512) return invalid();
      if (body.kind === 'file' && files?.list) {
        if (/^(?:[/\\~]|[a-z]:)|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(query)) return invalid();
        const candidates = (await files.list(agent, query, signal)).slice(0, 100)
          .map(f => ({ id: f.path, label: f.path, kind: 'file', type: f.kind }));
        return { candidates };
      }
      if (body.kind !== 'command' || !commands?.list) return unsupported();
      return { candidates: commands.list(agent).filter(c => c.name.includes(query)).slice(0, 100)
        .map(c => ({ kind: 'command', id: c.name, label: c.name, description: c.description.slice(0, 512) })) };
    }
    if (!commands?.execute) return unsupported();
    const { command_id: name, arguments: args } = body;
    if (typeof name !== 'string' || typeof args !== 'string' || !commands.list(agent).some(c => c.name === name)) return invalid();
    if (busy) throw new Rejection('session_busy');
    const result = await commands.execute(agent, '/' + name + (args ? ' ' + args : ''), [], signal);
    if (!result) return invalid();
    return { ...receipt, state: result.result.kind === 'success' ? 'completed' : 'failed',
      command_id: name, text: result.result.text?.slice(0, 8192) };
  }
  async function changesFor(x:LocalExchange){
    const turn_id=String(x.body.turn_id);
    const change_id=alias(sessionId,turn_id);
    const event=events.findLast(e=>e.type==='workspace/changes'&&row(e.data)&&String(e.data.turn)===turn_id);
    const summary=event&&changes?.summary(sessionId,event.seq);
    const base={turn_id,change_id,lifetime:'session',revision:String(event?.seq??0)};
    const files=Array.isArray(summary?.files)?summary.files.filter(row).map((f,i)=>({file_id:alias(change_id,i),
      path:String(f.path??f.file??''),kind:['add','delete','rename','update'].includes(String(f.kind))?f.kind:'unknown'})):[];
    if(x.op==='changes.summary')return {...base,files,has_more:false,availability:summary?'available':'unavailable'};
    if(x.body.change_id!==change_id)throw new Rejection('stale_revision');
    const index=files.findIndex(f=>f.file_id===x.body.file_id);
    const result=event&&index>=0?await changes?.diff(sessionId,event.seq,index,AbortSignal.timeout(15000)):undefined;
    const diff=result?.diff??result?.patch;
    if(typeof diff!=='string'||Buffer.byteLength(diff)>Number(x.body.max_bytes??262144))return {...base,availability:'unavailable',truncated:false};
    return {...base,diff,truncated:false,availability:'available'};
  }
  async function selectPreset(id:string, busy:boolean) {
    if (busy) throw new Rejection('session_busy');
    if (!presets || !agent || !permissions()?.items.some(i => i.id === id && i.selectable))
      throw new Rejection('unsupported_semantics');
    if (presets.set) presets.set(agent.session, id);
    else if (presets.setPreset) await presets.setPreset({sessionId, preset:id});
    if (presets.current(agent.session) !== id) throw new Rejection('outcome_unknown');
  }
  return {changes:changesFor, status, invoke, selectPreset};
}
