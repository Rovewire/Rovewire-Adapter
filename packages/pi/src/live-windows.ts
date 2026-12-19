import {Windows} from './live-window.js';
import {LiveWindow} from './pi-exchange.js';
export class LiveWindows extends Windows<LiveWindow>{
  beginTurn(session:string,attempt:string){return this.reserve(session,()=>new LiveWindow(attempt))}
}
