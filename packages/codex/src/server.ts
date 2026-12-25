import {serve as serveLocal} from '@rovewire-labs/common/server';
import type {Host} from './host.js';

// Codex accepts Gateway-resolved images in addition to text exchanges.
export function serve(host:Pick<Host,'exchange'|'close'>,token:string,port:number){
  return serveLocal(host,token,port,true);
}
