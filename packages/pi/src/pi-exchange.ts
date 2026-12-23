import { sanitizeTitle } from './pi/discovery.js';
import { projectedUserPrompt } from './attachments.js';
import { randomUUID } from 'node:crypto';
import { toolArguments, toolOutput, alias, gap, record, row, usage, Rejection, type Row } from '@rovewire-labs/common/session-exchange';
import type { PiSessionEntry, PiRpcRecord } from './types.js';

function accounting(key: string, native: Row, time: number, scope: string): Row {
  const sample = usage(key, native, { input: 'input', output: 'output', totalTokens: 'total',
    cacheRead: 'cache_read', cacheWrite: 'cache_write', cacheWrite1h: 'cache_write_1h' }, 'excluded');
  sample.scope = scope;
  if (row(native.cost) && typeof native.cost.total === 'number' && Number.isFinite(native.cost.total)) {
    sample.cost = { amount: String(native.cost.total), currency: 'USD', basis: 'catalog_estimate' };
  }
  const id = String(sample.usage_id);
  return record(id, 'usage.reported', id, sample, time);
}

import { providerFailure } from '@rovewire-labs/common/session-exchange';
export { providerFailure };

export function projectPi(scope: string, entry: PiSessionEntry, reasoning: boolean, details = false): Row[] {
  const key = alias(scope, entry.id);
  const m = entry.message;
  const time = m?.timestamp ?? Date.parse(entry.timestamp ?? '');
  if (entry.type !== 'message' || !m) {
    if (entry.type === 'model_change' || entry.type === 'thinking_level_change') {
      const value = entry.type === 'model_change' ? { model_id: entry.modelId, provider: entry.provider } : { effort: entry.thinkingLevel };
      return [record(key, 'projection.changed', key, { key: entry.type === 'model_change' ? 'model' : 'thinking_level', revision: '1', freshness: 'cached', value }, time)];
    }
    const meta = (value: Row) => record(key, 'projection.changed', key, {
      key: entry.type, revision: '1', freshness: 'cached', value: { id: key, ...value }
    }, time);
    switch (entry.type) {
      case 'compaction':
      case 'branch_summary': {
        const result = [meta({
          phase: 'completed', ...(entry.parentId ? { parent: alias(scope, entry.parentId) } : {}),
          ...(entry.firstKeptEntryId ? { first_kept: alias(scope, entry.firstKeptEntryId) } : {}),
          ...(typeof entry.fromId === 'string' ? { from: alias(scope, entry.fromId) } : {}),
          ...(typeof entry.tokensBefore === 'number' && Number.isSafeInteger(entry.tokensBefore) && entry.tokensBefore >= 0 ?
            { tokens_before: String(entry.tokensBefore) } : {}),
          ...(typeof entry.summary === 'string' ? { summary_availability: 'restricted' } : {})
        })];
        if (row(entry.usage)) result.push(accounting(key, entry.usage, time, 'model_call'));
        return result;
      }
      case 'usage': {
        if (!row(entry.usage)) return [gap(key, '/usage', 'unresolved')];
        const sample = accounting(key, entry.usage, time, 'model_call');
        return [meta({ category: entry.kind === 'cache_warm' ? 'cache_warm' : 'other',
          model: { provider: entry.provider, model_id: entry.model }, usage_id: sample.entity_id }), sample];
      }
      case 'context_edit':
      case 'label': {
        if (typeof entry.targetId !== 'string') return [gap(key, '/target', 'unresolved')];
        const target = alias(scope, entry.targetId);
        if (entry.type === 'label') return [meta({ target, ...(typeof entry.label === 'string' ?
          { label: sanitizeTitle(entry.label) } : { cleared: true }) })];
        if (entry.replacement === null) return [meta({ target, action: 'omit' })];
        if (!row(entry.replacement)) return [gap(key, '/replacement', 'unresolved')];
        return [meta({ target, action: 'replace', availability: ['restricted'] })];
      }
      case 'session_info': return [meta(typeof entry.name === 'string' ? { title: sanitizeTitle(entry.name) } : { cleared: true })];
      case 'custom':
      case 'custom_message': return [gap(key, '', 'restricted')];
      default: return [gap(key, '', 'unresolved')];
    }
  }
  if (m.role === 'assistant' && m.stopReason === 'error') {
    const code = providerFailure((m as unknown as Row).errorMessage);
    return [
      record(alias(key,'provider'),'gap.recorded',key,{code,path:'/provider',disposition:'not_recorded',required:false,recoverable:true},time),
      record(key,'turn.changed',key,{turn_id:key,status:'failed'},time)
    ];
  }
  if (m.role === 'system') return []; // private instructions, not conversation content
  if (!['user', 'assistant', 'toolResult'].includes(m.role)) return [gap(key, '/message')];
  const rows: Row[] = [];
  const content: Row[] = [];
  const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
  parts.forEach((p, i) => {
    const id = alias(key, i);
    if (p.type === 'text' && typeof p.text === 'string') {
      content.push({ id, type: 'text', text: m.role === 'user' ? projectedUserPrompt(p.text) : p.text });
    } else if (p.type === 'thinking') {
      content.push({ id, type: 'reasoning', ...(reasoning && !p.redacted && typeof p.thinking === 'string' ?
        { text: p.thinking } : { availability: ['restricted'] }) });
    } else if (p.type === 'image') {
      const resource_id = alias(id, 'image');
      content.push({ id, type: 'image', resource_id, availability: ['restricted'] });
      rows.push(record(resource_id, 'resource.changed', resource_id, { resource_id, kind: 'image',
        media_type: typeof p.mimeType === 'string' ? p.mimeType : 'application/octet-stream', availability: 'restricted' }, time));
    } else if (p.type === 'toolCall' && typeof p.id === 'string' && typeof p.name === 'string') {
      const call_id = alias(scope, 'tool', p.id);
      content.push({ id, type: 'tool_call', call_id });
      rows.push(record(id, 'tool.changed', call_id, { call_id, name: p.name, status: 'proposed', ...toolArguments(p.arguments, details) }, time));
    } else rows.push(gap(id, '/content/' + i));
  });
  if (m.role === 'toolResult') {
    if (!m.toolCallId) return [gap(key, '/call_id', 'unresolved')];
    rows.push(record(key, 'tool.result', key, { result_id: key, call_id: alias(scope, 'tool', m.toolCallId),
      status: m.isError ? 'failed' : 'completed',
      ...toolOutput(content, m.details, undefined, details),
      ...(Number.isSafeInteger(m.durationMs) ? { duration_ms: m.durationMs } : {}) }, time));
    return rows;
  }
  const message: Row = { message_id: key, revision: '1', role: m.role, source: { kind: m.role === 'user' ? 'user' : 'model' },
    content, status: 'committed', ...(m.stopReason ? { finish: m.stopReason } : {}) };
  const native = m as unknown as Row;
  if (typeof native.model === 'string') message.model = { model_id: native.model,
    ...(typeof native.provider === 'string' ? { provider: native.provider } : {}) };
  if (row(native.usage)) {
    const sample = accounting(key, native.usage, time, 'model_call');
    message.usage_ids = [sample.entity_id];
    rows.push(sample);
  }
  rows.push(record(key, 'message.committed', key, message, time));
  return rows;
}

