import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, lstat, readdir, mkdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { subscriptionEnv } from '../security.js';

export type NativeProvider = 'claude' | 'antigravity' | 'codex';
export type ProviderCliRunner = (command:string, args:string[], cwd:string, timeout:number, env?:NodeJS.ProcessEnv) => Promise<{code:number;stdout:string}>;
export type ProviderReleaseFetcher = (url:string, maxBytes:number) => Promise<Uint8Array>;
export interface ProviderRelease {
  provider:NativeProvider; version:string; platform:string; manifestUrl:string; artifactUrl:string;
  algorithm:'sha256'|'sha512'; checksum:string; size?:number; format:'binary'|'tar.gz'|'tar.gz-package'; entrypoint?:'bin/codex'; checksumManifest?:string;
  manifest:string; signature?:Uint8Array; signingKey?:Uint8Array;
}
export interface ProviderUpdateResult {
  provider:NativeProvider; status:'activated'|'up_to_date'|'rolled_back'|'blocked';
  command:string; version?:string; previous?:string; error?:string;
  integrity?:'signed-manifest-sha256'|'official-https-sha512'|'official-release-sha256';
}
const CLAUDE = 'https://downloads.claude.ai/claude-code-releases';
const AGY = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
const CLAUDE_KEY = 'https://downloads.claude.ai/keys/claude-code.asc';
const CLAUDE_FINGERPRINT = '31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE';
const VERSION = /^\d+\.\d+\.\d+$/;
const MAX_BINARY = 400 * 1024 * 1024;
const binaryName = (provider:NativeProvider) => provider === 'antigravity' ? 'agy' : provider;
const integrity = (provider:NativeProvider) => provider==='claude'?'signed-manifest-sha256' as const:provider==='codex'?'official-release-sha256' as const:'official-https-sha512' as const;
const codexAssetName=()=>`codex-package-${process.arch==='x64'?'x86_64':'aarch64'}-unknown-linux-musl.tar.gz`;
const CODEX_METADATA='https://api.github.com/repos/openai/codex/releases/latest';
const runner:ProviderCliRunner = (command,args,cwd,timeout,env) => new Promise(done => {
  execFile(command,args,{cwd,timeout,killSignal:'SIGKILL',maxBuffer:2*1024*1024,encoding:'utf8',env:{...subscriptionEnv(),...env}},(error,stdout,stderr)=>done({code:error?1:0,stdout:(stdout??'')+'\n'+(stderr??'')}));
});
function allowedUrl(url:string):boolean {
  try {
    const value = new URL(url);
    return value.protocol === 'https:' && !value.username && !value.password && !value.search && !value.hash && (
      (value.hostname === 'downloads.claude.ai' && (value.pathname.startsWith('/claude-code-releases/') || value.pathname === '/keys/claude-code.asc')) ||
      (value.origin === AGY && value.pathname.startsWith('/manifests/')) ||
      (value.href === CODEX_METADATA) ||
      (value.hostname==='releases.openai.com'&&value.pathname.startsWith('/codex/releases/')) ||
      (value.hostname === 'storage.googleapis.com' && value.pathname.startsWith('/antigravity-public/antigravity-cli/'))
    );
  } catch { return false; }
}
export const fetchProviderRelease:ProviderReleaseFetcher = async (url,maxBytes) => {
  if (!allowedUrl(url)) throw new Error('Unsupported official artifact URL');
  const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(maxBytes > 1024*1024 ? 180_000 : 30_000)});
  if (!response.ok || !response.body) throw new Error('Official artifact request failed');
  const length = Number(response.headers.get('content-length'));
  if (length > maxBytes) throw new Error('Official artifact exceeds size limit');
  const chunks:Uint8Array[]=[];let total=0;
  const reader=response.body.getReader();
  try { while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>maxBytes)throw new Error('Official artifact exceeds size limit');chunks.push(value);} }
  finally { await reader.cancel().catch(()=>undefined); }
  return Buffer.concat(chunks,total);
};
function platformNames() {
  if (process.platform !== 'linux' || !['x64','arm64'].includes(process.arch) || !process.report.getReport || !(process.report.getReport() as {header?:{glibcVersionRuntime?:string}}).header?.glibcVersionRuntime) throw new Error('This updater supports glibc Linux x64/arm64 only');
  return { claude:`linux-${process.arch}`, agy:`linux_${process.arch==='x64'?'amd64':'arm64'}`, artifact:`linux-${process.arch}` };
}
/** Metadata is fetched from URLs published by the actual official native installers. */
export async function discoverProviderRelease(provider:NativeProvider, fetcher:ProviderReleaseFetcher=fetchProviderRelease):Promise<ProviderRelease> {
  const platform=platformNames();
  if(provider==='claude'){
    const version=Buffer.from(await fetcher(`${CLAUDE}/latest`,1024)).toString('utf8').trim();
    if(!VERSION.test(version))throw new Error('Invalid official Claude version');
    const manifestUrl=`${CLAUDE}/${version}/manifest.json`;
    const manifest=Buffer.from(await fetcher(manifestUrl,1024*1024)).toString('utf8');
    const metadata=JSON.parse(manifest), item=metadata.platforms?.[platform.claude];
    if(metadata.version!==version||!item||item.binary!=='claude'||!/^[a-f0-9]{64}$/.test(item.checksum)||!Number.isInteger(item.size)||item.size<1||item.size>MAX_BINARY)throw new Error('Invalid official Claude manifest');
    const [signature,signingKey]=await Promise.all([fetcher(`${manifestUrl}.sig`,64*1024),fetcher(CLAUDE_KEY,64*1024)]);
    return {provider,version,platform:platform.claude,manifestUrl,artifactUrl:`${CLAUDE}/${version}/${platform.claude}/claude`,algorithm:'sha256',checksum:item.checksum,size:item.size,format:'binary',manifest,signature,signingKey};
  }
  if(provider==='codex'){
    const manifest=Buffer.from(await fetcher(CODEX_METADATA,4*1024*1024)).toString('utf8'),metadata=JSON.parse(manifest);
    const version=typeof metadata.tag_name==='string'?metadata.tag_name.replace(/^rust-v/,''):'';
    const asset=metadata.assets?.find((item:{name:string})=>item.name===codexAssetName());
    const sums=metadata.assets?.find((item:{name:string})=>item.name==='codex-package_SHA256SUMS');
    if(!VERSION.test(version)||metadata.draft||metadata.prerelease||!/^sha256:[a-f0-9]{64}$/.test(asset?.digest)||!/^sha256:[a-f0-9]{64}$/.test(sums?.digest))throw new Error('Invalid official Codex release metadata');
    const checksumManifest=Buffer.from(await fetcher(`https://releases.openai.com/codex/releases/${version}/codex-package_SHA256SUMS`,64*1024)).toString('utf8');
    if(createHash('sha256').update(checksumManifest).digest('hex')!==sums.digest.slice(7))throw new Error('Codex checksum manifest integrity failed');
    const checksum=asset.digest.slice(7);
    if(!checksumManifest.split('\n').some(line=>line.trim().split(/\s+/)[0]===checksum&&line.trim().split(/\s+/)[1]?.replace(/^\*/,'')===codexAssetName()))throw new Error('Codex archive checksum absent from vendor sums');
    return {provider,version,platform:`linux-${process.arch}-musl`,manifestUrl:CODEX_METADATA,artifactUrl:`https://releases.openai.com/codex/releases/${version}/${codexAssetName()}`,algorithm:'sha256',checksum,size:asset.size,format:'tar.gz-package',entrypoint:'bin/codex',manifest,checksumManifest};
  }
  const manifestUrl=`${AGY}/manifests/${platform.agy}.json`;
  const manifest=Buffer.from(await fetcher(manifestUrl,1024*1024)).toString('utf8'), metadata=JSON.parse(manifest);
  if(!VERSION.test(metadata.version)||!/^[a-f0-9]{128}$/.test(metadata.sha512)||!allowedUrl(metadata.url))throw new Error('Invalid official Antigravity manifest');
  const artifact=new URL(metadata.url);
  if(artifact.hostname!=='storage.googleapis.com'||!artifact.pathname.startsWith(`/antigravity-public/antigravity-cli/${metadata.version}-`)||!artifact.pathname.endsWith(`/${platform.artifact}/cli_linux_${process.arch}.tar.gz`))throw new Error('Unexpected Antigravity versioned artifact');
  return {provider,version:metadata.version,platform:platform.agy,manifestUrl,artifactUrl:metadata.url,algorithm:'sha512',checksum:metadata.sha512,format:'tar.gz',manifest};
}
export function providerCommandPath(stateDir:string,provider:NativeProvider):string { return join(resolve(stateDir),'provider-cli','bin',binaryName(provider)); }

