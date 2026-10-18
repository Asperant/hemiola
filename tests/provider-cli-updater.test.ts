import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm, readlink, access, chmod, lstat, readdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverProviderRelease, updateProviderCli, packageManifest, verifyPackage, type NativeProvider, type ProviderRelease, type ProviderCliRunner } from '../src/updates/provider-cli-updater.js';
import { assessQuota } from '../src/updates/provider-health.js';
const execute=promisify(execFile);
const FINGERPRINT='31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE';
const testRunner:ProviderCliRunner=async(command,args,cwd,timeout)=>{
  if(command==='gpg')return {code:0,stdout:args.includes('--show-keys')?`fpr:::::::::${FINGERPRINT}:\n`:args.includes('--verify')?`[GNUPG:] VALIDSIG ${FINGERPRINT} 2026-10-18 0 0 0 0 0 0 0 ${FINGERPRINT}\n`:''};
  try{const result=await execute(command,args,{cwd,timeout,maxBuffer:1024*1024});return {code:0,stdout:result.stdout+'\n'+result.stderr};}catch{return {code:1,stdout:''};}
};
async function cleanup(directory:string){await execute('chmod',['-R','u+w',directory]);await rm(directory,{recursive:true,force:true});}
async function fixture(provider:NativeProvider,version='1.2.3',unsafe=false){
  const directory=await mkdtemp(join(tmpdir(),'orchestrator-cli-update-'));const files=join(directory,'files'),stateDir=join(directory,'state');
  await mkdir(files);await mkdir(stateDir);
  const script=Buffer.from(`#!/bin/sh\ncase "$1" in --version) echo ${version};; --help) echo '--print --dangerously-skip-permissions --sandbox --ask-for-approval' ${provider==='antigravity'?'>&2':''};; --health) echo HEALTH_OK;; *) exit 2;; esac\n`);
  let payload=script;
  if(provider!=='claude'){
    if(provider==='codex'){
      await mkdir(join(files,'bin'));await mkdir(join(files,'codex-resources'));
      await writeFile(join(files,'bin/codex'),script,{mode:0o700});await writeFile(join(files,'codex-resources/data'),'RESOURCE');
      await writeFile(join(files,'codex-package.json'),JSON.stringify({version,entrypoint:'bin/codex'}));
    }else await writeFile(join(files,'antigravity'),script,{mode:0o700});
    const archive=join(directory,'payload.tar.gz');
    if(unsafe)await execute('python3',['-c',"import tarfile,sys; t=tarfile.open(sys.argv[1],'w:gz'); m=tarfile.TarInfo('bin/escape'); m.type=tarfile.SYMTYPE; m.linkname='/tmp'; t.addfile(m); t.close()",archive]);
    else await execute('tar',['-czf',archive,'-C',files,...(provider==='codex'?['bin','codex-resources','codex-package.json']:['antigravity'])]);
    payload=await readFile(archive);
  }
  const algorithm=provider==='antigravity'?'sha512':'sha256';const checksum=createHash(algorithm).update(payload).digest('hex');
  let release:ProviderRelease;
  if(provider==='claude'){
    const platform=`linux-${process.arch}`;
    release={provider,version,platform,manifestUrl:`https://downloads.claude.ai/claude-code-releases/${version}/manifest.json`,artifactUrl:`https://downloads.claude.ai/claude-code-releases/${version}/${platform}/claude`,algorithm,checksum,size:payload.length,format:'binary',manifest:JSON.stringify({version,platforms:{[platform]:{binary:'claude',checksum,size:payload.length}}}),signature:Buffer.from('mock-signature'),signingKey:Buffer.from('mock-key')};
  }else if(provider==='antigravity'){
    const platform=`linux_${process.arch==='x64'?'amd64':'arm64'}`,artifactUrl=`https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-123/linux-${process.arch}/cli_linux_${process.arch}.tar.gz`;
    release={provider,version,platform,manifestUrl:`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}.json`,artifactUrl,algorithm,checksum,format:'tar.gz',manifest:JSON.stringify({version,url:artifactUrl,sha512:checksum})};
  }else{
    const asset=`codex-package-${process.arch==='x64'?'x86_64':'aarch64'}-unknown-linux-musl.tar.gz`,checksumManifest=`${checksum}  ${asset}\n`;
    release={provider,version,platform:`linux-${process.arch}-musl`,manifestUrl:'https://api.github.com/repos/openai/codex/releases/latest',artifactUrl:`https://releases.openai.com/codex/releases/${version}/${asset}`,algorithm,checksum,size:payload.length,format:'tar.gz-package',entrypoint:'bin/codex',checksumManifest,manifest:JSON.stringify({tag_name:`rust-v${version}`,draft:false,prerelease:false,assets:[{name:asset,digest:`sha256:${checksum}`,size:payload.length},{name:'codex-package_SHA256SUMS',digest:`sha256:${createHash('sha256').update(checksumManifest).digest('hex')}`}]})};
  }
  return {directory,stateDir,release,payload};
}
const health=async(command:string)=>(await testRunner(command,['--health'],tmpdir(),1000)).stdout.trim()==='HEALTH_OK';

