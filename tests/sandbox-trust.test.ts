import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {resolveTrustedBwrap,DEFAULT_BWRAP,nodeTrustFs,type TrustFs,type TrustStat} from '../src/sandbox/trust.js';
import {probeSandbox} from '../src/sandbox/capability.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {classifyError} from '../src/router.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';

// F2: which bwrap may run. Nothing here starts a worker or a provider; the only programs executed are `bwrap --version`/the probe and harmless system binaries (true/false/sh) copied into temp.
const HAS_BWRAP=existsSync(DEFAULT_BWRAP);
const tmp=(t:any)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-trust-')));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const code=(f:()=>unknown)=>{try{f();}catch(e:any){assert.ok(e instanceof SandboxError,String(e));return e as SandboxError;}return assert.fail('expected a SandboxError') as never;};
const mustBeTrusted=(why:string)=>(e:SandboxError)=>{assert.equal(e.code,'untrusted-bwrap',why+': '+e.message);assert.equal(classifyError(e.message),'permanent',e.message);assert.equal(classifyProviderFailure(e.message),'permanent',e.message);};

// ---- a fake filesystem for the permission/ownership rules that cannot be created without root
type Node={uid?:number;mode?:number;kind?:'file'|'dir'|'link';size?:number;head?:number[];real?:string};
function fakeFs(nodes:Record<string,Node>,self=1000):TrustFs{
 const get=(p:string)=>{const n=nodes[p];if(!n)throw Object.assign(new Error('ENOENT'),{code:'ENOENT'});return n;};
 return {
  lstat:p=>{const n=get(p);const k=n.kind??'file';return {uid:n.uid??0,mode:n.mode??(k==='dir'?0o755:0o755),size:n.size??100,isFile:k==='file',isDirectory:k==='dir',isSymbolicLink:k==='link'} as TrustStat;},
  realpath:p=>{const n=get(p);return n.real??p;},
  head:(p,n)=>Buffer.from((get(p).head??[0x7f,0x45,0x4c,0x46]).slice(0,n)),
  getuid:()=>self,
 };
}
const goodTree=():Record<string,Node>=>({'/':{kind:'dir'},'/usr':{kind:'dir'},'/usr/bin':{kind:'dir'},'/usr/bin/bwrap':{}});

test('TR1 the pinned default is an absolute system path and the real binary qualifies (owner = owner of /usr, never the current user)',{skip:!HAS_BWRAP},()=>{
 assert.equal(DEFAULT_BWRAP,'/usr/bin/bwrap');
 const r=resolveTrustedBwrap(undefined);assert.equal(r.realPath,realpathSync(DEFAULT_BWRAP));assert.equal(r.owner,lstatSync('/usr').uid);assert.notEqual(r.owner,process.getuid!());assert.equal(r.mode&0o022,0);
});

test('TR2 look-alikes owned by the current user are rejected: a working copy of bwrap, a script, and links to them',t=>{
 const d=tmp(t);
 if(HAS_BWRAP){const copy=join(d,'bwrap');copyFileSync(DEFAULT_BWRAP,copy);chmodSync(copy,0o755);
  mustBeTrusted('a byte-identical, working copy of bwrap that this user owns')(code(()=>resolveTrustedBwrap(copy)));
  const link=join(d,'link-to-copy');symlinkSync(copy,link);mustBeTrusted('a symlink to it')(code(()=>resolveTrustedBwrap(link)));
 }
 const script=join(d,'fake-bwrap');writeFileSync(script,'#!/bin/sh\nexit 0\n',{mode:0o755});
 mustBeTrusted('a script')(code(()=>resolveTrustedBwrap(script)));
 // even if ownership were accepted (test seam), a script can never stand in for a compiled bwrap
 const e=code(()=>resolveTrustedBwrap(script,{owners:[process.getuid!()]}));assert.match(e.message,/not a compiled executable/);
});

test('TR3 a symlink to the real bwrap is followed and the resolved real path is what is used (it cannot be re-pointed between check and spawn)',{skip:!HAS_BWRAP},t=>{
 const d=tmp(t);const link=join(d,'bwrap-link');symlinkSync(DEFAULT_BWRAP,link);
 const r=resolveTrustedBwrap(link);assert.equal(r.realPath,realpathSync(DEFAULT_BWRAP));assert.equal(r.requested,link);
});

