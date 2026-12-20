// The desktop owns the app-server. A client owns only its stdio relay.
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {readFileSync,realpathSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {discover} from './discovery.js';

type Endpoint={url:string;token:string;home:string;exe:string};
const limit=8*1024*1024;
async function relay({url,token,home,exe}:Endpoint,expected:string){
  if(!/^ws:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)||!/^[a-f0-9]{64}$/.test(token)||
    home!==realpathSync(process.env.CODEX_HOME!)||exe!==expected)throw Error();
  // Node's built-in WebSocket supports request headers in the options dictionary.
  const options={headers:{Authorization:'Bearer '+token}};
  const socket=new WebSocket(url,options as unknown as string[]);
  const stop=()=>{socket.close();process.stdin.destroy()};
  const timer=setTimeout(stop,10000);
  socket.onclose=()=>{clearTimeout(timer);process.stdin.destroy()};
  socket.onerror=()=>{process.exitCode=1;stop()};
  socket.onmessage=({data})=>{
    if(typeof data!=='string'||Buffer.byteLength(data)+process.stdout.writableLength>limit)return stop();
    if(/[\r\n]/.test(data)){
      try{process.stdout.write(JSON.stringify(JSON.parse(data))+'\n')}catch{stop()}
      return;
    }
    process.stdout.write(data+'\n');
  };
  socket.onopen=async()=>{
    clearTimeout(timer);
    try{
      for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
        if(socket.readyState!==WebSocket.OPEN||Buffer.byteLength(line)+socket.bufferedAmount>limit)break;
        socket.send(line);
      }
    }finally{stop()}
  };
  process.stdout.on('error',stop);
}

async function run(){
  const [mode,file,binary,...args]=process.argv.slice(2);
  if(!file||!isAbsolute(file)||!binary||!process.env.CODEX_HOME)throw Error();
  const exe=discover(binary);
  if(mode==='attach'){
    const stat=statSync(file);
    if(!stat.isFile()||stat.size>16384||process.platform!=='win32'&&(stat.mode&0o077))throw Error();
    return relay(JSON.parse(readFileSync(file,'utf8')),exe);
  }
  if(mode!=='serve'||args.includes('--stdio')||args.some(arg=>/^--(?:listen|ws-)/.test(arg)))throw Error();
  const home=realpathSync(process.env.CODEX_HOME);
  const token=randomBytes(32).toString('hex');
  const digest=createHash('sha256').update(token).digest('hex');
  const child=spawn(exe,['app-server',...args,'--listen','ws://127.0.0.1:0','--ws-auth','capability-token',
    '--ws-token-sha256',digest],{stdio:['ignore','ignore','pipe'],windowsHide:true});
  let published=false;
  const stop=()=>{if(child.exitCode===null&&!child.signalCode)child.kill()};
  const timer=setTimeout(stop,15000);
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  process.stdin.on('end',stop);process.stdin.on('close',stop);
  const stderr=createInterface({input:child.stderr});
  stderr.on('line',line=>{
    const url=line.match(/^\s*listening on: (ws:\/\/127\.0\.0\.1:\d+)\s*$/)?.[1];
    if(!url||published)return;
    clearTimeout(timer);
    const descriptor={url,token,home,exe};
    try{
      writeFileSync(file,JSON.stringify(descriptor),{flag:'wx',mode:0o600});
      published=true;
      void relay(descriptor,exe).catch(stop);
    }catch{stop()}
  });
  try{
    const [code]=await once(child,'exit');
    if(!published||code)process.exitCode=1;
  }finally{
    clearTimeout(timer);process.stdin.destroy();
    if(published&&JSON.parse(readFileSync(file,'utf8')).token===token)unlinkSync(file);
  }
}
run().catch(()=>{process.stderr.write('Codex bridge unavailable\n');process.exitCode=1});