for(const provider of ['claude','antigravity','codex'] as const){
  test(`private ${provider} release verifies artifact and activates a working wrapper without touching global installation`,async()=>{
    const f=await fixture(provider);const original=join(f.directory,'original-global');await writeFile(original,'KEEP');
    try{
      let probes=0;
      const result=await updateProviderCli({provider,stateDir:f.stateDir,release:f.release,fetcher:async()=>f.payload,runner:testRunner,health:async command=>{probes++;return health(command);}});
      assert.equal(result.status,'activated');assert.equal(probes,1);
      assert.equal((await testRunner(result.command,['--version'],f.directory,1000)).stdout.trim(),'1.2.3');
      assert.equal(await readFile(original,'utf8'),'KEEP');
      const unchanged=await updateProviderCli({provider,stateDir:f.stateDir,release:f.release,fetcher:async()=>{throw new Error('must not download twice');},runner:testRunner,health});
      assert.equal(unchanged.status,'up_to_date');
      if(provider==='codex'){
        const active=await readlink(join(f.stateDir,'provider-cli',provider,'active'));
        assert.equal(await readFile(join(f.stateDir,'provider-cli',provider,active,'package/codex-resources/data'),'utf8'),'RESOURCE');
      }
    }finally{await cleanup(f.directory);}
  });
}

test('checksum failure and failed provider health preserve prior active native release',async()=>{
  const old=await fixture('antigravity','1.2.3'),next=await fixture('antigravity','1.2.4');
  try{
    const first=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:old.release,fetcher:async()=>old.payload,runner:testRunner,health});assert.equal(first.status,'activated');
    for(const corrupt of [true,false]){
      const result=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:next.release,fetcher:async()=>corrupt?Buffer.from('CORRUPT'):next.payload,runner:testRunner,health:async()=>false});
      assert.equal(result.status,'rolled_back');
      assert.equal((await testRunner(first.command,['--version'],old.directory,1000)).stdout.trim(),'1.2.3');
    }
  }finally{await cleanup(old.directory);await cleanup(next.directory);}
});

test('Claude signature failure prevents download, execution and activation',async()=>{
  const f=await fixture('claude');let downloads=0;
  try{
    const result=await updateProviderCli({provider:'claude',stateDir:f.stateDir,release:f.release,fetcher:async()=>{downloads++;return f.payload;},health,runner:async(command,args,...rest)=>args.includes('--verify')?{code:1,stdout:'PRIVATE'}:testRunner(command,args,...rest)});
    assert.equal(result.status,'rolled_back');assert.equal(downloads,0);assert.equal(JSON.stringify(result).includes('PRIVATE'),false);
  }finally{await cleanup(f.directory);}
});

test('Codex package rejects archive symlinks before creating active pointer',async()=>{
  const f=await fixture('codex','1.2.3',true);
  try{
    const result=await updateProviderCli({provider:'codex',stateDir:f.stateDir,release:f.release,fetcher:async()=>f.payload,runner:testRunner,health});
    assert.equal(result.status,'rolled_back');await assert.rejects(access(join(f.stateDir,'provider-cli/codex/active')));
  }finally{await cleanup(f.directory);}
});