test('TR4 malformed or missing pinned paths: relative, unnormalized, control characters, directory, missing',t=>{
 for(const bad of ['bwrap','./bwrap','/usr/bin/../bin/bwrap','/usr//bin/bwrap','/usr/bin/bwrap/','/usr/bin/bw\nrap','','/usr/bin/bwrap\u0000x'])mustBeTrusted(JSON.stringify(bad))(code(()=>resolveTrustedBwrap(bad)));
 const m=code(()=>resolveTrustedBwrap('/nonexistent/dir/bwrap'));assert.equal(m.code,'missing-bwrap');assert.match(m.message,/not installed/);assert.match(m.message,/no unsandboxed fallback/);assert.equal(classifyError(m.message),'permanent');
 mustBeTrusted('a directory')(code(()=>resolveTrustedBwrap('/usr/bin')));
});

test('TR5 ownership and permission rules on a fake filesystem: every deviation from a root-owned, non-writable ELF in non-writable directories is refused',()=>{
 const ok=(n:Record<string,Node>,self=1000)=>resolveTrustedBwrap('/usr/bin/bwrap',{fs:fakeFs(n,self)});
 assert.equal(ok(goodTree()).realPath,'/usr/bin/bwrap');
 const mod=(path:string,node:Node,extra:Record<string,Node>={})=>({...goodTree(),[path]:{...goodTree()[path],...node},...extra});
 const cases:[string,Record<string,Node>,number?][]=[
  ['file owned by another non-root user',mod('/usr/bin/bwrap',{uid:502})],
  ['file owned by the current user',mod('/usr/bin/bwrap',{uid:1000})],
  ['group-writable file',mod('/usr/bin/bwrap',{mode:0o775})],
  ['world-writable file',mod('/usr/bin/bwrap',{mode:0o757})],
  ['not executable',mod('/usr/bin/bwrap',{mode:0o644})],
  ['empty file',mod('/usr/bin/bwrap',{size:0})],
  ['not ELF',mod('/usr/bin/bwrap',{head:[0x23,0x21,0x2f,0x62]})],
  ['a directory',mod('/usr/bin/bwrap',{kind:'dir'})],
  ['a symlink at the final component',mod('/usr/bin/bwrap',{kind:'link'})],
  ['group-writable parent',mod('/usr/bin',{mode:0o775})],
  ['world-writable parent (sticky does not excuse it)',mod('/usr/bin',{mode:0o1777})],
  ['parent owned by the current user',mod('/usr/bin',{uid:1000})],
  ['writable grandparent',mod('/usr',{mode:0o777})],
  ['writable root',mod('/',{mode:0o777})],
  ['parent is not a directory',mod('/usr/bin',{kind:'file'})],
 ];
 for(const [why,tree,self] of cases)mustBeTrusted(why)(code(()=>ok(tree,self??1000)));
 // setuid root is how some distributions ship bwrap: allowed
 assert.equal(ok(mod('/usr/bin/bwrap',{mode:0o4755})).mode,0o4755);
 // running as real root: root-owned files are fine; the anchor may equal the current uid only for uid 0
 assert.equal(ok(goodTree(),0).owner,0);
 // a namespace where the system directories belong to the current user (unshare -r) proves nothing, so it is refused instead of inverting the check
 mustBeTrusted('system directories owned by the current user')(code(()=>ok({...goodTree(),'/usr':{kind:'dir',uid:1000},'/usr/bin':{kind:'dir',uid:1000},'/usr/bin/bwrap':{uid:1000},'/':{kind:'dir',uid:1000}},1000)));
 // an unreadable trust anchor
 mustBeTrusted('no /usr')(code(()=>resolveTrustedBwrap('/opt/x/bwrap',{fs:fakeFs({'/opt/x/bwrap':{}})})));
 // a symlink at the pinned path resolves to its real target, which is what is checked and returned
 const viaLink=resolveTrustedBwrap('/usr/bin/bwrap',{fs:fakeFs({...goodTree(),'/usr/bin/bwrap':{kind:'link',real:'/usr/libexec/bwrap'},'/usr/libexec':{kind:'dir'},'/usr/libexec/bwrap':{}})});assert.equal(viaLink.realPath,'/usr/libexec/bwrap');
});

