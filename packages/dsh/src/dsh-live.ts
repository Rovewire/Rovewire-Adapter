import { randomUUID } from 'node:crypto';
import { alias, row, usage, Rejection, type Row } from '@rovewire-labs/common/session-exchange';

function stale(): never { throw new Rejection('stale_cursor'); }
function index(n: unknown): number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : stale();
}
function type(kind: unknown): string {
  if (kind === 'text') return 'text';
  if (kind === 'reasoning') return 'reasoning';
  if (kind === 'tool-call') return 'tool_call';
  return stale();
}
function unpack(stream: unknown): Row[] {
  if (!Array.isArray(stream)) return stale();
  const blocks = new Map<number, Row>();
  for (const item of stream) {
    if (!row(item)) return stale();
    if (item.type === 'chunk') {
      if (!row(item.chunk)) return stale();
      const chunk = item.chunk;
      if (chunk.type === 'block-start') {
        const position = index(chunk.index);
        const kind = type(chunk.blockType);
        blocks.set(position, { type: kind, ...(kind === 'text' || kind === 'reasoning' ? { text: '' } : { availability: ['restricted'] }) });
      } else if (chunk.type === 'block-end' && row(chunk.block) && (chunk.block.type === 'text' || chunk.block.type === 'reasoning')) {
        const kind = type(chunk.block.type);
        if (typeof chunk.block.text === 'string') blocks.set(index(chunk.index), { type: kind, text: chunk.block.text });
        else if (kind === 'reasoning') blocks.set(index(chunk.index), { type: kind, availability: ['restricted'] });
        else return stale();
      } else if (!['block-end', 'usage', 'finish'].includes(String(chunk.type))) return stale();
    } else if (item.type === 'text-chunks' || item.type === 'reasoning-chunks') {
      const expected = item.type === 'text-chunks' ? 'text' : 'reasoning';
      const block = blocks.get(index(item.index));
      if (!block || block.type !== expected || !Array.isArray(item.texts) || item.texts.some(t => typeof t !== 'string')) return stale();
      block.text = String(block.text ?? '') + item.texts.join('');
    } else if (item.type !== 'tool-call-chunks') return stale();
  }
  return [...blocks.entries()].map(([position, value]) => ({ ...value, position }));
}

import {TurnWindow,idle} from '@rovewire-labs/common/live-window';
export class DshWindow extends TurnWindow{
  readonly controller=new AbortController();
  private nativeRevision=0;
  private next=0;
  private stream?:string;
  constructor(readonly scope:string){super(randomUUID(),randomUUID())}
  override close(){super.close();this.controller.abort()}
  start(snapshot:unknown):Row{
    if(!row(snapshot)||!row(snapshot.assistantStream))throw new Rejection('unsupported_capability');
    const active=snapshot.assistantStream.activeAttempt;
    this.nativeRevision=index(snapshot.assistantStream.revision);
    if(!row(active))return idle();
    if(typeof active.attemptId!=='string')return stale();
    this.stream=alias(this.scope,'stream',active.attemptId);
    this.attempt=this.stream;this.turn=alias(this.scope,active.turn);
    this.next=index(active.nextIndex);
    for(const v of unpack(active.stream)){
      const id=alias(this.stream,v.position);
      if(v.type==='text'||v.type==='reasoning')this.text(id,v.type,String(v.text??''),false,!!v.availability);
      else this.tool(id,String(v.name??'tool'),'start','proposed');
    }
    return this.baseline();
  }
  async pump(iterator: AsyncIterator<unknown>): Promise<void> {
    try {
      while (!this.controller.signal.aborted) {
        const msg = await iterator.next();
        if (msg.done || !row(msg.value)) break;
        if (msg.value.type === 'assistant-stream') this.push(msg.value.frame);
        if (msg.value.type === 'snapshot') break;
      }
    } finally {
      this.close();
      await iterator.return?.();
    }
  }
  push(f: unknown): void {
    if (!row(f) || typeof f.attemptId !== 'string' || index(f.revision) !== ++this.nativeRevision) return stale();
    const stream = alias(this.scope, 'stream', f.attemptId);
    if (f.type === 'start') {
      this.stream = stream;this.attempt=stream;this.turn=alias(this.scope,f.turn);
      this.next = 0;
    } else if (this.stream !== stream || index(f.index) !== this.next) return stale();
    let kind = 'stream.started';
    let payload: Row = {};
    let block: string | undefined;
    const n = this.next;
    if (f.type === 'end') {
      kind = 'stream.ended';
      if (!row(f.outcome)) return stale();
      payload = f.outcome.kind === 'abandoned' ? { state: 'abandoned' } :
        { state: 'pending_commit', entity_id: alias(this.scope, f.outcome.seq, f.outcome.eventType) };
      delete this.stream;
    } else if (f.type === 'chunk') {
      const c = f.chunk;
      if (!row(c)) return stale();
      if (c.index !== undefined) block = alias(stream, index(c.index));
      this.next++;
      switch (c.type) {
        case 'block-start': kind = 'content.started'; payload.type = type(c.blockType);
          break;
        case 'block-end': {
          if (!row(c.block)) return stale();
          kind = 'content.completed';
          payload.type = type(c.block.type);
          if ((payload.type === 'text' || payload.type === 'reasoning') && typeof c.block.text === 'string') {
            payload.text = c.block.text;
          } else if (payload.type === 'reasoning') {
            payload.availability = ['restricted'];
          }
          break;
        }
        case 'text-delta':
          if (typeof c.text !== 'string') return stale();
          kind = 'content.delta'; payload = { type: 'text', text: c.text }; break;
        case 'reasoning-delta':
          kind = 'content.delta';
          payload = typeof c.text === 'string'
            ? { type: 'reasoning', text: c.text }
            : { type: 'reasoning', availability: ['restricted'] };
          break;
        case 'tool-call-delta':
          kind = 'content.delta';
          payload = { type: 'tool_call', availability: ['restricted'] };
          break;
        case 'usage':
          if (!row(c.usage)) return stale();
          kind = 'usage.sample';
          payload = usage(stream, c.usage, { inputTokens: 'input', outputTokens: 'output', totalTokens: 'total',
            cacheReadTokens: 'cache_read', cacheWriteTokens: 'cache_write', reasoningTokens: 'reasoning' }, 'unknown');
          break;
        case 'finish': kind = 'content.completed'; payload = { type: 'finish', reason: typeof c.reason === 'string' ? c.reason : 'unknown' }; break;
        default: return stale();
      }
    } else if (f.type !== 'start') return stale();
    if(f.type==='end'){
      this.close();return;
    }
    if(!block)return;
    if(payload.type==='text'||payload.type==='reasoning'){
      this.text(block,payload.type,String(payload.text??''),kind==='content.delta',!!payload.availability);
    }else if(payload.type==='tool_call'&&row(f.chunk)){
      const call=row(f.chunk.block)?f.chunk.block:f.chunk;
      this.tool(block,String(call.name??'tool'),'start','proposed');
    }
  }
}
