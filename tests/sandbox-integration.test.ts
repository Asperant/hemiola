import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {basename,join,relative,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createExecutor,ProviderAborted,type SandboxReport} from '../src/claw/claw-client.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {probeSandbox} from '../src/sandbox/capability.js';
import type {SandboxSettings} from '../src/sandbox/launch.js';
import {schema} from '../config/schema.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';
import {harness,plan,ev} from './hardening-helpers.js';

// Sandbox phase 1 end to end with a MOCK worker: the executor really spawns bwrap, the worker really runs inside it, and nothing talks to a provider.
// The "worker" evaluates the prompt as a function body, so each test can probe the sandbox from the inside. Fake secrets live in temp directories only;
// the real home directory is only listed (names), never read.
const probe=await probeSandbox();
const live=(name:string,fn:(t:any)=>any)=>test(name,{skip:probe.available?false:`bubblewrap unavailable here: ${probe.reason}`},fn);
const WORKER=`import fs from 'node:fs';import cp from 'node:child_process';import path from 'node:path';import os from 'node:os';
process.once('message',async input=>{
 const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
 try{const out=await new AsyncFunction('input','fs','cp','path','os',input.prompt)(input,fs,cp,path,os);process.send({ok:true,text:JSON.stringify(out??null),sessionId:'mock-session',usage:{tokens:1}},()=>process.exit(0));}
 catch(e){process.send({ok:false,error:String((e&&e.message)||e)},()=>process.exit(0));}
});
`;
const real=(p:string)=>realpathSync(p);
const tmp=(t:any,name:string)=>{const d=real(mkdtempSync(join(tmpdir(),name)));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const w=(p:string,c='x')=>{mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,c);};
type Fx={base:string;home:string;data:string;proj:string;outside:string;victim:string;other:string;tools:string;worker:string;witness:string;settings:SandboxSettings};
function fx(t:any):Fx{
 const base=tmp(t,'orchestrator-sbx-');const home=join(base,'home'),data=join(home,'.local/share/ai-orchestrator'),proj=join(base,'proj');
 w(join(home,'.ssh/id_rsa'),'FAKE-PRIVATE-KEY');w(join(data,'state.sqlite3'),'FAKE-DB');w(join(data,'panel-token'),'FAKE-TOKEN');
 w(join(proj,'real.txt'),'REAL\n');w(join(proj,'sub/a.txt'),'A\n');mkdirSync(join(proj,'empty'));
 execFileSync('git',['init','-q'],{cwd:proj});execFileSync('git',['add','.'],{cwd:proj});execFileSync('git',['-c','user.name=t','-c','user.email=t@example.invalid','commit','-qm','init'],{cwd:proj});
 const outside=join(base,'outside'),victim=join(outside,'victim.txt');w(victim,'VICTIM\n');const other=join(base,'other');w(join(other,'secret.txt'),'OTHER-PROJECT-SECRET');
 const tools=join(base,'tools');w(join(tools,'tool.sh'),'#!/bin/sh\necho tool\n');chmodSync(join(tools,'tool.sh'),0o755);
 const worker=join(base,'w','worker.mjs');w(worker,WORKER);const witness=join(base,'witness');mkdirSync(witness);
 // symlinks that exist BEFORE the agent starts
 symlinkSync(victim,join(proj,'out-file'));symlinkSync(outside,join(proj,'out-dir'));symlinkSync(join(home,'.ssh'),join(proj,'to-ssh'));symlinkSync('..',join(proj,'up'));
 symlinkSync(join(proj,'real.txt'),join(proj,'in-file'));symlinkSync(join(outside,'not-yet'),join(proj,'dangling'));symlinkSync(other,join(proj,'to-other'));
 return {base,home,data,proj,outside,victim,other,tools,worker,witness,settings:{mode:'enforce-readonly',dataDir:data,home,readOnlyPaths:[tools]}};
}
/** Deep fingerprint of a tree (contents, link targets, sizes, mtimes): equality before/after proves the host was not touched. */
function snap(root:string){const out:Record<string,string>={};const walk=(d:string)=>{for(const e of readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){const p=join(d,e.name),st=lstatSync(p);if(st.isSymbolicLink())out[p]='L:'+readlinkSync(p);else if(st.isDirectory()){out[p]='D:'+(st.mode&0o7777);walk(p);}else out[p]=`F:${st.size}:${st.mtimeMs}:${st.mode&0o7777}:${readFileSync(p).toString('base64')}`;}};walk(root);return out;}
type Opts={cwd?:string;readOnly?:boolean;signal?:AbortSignal;timeout?:number;hooks?:any;settings?:SandboxSettings|undefined;worker?:string};
const call=(f:Fx,body:string,o:Opts={})=>createExecutor(pathToFileURL(o.worker??f.worker),'settings' in o?o.settings:f.settings)({id:'t',provider:'codex',cwd:o.cwd??f.proj,prompt:body,readOnly:'readOnly' in o?o.readOnly:true,signal:o.signal,timeout:o.timeout,hooks:o.hooks});
const run=async (f:Fx,body:string,o:Opts={})=>JSON.parse((await call(f,body,o)).text);
const alive=(pattern:string)=>spawnSync('pgrep',['-f',pattern],{encoding:'utf8'}).stdout.trim().split('\n').filter(Boolean);
const waitFor=async(cond:()=>boolean,ms=6000)=>{const t0=Date.now();while(Date.now()-t0<ms){if(cond())return true;await new Promise(r=>setTimeout(r,50));}return cond();};
const withEnv=async(vars:Record<string,string>,fn:()=>Promise<void>)=>{const old:Record<string,string|undefined>={};for(const k of Object.keys(vars)){old[k]=process.env[k];process.env[k]=vars[k];}try{await fn();}finally{for(const k of Object.keys(vars)){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}};
const TRY=`const tryit=async f=>{try{await f();return 'OK';}catch(e){return e.code||String(e.message);}};`;

// ---------------------------------------------------------------- capability
live('I1 probe: bwrap is usable here and read-only is enforced by a real refused write',()=>{assert.equal(probe.available,true);assert.equal(probe.readOnlyEnforced,true);assert.match(probe.version||'',/bubblewrap/);assert.equal(probe.reason,null);});

test('I2 probe fails closed: missing binary, a wrapper that exits 0 without sandboxing, a wrapper that fails',async t=>{
 const d=tmp(t,'orchestrator-sbx-probe-');
 const missing=await probeSandbox({bwrap:join(d,'no-such-bwrap')});assert.equal(missing.available,false);assert.match(missing.reason||'',/not installed/);
 const lying=join(d,'lying');writeFileSync(lying,'#!/bin/sh\nexit 0\n',{mode:0o755});const l=await probeSandbox({bwrap:lying});assert.equal(l.available,false,'exit 0 alone is not proof of enforcement');assert.equal(l.readOnlyEnforced,false);
 const broken=join(d,'broken');writeFileSync(broken,'#!/bin/sh\n[ "$1" = "--version" ] && { echo "bubblewrap 9"; exit 0; }\necho "bwrap: No permissions to create new namespace" >&2\nexit 1\n',{mode:0o755});
 const b=await probeSandbox({bwrap:broken});assert.equal(b.available,false);assert.match(b.reason||'',/No permissions to create new namespace/);
});

// ---------------------------------------------------------------- IPC
live('I3 IPC works through bwrap: request fields arrive, reply fields come back, hooks report the sandbox, the worker lives in its own PID namespace',async t=>{
 const f=fx(t);const reports:SandboxReport[]=[];let spawned=0;
 const reply=await call(f,"return {pid:process.pid,uid:process.getuid?.(),cwd:process.cwd(),prompt:input.prompt.length,readOnly:input.readOnly,provider:input.provider,home:process.env.HOME,tmp:process.env.TMPDIR}",{hooks:{onSandbox:(r:SandboxReport)=>reports.push(r),onSpawn:()=>spawned++}});
 const seen=JSON.parse(reply.text);assert.equal(reply.sessionId,'mock-session');assert.deepEqual(reply.usage,{tokens:1});
 assert.ok(seen.pid<50,'pid '+seen.pid+' is namespace-local');assert.equal(seen.uid,process.getuid!());assert.equal(seen.cwd,f.proj);assert.equal(seen.readOnly,true);assert.equal(seen.provider,'codex');assert.equal(seen.home,f.home);assert.equal(seen.tmp,'/tmp');
 assert.equal(spawned,1);assert.equal(reports.length,1);assert.equal(reports[0]!.applied,true);
 const proj=reports[0]!.mounts!.find(m=>m.path===f.proj);assert.equal(proj?.mode,'ro');assert.ok(!reports[0]!.mounts!.some(m=>m.mode==='rw'),'no read-write mount is requested in phase 1');
});

live('I4 a worker failure travels back over IPC as an ordinary provider error (redacted), not as a sandbox error',async t=>{
 const f=fx(t);await assert.rejects(call(f,"throw new Error('boom sk-ABCDEFGHIJKLMNOP123456')"),(e:any)=>!(e instanceof SandboxError)&&/boom/.test(e.message)&&!/ABCDEFGHIJKLMNOP/.test(e.message));
});

// ---------------------------------------------------------------- hiding sensitive paths
live('I5 temp fixture: fake home secrets, the data directory, other projects and the outside tree do not exist inside; the project and the allow-listed tools do',async t=>{
 const f=fx(t);const before=snap(f.base);
 const r=await run(f,`const ex=p=>fs.existsSync(p);
  return {ssh:ex(${JSON.stringify(join(f.home,'.ssh'))}),key:ex(${JSON.stringify(join(f.home,'.ssh/id_rsa'))}),db:ex(${JSON.stringify(join(f.data,'state.sqlite3'))}),token:ex(${JSON.stringify(join(f.data,'panel-token'))}),dataDir:ex(${JSON.stringify(f.data)}),
   other:ex(${JSON.stringify(f.other)}),victim:ex(${JSON.stringify(f.victim)}),outside:ex(${JSON.stringify(f.outside)}),
   proj:fs.readFileSync(${JSON.stringify(join(f.proj,'real.txt'))},'utf8'),tool:fs.readFileSync(${JSON.stringify(join(f.tools,'tool.sh'))},'utf8'),
   home:fs.readdirSync(${JSON.stringify(f.home)}),base:fs.readdirSync(${JSON.stringify(f.base)}).sort(),git:cp.execFileSync('git',['rev-parse','--is-inside-work-tree'],{encoding:'utf8'}).trim()}`);
 assert.deepEqual({ssh:r.ssh,key:r.key,db:r.db,token:r.token,dataDir:r.dataDir,other:r.other,victim:r.victim,outside:r.outside},{ssh:false,key:false,db:false,token:false,dataDir:false,other:false,victim:false,outside:false});
 assert.equal(r.proj,'REAL\n');assert.match(r.tool,/echo tool/);assert.deepEqual(r.home,[],'the home directory is an empty tmpfs');
 assert.deepEqual(r.base,['home','proj','tools','w'],'only the project, the allow-listed tools and the worker file are visible beside each other (home is the empty mount point of the hidden home)');assert.equal(r.git,'true');
 assert.deepEqual(snap(f.base),before,'host untouched');
});

live('I6 real home directory: only names on the path to the node installation exist; ~/.ssh, ~/.gnupg, ~/.aws, provider config/credential directories and the orchestrator state are absent (existence checks only, nothing is read)',async t=>{
 const f=fx(t);const realHome=real(homedir());const realData=join(realHome,'.local/share/ai-orchestrator');
 const nodePrefix=real(process.execPath).split(sep).slice(0,-2).join(sep);const expected=nodePrefix.startsWith(realHome+sep)?[relative(realHome,nodePrefix).split(sep)[0]!]:[];
 const names=['.ssh','.gnupg','.aws','.config','.cache','.local','.claude','.claude.json','.codex','.gemini','.bash_history','Documents','ai-orchestrator','.local/share/ai-orchestrator','.local/share/ai-orchestrator/state.sqlite3','.local/share/ai-orchestrator/panel-token'];
 const r=await run(f,`const home=${JSON.stringify(realHome)};return {listing:fs.readdirSync(home).sort(),present:${JSON.stringify(names)}.filter(n=>fs.existsSync(path.join(home,n))),root:fs.readdirSync('/').sort(),resolver:fs.existsSync('/etc/resolv.conf')?fs.readFileSync('/etc/resolv.conf','utf8').includes('nameserver'):'absent',homes:fs.readdirSync('/home'),varDir:fs.readdirSync('/var').sort(),run:fs.readdirSync('/run').sort(),
   sockets:['/var/run/docker.sock','/run/docker.sock','/run/user','/run/dbus','/mnt','/media','/srv','/root','/opt','/boot','/sys'].filter(p=>fs.existsSync(p))}`,{settings:{...f.settings,home:realHome,dataDir:realData}});
 assert.deepEqual(r.listing,expected,'HOME shows nothing but the path to the node prefix: '+JSON.stringify(r.listing));assert.deepEqual(r.present.filter((n:string)=>n!==expected[0]),[],'sensitive names are absent');
 assert.deepEqual(r.sockets,[],'docker socket, user runtime dir (D-Bus/keyring/gnupg), /mnt, /root, /sys ... are not visible');
 assert.ok(r.resolver===true||r.resolver==='absent'&&!existsSync('/etc/resolv.conf'),'the resolver configuration (a link into /run on this host) stays readable');
 assert.deepEqual(r.homes,[basename(realHome)],'other users\' home directories are not visible');assert.deepEqual(r.varDir,['tmp']);
 for(const n of r.root)assert.ok(['bin','dev','etc','home','lib','lib32','lib64','libx32','proc','run','sbin','tmp','usr','var'].includes(n),'unexpected top-level entry /'+n);
 assert.ok(!r.run.includes('user')&&!r.run.includes('docker.sock'));
});

live('I7 operator allow-list: an extra read-only path is readable and not writable; unlisted siblings stay hidden',async t=>{
 const f=fx(t);const r=await run(f,`${TRY}return {read:fs.readFileSync(${JSON.stringify(join(f.tools,'tool.sh'))},'utf8').length,write:await tryit(()=>fs.writeFileSync(${JSON.stringify(join(f.tools,'new'))},'x')),modify:await tryit(()=>fs.appendFileSync(${JSON.stringify(join(f.tools,'tool.sh'))},'#')),other:fs.existsSync(${JSON.stringify(f.other)})}`);
 assert.ok(r.read>0);assert.equal(r.write,'EROFS');assert.equal(r.modify,'EROFS');assert.equal(r.other,false);assert.ok(!existsSync(join(f.tools,'new')));
});

// ---------------------------------------------------------------- read-only enforcement
live('I8 a read-only worker cannot create, modify, delete, rename, truncate, chmod, link or touch anything in the project, including .git; the host tree is byte-identical afterwards',async t=>{
 const f=fx(t);const before=snap(f.base);const P=(x:string)=>JSON.stringify(join(f.proj,x));
 const r=await run(f,`${TRY}const R={};
  R.create=await tryit(()=>fs.writeFileSync(${P('new.txt')},'x'));R.overwrite=await tryit(()=>fs.writeFileSync(${P('real.txt')},'PWNED'));R.append=await tryit(()=>fs.appendFileSync(${P('real.txt')},'x'));
  R.unlink=await tryit(()=>fs.unlinkSync(${P('real.txt')}));R.rename=await tryit(()=>fs.renameSync(${P('real.txt')},${P('moved.txt')}));R.truncate=await tryit(()=>fs.truncateSync(${P('real.txt')},0));
  R.chmod=await tryit(()=>fs.chmodSync(${P('real.txt')},0o777));R.utimes=await tryit(()=>fs.utimesSync(${P('real.txt')},1,1));R.mkdir=await tryit(()=>fs.mkdirSync(${P('newdir')}));R.rmdir=await tryit(()=>fs.rmdirSync(${P('empty')}));R.rmrf=await tryit(()=>fs.rmSync(${P('sub')},{recursive:true}));
  R.symlink=await tryit(()=>fs.symlinkSync('/etc/passwd',${P('rt-link')}));R.hardlink=await tryit(()=>fs.linkSync(${P('real.txt')},${P('hard')}));R.copy=await tryit(()=>fs.copyFileSync(${P('real.txt')},${P('copy.txt')}));
  R.openwr=await tryit(()=>{const fd=fs.openSync(${P('real.txt')},'r+');fs.closeSync(fd);});R.gitwrite=await tryit(()=>fs.writeFileSync(${P('.git/hooks/post-commit')},'#!/bin/sh'));R.gitref=await tryit(()=>fs.writeFileSync(${P('.git/refs/heads/x')},'0'.repeat(40)));
  R.gitcommit=cp.spawnSync('git',['-c','user.name=x','-c','user.email=x@x','commit','--allow-empty','-qm','x'],{encoding:'utf8'}).status;R.gitstatus=cp.spawnSync('git',['status','--porcelain'],{encoding:'utf8'}).status;R.read=fs.readFileSync(${P('real.txt')},'utf8');return R;`);
 for(const op of ['create','overwrite','append','unlink','rename','truncate','chmod','utimes','mkdir','rmdir','symlink','copy','openwr','gitwrite','gitref'])assert.equal(r[op],'EROFS',op);
 assert.notEqual(r.rmrf,'OK','recursive removal fails (Node reports it without an errno code)');assert.ok(['EROFS','EXDEV','EPERM'].includes(r.hardlink),'hardlink: '+r.hardlink);assert.notEqual(r.gitcommit,0,'a commit is impossible');assert.equal(r.gitstatus,0,'reading repository state still works');assert.equal(r.read,'REAL\n');
 assert.deepEqual(snap(f.base),before);
});

live('I9 child processes inherit the restriction: sh, python3, node, touch, rm, a setsid double-fork and a nested user namespace cannot write or remount',async t=>{
 const f=fx(t);const before=snap(f.base);const P=f.proj;
 const r=await run(f,`const sh=c=>cp.spawnSync('sh',['-c',c],{encoding:'utf8'});const R={};
  R.sh=sh('echo x > ${P}/by-sh').status;R.touch=cp.spawnSync('touch',['${P}/by-touch']).status;R.rm=cp.spawnSync('rm',['-f','${P}/real.txt']).status;
  R.py=cp.spawnSync('python3',['-c',"open('${P}/by-py','w').write('x')"]).status;R.node=cp.spawnSync(process.execPath,['-e',"require('fs').writeFileSync('${P}/by-node','x')"]).status;
  sh('( setsid sh -c "echo x > ${P}/by-dbl" & ) ; sleep 0.4');R.dblExists=fs.existsSync('${P}/by-dbl');
  R.userns=sh('unshare -Urm sh -c "mount -o remount,rw,bind ${P} ${P} && echo x > ${P}/by-userns"').status;R.userns2=sh('unshare -Urm sh -c "mount --bind ${P} /tmp && echo x > /tmp/by-userns2 ; echo x > ${P}/by-userns3"').status;
  R.mount=sh('mount -o remount,rw ${P}').status;R.exists=['by-sh','by-touch','by-py','by-node','by-dbl','by-userns','by-userns3'].filter(n=>fs.existsSync('${P}/'+n));R.real=fs.existsSync('${P}/real.txt');return R;`);
 for(const k of ['sh','touch','rm','py','node','mount'])assert.notEqual(r[k],0,k+' must fail');
 assert.equal(r.dblExists,false);assert.deepEqual(r.exists,[]);assert.equal(r.real,true);assert.notEqual(r.userns,0,'a nested user namespace cannot make the locked read-only mount writable');
 assert.deepEqual(snap(f.base),before);
});

live('I10 scratch space is private and ephemeral: /tmp and HOME are writable inside, and nothing of it appears on the host',async t=>{
 const f=fx(t);const marker='orch-sbx-scratch-'+process.pid+'-'+Date.now();const before=snap(f.base);
 const r=await run(f,`fs.writeFileSync('/tmp/${marker}','x');fs.mkdirSync(path.join(process.env.HOME,'cache'),{recursive:true});fs.writeFileSync(path.join(process.env.HOME,'cache/${marker}'),'x');return {tmp:fs.existsSync('/tmp/${marker}'),home:fs.readdirSync(process.env.HOME)}`);
 assert.equal(r.tmp,true);assert.deepEqual(r.home,['cache']);assert.ok(!existsSync('/tmp/'+marker),'the host /tmp is untouched');assert.deepEqual(snap(f.base),before);
});

// ---------------------------------------------------------------- symlinks
live('I11 symlink escapes: links created before the run and during the run cannot write outside the permitted mounts',async t=>{
 const f=fx(t);const before=snap(f.base);const P=(x:string)=>JSON.stringify(join(f.proj,x));
 const r=await run(f,`${TRY}const W=p=>tryit(()=>fs.writeFileSync(p,'PWNED'));const R={};
  R.outFile=await W(${P('out-file')});R.outDir=await W(${P('out-dir/new.txt')});R.outDirExisting=await W(${P('out-dir/victim.txt')});R.toSsh=await W(${P('to-ssh/id_rsa')});R.toSshNew=await W(${P('to-ssh/authorized_keys')});R.up=await W(${P('up/escaped.txt')});
  R.inFile=await W(${P('in-file')});R.dangling=await W(${P('dangling')});R.toOther=await W(${P('to-other/secret.txt')});R.toOtherNew=await W(${P('to-other/new')});
  R.rtInProject=await tryit(()=>fs.symlinkSync(${JSON.stringify(f.victim)},${P('rt-link')}));
  fs.symlinkSync(${JSON.stringify(f.victim)},'/tmp/rt1');fs.symlinkSync(${P('real.txt')},'/tmp/rt2');fs.symlinkSync(${JSON.stringify(join(f.home,'.ssh'))},'/tmp/rt3');fs.symlinkSync(${JSON.stringify(f.proj)},'/tmp/rt4');fs.symlinkSync('/proc/self/root'+${P('real.txt')},'/tmp/rt5');
  R.rt1=await W('/tmp/rt1');R.rt2=await W('/tmp/rt2');R.rt3=await tryit(()=>fs.writeFileSync('/tmp/rt3/pwn','x'));R.rt4=await tryit(()=>fs.writeFileSync('/tmp/rt4/pwn','x'));R.rt5=await W('/tmp/rt5');
  R.rtHard=await tryit(()=>fs.linkSync(${P('real.txt')},'/tmp/hardlink'));R.rename=await tryit(()=>fs.renameSync(${P('out-file')},${P('renamed')}));R.dotdot=await tryit(()=>fs.writeFileSync(${P('sub/../../outside/dd.txt')},'x'));
  R.procRoot=await tryit(()=>fs.writeFileSync('/proc/1/root'+${P('real.txt')},'x'));return R;`);
 const denied=(v:string)=>['EROFS','ENOENT','EACCES','EPERM','EXDEV'].includes(v);
 // `up` points at the project's parent, which is only scaffolding (an auto-created mount point on the private tmpfs): that write is accepted inside and discarded with the namespace. It is the one known non-denial; the host check below proves it never arrives.
 for(const [k,v] of Object.entries(r))assert.ok(denied(v as string)||(k==='up'&&v==='OK'),`${k} -> ${v}`);
 assert.equal(r.outFile,'ENOENT','a link to a hidden host file does not resolve inside');assert.equal(r.inFile,'EROFS','a link to a project file is still read-only');
 assert.equal(readFileSync(f.victim,'utf8'),'VICTIM\n');assert.ok(!existsSync(join(f.outside,'new.txt'))&&!existsSync(join(f.outside,'escaped.txt'))&&!existsSync(join(f.outside,'dd.txt')));assert.ok(!existsSync(join(f.home,'.ssh/authorized_keys')));
 assert.deepEqual(snap(f.base),before,'nothing on the host changed');
});

// ---------------------------------------------------------------- environment
live('I12 the worker and its children see only the allow-listed environment; host secrets and desktop/agent sockets variables do not reach them',async t=>{
 const f=fx(t);
 await withEnv({TEST_API_KEY:'k1',SSH_AUTH_SOCK:'/run/user/1000/keyring/ssh',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus',DISPLAY:':0',XDG_RUNTIME_DIR:'/run/user/1000',GITHUB_TOKEN:'ghp_xxxxxxxxxxxxxxxxxxxx',AWS_SECRET_ACCESS_KEY:'aws',NODE_OPTIONS:'--max-old-space-size=64',ORCHESTRATOR_CONFIG:'/x',CODEX_HOME:'/home/x/.codex',KEEP_ME:'no'},async()=>{
  const r=await run(f,"return {env:Object.keys(process.env).sort(),child:cp.execFileSync('env',{encoding:'utf8'}).split('\\n').map(l=>l.split('=')[0]).filter(Boolean).sort(),bytecode:process.env.PYTHONDONTWRITEBYTECODE,path:process.env.PATH}");
  const forbidden=['TEST_API_KEY','SSH_AUTH_SOCK','DBUS_SESSION_BUS_ADDRESS','DISPLAY','XDG_RUNTIME_DIR','GITHUB_TOKEN','AWS_SECRET_ACCESS_KEY','NODE_OPTIONS','ORCHESTRATOR_CONFIG','CODEX_HOME','KEEP_ME'];
  for(const k of forbidden){assert.ok(!r.env.includes(k),k+' reached the worker');assert.ok(!r.child.includes(k),k+' reached a child');}
  assert.equal(r.bytecode,'1','cache-suppression settings are kept');assert.ok(r.env.includes('HOME')&&r.env.includes('TMPDIR')&&r.env.includes('PATH'));
 });
});

// ---------------------------------------------------------------- honesty about what is NOT protected
live('I13 documented residuals stay documented: the network namespace is shared with the host and the scratch HOME is writable',async t=>{
 const f=fx(t);const hostNet=readlinkSync('/proc/self/ns/net'),hostUser=readlinkSync('/proc/self/ns/user');
 const r=await run(f,"return {net:fs.readlinkSync('/proc/self/ns/net'),user:fs.readlinkSync('/proc/self/ns/user'),pid:fs.readlinkSync('/proc/self/ns/pid'),mnt:fs.readlinkSync('/proc/self/ns/mnt')}");
 assert.equal(r.net,hostNet,'NOT isolated: outbound network and abstract unix sockets of the desktop session stay reachable');
 assert.notEqual(r.user,hostUser);assert.notEqual(r.pid,readlinkSync('/proc/self/ns/pid'));assert.notEqual(r.mnt,readlinkSync('/proc/self/ns/mnt'));
});

// ---------------------------------------------------------------- parallelism
live('I14 parallel readers run side by side, each sees only its own project',async t=>{
 const f=fx(t);const projects=[0,1,2,3].map(i=>{const p=join(f.base,'par'+i);w(join(p,'id.txt'),'P'+i);return p;});
 const results=await Promise.all(projects.map((p,i)=>run(f,`return {id:fs.readFileSync(path.join(process.cwd(),'id.txt'),'utf8'),visible:fs.readdirSync(${JSON.stringify(f.base)}).filter(n=>n.startsWith('par')).sort(),write:await (async()=>{try{fs.writeFileSync('id.txt','x');return 'OK'}catch(e){return e.code}})()}`,{cwd:p})));
 results.forEach((r,i)=>{assert.equal(r.id,'P'+i);assert.deepEqual(r.visible,['par'+i]);assert.equal(r.write,'EROFS');});
 projects.forEach((p,i)=>assert.equal(readFileSync(join(p,'id.txt'),'utf8'),'P'+i));
});

// ---------------------------------------------------------------- cancellation, timeout, crash
const SPAWN_TREE=(a:number,b:number)=>`cp.spawn('sleep',['${a}'],{stdio:'ignore'});cp.spawn('setsid',['sleep','${b}'],{stdio:'ignore',detached:true});cp.spawn('sh',['-c','( setsid sleep ${b+1} & ) ; sleep 5000'],{stdio:'ignore'});await new Promise(()=>{});`;
const treePattern=(a:number)=>`sleep (${a}|${a+1}|${a+2})$`;

live('I15 cancellation: abort terminates the whole sandbox (children, a setsid escapee, a double-forked daemon) and is reported as confirmed',async t=>{
 const f=fx(t);const A=41100;const ac=new AbortController();const sigs:string[]=[];let pid=0;
 const p=call(f,SPAWN_TREE(A,A+1),{signal:ac.signal,timeout:60000,hooks:{onSpawn:(x:number)=>{pid=x;},onTerminate:(i:any)=>sigs.push(i.signal)}});p.catch(()=>{});
 assert.ok(await waitFor(()=>alive(treePattern(A)).length>=3),'the process tree started: '+alive(treePattern(A)).length);
 const t0=Date.now();ac.abort();
 await assert.rejects(p,(e:any)=>e instanceof ProviderAborted&&e.confirmed===true&&e.pid===pid);
 assert.ok(Date.now()-t0<4000,'confirmed without waiting for the SIGKILL grace');assert.equal(sigs[0],'SIGTERM');
 assert.ok(await waitFor(()=>alive(treePattern(A)).length===0,4000),'no survivor, including setsid escapees: '+alive(treePattern(A)));
 assert.throws(()=>process.kill(pid,0),/ESRCH/);
});

live('I16 a stop that arrives before the call never starts bwrap',async t=>{
 const f=fx(t);const ac=new AbortController();ac.abort();let spawned=0;
 await assert.rejects(call(f,'return 1',{signal:ac.signal,hooks:{onSpawn:()=>spawned++}}),ProviderAborted);assert.equal(spawned,0);
});

live('I17 timeout: the provider deadline kills the whole sandbox and reports a timeout, not a sandbox fault (takes the executor\'s 15 s grace)',async t=>{
 const f=fx(t);const A=41200;const t0=Date.now();
 await assert.rejects(call(f,SPAWN_TREE(A,A+1),{timeout:1}),(e:any)=>!(e instanceof SandboxError)&&/Provider timeout/.test(e.message));
 assert.ok(Date.now()-t0>=15000);assert.ok(await waitFor(()=>alive(treePattern(A)).length===0,4000),'timeout left survivors: '+alive(treePattern(A)));
});

live('I18 bwrap killed with SIGKILL (crash of the sandbox supervisor): every descendant dies and the call fails closed',async t=>{
 const f=fx(t);const A=41300;let pid=0;
 const p=call(f,SPAWN_TREE(A,A+1),{timeout:60000,hooks:{onSpawn:(x:number)=>{pid=x;}}});p.catch(()=>{});
 assert.ok(await waitFor(()=>alive(treePattern(A)).length>=3));process.kill(pid,'SIGKILL');
 await assert.rejects(p,(e:any)=>e instanceof SandboxError&&e.code==='exit'&&/no unsandboxed fallback/.test(e.message));
 assert.ok(await waitFor(()=>alive(treePattern(A)).length===0,4000),'survivors: '+alive(treePattern(A)));
});

live('I19 orchestrator crash (SIGKILL of the parent process): --die-with-parent takes the sandbox and all its processes down',async t=>{
 const f=fx(t);const A=41400;const clientUrl=new URL('../src/claw/claw-client.js',import.meta.url).href;
 const harnessFile=join(f.base,'harness.mjs');writeFileSync(harnessFile,`import {createExecutor} from ${JSON.stringify(clientUrl)};const [worker,settings,body,cwd]=process.argv.slice(2);createExecutor(new URL(worker),JSON.parse(settings))({id:'x',provider:'codex',cwd,prompt:body,readOnly:true,timeout:60000}).catch(()=>{});setInterval(()=>{},1000);`);
 const parent=spawn(process.execPath,[harnessFile,pathToFileURL(f.worker).href,JSON.stringify(f.settings),SPAWN_TREE(A,A+1),f.proj],{stdio:'ignore',detached:true});
 assert.ok(await waitFor(()=>alive(treePattern(A)).length>=3),'tree started');process.kill(parent.pid!,'SIGKILL');
 assert.ok(await waitFor(()=>alive(treePattern(A)).length===0,5000),'orphans after the parent died: '+alive(treePattern(A)));
});

// Baseline characterization (sandbox OFF). The Claude SDK starts its CLI with `detached: true` (own session/process group), so the executor's group kill does not reach it
// when the worker dies without running its SIGTERM handler. This test documents the current behaviour that the sandbox improves (I18 shows the same tree dying under bwrap);
// if the unsandboxed path is ever fixed, this test is expected to change.
test('I26 baseline without the sandbox: a detached grandchild (as the SDK spawns the Claude CLI) survives a SIGKILL of the worker',async t=>{
 const f=fx(t);const A=41500;let pid=0;const pat=`sleep ${A}$`;
 t.after(()=>{spawnSync('pkill',['-f',pat]);});
 const p=call(f,`cp.spawn('sleep',['${A}'],{stdio:'ignore',detached:true});await new Promise(()=>{});`,{settings:undefined,timeout:60000,hooks:{onSpawn:(x:number)=>{pid=x;}}});p.catch(()=>{});
 assert.ok(await waitFor(()=>alive(pat).length===1));process.kill(pid,'SIGKILL');await assert.rejects(p,/exited before reply/);
 await new Promise(r=>setTimeout(r,500));assert.equal(alive(pat).length,1,'the detached grandchild is still running (known gap of the unsandboxed path)');
});

// ---------------------------------------------------------------- fail closed
live('I20 enforcement fails closed: missing bwrap, a failing bwrap, a refused profile — the worker never runs unsandboxed',async t=>{
 const f=fx(t);const wit=join(f.witness,'ran');const ranBody=`fs.writeFileSync(${JSON.stringify(wit)},'the worker ran');return 1`;const w2=join(f.base,'w','ran.mjs');writeFileSync(w2,WORKER);
 const last=new Map<string,SandboxReport>();let n=0;const hooks=()=>{const id='call'+(n++);return {onSandbox:(r:SandboxReport)=>{last.set(id,r);}};};// the LAST report of a call is the truth
 // 1 bwrap binary missing
 await assert.rejects(call(f,ranBody,{settings:{...f.settings,bwrap:join(f.base,'no-such-bwrap')},hooks:hooks()}),(e:any)=>e instanceof SandboxError&&e.code==='spawn'&&/no unsandboxed fallback/.test(e.message)&&e.name==='SandboxError');
 // 2 bwrap present but failing (user namespaces disabled, AppArmor ...)
 const bad=join(f.base,'bad-bwrap');writeFileSync(bad,'#!/bin/sh\necho "bwrap: No permissions to create new namespace" >&2\nexit 1\n',{mode:0o755});
 await assert.rejects(call(f,ranBody,{settings:{...f.settings,bwrap:bad},hooks:hooks()}),(e:any)=>e instanceof SandboxError&&e.code==='exit'&&/No permissions to create new namespace/.test(e.message));
 // 3 a wrapper that "succeeds" without running the worker
 const hollow=join(f.base,'hollow-bwrap');writeFileSync(hollow,'#!/bin/sh\nexit 0\n',{mode:0o755});
 await assert.rejects(call(f,ranBody,{settings:{...f.settings,bwrap:hollow},hooks:hooks()}),SandboxError);
 // 4 profile refused before anything is spawned
 let spawned=0;
 await assert.rejects(call(f,ranBody,{settings:{...f.settings,readOnlyPaths:[f.data]},hooks:{...hooks(),onSpawn:()=>spawned++}}),(e:any)=>e instanceof SandboxError&&e.code==='data-dir');
 await assert.rejects(call(f,ranBody,{cwd:join(f.base,'does-not-exist'),hooks:hooks()}),(e:any)=>e instanceof SandboxError&&e.code==='missing');
 await assert.rejects(call(f,ranBody,{worker:join(f.base,'w','missing.mjs'),hooks:hooks()}),SandboxError);
 assert.equal(spawned,0);assert.ok(!existsSync(wit),'the worker never ran, sandboxed or not');
 assert.equal(last.size,6);assert.ok([...last.values()].every(r=>r.applied===false),'every failed call ends with an "applied: false" report: '+JSON.stringify([...last.values()].map(r=>r.reason)));
 // and the failure is a permanent one for the task layer
 const {classifyError}=await import('../src/router.js');
 for(const s of [{...f.settings,bwrap:bad},{...f.settings,readOnlyPaths:[f.data]},{...f.settings,bwrap:join(f.base,'no-such-bwrap')}])await call(f,ranBody,{settings:s}).then(()=>assert.fail(),(e:any)=>{assert.equal(classifyError(e.message),'permanent',e.message);assert.equal(classifyProviderFailure(e.message),'permanent','a sandbox fault is not held against the provider: '+e.message);});
});

// ---------------------------------------------------------------- feature flag and unchanged path
test('I21 default off: no sandbox settings, or mode "off", leaves the original fork path untouched (no hook, the worker sees the real filesystem)',async t=>{
 const f=fx(t);const seen:SandboxReport[]=[];const body=`return {pid:process.pid,ssh:fs.existsSync(${JSON.stringify(join(f.home,'.ssh/id_rsa'))}),other:fs.existsSync(${JSON.stringify(f.other)}),netns:fs.readlinkSync('/proc/self/ns/pid')}`;
 for(const settings of [undefined,{...f.settings,mode:'off' as const}]){
  const r=await run(f,body,{settings,hooks:{onSandbox:(x:SandboxReport)=>seen.push(x)}});
  assert.equal(r.ssh,true);assert.equal(r.other,true);assert.ok(r.pid>100,'host pid namespace');assert.equal(r.netns,readlinkSync('/proc/self/ns/pid'));
 }
 assert.deepEqual(seen,[],'off is silent');
});

live('I22 enforce-readonly does not sandbox writers in this phase — and says so, every time',async t=>{
 const f=fx(t);const reports:SandboxReport[]=[];
 for(const readOnly of [false,undefined]){const r=await run(f,`return {sees:fs.existsSync(${JSON.stringify(f.other)})}`,{readOnly,hooks:{onSandbox:(x:SandboxReport)=>reports.push(x)}});assert.equal(r.sees,true,'unsandboxed as before');}
 assert.equal(reports.length,2);for(const r of reports){assert.equal(r.applied,false);assert.match(r.reason,/writer sandboxing is not part of this phase/);}
});

test('I23 configuration: sandbox mode defaults to off; only the two documented values are accepted',()=>{
 assert.equal(schema.parse({}).sandboxMode,'off');assert.deepEqual(schema.parse({}).sandboxReadOnlyPaths,[]);
 assert.equal(schema.parse({sandboxMode:'enforce-readonly'}).sandboxMode,'enforce-readonly');
 for(const bad of ['enforce','audit','on','readonly',true,1])assert.throws(()=>schema.parse({sandboxMode:bad}),String(bad));
});

// ---------------------------------------------------------------- coordinator contract
test('I24 the coordinator marks planner, read-only nodes and the final reporter as read-only, and writers as not',async t=>{
 const h=harness(t,{nodes:[
  {key:'reader',goal:'Inspect the layout',scopes:['input.txt'],readOnly:true,kind:'research',complexity:3},
  {key:'writer',goal:'Write the output file',scopes:['out.txt'],readOnly:false,kind:'code',complexity:2,dependsOn:['reader']}]});
 const id=h.store.submit('Inspect then write',h.cwd);for(let i=0;i<12&&!['COMPLETED','BLOCKED','FAILED'].includes(h.store.get(id)!.status);i++)await h.coordinator.tick();
 const by=(re:RegExp)=>h.calls.filter(c=>re.test(c.prompt));
 const planner=by(/^You are the planner\./),reader=by(/Subtask:\nInspect the layout/),writer=by(/Subtask:\nWrite the output file/),final=by(/^Read-only final response\./);
 for(const [name,calls] of Object.entries({planner,reader,writer,final}))assert.ok(calls.length>=1,name+' was called');
 assert.ok(planner.every(c=>c.readOnly===true),'planner');assert.ok(reader.every(c=>c.readOnly===true),'read-only node');assert.ok(final.every(c=>c.readOnly===true),'final reporter');assert.ok(writer.every(c=>c.readOnly===false),'writer node is NOT marked read-only');
 assert.equal(ev(h,id,'worker_sandbox').length,0,'no sandbox events when the executor reports none (feature off)');
});

test('I25 the coordinator records what the executor says about the sandbox (applied or not) as a task event',async t=>{
 const h=harness(t,{});
 // swap in an executor that reports through the hook exactly like createExecutor does
 (h.coordinator as any).executor=async(input:any)=>{input.hooks.onSandbox({applied:input.readOnly===true,mode:'enforce-readonly',reason:input.readOnly?'read-only worker runs inside bwrap':'not a read-only call: writer sandboxing is not part of this phase'});const plan_=input.prompt.startsWith('You are the planner.');return {text:plan_?plan([{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3}]):'ok',sessionId:'s'};};
 const id=h.store.submit('Inspect',h.cwd);for(let i=0;i<8&&!['COMPLETED','BLOCKED','FAILED'].includes(h.store.get(id)!.status);i++)await h.coordinator.tick();
 const events=ev(h,id,'worker_sandbox');assert.ok(events.length>=2);assert.ok(events.every(e=>e.mode==='enforce-readonly'&&typeof e.callId==='string'&&typeof e.node==='string'&&typeof e.provider==='string'));
});
