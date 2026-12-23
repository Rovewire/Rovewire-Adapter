import {Rejection,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import type {Writer} from './writer-pool.js';
export function active(w:Writer|undefined,peer:string,x:LocalExchange){
  if(!w?.active||w.owner!==peer||w.turn!==x.if_match?.turn_id||w.attempt!==x.if_match?.attempt_id||
    (x.op==='attempt.cancel'&&x.body.attempt_id!==w.attempt))throw new Rejection('stale_revision');
  return w;
}