test('untrusted artifact source and concurrent provider lock are blocked',async()=>{
  const f=await fixture('antigravity');
  try{
    const result=await updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:{...f.release,artifactUrl:'https://example.com/evil'},fetcher:async()=>f.payload,runner:testRunner,health});assert.equal(result.status,'blocked');
    await mkdir(join(f.stateDir,'provider-cli/antigravity/update.lock'));
    assert.equal((await updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:f.release,health})).status,'blocked');
  }finally{await cleanup(f.directory);}
});

test('discovery reads official installed-platform manifests and exact vendor integrity metadata',async()=>{
  const f=await fixture('antigravity');
  try{
    let requested='';const release=await discoverProviderRelease('antigravity',async url=>{requested=url;return Buffer.from(f.release.manifest);});
    assert.equal(release.version,'1.2.3');assert.ok(requested.endsWith(`linux_${process.arch==='x64'?'amd64':'arm64'}.json`));
    assert.equal(release.algorithm,'sha512');
  }finally{await cleanup(f.directory);}
});

test('dead updater lock is atomically reclaimed without replacing any active release',async()=>{
  const f=await fixture('antigravity');
  try{
    const {spawn}=await import('node:child_process');const child=spawn(process.execPath,['-e','']);const deadPid=child.pid!;await new Promise<void>(done=>child.once('exit',()=>done()));
    const lock=join(f.stateDir,'provider-cli/antigravity/update.lock');await mkdir(lock,{recursive:true,mode:0o700});await writeFile(join(lock,'owner.json'),JSON.stringify({pid:deadPid}));
    const result=await updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:f.release,fetcher:async()=>f.payload,runner:testRunner,health});
    assert.equal(result.status,'activated');
    assert.equal((await testRunner(result.command,['--version'],f.directory,1000)).stdout.trim(),'1.2.3');
  }finally{await cleanup(f.directory);}
});

test('live updater lock and kernel guard prevent concurrent activation',async()=>{
  const f=await fixture('antigravity');
  try{
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(done=>{entered=done;}),finish=new Promise<void>(done=>{release=done;});
    const first=updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:f.release,fetcher:async()=>f.payload,runner:testRunner,health:async()=>{entered();await finish;return true;}});
    await started;
    const second=await updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:f.release,fetcher:async()=>f.payload,runner:testRunner,health});
    assert.equal(second.status,'blocked');release();assert.equal((await first).status,'activated');
  }finally{await cleanup(f.directory);}
});

test('failure after atomic switch restores prior active pointer and working wrapper',async()=>{
  const old=await fixture('antigravity','1.2.3'),next=await fixture('antigravity','1.2.4');
  try{
    const first=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:old.release,fetcher:async()=>old.payload,runner:testRunner,health});assert.equal(first.status,'activated');
    const previous=await readlink(join(old.stateDir,'provider-cli/antigravity/active'));
    const result=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:next.release,fetcher:async()=>next.payload,health,runner:async(command,...args)=>command===first.command?{code:1,stdout:'PRIVATE_POST_ACTIVATION_FAILURE'}:testRunner(command,...args)});
    assert.equal(result.status,'rolled_back');assert.equal(await readlink(join(old.stateDir,'provider-cli/antigravity/active')),previous);
    assert.equal((await testRunner(first.command,['--version'],old.directory,1000)).stdout.trim(),'1.2.3');assert.equal(JSON.stringify(result).includes('PRIVATE'),false);
    const retry=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:next.release,fetcher:async()=>next.payload,health,runner:testRunner});
    assert.equal(retry.status,'activated');assert.equal((await testRunner(retry.command,['--version'],old.directory,1000)).stdout.trim(),'1.2.4');
    const unchanged=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:next.release,fetcher:async()=>{throw new Error('no redownload');},health,runner:testRunner});assert.equal(unchanged.status,'up_to_date');
  }finally{await cleanup(old.directory);await cleanup(next.directory);}
});


test('default real subprocess runner accepts agy help on stderr without retaining raw output',async()=>{
  const f=await fixture('antigravity');
  try{
    const result=await updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:f.release,fetcher:async()=>f.payload,health});
    assert.equal(result.status,'activated');assert.equal((await testRunner(result.command,['--version'],f.directory,1000)).stdout.trim(),'1.2.3');
  }finally{await cleanup(f.directory);}
});