// Pi RPC sends assistant boundaries as message records and block events as updates.
// Project only the boundary so a full message cannot bypass the block visibility rules.
function assistantUpdate(record: PiRpcRecord): Row | undefined {
  if (record.type === 'message_update') {
    return row(record.assistantMessageEvent) ? record.assistantMessageEvent : undefined;
  }
  if (record.type !== 'message_start' && record.type !== 'message_end') return;
  if (!row(record.message) || record.message.role !== 'assistant') return;
  if (record.type === 'message_start') return { type: 'start' };
  const reason = record.message.stopReason;
  return { type: reason === 'aborted' || reason === 'error' ? 'error' : 'done' };
}

import {TurnWindow} from '@rovewire-labs/common/live-window';
export class LiveWindow extends TurnWindow{
  private stream:string=randomUUID();
  private readonly calls = new Map<string,{native:string,phase:string}>();

  // TurnWindow clones both baseline blocks and pull frames. Scope only those
  // copies to the requesting binding, exactly as projectPi does for history.
  scoped(scope:string, result:Row) {
    const apply = (block:unknown) => {
      if (!row(block) || !row(block.tool)) return;
      const call = this.calls.get(String(block.tool.call_id));
      if (call) block.tool.call_id = alias(scope, 'tool', call.native);
    };
    if (Array.isArray(result.blocks)) result.blocks.forEach(apply);
    if (Array.isArray(result.frames)) for (const frame of result.frames) apply(frame.payload);
    return result;
  }

  private progress(native:string, name:string, phase:'start'|'update'|'end', status:string, fields:Row = {}) {
    const id = alias(this.epoch,native);
    const old = this.calls.get(id);
    if (old?.phase === 'end' || (old && status === 'proposed')) return;
    if (!old && this.calls.size >= 1280) this.calls.delete(this.calls.keys().next().value!);
    this.calls.set(id,{native,phase});
    this.tool(id,name,phase,status,fields);
  }
  constructor(attempt:string=randomUUID()){super(attempt,attempt)}
  push(record:PiRpcRecord,allowThinking:boolean){
    if(['tool_execution_start','tool_execution_update','tool_execution_end'].includes(record.type)&&typeof record.toolCallId==='string'){
      const phase=record.type==='tool_execution_start'?'start':record.type==='tool_execution_end'?'end':'update';
      this.progress(record.toolCallId,String(record.toolName??'tool'),phase,
        phase==='end'?record.isError?'failed':'completed':'running',
        Number.isSafeInteger(record.durationMs)?{duration_ms:record.durationMs}:{});
      return;
    }
    const u=assistantUpdate(record);
    if(!u)return;
    if(u.type==='start'){this.stream=randomUUID();return}
    const match=/^(text|thinking|toolcall)_(start|delta|end)$/.exec(String(u.type));
    if(!match||!Number.isSafeInteger(u.contentIndex))return;
    const id=alias(this.stream,u.contentIndex);
    if(match[1]==='toolcall'){
      if(row(u.toolCall) && typeof u.toolCall.id==='string')this.progress(u.toolCall.id,String(u.toolCall.name??'tool'),'start','proposed');
      return;
    }
    const append=match[2]==='delta',reasoning=match[1]==='thinking';
    const text=append?u.delta:u.content;
    if(match[2]==='end'&&text===undefined&&u.redacted!==true)return;
    this.text(id,reasoning?'reasoning':'text',typeof text==='string'?text:'',append,reasoning&&(!allowThinking||u.redacted===true));
  }
}
