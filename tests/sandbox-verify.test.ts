import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseMountinfo,verifySandbox,type VerifyExpectation} from '../src/sandbox/verify.js';
import {SandboxError,type SandboxProfile} from '../src/sandbox/bwrap.js';
import {classifyError} from '../src/router.js';

// F5: the proof that a worker is inside the sandbox, against a fake /proc so every defect can be produced deterministically. No process is started.
const PROFILE:SandboxProfile={home:'/h/u',project:'/h/u/proj',cwd:'/h/u/proj',node:'/n/bin/node',entry:'/a/worker.js',system:['/usr','/etc'],symlinks:[],readOnly:['/n','/a/worker.js'],writable:[],deny:['/h/u/data']};
const EXE='/usr/bin/bwrap';
type Opt={supervisorExe:string|null;workerNs:Record<string,string>;nspid:string;cap:string;mounts:Record<string,[string,string]>;cmd:string[];workerPpidIsSupervisor:boolean;skipWorker:boolean};
const hostNs:Record<string,string>={pid:'pid:[1]',mnt:'mnt:[2]',ipc:'ipc:[3]',uts:'uts:[4]',user:'user:[5]'};
const goodMounts=():Record<string,[string,string]>=>({'/':['rw','tmpfs'],'/tmp':['rw','tmpfs'],'/h/u':['rw','tmpfs'],'/h/u/proj':['ro','ext4'],'/n':['ro','ext4'],'/a/worker.js':['ro','ext4'],'/usr':['ro','ext4'],'/etc':['ro','ext4'],'/proc':['rw','proc']});
function build(root:string,o:Partial<Opt>={}){
 const x:Opt={supervisorExe:EXE,workerNs:{pid:'pid:[10]',mnt:'mnt:[11]',ipc:'ipc:[12]',uts:'uts:[13]',user:'user:[14]'},nspid:'555\t2',cap:'0000000000000000',mounts:goodMounts(),cmd:[PROFILE.node,PROFILE.entry],workerPpidIsSupervisor:true,skipWorker:false,...o};
 const w=(p:string,c:string)=>{mkdirSync(join(root,p,'..'),{recursive:true});writeFileSync(join(root,p),c);};
 mkdirSync(join(root,'self/ns'),{recursive:true});for(const [k,v] of Object.entries(hostNs))symlinkSync(v,join(root,'self/ns',k));
 const proc=(pid:number,ppid:number)=>w(`${pid}/stat`,`${pid} (x y) S ${ppid} ${pid} ${pid} 0 0 0\n`);
 proc(100,1);if(x.supervisorExe!==null)symlinkSync(x.supervisorExe,join(root,'100/exe'));
 proc(101,100);
 const addWorker=()=>{
  proc(102,x.workerPpidIsSupervisor?101:1);w('102/cmdline',x.cmd.join('\0')+'\0');w('102/status',`Name:\tnode\nNSpid:\t${x.nspid}\nCapEff:\t${x.cap}\n`);
  mkdirSync(join(root,'102/ns'),{recursive:true});for(const [k,v] of Object.entries(x.workerNs))symlinkSync(v,join(root,'102/ns',k));
  w('102/mountinfo',Object.entries(x.mounts).map(([mp,[opt,fs]],i)=>`${30+i} 1 0:${i} / ${mp.replace(/ /g,'\\040')} ${opt},nosuid - ${fs} src rw`).join('\n')+'\n');
 };
 if(!x.skipWorker)addWorker();
 return {addWorker};
}
const tmp=(t:any)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-vfy-')));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const exp:VerifyExpectation={supervisorPid:100,executable:EXE,profile:PROFILE};
const run=(root:string,e:Partial<VerifyExpectation>={})=>verifySandbox({...exp,...e},{procRoot:root,timeoutMs:150,pollMs:5});

test('V1 a worker that is really inside the sandbox is accepted, and its pid inside the namespace is reported',async t=>{
 const r=tmp(t);build(r);const v=await run(r);assert.deepEqual(v,{workerPid:102,nspid:2,pidNs:'pid:[10]'});
});