test('up-to-date private provider requires current health and preserves active release when session expires',async()=>{
  const f=await fixture('antigravity');
  try{
    const initial=await updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:f.release,fetcher:async()=>f.payload,runner:testRunner,health});
    assert.equal(initial.status,'activated');
    const pointer=join(f.stateDir,'provider-cli/antigravity/active'),previous=await readlink(pointer);
    const receiptPath=join(f.stateDir,'provider-cli/antigravity',previous,'receipt.json'),receipt=await readFile(receiptPath,'utf8');
    const commandInode=(await lstat(initial.command)).ino;
    let probes=0;
    const result=await updateProviderCli({provider:'antigravity',stateDir:f.stateDir,release:f.release,fetcher:async()=>{throw new Error('Must not download existing release');},runner:testRunner,health:async command=>{probes++;assert.equal(command,initial.command);return false;}});
    assert.equal(result.status,'blocked');assert.equal(probes,1);assert.match(result.error??'',/health/);
    assert.equal(await readlink(pointer),previous);assert.equal(await readFile(receiptPath,'utf8'),receipt);assert.equal((await lstat(initial.command)).ino,commandInode);
    assert.equal((await testRunner(initial.command,['--version'],f.directory,1000)).stdout.trim(),'1.2.3');
  }finally{await cleanup(f.directory);}
});

test('activation is withheld when the rollback target (current release) cannot be verified intact; the active release is untouched',async()=>{
  const old=await fixture('antigravity','1.2.3'),next=await fixture('antigravity','1.2.4');
  try{
    const first=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:old.release,fetcher:async()=>old.payload,runner:testRunner,health});assert.equal(first.status,'activated');
    const root=join(old.stateDir,'provider-cli/antigravity');const previous=await readlink(join(root,'active'));
    await execute('chmod',['-R','u+w',join(root,previous)]);await writeFile(join(root,previous,'native'),'#!/bin/sh\necho tampered\n');
    let downloaded=0;
    const result=await updateProviderCli({provider:'antigravity',stateDir:old.stateDir,release:next.release,fetcher:async()=>{downloaded++;return next.payload;},health,runner:testRunner});
    assert.equal(result.status,'blocked');assert.equal(downloaded,0,'nothing is downloaded or staged when rollback cannot be guaranteed');assert.equal(await readlink(join(root,'active')),previous,'active pointer unchanged');
    assert.ok(!(await readdir(join(root,'releases'))).some(n=>n.startsWith('1.2.4')),'the new release was never installed');
  }finally{await cleanup(old.directory);await cleanup(next.directory);}
});

// ---------- Codex whole-package integrity of the rollback target (audit finding D) ----------
async function activatedCodex(){
  const old=await fixture('codex','1.2.3'),next=await fixture('codex','1.2.4');
  const first=await updateProviderCli({provider:'codex',stateDir:old.stateDir,release:old.release,fetcher:async()=>old.payload,runner:testRunner,health});assert.equal(first.status,'activated');
  const root=join(old.stateDir,'provider-cli/codex');const previous=await readlink(join(root,'active'));const dir=join(root,previous);await execute('chmod',['-R','u+w',dir]);
  return {old,next,root,previous,dir,first};
}
async function expectBlocked(ctx:Awaited<ReturnType<typeof activatedCodex>>){
  let downloaded=0;const result=await updateProviderCli({provider:'codex',stateDir:ctx.old.stateDir,release:ctx.next.release,fetcher:async()=>{downloaded++;return ctx.next.payload;},health,runner:testRunner});
  assert.equal(result.status,'blocked');assert.equal(downloaded,0,'nothing is downloaded or staged');assert.equal(await readlink(join(ctx.root,'active')),ctx.previous,'active pointer unchanged');
  assert.ok(!(await readdir(join(ctx.root,'releases'))).some(n=>n.startsWith('1.2.4')),'the new release was never installed');return result;
}