/** Existing global CLIs, shell profiles and authentication stores are never modified. */
export async function updateProviderCli(options:{provider:NativeProvider;stateDir:string;health:(command:string)=>Promise<boolean>;release?:ProviderRelease;fetcher?:ProviderReleaseFetcher;runner?:ProviderCliRunner}):Promise<ProviderUpdateResult> {
  const {provider}=options, command=providerCommandPath(options.stateDir,provider), run=options.runner??runner, fetcher=options.fetcher??fetchProviderRelease;
  const root=join(resolve(options.stateDir),'provider-cli',provider), releases=join(root,'releases'), active=join(root,'active');
  await mkdir(releases,{recursive:true,mode:0o700});
  const lock=join(root,'update.lock');
  let releaseLock:(()=>Promise<void>)|undefined;
  try{releaseLock=await acquireProviderLock(root,lock);}catch{return {provider,status:'blocked',command,error:'Provider updater lock is active, ownership cannot be verified, or OS locking is unavailable'};}
  const staging=join(releases,`.staging-${randomUUID()}`);let phase='metadata',previous:string|undefined,switched=false;
  let release:ProviderRelease|undefined;
  try{
    if(typeof options.health!=='function')throw new Error('A provider health validator is required');
    release=options.release??await discoverProviderRelease(provider,fetcher);
    // Revalidate injected descriptors too: test seams cannot bypass source/version/integrity checks.
    if(release.provider!==provider||!VERSION.test(release.version)||!allowedUrl(release.artifactUrl)||!allowedUrl(release.manifestUrl))throw new Error('Invalid provider release descriptor');
    const platforms=platformNames();
    const expectedManifest=provider==='claude'?`${CLAUDE}/${release.version}/manifest.json`:provider==='codex'?CODEX_METADATA:`${AGY}/manifests/${platforms.agy}.json`;
    if(release.manifestUrl!==expectedManifest||release.platform!==(provider==='claude'?platforms.claude:provider==='codex'?`linux-${process.arch}-musl`:platforms.agy))throw new Error('Release platform or manifest is invalid');
    const manifest=JSON.parse(release.manifest);
    if((provider==='codex'?manifest.tag_name?.replace(/^rust-v/,''):manifest.version)!==release.version)throw new Error('Version differs from official manifest');
    if(provider==='claude'){
      const item=manifest.platforms?.[platforms.claude];
      if(release.algorithm!=='sha256'||release.format!=='binary'||release.artifactUrl!==`${CLAUDE}/${release.version}/${platforms.claude}/claude`||item?.checksum!==release.checksum||item?.size!==release.size||!release.signature||!release.signingKey)throw new Error('Claude artifact differs from signed manifest');
    }else if(provider==='codex'){
      const asset=manifest.assets?.find((item:{name:string})=>item.name===codexAssetName());
      const sums=manifest.assets?.find((item:{name:string})=>item.name==='codex-package_SHA256SUMS');
      if(release.algorithm!=='sha256'||release.format!=='tar.gz-package'||release.entrypoint!=='bin/codex'||manifest.draft||manifest.prerelease||asset?.digest!==`sha256:${release.checksum}`||asset.size!==release.size||release.artifactUrl!==`https://releases.openai.com/codex/releases/${release.version}/${codexAssetName()}`||!release.checksumManifest||sums?.digest!==`sha256:${createHash('sha256').update(release.checksumManifest??'').digest('hex')}`||!release.checksumManifest.split('\n').some(line=>line.trim().split(/\s+/)[0]===release!.checksum&&line.trim().split(/\s+/)[1]?.replace(/^\*/,'')===codexAssetName()))throw new Error('Codex artifact differs from official release metadata');
    }else{
      const artifact=new URL(release.artifactUrl);
      if(release.algorithm!=='sha512'||release.format!=='tar.gz'||manifest.sha512!==release.checksum||manifest.url!==release.artifactUrl||artifact.hostname!=='storage.googleapis.com'||!artifact.pathname.startsWith(`/antigravity-public/antigravity-cli/${release.version}-`)||!artifact.pathname.endsWith(`/${platforms.artifact}/cli_linux_${process.arch}.tar.gz`))throw new Error('Antigravity artifact differs from official manifest');
    }
    if(!(release.algorithm==='sha256'?/^[a-f0-9]{64}$/:/^[a-f0-9]{128}$/).test(release.checksum))throw new Error('Invalid vendor checksum');
    try{previous=await readlink(active);if(!/^releases\/\d+\.\d+\.\d+-[a-f0-9]{16}(?:-[a-f0-9-]{36})?$/.test(previous))throw new Error('Invalid active release pointer');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    let destination=join(releases,`${release.version}-${release.checksum.slice(0,16)}`);
    let target=`releases/${release.version}-${release.checksum.slice(0,16)}`;
    if(previous===target||previous?.startsWith(target+'-')){
      destination=join(root,previous!);
      if(!(await lstat(destination)).isDirectory()||!((await realpath(destination)).startsWith(await realpath(releases)+sep)))throw new Error('Active release escaped private storage');
      const receipt=JSON.parse(await readFile(join(destination,'receipt.json'),'utf8'));
      const checksum=createHash('sha256').update(await readFile(join(destination,provider==='codex'?'package/bin/codex':'native'))).digest('hex');
      if(receipt.nativeSha256!==checksum||receipt.version!==release.version||receipt.vendorChecksum!==release.checksum)throw new Error('Active provider integrity changed');
      if(provider==='codex')await verifyPackage(join(destination,'package'),receipt);
      if(await realpath(command)!==join(await realpath(destination),'command'))throw new Error('Active provider command points outside its release');
      phase='existing_health';
      if(!await options.health(command))return {provider,status:'blocked',command,version:release.version,previous,error:'Existing provider health validation failed; active installation preserved'};
      return {provider,status:'up_to_date',command,version:release.version,previous,integrity:integrity(provider)};
    }
    // The rollback target must be verifiably intact BEFORE anything is activated; otherwise activation is withheld.
    if(previous){const priorReceipt=JSON.parse(await readFile(join(root,previous,'receipt.json'),'utf8'));const priorHash=createHash('sha256').update(await readFile(join(root,previous,provider==='codex'?'package/bin/codex':'native'))).digest('hex');if(priorReceipt.nativeSha256!==priorHash)throw new Error('Rollback target integrity cannot be verified');if(provider==='codex')await verifyPackage(join(root,previous,'package'),priorReceipt);}
    if(previous){const prior=JSON.parse(await readFile(join(root,previous,'receipt.json'),'utf8'));if(VERSION.test(prior.version)&&release.version.split('.').map(Number).reduce((difference,value,index)=>difference||value-Number(prior.version.split('.')[index]),0)<0)throw new Error('Automatic provider downgrade refused');}
    await mkdir(staging,{mode:0o700});
    phase='integrity';
    if(provider==='claude'){
      const keyring=join(staging,'keyring');await mkdir(keyring,{mode:0o700});
      await writeFile(join(staging,'key.asc'),release.signingKey!);await writeFile(join(staging,'manifest.json'),release.manifest,{mode:0o400});await writeFile(join(staging,'manifest.sig'),release.signature!,{mode:0o400});
      const show=await run('gpg',['--batch','--homedir',keyring,'--with-colons','--show-keys',join(staging,'key.asc')],staging,15_000);
      if(show.code!==0||!show.stdout.split('\n').some(line=>line.startsWith('fpr:')&&line.split(':')[9]===CLAUDE_FINGERPRINT))throw new Error('Claude signing key fingerprint mismatch');
      if((await run('gpg',['--batch','--homedir',keyring,'--import',join(staging,'key.asc')],staging,15_000)).code!==0)throw new Error('Claude signing key import failed');
      const signature=await run('gpg',['--batch','--homedir',keyring,'--no-auto-key-retrieve','--status-fd','1','--verify',join(staging,'manifest.sig'),join(staging,'manifest.json')],staging,15_000);
      if(signature.code!==0||!signature.stdout.split('\n').some(line=>line.startsWith('[GNUPG:] VALIDSIG ')&&line.split(' ').includes(CLAUDE_FINGERPRINT)))throw new Error('Claude manifest signature invalid');
      await rm(keyring,{recursive:true,force:true});await rm(join(staging,'key.asc'));
    }
    const payload=Buffer.from(await fetcher(release.artifactUrl,MAX_BINARY));
    if(payload.byteLength>MAX_BINARY||createHash(release.algorithm).update(payload).digest('hex')!==release.checksum||(release.size!==undefined&&payload.length!==release.size))throw new Error('Vendor artifact checksum/size mismatch');
    const native=join(staging,provider==='codex'?'package/bin/codex':'native');
    if(release.format==='binary')await writeFile(native,payload,{mode:0o500});
    else if(release.format==='tar.gz-package'){
      await writeFile(join(staging,'payload.tar.gz'),payload,{mode:0o600});
      const extraction=await run('python3',['-c',SAFE_EXTRACT,join(staging,'payload.tar.gz'),join(staging,'package')],staging,60_000);
      if(extraction.code!==0)throw new Error('Codex archive validation/extraction failed');
      const metadata=JSON.parse(await readFile(join(staging,'package','codex-package.json'),'utf8'));
      if(metadata.version!==release.version)throw new Error('Codex package version mismatch');
      await rm(join(staging,'payload.tar.gz'));
    }else{
      await writeFile(join(staging,'payload.tar.gz'),payload,{mode:0o600});
      // Extract only the named regular binary to stdout: no archive path, symlink or extra file is written.
      const extraction=await new Promise<boolean>(done=>{execFile('tar',['-xOzf',join(staging,'payload.tar.gz'),'--no-same-owner','--no-same-permissions','antigravity'],{encoding:'buffer',timeout:30_000,maxBuffer:MAX_BINARY,killSignal:'SIGKILL'},async(error,stdout)=>{if(error){done(false);return;}try{await writeFile(native,stdout,{mode:0o500});done(true);}catch{done(false);}});});
      if(!extraction)throw new Error('Antigravity archive binary extraction failed');
      await rm(join(staging,'payload.tar.gz'));
    }
    await chmod(native,0o500);
    await writeFile(join(staging,'command'),`#!/bin/sh\nexport DISABLE_UPDATES=1 DISABLE_AUTOUPDATER=1 AGY_CLI_DISABLE_AUTO_UPDATE=1\nexec "$(dirname -- "$(readlink -f -- "$0")")/${provider==='codex'?'package/bin/codex':'native'}" "$@"\n`,{mode:0o500});
    phase='validation';
    const candidate=join(staging,'command');
    const version=await run(candidate,['--version'],staging,15_000), help=await run(candidate,['--help'],staging,15_000);
    if(version.code!==0||version.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0]!==release.version||help.code!==0||(provider==='codex'?(!help.stdout.includes('--sandbox')||!help.stdout.includes('--ask-for-approval')):(!help.stdout.includes('--print')||!help.stdout.includes('--dangerously-skip-permissions'))))throw new Error('Provider CLI version/help contract failed');
    if(!await options.health(candidate))throw new Error('Provider health validation failed');
    await writeFile(join(staging,'receipt.json'),JSON.stringify({provider,version:release.version,manifestUrl:release.manifestUrl,artifactUrl:release.artifactUrl,vendorChecksum:release.checksum,algorithm:release.algorithm,nativeSha256:createHash('sha256').update(await readFile(native)).digest('hex'),...(provider==='codex'?await codexPackageReceipt(join(staging,'package')):{}),integrity:integrity(provider),healthVerified:true,checkedAt:new Date().toISOString()},null,2),{mode:0o400});
    await chmod(staging,0o500);
    // Never overwrite an existing release. Retained immutable files may still be running.
    try{await access(destination);const suffix=randomUUID();destination+=`-${suffix}`;target+=`-${suffix}`;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    await rename(staging,destination);
    phase='activation';
    await installCommandLink(command,provider);
    await rm(join(root,'active.next'),{force:true});
    await symlink(target,join(root,'active.next'));await rename(join(root,'active.next'),active);switched=true;
    const activated=await run(command,['--version'],root,15_000);
    if(activated.code!==0||activated.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0]!==release.version)throw new Error('Activated private wrapper health failed');
    return {provider,status:'activated',command,version:release.version,previous,integrity:integrity(provider)};
  }catch{
    if(switched){if(previous){await rm(join(root,'active.rollback'),{force:true});await symlink(previous,join(root,'active.rollback'));await rename(join(root,'active.rollback'),active);}else await rm(active,{force:true});}
    // Public, bounded diagnostic only; raw provider/gpg/download errors never enter receipts.
    return {provider,status:phase==='metadata'||phase==='existing_health'?'blocked':'rolled_back',command,version:release?.version,previous,error:`Provider update failed during ${phase}; prior active installation preserved`};
  }finally{await makeWritable(staging).catch(()=>undefined);await rm(staging,{recursive:true,force:true});await rm(join(root,'active.next'),{force:true});await releaseLock?.();}
}

