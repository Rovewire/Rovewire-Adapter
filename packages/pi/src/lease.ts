import { createHash } from 'node:crypto';
import { mkdir, rmdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { HostError } from './errors.js';
import { atomicWrite, ensureDir, readJsonSettled } from './store.js';

export type LeaseAttestation = 'adapter_created' | 'operator_closed' | 'native_resume';

interface LeaseRecord {
  session_id: string;
  owner: string;
  pid: number;
  attestation: LeaseAttestation;
  acquired_at: string;
  heartbeat_at: string;
}

export class SessionLease {
  constructor(private readonly root: string) {}

  private path(sessionId: string): string {
    const key = createHash('sha256').update(sessionId).digest('hex');
    return join(this.root, `${key}.json`);
  }

  private async serial<T>(sessionId:string,run:()=>Promise<T>) {
    await ensureDir(this.root);
    const guard=this.path(sessionId)+'.changing';
    try{await mkdir(guard)}catch{throw new HostError('busy','Concurrent lease update')}
    try{return await run()}finally{await rmdir(guard)}
  }
  async acquire(sessionId:string,owner:string,attestation:LeaseAttestation,ttlMs=120000):Promise<LeaseRecord>{
    if(!['adapter_created','operator_closed','native_resume'].includes(attestation))throw new HostError('session_not_exclusive','Attestation required');
    return this.serial(sessionId,async()=>{
      const current=await this.read(sessionId);
      const ours=current?.pid===process.pid&&current.owner===owner;
      if(current&&!ours&&(!isStale(current.heartbeat_at,ttlMs)||isAlive(current.pid)))
        throw new HostError('busy','Session already leased');
      const now=new Date().toISOString();
      const record={session_id:sessionId,owner,pid:process.pid,attestation,acquired_at:ours?current.acquired_at:now,heartbeat_at:now};
      await atomicWrite(this.path(sessionId),JSON.stringify(record));
      return record;
    });
  }
  async heartbeat(id:string,owner:string){
    await this.serial(id,async()=>{
      const current=await this.read(id);
      if(current?.owner!==owner||current.pid!==process.pid)throw new HostError('busy','Not the lease owner');
      current.heartbeat_at=new Date().toISOString();
      await atomicWrite(this.path(id),JSON.stringify(current));
    });
  }
  async release(id:string,owner:string){
    await this.serial(id,async()=>{
      const current=await this.read(id);
      if(current?.owner===owner&&current.pid===process.pid)await rm(this.path(id),{force:true});
    });
  }

  async read(sessionId: string): Promise<LeaseRecord | undefined> {
    try {
      const rec=await readJsonSettled<LeaseRecord>(this.path(sessionId),5);
      if(rec&&(rec.session_id!==sessionId||!rec.owner||!Number.isSafeInteger(rec.pid)||rec.pid<=0||
        !Number.isFinite(Date.parse(rec.heartbeat_at))))throw new SyntaxError();
      return rec;
    } catch {throw new HostError('busy','Unverified lease record')}
  }

  async assertOwned(sessionId: string, owner: string): Promise<void> {
    const current = await this.read(sessionId);
    if (!current || current.owner !== owner || current.pid!==process.pid) {
      throw new HostError(
        'session_not_exclusive',
        'submit requires an adapter-owned exclusive lease; adopt a closed session explicitly'
      );
    }
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isStale(heartbeat: string, ttlMs: number): boolean {
  const at = Date.parse(heartbeat);
  return !Number.isFinite(at) || Date.now() - at > ttlMs;
}