test('D1 a healthy Codex rollback target lets the update proceed, and the new receipt carries a deterministic whole-package manifest',async()=>{
  const ctx=await activatedCodex();
  try{
    const receipt=JSON.parse(await readFile(join(ctx.dir,'receipt.json'),'utf8'));assert.ok(Array.isArray(receipt.packageManifest)&&receipt.packageManifestSha256&&receipt.packageSha256);
    const paths=receipt.packageManifest.map((e:{path:string})=>e.path);assert.deepEqual(paths,[...paths].sort(),'code-point ordered, deterministic');
    assert.ok(paths.includes('/bin/codex')&&paths.includes('/codex-resources/data')&&paths.includes('/codex-package.json'),'covers the executable AND every other file');
    assert.equal(receipt.packageManifest.find((e:{path:string})=>e.path==='/bin/codex').exec,true);assert.equal(receipt.packageManifest.find((e:{path:string})=>e.path==='/codex-resources/data').exec,false);
    await verifyPackage(join(ctx.dir,'package'),receipt);
    const result=await updateProviderCli({provider:'codex',stateDir:ctx.old.stateDir,release:ctx.next.release,fetcher:async()=>ctx.next.payload,health,runner:testRunner});assert.equal(result.status,'activated');
    assert.equal((await testRunner(result.command!,['--version'],ctx.old.directory,1000)).stdout.trim(),'1.2.4');
  }finally{await cleanup(ctx.old.directory);await cleanup(ctx.next.directory);}
});

test('D2 a corrupted Codex executable in the rollback target blocks activation',async()=>{
  const ctx=await activatedCodex();
  try{await writeFile(join(ctx.dir,'package/bin/codex'),'#!/bin/sh\necho tampered\n');await expectBlocked(ctx);}finally{await cleanup(ctx.old.directory);await cleanup(ctx.next.directory);}
});

test('D3 a corrupted NON-executable file of the Codex package blocks activation even though the executable is intact',async()=>{
  const ctx=await activatedCodex();
  try{
    const exeBefore=createHash('sha256').update(await readFile(join(ctx.dir,'package/bin/codex'))).digest('hex');
    await writeFile(join(ctx.dir,'package/codex-resources/data'),'TAMPERED RESOURCE');
    assert.equal(createHash('sha256').update(await readFile(join(ctx.dir,'package/bin/codex'))).digest('hex'),exeBefore,'executable untouched');
    const result=await expectBlocked(ctx);assert.equal(result.provider,'codex');
    const receipt=JSON.parse(await readFile(join(ctx.dir,'receipt.json'),'utf8'));await assert.rejects(verifyPackage(join(ctx.dir,'package'),receipt),/modified 1/);
  }finally{await cleanup(ctx.old.directory);await cleanup(ctx.next.directory);}
});

test('D4 a missing package file, an unexpected extra file and a symlink in the package each block activation',async()=>{
  for(const mutate of [async(d:string)=>unlink(join(d,'package/codex-resources/data')),async(d:string)=>writeFile(join(d,'package/codex-resources/extra.bin'),'x'),async(d:string)=>{await unlink(join(d,'package/codex-resources/data'));await symlink('/etc/hostname',join(d,'package/codex-resources/data'));}]){
    const ctx=await activatedCodex();
    try{await mutate(ctx.dir);await expectBlocked(ctx);}finally{await cleanup(ctx.old.directory);await cleanup(ctx.next.directory);}
  }
});

test('D5 a corrupted package manifest in the rollback target receipt blocks activation',async()=>{
  const ctx=await activatedCodex();
  try{
    const file=join(ctx.dir,'receipt.json');const receipt=JSON.parse(await readFile(file,'utf8'));
    receipt.packageManifest[0].sha256='0'.repeat(64);await writeFile(file,JSON.stringify(receipt));// manifest altered, its digest no longer matches
    await expectBlocked(ctx);await assert.rejects(verifyPackage(join(ctx.dir,'package'),receipt),/manifest is corrupt/);
    // a receipt whose manifest AND digest were rewritten consistently still fails because the files no longer match it
    const entries=await packageManifest(join(ctx.dir,'package'));entries.find(e=>e.path==='/codex-resources/data')!.sha256='1'.repeat(64);
    const forged={...receipt,packageManifest:entries,packageManifestSha256:createHash('sha256').update(JSON.stringify(entries)).digest('hex')};await assert.rejects(verifyPackage(join(ctx.dir,'package'),forged),/modified 1/);
  }finally{await cleanup(ctx.old.directory);await cleanup(ctx.next.directory);}
});

