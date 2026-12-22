import {externalOccupancy,probeLock,type Occupancy} from './lock-observer.js';
import type {Writer} from './writer-pool.js';
// Owned writers hold their native lock for us: report their lifecycle. Without
// a writer the per-thread native lock is the source of truth.
export function writerOccupancy(w:Writer|undefined):Occupancy|undefined{
  if(!w)return undefined;
  return w.draining||w.unknown?'external_unknown':w.idle?'managed_cooling':'managed_active';
}
export async function occupancy(home:string,threadId:string,w?:Writer):Promise<Occupancy>{
  const owned=writerOccupancy(w);
  return owned??externalOccupancy(await probeLock(home,threadId));
}
