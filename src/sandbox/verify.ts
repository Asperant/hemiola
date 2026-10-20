// Host-side proof that a worker really is inside the sandbox. It reads kernel state about the worker process (namespaces, capabilities, mount flags), so it needs
// no cooperation from the worker and cannot be satisfied by a process that merely claims to be sandboxed. "established" is only reported after this passes, and
// the request is only sent to the worker afterwards.
import {readFileSync,readdirSync,readlinkSync} from 'node:fs';
import {join} from 'node:path';
import {SandboxError} from './bwrap.js';
import type {SandboxProfile} from './bwrap.js';

export type VerifyExpectation={
 /** pid of the process we spawned (the bwrap supervisor) */supervisorPid:number;
 /** realpath of the trusted bwrap binary: /proc/<pid>/exe must be exactly this */executable:string;
 profile:SandboxProfile;
};
export type VerifyOptions={procRoot?:string;timeoutMs?:number;pollMs?:number};
export type Verified={workerPid:number;nspid:number};

const fail=(why:string)=>new SandboxError(`Sandbox not established: ${why}; the worker was not given any work and no unsandboxed fallback was attempted`,'verify');
const NAMESPACES=['pid','mnt','ipc','uts','user'] as const;

/** mountinfo field 5 is the mount point (octal-escaped), field 6 the per-mount options, and the filesystem type follows the "-" separator. */
export function parseMountinfo(text:string):Map<string,{ro:boolean;fstype:string}>{
 const out=new Map<string,{ro:boolean;fstype:string}>();
 for(const line of text.split('\n')){
  const f=line.split(' ');if(f.length<10)continue;
  const dash=f.indexOf('-');if(dash<6)continue;
  const mp=f[4]!.replace(/\\([0-7]{3})/g,(_,o)=>String.fromCharCode(parseInt(o,8)));
  out.set(mp,{ro:f[5]!.split(',').includes('ro'),fstype:f[dash+1]!});// a later mount on the same point overlays the earlier one
 }
 return out;
}
const read=(p:string)=>{try{return readFileSync(p,'utf8');}catch{return null;}};
const link=(p:string)=>{try{return readlinkSync(p);}catch{return null;}};
function table(proc:string){
 const rows=new Map<number,{ppid:number}>();
 let names:string[];try{names=readdirSync(proc);}catch{return rows;}
 for(const d of names){if(!/^\d+$/.test(d))continue;const st=read(join(proc,d,'stat'));if(!st)continue;const i=st.lastIndexOf(') ');if(i<0)continue;rows.set(+d,{ppid:+st.slice(i+2).split(' ')[1]!});}
 return rows;
}
const descends=(pid:number,root:number,rows:Map<number,{ppid:number}>)=>{for(let p=rows.get(pid)?.ppid,n=0;p&&n<64;p=rows.get(p)?.ppid,n++)if(p===root)return true;return false;};
const argv=(proc:string,pid:number)=>(read(join(proc,String(pid),'cmdline'))??'').split('\0').filter(Boolean);

export async function verifySandbox(exp:VerifyExpectation,opts:VerifyOptions={}):Promise<Verified>{
 const proc=opts.procRoot??'/proc',timeout=opts.timeoutMs??5000,poll=opts.pollMs??10,{profile}=exp;
 const deadline=Date.now()+timeout;
 for(;;){
  // 1 the supervisor must be the trusted binary, still alive
  const exe=link(join(proc,String(exp.supervisorPid),'exe'));
  if(exe===null)throw fail('the sandbox supervisor exited before the worker could be verified');
  if(exe!==exp.executable)throw fail(`the supervisor process is not the trusted bwrap binary (it is ${exe})`);
  // 2 find the worker: a descendant of the supervisor that runs exactly `node <entry>`
  const rows=table(proc);let worker=0;
  for(const pid of rows.keys())if(pid!==exp.supervisorPid&&descends(pid,exp.supervisorPid,rows)){const a=argv(proc,pid);if(a.length===2&&a[0]===profile.node&&a[1]===profile.entry){worker=pid;break;}}
  if(worker){
   const base=join(proc,String(worker));
   // 3 it must live in its own pid/mount/ipc/uts/user namespaces, with every capability dropped
   for(const ns of NAMESPACES){
    const w=link(join(base,'ns',ns)),h=link(join(proc,'self','ns',ns));
    if(!w||!h)throw fail(`the ${ns} namespace of the worker cannot be read`);
    if(w===h)throw fail(`the worker shares the host ${ns} namespace`);
   }
   const status=read(join(base,'status'))??'';
   const nspid=(/^NSpid:\s+(.*)$/m.exec(status)?.[1]??'').trim().split(/\s+/).filter(Boolean);
   if(nspid.length<2)throw fail('the worker is not inside a child pid namespace');
   const cap=/^CapEff:\s+([0-9a-fA-F]+)$/m.exec(status)?.[1];
   if(cap===undefined||/[1-9a-fA-F]/.test(cap))throw fail('the worker still holds capabilities');
   // 4 the mount table the worker sees: read-only project and allow-listed paths, scratch tmpfs, hidden home
   const mi=read(join(base,'mountinfo'));if(mi===null)throw fail('the mount table of the worker cannot be read');
   const mounts=parseMountinfo(mi);
   const need=(p:string,test:(m:{ro:boolean;fstype:string})=>boolean,what:string)=>{const m=mounts.get(p);if(!m||!test(m))throw fail(`${what} is not as required inside the worker (${p})`);};
   need('/',m=>m.fstype==='tmpfs','the root filesystem');
   need('/tmp',m=>m.fstype==='tmpfs','the private /tmp');
   need(profile.home,m=>m.fstype==='tmpfs','the hidden home directory');
   need(profile.project,m=>m.ro,'the read-only project mount');
   for(const p of profile.readOnly)need(p,m=>m.ro,'a read-only allow-list mount');
   for(const p of profile.system)need(p,m=>m.ro,'a read-only system mount');
   for(const p of profile.writable)need(p,m=>!m.ro,'a declared writable mount');
   return {workerPid:worker,nspid:+nspid[nspid.length-1]!};
  }
  if(Date.now()>=deadline)throw fail(`no worker process appeared inside the sandbox within ${timeout} ms`);
  await new Promise(r=>setTimeout(r,poll));
 }
}
