/**
 * Stage 5 — verification command isolation. Runs real Bubblewrap (this file is in the isolated group: user + network namespace, no egress).
 * No provider is involved; commands are small shell/python/node one-liners.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync,readlinkSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {commandProblem,buildVerifyArgs,deriveVerifyProfile,runIsolated,probeVerifySandbox,resetVerifyProbe,verifyEnv,VerifyRefused,DENIED_COMMANDS,type VerifySettings} from '../src/execution/verify-sandbox.js';
import {verify,checkKey} from '../src/execution/verifier.js';

function world(t:any){
 const dir=mkdtempSync(join(tmpdir(),'orch-verify-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const project=join(dir,'project'),home=join(dir,'home'),data=join(dir,'state');
 for(const d of [project,join(project,'.git'),join(project,'sub'),home,data])mkdirSync(d,{recursive:true});
 writeFileSync(join(home,'secret.txt'),'TOP-SECRET-HOME');writeFileSync(join(data,'state.sqlite3'),'TOP-SECRET-STATE');writeFileSync(join(project,'tracked.txt'),'tracked\n');
 const settings:VerifySettings={mode:'enforce',dataDir:data,timeoutMs:20_000,home,killGraceMs:300};
 return {dir,project,home,data,settings};
}
const sh=(script:string)=>({cmd:'/bin/sh',args:['-c',script]});
const procHas=(needle:string)=>readdirSync('/proc').filter(p=>/^\d+$/.test(p)).some(p=>{try{return readFileSync(`/proc/${p}/cmdline`,'utf8').includes(needle);}catch{return false;}});
const until=async(f:()=>boolean,ms=4000)=>{const end=Date.now()+ms;while(!f()&&Date.now()<end)await new Promise(r=>setTimeout(r,25));return f();};

test('V1 command validation: privilege/namespace/network tools, traversal, sensitive absolute paths and malformed input are refused; ordinary checks pass',t=>{
 const w=world(t);const ctx={project:w.project,cwd:w.project,homes:[w.home],dataDir:w.data};
 for(const bad of ['sudo','su','doas','pkexec','chroot','mount','nsenter','unshare','bwrap','docker','ssh','nc','/usr/bin/sudo','./sudo'])assert.ok(commandProblem(bad,[],ctx),bad);
 assert.ok(DENIED_COMMANDS.has('sudo'));
 assert.match(commandProblem('../outside/run.sh',[],ctx)!,/leaves the project/);assert.match(commandProblem('sub/../../x',[],ctx)!,/leaves the project/);
 assert.match(commandProblem('cat',[w.data+'/state.sqlite3'],ctx)!,/orchestrator data directory/);assert.match(commandProblem('cat',['/root/.ssh/id_rsa'],ctx)!,/refused/);
 assert.match(commandProblem('cat',['--file='+w.home+'/.ssh/id_rsa'],ctx)!,/refused/);assert.match(commandProblem('ls',[w.home+'/.aws'],ctx)!,/refused/);
 assert.ok(commandProblem('',[],ctx));assert.ok(commandProblem('a\nb',[],ctx));assert.ok(commandProblem('x'.repeat(600),[],ctx));assert.ok(commandProblem('ls',[1 as never],ctx));assert.ok(commandProblem('ls',['a\u0000b'],ctx));assert.ok(commandProblem('ls','x' as never,ctx));
 assert.ok(commandProblem('ls',Array.from({length:300},()=>'a'),ctx));assert.ok(commandProblem('ls',['x'.repeat(9000)],ctx));
 assert.match(commandProblem('bash',['-c','echo hi; sudo rm -rf x'],ctx)!,/privilege or namespace tool/);assert.match(commandProblem('sh',['-c','nsenter -t 1 -m'],ctx)!,/privilege/);
 for(const good of [['npm',['run','test']],['python3',['-m','pytest']],[process.execPath,['-e','process.exit(0)']],['bash',['-c','python3 -m pytest -q 2>&1 | tail -5']],['./scripts/check.sh',[]],['pytest',['/dev/null']],['node',['--test','tests/']]] as const)assert.equal(commandProblem(good[0],[...good[1]],ctx),null,good[0]);
});

test('V2 the profile is refused (closed) when it cannot hide what must stay hidden; the argv is deterministic and has no network, no caps, read-only .git',t=>{
 const w=world(t);
 // project that contains HOME / the data directory, and a project inside the data directory
 assert.throws(()=>deriveVerifyProfile(w.dir,{...w.settings}),/exposes-hidden|contains the home/);
 assert.throws(()=>deriveVerifyProfile(w.data,{...w.settings,dataDir:w.data}),/data-dir|exposes-hidden/);
 assert.throws(()=>deriveVerifyProfile(join(w.dir,'missing'),w.settings),/missing/);
 assert.throws(()=>deriveVerifyProfile(w.project,{...w.settings,readOnlyPaths:['relative/path']}),/not absolute/);
 assert.throws(()=>deriveVerifyProfile(w.project,{...w.settings,readOnlyPaths:[w.data]}),/data-dir|overlaps/);
 assert.throws(()=>deriveVerifyProfile(w.project,{...w.settings,readOnlyPaths:['/root']}),/sensitive|missing/);
 const p=deriveVerifyProfile(w.project,w.settings);const a=buildVerifyArgs(p,'true',[]);
 for(const flag of ['--die-with-parent','--new-session','--unshare-pid','--unshare-net','--unshare-ipc','--unshare-uts'])assert.ok(a.includes(flag),flag);
 assert.deepEqual(a.slice(a.indexOf('--cap-drop'),a.indexOf('--cap-drop')+2),['--cap-drop','ALL']);
 const binds=a.map((x,i)=>x==='--bind'?a[i+1]:null).filter(Boolean);assert.deepEqual(binds,[p.cwd],'the only writable bind is the working directory');
 const g=a.indexOf('--ro-bind',a.findIndex((x,i)=>x==='--bind'));assert.equal(a[g+1],join(p.cwd,'.git'),'.git is bound read-only after the project');
 assert.deepEqual(buildVerifyArgs(p,'true',[]),a,'deterministic');assert.ok(!a.includes(w.data)&&!a.includes(w.home+'/secret.txt'));
 assert.equal(a[a.length-1],'true');assert.ok(a.indexOf('--')>a.indexOf('--chdir'));
});

test('V3 a passing and a failing command: the real exit code and the output tail are reported, isolation is recorded',async t=>{
 const w=world(t);
 const ok=await runIsolated('/bin/sh',['-c','echo hello'],w.project,w.settings);assert.equal(ok.ok,true);assert.equal(ok.stdout.trim(),'hello');assert.equal(ok.isolation,'bwrap');assert.equal(ok.timedOut,false);
 const bad=await runIsolated('/bin/sh',['-c','echo boom >&2; exit 3'],w.project,w.settings);assert.equal(bad.ok,false);assert.equal(bad.exitCode,3);assert.match(bad.stderr,/boom/);
 const node=await runIsolated(process.execPath,['-e','console.log(1+1)'],w.project,w.settings);assert.equal(node.ok,true,node.stderr);assert.equal(node.stdout.trim(),'2');
 const py=await runIsolated('python3',['-c','print(6*7)'],w.project,w.settings);assert.equal(py.stdout.trim(),'42');
});

test('V4 filesystem isolation: HOME, the data directory and host /tmp are invisible; the project is read-only except the working directory; .git and /usr are read-only',async t=>{
 const w=world(t);const s=w.settings;
 const hostTmpMarker=join(tmpdir(),'orch-verify-marker-'+process.pid);writeFileSync(hostTmpMarker,'host-tmp');t.after(()=>rmSync(hostTmpMarker,{force:true}));
 const probe=async(script:string,cwd=w.project)=>runIsolated('/bin/sh',['-c',script],cwd,s);
 assert.equal((await probe(`cat "${w.home}/secret.txt" 2>/dev/null || echo HIDDEN`)).stdout.trim(),'HIDDEN','HOME file');
 assert.equal((await probe(`cat "${w.data}/state.sqlite3" 2>/dev/null || echo HIDDEN`)).stdout.trim(),'HIDDEN','data directory');
 assert.equal((await probe(`cat "${hostTmpMarker}" 2>/dev/null || echo HIDDEN`)).stdout.trim(),'HIDDEN','host /tmp');
 assert.equal((await probe('echo mine > "$HOME/x" && echo WROTE')).stdout.trim(),'WROTE','HOME is a private tmpfs, writable');assert.ok(!existsSync(join(w.home,'x')),'...and not the host home');
 assert.equal((await probe('echo t > /tmp/inside && echo WROTE')).stdout.trim(),'WROTE');assert.ok(!existsSync('/tmp/inside'));
 assert.equal((await probe('echo n > new.txt && echo WROTE')).stdout.trim(),'WROTE');assert.equal(readFileSync(join(w.project,'new.txt'),'utf8'),'n\n','the working directory is writable (that is where checks put results)');
 assert.equal((await probe('echo x > .git/hacked 2>/dev/null && echo WROTE || echo DENIED')).stdout.trim(),'DENIED','.git');assert.ok(!existsSync(join(w.project,'.git/hacked')));
 assert.equal((await probe('echo x > /usr/hacked 2>/dev/null && echo WROTE || echo DENIED')).stdout.trim(),'DENIED','/usr');
 assert.equal((await probe('echo x > /etc/hacked 2>/dev/null && echo WROTE || echo DENIED')).stdout.trim(),'DENIED','/etc');
 // a sub-directory as the working directory: siblings and the project root are read-only
 const sub=await runIsolated('/bin/sh',['-c','echo a > inside.txt && echo OK; echo b > ../root-write.txt 2>/dev/null && echo ROOTWROTE || echo ROOTDENIED'],join(w.project,'sub'),s);
 assert.match(sub.stdout,/OK/);assert.match(sub.stdout,/ROOTDENIED/);assert.ok(existsSync(join(w.project,'sub/inside.txt')));assert.ok(!existsSync(join(w.project,'root-write.txt')));
 // a symlink inside the project pointing at a hidden host path leads nowhere
 symlinkSync(join(w.home,'secret.txt'),join(w.project,'link-to-secret'));
 assert.equal((await probe('cat link-to-secret 2>/dev/null || echo HIDDEN')).stdout.trim(),'HIDDEN','symlink to a hidden path');
});

test('V5 no network: the command lives in its own network namespace (only loopback) and cannot reach anything',async t=>{
 const w=world(t);const host=readlinkSync('/proc/self/ns/net');
 const ns=await runIsolated('/bin/sh',['-c','readlink /proc/self/ns/net'],w.project,w.settings);assert.notEqual(ns.stdout.trim(),host,'a different network namespace');
 const ifaces=await runIsolated('/bin/sh',['-c','ls /sys/class/net 2>/dev/null | tr "\\n" " "'],w.project,w.settings);assert.ok(!/eth|wlan|enp|ens|docker|veth/.test(ifaces.stdout),ifaces.stdout);
 const conn=await runIsolated('python3',['-c',"import socket,sys\ntry:\n s=socket.create_connection(('1.1.1.1',53),2);print('CONNECTED')\nexcept Exception as e:\n print('NO-NETWORK',type(e).__name__)"],w.project,w.settings);assert.match(conn.stdout,/NO-NETWORK/);
 const dns=await runIsolated('python3',['-c',"import socket\ntry:\n socket.gethostbyname('example.com');print('RESOLVED')\nexcept Exception as e:\n print('NO-DNS')"],w.project,w.settings);assert.match(dns.stdout,/NO-DNS/);
});

test('V6 the environment is a host-side allow-list: tokens, agent sockets and desktop variables never reach the command',async t=>{
 const w=world(t);
 const base={PATH:process.env.PATH,LANG:'C.UTF-8',FAKE_API_TOKEN:'sk-should-not-leak',SSH_AUTH_SOCK:'/tmp/agent.sock',DBUS_SESSION_BUS_ADDRESS:'unix:path=/x',DISPLAY:':0',OPENAI_API_KEY:'k',HOME:'/home/real',GITHUB_TOKEN:'ghp_x'} as NodeJS.ProcessEnv;
 const r=await runIsolated('/usr/bin/env',[],w.project,w.settings,base);assert.equal(r.ok,true,r.stderr);
 const lines=r.stdout.split('\n');for(const bad of ['FAKE_API_TOKEN','SSH_AUTH_SOCK','DBUS_SESSION_BUS_ADDRESS','DISPLAY','OPENAI_API_KEY','GITHUB_TOKEN','sk-should-not-leak'])assert.ok(!lines.some(l=>l.includes(bad)),bad);
 assert.ok(lines.includes('HOME='+w.home),'HOME is the (hidden, private) home path');assert.ok(lines.some(l=>l.startsWith('PATH=')));assert.ok(lines.includes('CI=1'));assert.ok(lines.includes('PYTHONDONTWRITEBYTECODE=1'));
 assert.equal(verifyEnv({TOKEN:'x',PATH:''} as never,'/h').TOKEN,undefined);
});

test('V7 deadline and cleanup: a command that forks, daemonises and sleeps is killed with its WHOLE tree at the deadline',async t=>{
 const w=world(t);const tag=String(900000+Math.floor(Math.random()*90000));
 const started=Date.now();
 const r=await runIsolated('/bin/sh',['-c',`sleep ${tag}.1 & (setsid sleep ${tag}.2 &) ; nohup sleep ${tag}.3 >/dev/null 2>&1 & sleep ${tag}.4`],w.project,{...w.settings,timeoutMs:700});
 assert.equal(r.timedOut,true);assert.equal(r.ok,false);assert.ok(Date.now()-started<8000,'bounded');
 assert.equal(await until(()=>!procHas(tag),4000),true,'no descendant survived (setsid, nohup and background children included)');
});

test('V8 output is bounded: a flood is truncated to its tail and the run still ends',async t=>{
 const w=world(t);
 const r=await runIsolated('/bin/sh',['-c','i=0; while [ $i -lt 300 ]; do printf "%01000d\\n" $i; i=$((i+1)); done; echo THE-END'],w.project,{...w.settings,outputLimit:20_000});
 assert.equal(r.ok,true);assert.equal(r.truncated,true);assert.ok(r.stdout.length<=20_000);assert.match(r.stdout,/THE-END/,'the tail (where test summaries are) is kept');
});

test('V9 FAIL CLOSED: a missing, untrusted or non-working bwrap means the command is NOT run — no host fallback, no marker file',async t=>{
 const w=world(t);const marker=join(w.project,'marker');
 const touch=sh(`touch "${marker}"`);
 const attempts:[string,VerifySettings][]=[
  ['missing bwrap',{...w.settings,bwrapPath:'/nonexistent/bwrap'}],
  ['untrusted owner',{...w.settings,testing:{trustedOwners:[4242424]}}],
  ['relative bwrap path',{...w.settings,bwrapPath:'bwrap'}],
  ['sandbox that cannot start (probe fails)',{...w.settings,testing:{mutateArgs:a=>['--this-flag-does-not-exist',...a]}}],
 ];
 for(const [name,s] of attempts){
  resetVerifyProbe();
  await assert.rejects(runIsolated(touch.cmd,touch.args,w.project,s),(e:any)=>e instanceof VerifyRefused&&e.code==='verification_unavailable'&&/NOT run/.test(e.message),name);
  assert.ok(!existsSync(marker),name+': the command must not have run on the host');
  const out=await verify(w.project,[touch],{isolation:s});
  assert.equal(out.ok,false);assert.equal(out.validated,false);assert.equal(out.results.length,0);assert.equal(out.refused?.code,'verification_unavailable',name);
  assert.ok(!existsSync(marker),name+': verify() did not fall back to the host');
 }
 resetVerifyProbe();assert.equal((await probeVerifySandbox(w.settings,true)).ok,true,'the working configuration probes fine');
});

test('V10 verify(): an unsafe command refuses the WHOLE batch before anything runs; a failing check is a normal failure, not a refusal',async t=>{
 const w=world(t);const marker=join(w.project,'safe-ran');const safe=sh(`touch "${marker}"`);
 const unsafe={cmd:'sudo',args:['true']};
 const refused=await verify(w.project,[safe,unsafe],{isolation:w.settings});
 assert.equal(refused.refused?.code,'verification_unsafe');assert.deepEqual(refused.refused?.checks,[unsafe]);assert.equal(refused.validated,false);assert.ok(!existsSync(marker),'the safe sibling was not run either');
 const secret=await verify(w.project,[{cmd:'cat',args:[w.data+'/state.sqlite3']}],{isolation:w.settings});assert.equal(secret.refused?.code,'verification_unsafe');
 const failing=await verify(w.project,[sh('exit 1')],{isolation:w.settings});assert.equal(failing.refused,undefined);assert.equal(failing.ok,false);assert.equal(failing.validated,true);assert.equal(failing.results[0]!.exitCode,1);assert.equal(failing.results[0]!.isolation,'bwrap');
 const passing=await verify(w.project,[safe],{isolation:w.settings});assert.equal(passing.ok,true);assert.ok(existsSync(marker));
 const none=await verify(w.project,[],{isolation:w.settings});assert.equal(none.validated,false);assert.equal(none.ok,true,'no checks: unchanged legacy meaning (validated=false)');
});

test('V11 verify(): a check that times out is reported as timedOut (distinct from a failing test) with its tree terminated',async t=>{
 const w=world(t);const tag=String(800000+Math.floor(Math.random()*90000));
 const out=await verify(w.project,[sh(`sleep ${tag}`)],{isolation:w.settings,timeoutMs:600});
 assert.equal(out.ok,false);assert.equal(out.results[0]!.timedOut,true);assert.match(out.results[0]!.output,/verification timeout/);assert.equal(await until(()=>!procHas(tag)),true);
});

test('V12 bounded retest: previously failing checks run first and the run stops at the first failure; a full pass still runs everything',async t=>{
 const w=world(t);const log=join(w.project,'order.log');
 const a=sh(`echo a >> "${log}"`),b=sh(`echo b >> "${log}"; exit 1`),c=sh(`echo c >> "${log}"`);
 const r1=await verify(w.project,[a,b,c],{isolation:w.settings,failingFirst:[checkKey(b)]});
 assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),['b'],'b ran first, failed, nothing else ran');assert.equal(r1.ok,false);assert.deepEqual(r1.results.map(x=>!!x.skipped),[false,true,true]);
 rmSync(log);const okB=sh(`echo b >> "${log}"`);
 const r2=await verify(w.project,[a,okB,c],{isolation:w.settings,failingFirst:[checkKey(okB)]});
 assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),['b','a','c']);assert.equal(r2.ok,true);assert.equal(r2.validated,true);assert.ok(r2.results.every(x=>!x.skipped));
});

test('V13 isolation "off" (default) keeps the legacy host execution and the legacy result shape byte for byte',async t=>{
 const w=world(t);
 const r=await verify(w.project,[{cmd:process.execPath,args:['-e','process.stdout.write("legacy")']}]);
 assert.deepEqual(r,{ok:true,validated:true,results:[{cmd:process.execPath,args:['-e','process.stdout.write("legacy")'],ok:true,output:'legacy'}]});
 const off=await verify(w.project,[{cmd:process.execPath,args:['-e','process.exit(2)']}],{isolation:{...w.settings,mode:'off'}});assert.equal(off.ok,false);assert.equal(off.results[0]!.isolation,undefined);assert.equal(off.refused,undefined);
});

test('V14 a project that cannot be placed safely (contains HOME) is refused by verify(): fail closed, nothing runs',async t=>{
 const w=world(t);mkdirSync(join(w.dir,'.git'));const marker=join(w.dir,'ran');
 const r=await verify(w.dir,[sh(`touch "${marker}"`)],{isolation:w.settings});
 assert.equal(r.refused?.code,'verification_unavailable');assert.match(r.refused!.reason,/home|hides/i);assert.ok(!existsSync(marker));
});
