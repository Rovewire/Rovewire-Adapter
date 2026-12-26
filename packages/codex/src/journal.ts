import {DatabaseSync} from 'node:sqlite';
import {sqlitePath} from '@rovewire-labs/common/journal';
import {alias,Rejection,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import type {Native} from './rpc.js';
export class Journal{
  private readonly db;
  constructor(file:string){
    this.db=new DatabaseSync(sqlitePath(file));
    this.db.exec('CREATE TABLE IF NOT EXISTS facts (id TEXT PRIMARY KEY,value TEXT NOT NULL)');
  }
  get(...keys:string[]):Native|undefined{
    const row=this.db.prepare('SELECT value FROM facts WHERE id=?').get(alias(keys));
    if(row)return JSON.parse(String(row.value));
    return undefined;
  }
  put(value:Native,...keys:string[]){
    this.db.prepare('INSERT OR REPLACE INTO facts VALUES (?,?)').run(alias(keys),JSON.stringify(value));
  }
  async execute(peer:string,x:LocalExchange,run:()=>Promise<Native>){
    const key=['result',peer,x.request_id];
    const digest=x.route?.digest??alias(x);
    const prior=this.get(...key);
    if(prior){
      if(digest!==prior.digest)throw new Rejection('conflict');
      if(!prior.result)throw new Rejection(prior.code??'outcome_unknown');
      return prior.result;
    }
    this.put({digest},...key);
    try{
      const result=await run();
      this.put({digest,result},...key);
      return result;
    }catch(e){
      if(e instanceof Rejection)this.put({digest,code:e.message},...key);
      throw e;
    }
  }
}
