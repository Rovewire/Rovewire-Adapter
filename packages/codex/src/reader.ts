import {Rpc,type Native} from './rpc.js';
import {methods} from './compatibility.js';
import type {Installation} from './process.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';

export class Reader{
  private flight:Promise<Rpc>|undefined;
  private channel:Rpc|undefined;
  constructor(private readonly install:Installation){}
  private open(){
    const retire=()=>{void rpc.close().catch(()=>{})};
    const rpc=this.channel=new Rpc(this.install,(_m,_p,id)=>{if(id!==undefined)retire()});
    void rpc.exited.then(()=>{this.channel=undefined;this.flight=undefined});
    return rpc.initialize(true).catch(e=>{retire();throw e})
  }
  async call(method:string,params:Native={}){
    if(!methods.includes(method)&&method!=='thread/queue/list'&&method!=='project/list')throw new Rejection('grant_denied');
    this.install.verify();
    const rpc=await(this.flight??=this.open());
    return rpc.call(method,params);
  }
  async close(){
    // Initialization can still be waiting for an unresponsive app-server.
    await this.channel?.close();
  }
}
