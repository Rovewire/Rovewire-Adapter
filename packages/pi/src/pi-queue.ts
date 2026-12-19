import { randomUUID } from 'node:crypto';
import type { PiRpcRecord } from './types.js';

type Item = { queue_id: string; placement: string; content: { type: string; text: string }[] };

// RPC queue_update contains complete FIFO snapshots, not deltas. Keep the
// surviving suffix of each lane, including when equal prompts repeat.
export class PiQueue {
  readonly epoch = randomUUID();
  private lanes = new Map<string, Item[]>();
  private version = 0;
  private overflow=false;

  capture(event: PiRpcRecord) {
    if (event.type !== 'queue_update') return;
    this.overflow=false;
    for (const [field, placement] of [['steering', 'next_step'], ['followUp', 'follow_up']] as const) {
      const texts = event[field];
      if (!Array.isArray(texts) || !texts.every(t => typeof t === 'string')) continue;
      if(texts.length>256||texts.some(s=>Buffer.byteLength(s)>262144)||Buffer.byteLength(JSON.stringify(texts))>262144){
        this.lanes.clear();this.overflow=true;this.version++;return;
      }
      const prior = this.lanes.get(placement) ?? [];
      const offset = Math.max(prior.length - texts.length, 0);
      this.lanes.set(placement, texts.map((text, i) => {
        const old = prior[i + offset];
        return old?.content[0]?.text === text ? old : {
          queue_id: randomUUID(), placement, content: [{ type: 'text', text }]
        };
      }));
    }
    const items=[...this.lanes.values()].flat();
    if(items.length>256||Buffer.byteLength(JSON.stringify(items))>262144){this.lanes.clear();this.overflow=true}
    this.version++;
  }

  view(count: number) {
    const queue = [...this.lanes.values()].flat();
    return { queue, queue_epoch: this.epoch, queue_revision: this.epoch + '.' + this.version,
      queue_status: !this.overflow&&count === queue.length ? 'current' : 'unknown', pending_count: count };
  }
}
