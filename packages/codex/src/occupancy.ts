import {external} from './lock-observer.js';
import type {Writer} from './writer-pool.js';
export function occupancy(w?:Writer,denied=false){
  return !w?external(denied):w.draining||w.unknown?'external_unknown':w.idle?'managed_cooling':'managed_active';
}
