import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import {samePath} from '../src/catalog.js';

test('only explicitly selected, signed, stable Windows kernels can come from a share',async t=>{
  const folder='\\\\nas\\tools\\openai';
  const exe=folder+'\\codex.exe';
  const { platform, env } = process;
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    process.env = env;
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env = {SystemRoot:'C:\\Windows',APPDATA:folder};
  // Discovery captures the platform at module initialization.
  const {discover,installations}:typeof import('../src/discovery.js')=
    await import(new URL('../src/discovery.js?windows',import.meta.url).href);
  const paths:string[]=[];
  const signatures:string[]=[];
  let ino=1n, valid=true, replace=false, pe=true, redirect=false;
  t.mock.method(fs.realpathSync,'native',(path:string)=>{
    paths.push(path);
    return redirect?'\\\\other\\tools\\codex.exe':path;
  });
  t.mock.method(fs,'readFileSync',(path:string)=>{paths.push(path);throw Error()});
  t.mock.method(fs,'statSync',()=>({isFile:()=>true,dev:1n,ino,size:128n,mtimeNs:1n}));
  t.mock.method(fs,'openSync',()=>42);
  t.mock.method(fs,'closeSync',()=>{});
  t.mock.method(fs,'readSync',(_fd:number,bytes:Buffer,_start?:number,_size?:number,position?:number)=>{
    if(position===64){
      bytes.writeUInt32LE(pe?17744:0);
      bytes.writeUInt16LE(process.arch==='x64'?0x8664:0xaa64,4);
      return 6;
    }
    bytes.writeUInt16LE(0x5a4d);
    bytes.writeUInt32LE(64,60);
    return 64;
  });
  t.mock.method(cp,'execFileSync',(_file:string,args:string[],options:{env?:NodeJS.ProcessEnv})=>{
    if(!options.env?.RW_BINARY)return '';
    assert.match(args.at(-1)!,/Get-AuthenticodeSignature.*OpenAI OpCo, LLC/);
    signatures.push(options.env.RW_BINARY);
    if(!valid)throw Error();
    if(replace)ino++;
    return '';
  });
  syncBuiltinESMExports();
  try{
    assert.deepEqual(installations([folder,'\\\\wsl$\\Ubuntu\\tools']).candidates,[]);
    for(const bad of ['\\\\nas\\tools','\\\\.\\pipe\\codex.exe',folder+'\\..\\codex.exe'])
      assert.throws(()=>discover(bad),/invalid_host_binary/);
    assert.equal(paths.length,0);
    assert.equal(discover('\\\\?\\UNC\\nas\\tools\\openai\\codex.exe'),exe);
    assert.deepEqual(signatures,[exe]);
    assert.deepEqual(paths,[exe,exe]);
    redirect=true;
    assert.throws(()=>discover(exe),/invalid_host_binary/);
    redirect=false;
    pe=false;
    assert.throws(()=>discover(exe),/invalid_host_binary/);
    assert.equal(signatures.length,1);
    pe=true;valid=false;
    assert.throws(()=>discover(exe),/invalid_host_binary/);
    valid=true;replace=true;
    assert.throws(()=>discover(exe),/invalid_host_binary/);
    assert.equal(signatures.length,3);
  }finally{t.mock.restoreAll();syncBuiltinESMExports()}
});

test('Codex only resolves the exact granted project and recognizes WSL aliases',t=>{
  const root='\\\\nas\\team\\repo';
  const paths:string[]=[];
  const platform = process.platform;
  t.after(() => { Object.defineProperty(process, 'platform', { value: platform }); });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.mock.method(fs.realpathSync,'native',(path:string)=>{paths.push(path);return path});
  t.mock.method(fs,'statSync',()=>({isDirectory:()=>true,dev:1n,ino:2n}));
  syncBuiltinESMExports();
  try{
    for(const other of [root+'\\child','\\\\other\\team\\repo','\\\\nas\\team\\sibling'])
      assert.equal(samePath(other,root),false);
    assert.equal(paths.length,0);
    assert.ok(samePath('\\\\?\\UNC\\NAS\\team\\REPO',root));
    assert.ok(samePath('\\\\wsl$\\Ubuntu\\home\\me\\repo','\\\\wsl.localhost\\Ubuntu\\home\\me\\repo'));
    assert.ok(!samePath('\\\\wsl$\\Debian\\home\\me\\repo','\\\\wsl.localhost\\Ubuntu\\home\\me\\repo'));
  }finally{t.mock.restoreAll();syncBuiltinESMExports()}
});