const SAFE_EXTRACT = `import os,posixpath,sys,tarfile,shutil
archive,target=sys.argv[1:]
with tarfile.open(archive,'r:gz') as source:
 members=source.getmembers()
 if len(members)>10000 or sum(item.size for item in members)>1024*1024*1024: raise ValueError('Archive limits')
 seen=set()
 for item in members:
  name=item.name
  if not name or name.startswith('/') or chr(92) in name or '..' in name.split('/') or not (item.isfile() or item.isdir()): raise ValueError('Unsafe archive member')
  normalized=posixpath.normpath(name)
  if normalized in seen: raise ValueError('Duplicate archive member')
  seen.add(normalized)
 os.mkdir(target,0o700)
 for item in members:
  name=posixpath.normpath(item.name)
  path=os.path.join(target,name)
  if item.isdir(): os.makedirs(path,mode=0o700,exist_ok=True)
  else:
   os.makedirs(os.path.dirname(path),mode=0o700,exist_ok=True)
   with source.extractfile(item) as data,open(path,'xb') as output: shutil.copyfileobj(data,output)
   os.chmod(path,0o500 if item.mode & 0o111 else 0o400)
 for root,dirs,files in os.walk(target,topdown=False): os.chmod(root,0o500)
`;

async function installCommandLink(command:string,provider:NativeProvider){
  await mkdir(dirname(command),{recursive:true,mode:0o700});
  const temporary=`${command}.next-${randomUUID()}`;
  try{await symlink(`../${provider}/active/command`,temporary);await rename(temporary,command);}finally{await rm(temporary,{force:true});}
}
async function makeWritable(path:string):Promise<void>{
  const stat=await lstat(path);if(!stat.isDirectory())return;
  await chmod(path,0o700);
  for(const item of await readdir(path,{withFileTypes:true}))if(item.isDirectory())await makeWritable(join(path,item.name));
}
/**
 * Package manifest scope (deterministic, code-point order): EVERY entry under the Codex package directory — each directory (path) and each
 * regular file (path, SHA-256 of content, executable bit). Symlinks and special files are not allowed and make the package unverifiable.
 */
