import type {Channel,Native} from './rpc.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';

let reserved=0;
function deadline(exited:Promise<void>,ms:number){
  return new Promise<boolean>(resolve=>{
    const timer=setTimeout(()=>resolve(false),ms);
    void exited.then(()=>{clearTimeout(timer);resolve(true)});
  });
}
export class Writer{
  active=false;
  pending=0;
  queued=0;
  dispatch=1;
  unknown=false;
  draining=false;
  closed=false;
  due=0;
  info:Native={};
  owner='';
  turn='';
  attempt='';
  private timer:NodeJS.Timeout|undefined;
  constructor(public key:string,readonly rpc:Channel,private readonly cooldown:number){}
  get idle(){return !this.unknown&&!this.dispatch&&!this.active&&!this.pending&&!this.queued&&!this.closed}
  refresh(){
    if(this.draining||!this.idle){clearTimeout(this.timer);this.timer=undefined;this.due=0;return}
    if(this.timer)return;
    this.due=Date.now()+this.cooldown;
    this.timer=setTimeout(()=>{if(this.idle)void this.release()},this.cooldown);
    this.timer.unref();
  }
  async write<T>(run:()=>Promise<T>){
    if(this.closed||this.draining||this.unknown||this.dispatch)throw new Rejection('session_busy');
    this.dispatch++;this.refresh();
    try{return await run()}finally{this.dispatch--;this.refresh()}
  }
  async release(){
    if(this.draining)throw new Rejection('release_pending');
    if(!this.idle)throw new Rejection('session_busy');
    this.draining=true;this.refresh();this.rpc.drain();
    if(await deadline(this.rpc.exited,3000))return true;
    if(this.idle)this.rpc.drain(true);
    return deadline(this.rpc.exited,2000);
  }
}
export class Pool{
  readonly members=new Map<string,Writer>();
  private readonly opening=new Map<string,Promise<Writer>>();
  constructor(private readonly cooldown=9000){
    if(cooldown<8000||cooldown>10000)throw new Rejection('invalid_request');
  }
  get size(){return this.members.size}
  static get count(){return reserved}
  async acquire(key:string,create:()=>Channel,start:(w:Writer)=>Promise<string>,cleanup:(w:Writer)=>void){
    const prior=this.opening.get(key);
    if(prior)return prior;
    const w=this.members.get(key);
    if(w){
      if(w.draining||w.unknown)throw new Rejection('release_pending');
      return w;
    }
    const work=this.open(key,create,start,cleanup);
    this.opening.set(key,work);
    try{return await work}finally{this.opening.delete(key)}
  }
  private async open(key:string,create:()=>Channel,start:(w:Writer)=>Promise<string>,cleanup:(w:Writer)=>void){
    if(this.size>=3||reserved>=4){
      const first=[...this.members.values()].filter(w=>w.idle&&!w.draining).sort((a,b)=>a.due-b.due)[0];
      if(!first||!await first.release())throw new Rejection('backpressure');
    }
    if(this.size>=3||reserved>=4)throw new Rejection('backpressure');
    const w=new Writer(key,create(),this.cooldown);
    reserved++;this.members.set(key,w);
    void w.rpc.exited.then(()=>{
      w.closed=true;w.refresh();reserved--;
      if(this.members.get(w.key)===w)this.members.delete(w.key);
      cleanup(w);
    });
    try{
      const id=await start(w);
      if(!id||w.closed||(this.members.has(id)&&id!==key))throw new Rejection('outcome_unknown');
      this.members.delete(key);w.key=id;this.members.set(id,w);w.dispatch--;w.refresh();
      return w;
    }catch(e){w.draining=true;w.rpc.drain();throw e}
  }
}