test('D6 legacy receipts (full-package hash only) are still verified over the whole package',async()=>{
  const ctx=await activatedCodex();
  try{
    const file=join(ctx.dir,'receipt.json');const receipt=JSON.parse(await readFile(file,'utf8'));delete receipt.packageManifest;delete receipt.packageManifestSha256;await writeFile(file,JSON.stringify(receipt));
    await verifyPackage(join(ctx.dir,'package'),receipt);// intact: passes
    await writeFile(join(ctx.dir,'package/codex-resources/data'),'TAMPERED');await expectBlocked(ctx);
  }finally{await cleanup(ctx.old.directory);await cleanup(ctx.next.directory);}
});

test('D7 the update stays closed when a required quota window is unknown, stale or errored — for Claude, Codex and Antigravity alike; both windows known lets it through',async()=>{
  const now=Date.now();
  const row=(provider:'claude'|'codex'|'antigravity',window:string,remaining:number|null,age=1000,freshness:'fresh'|'unknown'|'error'='fresh')=>({provider,window,remaining,resetsAt:now+3600000,fetchedAt:now-age,freshness:remaining===null&&freshness==='fresh'?'unknown' as const:freshness,source:'observed' as const});
  const gate=(snaps:ReturnType<typeof row>[],provider:'claude'|'codex'|'antigravity')=>async()=>assessQuota(provider,snaps,now).quotaDataCurrent;
  for(const provider of ['claude','codex'] as const){
    for(const [label,snaps] of [['weekly unknown',[row(provider,'five_hour',70),row(provider,'seven_day',null)]],['weekly stale',[row(provider,'five_hour',70),row(provider,'seven_day',70,900000)]],['5h errored',[row(provider,'five_hour',null,1000,'error'),row(provider,'seven_day',70)]],['weekly missing',[row(provider,'five_hour',70)]]] as const){
      const old=await fixture(provider,'1.2.3'),next=await fixture(provider,'1.2.4');
      try{
        await updateProviderCli({provider,stateDir:old.stateDir,release:old.release,fetcher:async()=>old.payload,runner:testRunner,health});const root=join(old.stateDir,'provider-cli',provider);const before=await readlink(join(root,'active'));
        const result=await updateProviderCli({provider,stateDir:old.stateDir,release:next.release,fetcher:async()=>next.payload,runner:testRunner,health:async cmd=>(await health(cmd))&&await gate([...snaps],provider)()});
        assert.notEqual(result.status,'activated',`${provider} ${label}`);assert.equal(await readlink(join(root,'active')),before,`${provider} ${label}: active release preserved`);
      }finally{await cleanup(old.directory);await cleanup(next.directory);}
    }
  }
  const ok=await fixture('claude','1.2.3'),nx=await fixture('claude','1.2.4');
  try{await updateProviderCli({provider:'claude',stateDir:ok.stateDir,release:ok.release,fetcher:async()=>ok.payload,runner:testRunner,health});
    const r=await updateProviderCli({provider:'claude',stateDir:ok.stateDir,release:nx.release,fetcher:async()=>nx.payload,runner:testRunner,health:async cmd=>(await health(cmd))&&await gate([row('claude','five_hour',70),row('claude','seven_day',70)],'claude')()});assert.equal(r.status,'activated');
  }finally{await cleanup(ok.directory);await cleanup(nx.directory);}
  // Antigravity: every group needs both windows
  const g=(rem:number|null)=>[{...row('antigravity','gemini:five_hour',70),groupFamilies:['Gemini Flash']},{...row('antigravity','gemini:seven_day',rem),groupFamilies:['Gemini Flash']},{...row('antigravity','3p:five_hour',70),groupFamilies:['Claude Opus']},{...row('antigravity','3p:seven_day',70),groupFamilies:['Claude Opus']}];
  assert.equal(assessQuota('antigravity',g(70) as any,now).quotaDataCurrent,true);assert.equal(assessQuota('antigravity',g(null) as any,now).quotaDataCurrent,false);
});