test('V2 each missing guarantee is refused with a specific reason, as a SandboxError(verify) that ends the task as BLOCKED',async t=>{
 const same=(k:string)=>({...{pid:'pid:[10]',mnt:'mnt:[11]',ipc:'ipc:[12]',uts:'uts:[13]',user:'user:[14]'},[k]:hostNs[k]!});
 const mounts=(f:(m:Record<string,[string,string]>)=>void)=>{const m=goodMounts();f(m);return m;};
 const cases:[string,Partial<Opt>,RegExp][]=[
  ['supervisor is some other program',{supervisorExe:'/tmp/evil/bwrap'},/not the trusted bwrap binary/],
  ['supervisor image was deleted/replaced',{supervisorExe:EXE+' (deleted)'},/not the trusted bwrap binary/],
  ['shares the pid namespace',{workerNs:same('pid')},/shares the host pid namespace/],
  ['shares the mount namespace',{workerNs:same('mnt')},/shares the host mnt namespace/],
  ['shares the ipc namespace',{workerNs:same('ipc')},/shares the host ipc namespace/],
  ['shares the uts namespace',{workerNs:same('uts')},/shares the host uts namespace/],
  ['shares the user namespace',{workerNs:same('user')},/shares the host user namespace/],
  ['not in a child pid namespace (NSpid has one entry)',{nspid:'555'},/not inside a child pid namespace/],
  ['holds capabilities',{cap:'000001ffffffffff'},/still holds capabilities/],
  ['project is writable',{mounts:mounts(m=>{m['/h/u/proj']=['rw','ext4'];})},/read-only project mount is not as required/],
  ['project is not mounted at all (it would be the host path)',{mounts:mounts(m=>{delete m['/h/u/proj'];})},/read-only project mount/],
  ['home is not hidden',{mounts:mounts(m=>{m['/h/u']=['rw','ext4'];})},/hidden home directory/],
  ['/tmp is not private',{mounts:mounts(m=>{m['/tmp']=['rw','ext4'];})},/private \/tmp/],
  ['root is not a tmpfs',{mounts:mounts(m=>{m['/']=['rw','ext4'];})},/root filesystem/],
  ['an allow-listed path is writable',{mounts:mounts(m=>{m['/n']=['rw','ext4'];})},/read-only allow-list mount/],
  ['a system path is writable',{mounts:mounts(m=>{m['/etc']=['rw','ext4'];})},/read-only system mount/],
 ];
 for(const [why,o,re] of cases){const r=tmp(t);build(r,o);await assert.rejects(run(r),(e:any)=>{assert.ok(e instanceof SandboxError,why);assert.equal(e.code,'verify',why);assert.match(e.message,re,why);assert.match(e.message,/no unsandboxed fallback/);assert.equal(classifyError(e.message),'permanent',e.message);return true;},why);}
});

test('V3 no matching worker: absent, wrong command line, or not a descendant of the supervisor — times out instead of trusting something else',async t=>{
 for(const [why,o] of [['no worker process',{skipWorker:true}],['different program',{cmd:['/usr/bin/sleep','100']}],['wrong entry',{cmd:[PROFILE.node,'/other.js']}],['not our descendant',{workerPpidIsSupervisor:false}]] as [string,Partial<Opt>][]){
  const r=tmp(t);build(r,o);await assert.rejects(run(r),(e:any)=>e.code==='verify'&&/no worker process appeared inside the sandbox/.test(e.message),why);
 }
});

test('V4 the supervisor disappearing is a failure, not a pass',async t=>{const r=tmp(t);build(r,{supervisorExe:null});await assert.rejects(run(r),(e:any)=>e.code==='verify'&&/exited before the worker could be verified/.test(e.message));});

test('V5 a worker that appears late is found while polling; the wait is bounded',async t=>{
 const late=tmp(t);const {addWorker}=build(late,{skipWorker:true});
 setTimeout(addWorker,40);// the worker appears 40 ms after verification started
 const v=await verifySandbox(exp,{procRoot:late,timeoutMs:2000,pollMs:5});assert.equal(v.workerPid,102);
 const none=tmp(t);build(none,{skipWorker:true});const t0=Date.now();await assert.rejects(verifySandbox(exp,{procRoot:none,timeoutMs:120,pollMs:5}),/within 120 ms/);assert.ok(Date.now()-t0<1500);
});

test('V6 mountinfo parsing: octal-escaped mount points, per-mount ro flag, filesystem type, later mounts win',()=>{
 const m=parseMountinfo('1 0 0:1 / /a\\040b ro,nosuid - ext4 x rw\n2 1 0:2 / /t rw,relatime shared:3 - tmpfs tmpfs rw\n3 1 0:3 / /t ro - tmpfs tmpfs rw\n');
 assert.deepEqual(m.get('/a b'),{ro:true,fstype:'ext4'});assert.deepEqual(m.get('/t'),{ro:true,fstype:'tmpfs'},'the overlay on top decides');assert.equal(m.size,2);
 assert.equal(parseMountinfo('garbage\n\n').size,0);
});
