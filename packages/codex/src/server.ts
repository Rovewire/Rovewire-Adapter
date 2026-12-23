import {createServer} from 'node:net';
import {timingSafeEqual} from 'node:crypto';
import {hello,validReply} from '@rovewire-labs/common/manifest';
import {row} from '@rovewire-labs/common/session-exchange';
import type {Host} from './host.js';
export function serve(host:Host,token:string,port:number){
  if(token.length<32)throw new Error('Missing adapter token');
  const server=createServer({allowHalfOpen:true},socket=>{
    const chunks:Buffer[]=[];
    let size=0;
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(35000,()=>socket.destroy());
    socket.on('data',chunk=>{
      size+=chunk.length;
      if(size>24*1024*1024)return socket.destroy();
      chunks.push(chunk);
    });
    socket.once('end',async()=>{
      try{
        const bytes=Buffer.concat(chunks);
        if(bytes.readUInt32BE()+4!==size)throw new Error();
        const {revision,command,peer,token:auth}=JSON.parse(bytes.subarray(4).toString());
        if(revision!==3||typeof peer!=='string'||!/^[a-f0-9]{64}$/.test(peer)||typeof auth!=='string'||
          !timingSafeEqual(Buffer.from(token),Buffer.from(auth)))throw new Error();
        if (command.op==='host_exchange' && ['session.bind','history.page','sync.pull','sync.snapshot','state.read'].includes(command.exchange?.op))
          socket.setTimeout(100000);
        const body=command.op==='hello'?hello:command.op==='host_exchange'?await host.exchange(peer,command.exchange):null;
        if(!body||body!==hello&&!command.exchange.route?.import&&(!row(body)||!validReply(body)))throw new Error();
        const data=Buffer.from(JSON.stringify({status:'ok',body}));
        if(data.length>8388608)throw new Error();
        const header=Buffer.alloc(4);header.writeUInt32BE(data.length);
        socket.end(Buffer.concat([header,data]));
      }catch{socket.destroy()}
    });
  });
  server.maxConnections=128;
  return server.listen(port,'127.0.0.1');
}