test('TR6 refusal messages contain no numbers or router keywords, so they can never be retried as transient or counted against a provider',()=>{
 const msgs:string[]=[];
 for(const bad of ['bwrap','/nonexistent/bwrap'])try{resolveTrustedBwrap(bad);}catch(e:any){msgs.push(e.message);}
 for(const uid of [502,503,401,429]){try{resolveTrustedBwrap('/usr/bin/bwrap',{fs:fakeFs({...goodTree(),'/usr/bin/bwrap':{uid,mode:0o502}})});}catch(e:any){msgs.push(e.message);}}
 assert.ok(msgs.length>=6);for(const m of msgs){assert.equal(classifyError(m),'permanent',m);assert.equal(classifyProviderFailure(m),'permanent',m);}
});

// ---- the capability probe goes through the same resolver
test('TR7 probe ignores a fake bwrap placed first on PATH and reports the real, trusted binary',{skip:!HAS_BWRAP},async t=>{
 const d=tmp(t);const witness=join(d,'fake-ran');mkdirSync(join(d,'fakebin'));
 writeFileSync(join(d,'fakebin/bwrap'),`#!/bin/sh\necho ran >> '${witness}'\necho 'bubblewrap 9.9'\nexit 0\n`,{mode:0o755});
 const old=process.env.PATH;process.env.PATH=join(d,'fakebin')+':'+old;t.after(()=>{process.env.PATH=old;});
 const p=await probeSandbox();
 assert.equal(p.available,true,p.reason??'');assert.equal(p.executable,realpathSync(DEFAULT_BWRAP));assert.match(p.version??'',/^bubblewrap \d/);assert.ok(!existsSync(witness),'the fake bwrap was never executed');
});

test('TR8 probe fails closed: missing binary, untrusted binary (never executed), trusted-but-not-bubblewrap, trusted-but-failing',async t=>{
 const d=tmp(t);
 const miss=await probeSandbox({bwrapPath:join(d,'none')});assert.equal(miss.available,false);assert.equal(miss.executable,null);assert.match(miss.reason??'',/not installed/);
 const witness=join(d,'ran');const script=join(d,'fake');writeFileSync(script,`#!/bin/sh\necho ran >> '${witness}'\necho 'bubblewrap 9'\nexit 0\n`,{mode:0o755});
 const un=await probeSandbox({bwrapPath:script});assert.equal(un.available,false);assert.match(un.reason??'',/not trusted/);assert.ok(!existsSync(witness),'an untrusted file is not even executed to look at its banner');
 // test seam: accept the current user as owner so ELF look-alikes (system true/false) reach the checks that follow
 const uid=process.getuid!();const owners=[uid,lstatSync('/usr').uid];// the temp directory is owned by us, its ancestors by the system owner
 // /tmp is sticky and world-writable, which the rules (correctly) never accept for a trusted binary; this view presents /tmp as a plain system directory so ELF look-alikes can reach the later checks
 const lenient:TrustFs={...nodeTrustFs,lstat:p=>{const s=nodeTrustFs.lstat(p);return p==='/tmp'?{...s,mode:0o755}:s;}};
 const asTrue=join(d,'true');copyFileSync('/usr/bin/true',asTrue);chmodSync(asTrue,0o755);
 const noBanner=await probeSandbox({bwrapPath:asTrue,testing:{trustedOwners:owners,trustFs:lenient}});assert.equal(noBanner.available,false);assert.match(noBanner.reason??'',/does not identify itself as bubblewrap/);
 const asFalse=join(d,'false');copyFileSync('/usr/bin/false',asFalse);chmodSync(asFalse,0o755);
 const failing=await probeSandbox({bwrapPath:asFalse,testing:{trustedOwners:owners,trustFs:lenient}});assert.equal(failing.available,false);assert.match(failing.reason??'',/--version failed/);
 assert.equal(classifyError(un.reason??''),'permanent');
});