export type PackageEntry={path:string;type:'dir'|'file';sha256?:string;exec?:boolean};
export async function packageManifest(root:string):Promise<PackageEntry[]>{
  const out:PackageEntry[]=[];
  const walk=async(directory:string)=>{for(const item of (await readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
    const entry=join(directory,item.name);const rel=entry.slice(root.length);
    if(item.isSymbolicLink()||(!item.isDirectory()&&!item.isFile()))throw new Error('Unexpected package entry');
    if(item.isDirectory()){out.push({path:rel,type:'dir'});await walk(entry);}
    else out.push({path:rel,type:'file',sha256:createHash('sha256').update(await readFile(entry)).digest('hex'),exec:((await lstat(entry)).mode&0o111)!==0});
  }};
  await walk(root);return out;
}
const manifestDigest=(entries:PackageEntry[])=>createHash('sha256').update(JSON.stringify(entries)).digest('hex');
async function codexPackageReceipt(path:string){const entries=await packageManifest(path);return {packageSha256:await packageHash(path),packageManifest:entries,packageManifestSha256:manifestDigest(entries)};}
/** Whole-package verification against the receipt: manifest self-consistency, then every file (missing / modified / unexpected / mode). Legacy receipts (no manifest) use the legacy full-package hash. */
export async function verifyPackage(path:string,receipt:{packageSha256?:string;packageManifest?:PackageEntry[];packageManifestSha256?:string}):Promise<void>{
  if(receipt.packageManifest){
    if(!Array.isArray(receipt.packageManifest)||receipt.packageManifestSha256!==manifestDigest(receipt.packageManifest))throw new Error('Codex package manifest is corrupt');
    const now=await packageManifest(path);const have=new Map(now.map(e=>[e.path,e]));const want=new Map(receipt.packageManifest.map(e=>[e.path,e]));
    const missing=[...want.keys()].filter(k=>!have.has(k)),extra=[...have.keys()].filter(k=>!want.has(k)),changed=[...want.keys()].filter(k=>have.has(k)&&JSON.stringify(have.get(k))!==JSON.stringify(want.get(k)));
    if(missing.length||extra.length||changed.length)throw new Error(`Codex package integrity changed (missing ${missing.length}, unexpected ${extra.length}, modified ${changed.length})`);
    return;
  }
  if(receipt.packageSha256!==await packageHash(path))throw new Error('Codex resource integrity changed');
}
async function packageHash(path:string):Promise<string>{
  const hash=createHash('sha256');
  const walk=async(directory:string)=>{for(const item of (await readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
    const entry=join(directory,item.name);
    if(item.isSymbolicLink()||(!item.isDirectory()&&!item.isFile()))throw new Error('Unexpected package entry');
    hash.update(entry.slice(path.length));
    if(item.isDirectory())await walk(entry);else hash.update(createHash('sha256').update(await readFile(entry)).digest());
  }};
  await walk(path);return hash.digest('hex');
}

/** A kernel flock serializes stale-lock reclamation and fresh mkdir across updater processes. */
async function acquireProviderLock(root:string,lock:string):Promise<()=>Promise<void>>{
  const stat=await lstat(root);
  if(!stat.isDirectory()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0||await realpath(root)!==root)throw new Error('Provider storage ownership is not private');
  const guard=spawn('flock',['--nonblock',join(root,'lock.guard'),process.execPath,'-e',"process.stdout.write('LOCKED\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0));"],{stdio:['pipe','pipe','ignore'],env:subscriptionEnv()});
  guard.stdin.on('error',()=>undefined);
  const stop=async()=>{if(!guard.pid||guard.exitCode!==null||guard.signalCode!==null)return;await new Promise<void>(done=>{const timer=setTimeout(()=>{guard.kill('SIGKILL');},5000);guard.once('exit',()=>{clearTimeout(timer);done();});guard.stdin.end();});};
  try{
    await new Promise<void>((done,fail)=>{
      const timer=setTimeout(()=>{guard.kill('SIGKILL');fail(new Error('Lock guard timeout'));},5000);
      guard.once('error',()=>{clearTimeout(timer);fail(new Error('Lock guard unavailable'));});
      guard.once('exit',()=>{clearTimeout(timer);fail(new Error('Another updater owns the lock guard'));});
      guard.stdout.once('data',data=>{clearTimeout(timer);if(data.toString().trim()==='LOCKED')done();else fail(new Error('Invalid lock guard response'));});
    });
    try{
      await mkdir(lock,{mode:0o700});
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
      const lockStat=await lstat(lock);
      if(!lockStat.isDirectory()||lockStat.uid!==process.getuid?.()||(lockStat.mode&0o077)!==0)throw new Error('Lock ownership cannot be verified');
      const owner=JSON.parse(await readFile(join(lock,'owner.json'),'utf8'));
      if(!Number.isInteger(owner.pid)||owner.pid<=0)throw new Error('Lock owner PID unavailable');
      try{process.kill(owner.pid,0);throw new Error('Provider updater is still active');}
      catch(probe){if((probe as NodeJS.ErrnoException).code!=='ESRCH')throw probe;}
      await rename(lock,join(root,`.stale-lock-${randomUUID()}`));
      await mkdir(lock,{mode:0o700});
    }
    const operation=randomUUID();
    await writeFile(join(lock,'owner.json'),JSON.stringify({pid:process.pid,operation}),{mode:0o600});
    return async()=>{
      try{const owner=JSON.parse(await readFile(join(lock,'owner.json'),'utf8'));if(owner.pid===process.pid&&owner.operation===operation)await rm(lock,{recursive:true,force:true});}
      finally{await stop();}
    };
  }catch(error){await stop();throw error;}
}
