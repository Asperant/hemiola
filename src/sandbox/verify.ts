// Host-side proof that a worker really is inside the sandbox. It reads kernel state about the worker process (namespaces, capabilities, mount flags), so it needs
// no cooperation from the worker and cannot be satisfied by a process that merely claims to be sandboxed. "established" is only reported after this passes, and
// the request is only sent to the worker afterwards.
import {readFileSync,readdirSync,readlinkSync} from 'node:fs';
import {join} from 'node:path';
import {SandboxError} from './bwrap.js';
import type {SandboxProfile} from './bwrap.js';
import type {AgentProfile} from './agent.js';

export type VerifyExpectation={
 /** pid of the process we spawned (the bwrap supervisor) */supervisorPid:number;
 /** realpath of the trusted bwrap binary: /proc/<pid>/exe must be exactly this */executable:string;
 profile:SandboxProfile;
};
export type VerifyOptions={procRoot?:string;timeoutMs?:number;pollMs?:number};
export type Verified={workerPid:number;nspid:number;/** identity (e.g. "pid:[4026534074]") of the worker's pid namespace: lets the executor prove later that no process of it remains */pidNs:string};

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
/** mountinfo field 4 is the root of the mount INSIDE its filesystem: for a bind mount, the path of the bound directory on the host filesystem. Used to prove WHICH host directory a mount comes from. */
export function parseMountRoots(text:string):Map<string,string>{
 const out=new Map<string,string>();
 for(const line of text.split('\n')){
  const f=line.split(' ');if(f.length<10)continue;
  const dash=f.indexOf('-');if(dash<6)continue;
  const unesc=(x:string)=>x.replace(/\\([0-7]{3})/g,(_,o)=>String.fromCharCode(parseInt(o,8)));
  out.set(unesc(f[4]!),unesc(f[3]!));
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

type Located={pid:number;base:string};
/** Polls for the worker: a live descendant of the supervisor whose command line is exactly `argv`. The supervisor must keep being the trusted bwrap binary. */
async function locateWorker(supervisorPid:number,executable:string,argv0:string[],proc:string,deadline:number,timeout:number,poll:number):Promise<Located>{
 for(;;){
  const exe=link(join(proc,String(supervisorPid),'exe'));
  if(exe===null)throw fail('the supervisor exited before the worker could be verified');
  if(exe!==executable)throw fail(`the supervisor process is not the trusted bwrap binary (it is ${exe})`);
  const rows=table(proc);
  for(const pid of rows.keys())if(pid!==supervisorPid&&descends(pid,supervisorPid,rows)){const a=argv(proc,pid);if(a.length===argv0.length&&a.every((x,k)=>x===argv0[k]))return {pid,base:join(proc,String(pid))};}
  if(Date.now()>=deadline)throw fail(`no worker process appeared inside the sandbox within ${timeout} ms`);
  await new Promise(r=>setTimeout(r,poll));
 }
}
/** The worker must be in a CHILD pid namespace: its own pid-namespace identity differs from ours and NSpid lists more than one level. */
function pidNamespaceOf(proc:string,base:string,status:string):{nspid:number;pidNs:string}{
 const w=link(join(base,'ns','pid')),h=link(join(proc,'self','ns','pid'));
 if(!w||!h)throw fail('the pid namespace of the worker cannot be read');
 if(w===h)throw fail('the worker shares the host pid namespace');
 const nspid=(/^NSpid:\s+(.*)$/m.exec(status)?.[1]??'').trim().split(/\s+/).filter(Boolean);
 if(nspid.length<2)throw fail('the worker is not inside a child pid namespace');
 return {nspid:+nspid[nspid.length-1]!,pidNs:w};
}

/** Proof for the PID-only containment profile. It checks the supervisor, the worker's own pid namespace, and nothing else: no filesystem or network property is claimed. */
export async function verifyContainment(exp:{supervisorPid:number;executable:string;argv:string[]},opts:VerifyOptions={}):Promise<Verified>{
 const proc=opts.procRoot??'/proc',timeout=opts.timeoutMs??5000,poll=opts.pollMs??10;
 const w=await locateWorker(exp.supervisorPid,exp.executable,exp.argv,proc,Date.now()+timeout,timeout,poll);
 const ns=pidNamespaceOf(proc,w.base,read(join(w.base,'status'))??'');
 return {workerPid:w.pid,...ns};
}

/** Pids (as seen from here) that are members of the pid namespace with identity `pidNs`. Structural: the kernel, not ancestry, defines membership. */
export function processesInPidNamespace(pidNs:string,procRoot='/proc'):number[]{
 const out:number[]=[];let names:string[];try{names=readdirSync(procRoot);}catch{return out;}
 for(const d of names){if(!/^\d+$/.test(d))continue;if(link(join(procRoot,d,'ns','pid'))===pidNs)out.push(+d);}
 return out;
}
/** Waits (bounded) until no process of the namespace is left. Returns the pids that remained (empty = gone). */
export async function waitNamespaceEmpty(pidNs:string,opts:{timeoutMs?:number;pollMs?:number;procRoot?:string}={}):Promise<number[]>{
 const deadline=Date.now()+(opts.timeoutMs??2000);
 for(;;){const left=processesInPidNamespace(pidNs,opts.procRoot);if(!left.length||Date.now()>=deadline)return left;await new Promise(r=>setTimeout(r,opts.pollMs??20));}
}

/** Shared host-side inspection: the worker is where it should be, in its own namespaces, without capabilities; returns what the caller needs to check the mount table. */
async function inspectWorker(exp:{supervisorPid:number;executable:string},argv0:string[],opts:VerifyOptions){
 const proc=opts.procRoot??'/proc',timeout=opts.timeoutMs??5000,poll=opts.pollMs??10;
 const w=await locateWorker(exp.supervisorPid,exp.executable,argv0,proc,Date.now()+timeout,timeout,poll);
 const base=w.base;
 // it must live in its own pid/mount/ipc/uts/user namespaces, with every capability dropped
 for(const ns of NAMESPACES){
  const wl=link(join(base,'ns',ns)),h=link(join(proc,'self','ns',ns));
  if(!wl||!h)throw fail(`the ${ns} namespace of the worker cannot be read`);
  if(wl===h)throw fail(`the worker shares the host ${ns} namespace`);
 }
 const status=read(join(base,'status'))??'';
 const pidInfo=pidNamespaceOf(proc,base,status);
 const cap=/^CapEff:\s+([0-9a-fA-F]+)$/m.exec(status)?.[1];
 if(cap===undefined||/[1-9a-fA-F]/.test(cap))throw fail('the worker still holds capabilities');
 const mi=read(join(base,'mountinfo'));if(mi===null)throw fail('the mount table of the worker cannot be read');
 const mounts=parseMountinfo(mi);
 const need=(p:string,test:(m:{ro:boolean;fstype:string})=>boolean,what:string)=>{const m=mounts.get(p);if(!m||!test(m))throw fail(`${what} is not as required inside the worker (${p})`);};
 return {workerPid:w.pid,pidInfo,mounts,roots:parseMountRoots(mi),need};
}

export async function verifySandbox(exp:VerifyExpectation,opts:VerifyOptions={}):Promise<Verified>{
 const {profile}=exp;
 const {workerPid,pidInfo,need}=await inspectWorker(exp,[profile.node,profile.entry],opts);
 // the mount table the worker sees: read-only project and allow-listed paths, scratch tmpfs, hidden home
 need('/',m=>m.fstype==='tmpfs','the root filesystem');
 need('/tmp',m=>m.fstype==='tmpfs','the private /tmp');
 need(profile.home,m=>m.fstype==='tmpfs','the hidden home directory');
 need(profile.project,m=>m.ro,'the read-only project mount');
 for(const p of profile.readOnly)need(p,m=>m.ro,'a read-only allow-list mount');
 for(const p of profile.system)need(p,m=>m.ro,'a read-only system mount');
 for(const p of profile.writable)need(p,m=>!m.ro,'a declared writable mount');
 return {workerPid,...pidInfo};
}

/** Host-side proof for the AGENT profile (agent.ts): everything verifySandbox proves, plus the writable task directory, the read-only `.git` overlays, the reviewed provider state mounts, and that nothing denied (the orchestrator's data directory) is mounted at all. Nothing is claimed about the network. */
export async function verifyAgentSandbox(exp:{supervisorPid:number;executable:string;profile:AgentProfile},opts:VerifyOptions={}):Promise<Verified>{
 const {profile:p}=exp;
 const {workerPid,pidInfo,need,mounts,roots}=await inspectWorker(exp,[p.node,p.entry],opts);
 need('/',m=>m.fstype==='tmpfs','the root filesystem');
 for(const t of ['/tmp','/run','/var/tmp'])need(t,m=>m.fstype==='tmpfs',`the private ${t}`);
 need(p.home,m=>m.fstype==='tmpfs','the hidden home directory');
 const writableHere=p.access==='write';
 if(writableHere&&p.cwd===p.project)need(p.project,m=>!m.ro,'the writable task directory');
 else{need(p.project,m=>m.ro,'the read-only project mount');if(writableHere)need(p.cwd,m=>!m.ro,'the writable task directory');}
 for(const o of p.overlays)need(o,m=>m.ro,'a read-only overlay (.git or provider program files)');
 for(const s of p.state){need(s.path,m=>s.mode==='rw'?!m.ro:m.ro,'a reviewed provider state mount');
  if(s.source!==undefined){// dedicated state: prove it is the dedicated host directory that is mounted there, not the user's own directory of that name
   const rel=s.source.slice(p.home.length),root=roots.get(s.path);
   if(!rel.startsWith('/')||root===undefined||!(root===rel||root.endsWith(rel)))throw fail(`the dedicated provider state mount ${s.path} does not come from the dedicated directory ${s.source}`);}
 }
 for(const x of p.readOnly)need(x,m=>m.ro,'a read-only allow-list mount');
 for(const x of p.system)need(x,m=>m.ro,'a read-only system mount');
 if(p.scratch)need(p.scratch.guest,m=>!m.ro,'the disposable scratch mount');
 for(const d of p.deny)if(mounts.has(d))throw fail(`the denied location ${d} is mounted inside the worker`);
 return {workerPid,...pidInfo};
}
