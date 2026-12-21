import {Windows} from '@rovewire-labs/common/live-window';
import {LiveWindow} from './pi-exchange.js';
export class LiveWindows extends Windows<LiveWindow>{
  beginTurn(session:string,attempt:string){return this.reserve(session,()=>new LiveWindow(attempt))}
}
