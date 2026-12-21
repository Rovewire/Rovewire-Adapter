#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {Host,qualify,discover,serve} from './index.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';
try{
  const config=JSON.parse(readFileSync(process.argv[2]!,'utf8'));
  if(Object.hasOwn(config,'verified_writer'))throw new Rejection('incompatible_store');
  const installation=await qualify(discover(config.exe),config.home,config.state);
  if(config.shared_endpoint!==undefined){
    if(typeof config.shared_endpoint!=='string'||!config.shared_endpoint)throw new Rejection('invalid_request');
    Object.assign(installation,{sharedEndpoint:config.shared_endpoint});
  }
  const host=new Host(installation,config);
  const server=serve(host,readFileSync(config.token_file,'utf8').trim(),config.port);
  server.on('listening',()=>console.log(JSON.stringify({ready:true,host_ref:config.host,version:installation.version})));
  const stop=async()=>{
    server.close();
    await Promise.all([...host.domain.pool.members.values()].filter(w=>w.idle).map(w=>w.release()));
    await host.domain.reader.close();
  };
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
}catch(err){
  console.error(JSON.stringify(err instanceof Rejection?{code:err.message,...err.extra}:{code:'invalid_host_binary'}));
  process.exitCode=1;
}
