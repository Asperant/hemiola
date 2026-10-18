import {readFile,symlink,mkdir,rm,writeFile,chmod,rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {runCommand,installNpmPackage,type CommandRunner} from './tool-registry.js';
import {redact} from '../security.js';

/**
 * Missing/insufficient-tool resolution for the task planner:
 * check (version + real capability) -> discover official candidates (catalog, apt incl. alternative names, official npm,
 * pinned vendor binary) -> verify source/licence -> install -> smoke + functional test -> receipt. Bounded retries, no shell,
 * no unverified downloads, never runs inside the task directory.
 */
/** `trust` pins WHO publishes a package: the normalised source repository the registry metadata must name. Without it an npm package is never installed automatically. */
export type Candidate={method:'npm'|'apt'|'vendor'|string;pkg:string;version?:string;url?:string;sha256?:string;trust?:{repository:string;publisher:string}};
export type ToolSpec={name:string;binary:string;/** the tool's --version output equals the package version (checked after install) */versionMatchesPackage?:boolean;versionArgs?:string[];candidates:Candidate[];functional?:{args:string[];expect:RegExp};vendorHosts?:string[]};
const apt=(name:string,pkg=name,binary=name,versionArgs=['--version']):ToolSpec=>({name,binary,versionArgs,candidates:[{method:'apt',pkg}]});
const npm=(name:string,pkg:string,binary:string,repository:string,publisher:string):ToolSpec=>({name,binary,versionArgs:['--version'],versionMatchesPackage:true,candidates:[{method:'npm',pkg,trust:{repository,publisher}}]});
/** Curated names agents/planner commonly need. Anything else is DISCOVERED (official Ubuntu archive, then official npm with evidence) — never guessed blindly. */
export const CATALOG:Record<string,ToolSpec>={
 jq:{...apt('jq'),functional:{args:['-n','1+1'],expect:/^2$/m}},ripgrep:apt('ripgrep','ripgrep','rg'),rg:apt('rg','ripgrep','rg'),fd:apt('fd','fd-find','fdfind'),sqlite3:apt('sqlite3','sqlite3','sqlite3'),
 pandoc:apt('pandoc'),ffmpeg:apt('ffmpeg','ffmpeg','ffmpeg',['-version']),imagemagick:apt('imagemagick','imagemagick','convert'),tree:apt('tree','tree','tree'),curl:apt('curl'),wget:apt('wget'),unzip:apt('unzip','unzip','unzip',['-v']),zip:apt('zip','zip','zip',['-v']),
 shellcheck:apt('shellcheck'),pdftotext:apt('pdftotext','poppler-utils','pdftotext',['-v']),tesseract:apt('tesseract','tesseract-ocr','tesseract',['--version']),pip3:apt('pip3','python3-pip','pip3'),
 typescript:npm('typescript','typescript','tsc','github.com/microsoft/typescript','Microsoft'),tsc:npm('tsc','typescript','tsc','github.com/microsoft/typescript','Microsoft'),prettier:npm('prettier','prettier','prettier','github.com/prettier/prettier','Prettier'),eslint:npm('eslint','eslint','eslint','github.com/eslint/eslint','ESLint')};
export const NAME=/^[a-z0-9][a-z0-9+._-]{0,60}$/;
const OFFICIAL_UBUNTU=/^https?:\/\/(?:[a-z0-9-]+\.)*(?:archive|security|ports)\.ubuntu\.com\//i;

export type ToolRequest=string|{name:string;minVersion?:string};
export type ToolLedger={toolFailures:(name:string,method:string,pkg:string,since:number)=>number;toolReceipt:(r:ToolReceipt)=>void};
export type ToolReceipt={name:string;method:string;pkg:string;version:string|null;license:string|null;licenseStatus?:string;source:string|null;status:string;smokeExit:number|null;detail:string};
export type Attempt={method:string;pkg:string;status:'installed'|'failed'|'rejected'|'skipped'|'smoke_failed';detail:string};
export type ToolOutcome={tool:string;status:'present'|'installed'|'failed'|'rejected'|'unknown';version:string|null;method:string|null;license:string|null;licenseStatus:'declared-unverified'|'unknown'|'n/a';source:string|null;capabilityVerified:boolean;attempts:Attempt[];discovered:string[];note?:string};
export type EnsureDeps={runner?:CommandRunner;ledger?:ToolLedger;toolsDir:string;now?:()=>number;catalog?:Record<string,ToolSpec>;maxAttemptsPer24h?:number;sudo?:string[];fetchBinary?:(url:string)=>Promise<Buffer>;/** reject installs whose licence is missing or not in allowedLicenses (a declared licence is still only a declaration) */requireLicense?:boolean;allowedLicenses?:string[]};
const version=(out:string)=>out.match(/(?<![\d.])\d+(?:\.\d+){1,3}(?:[-+~][0-9A-Za-z.]+)?/)?.[0]??null;
/** github.com/owner/repo, lower-case, without protocol/.git/git+ prefix. */
const normalizeRepo=(u?:string)=>typeof u==='string'?u.trim().toLowerCase().replace(/^git\+/,'').replace(/^(?:https?|ssh|git):\/\//,'').replace(/^git@/,'').replace(':','/').replace(/\/+$/,'').replace(/\.git$/,''):'';
const nums=(v:string)=>(v.match(/\d+/g)||[]).slice(0,4).map(Number);
export const versionAtLeast=(have:string|null,min:string)=>{if(!have)return false;const a=nums(have),b=nums(min);for(let i=0;i<Math.max(a.length,b.length);i++){const x=a[i]??0,y=b[i]??0;if(x!==y)return x>y;}return true;};

/** Official-origin check for an apt package: the candidate version must be served from the Ubuntu archive. */
export function parseAptPolicy(text:string):{candidate:string|null;installed:string|null;origins:string[]}{
 const candidate=/^\s*Candidate:\s*(\S+)/m.exec(text)?.[1]??null;const inst=/^\s*Installed:\s*(\S+)/m.exec(text)?.[1]??null;const installed=inst&&inst!=='(none)'?inst:null;
 if(!candidate||candidate==='(none)')return {candidate:null,installed,origins:[]};
 const origins:string[]=[];let inBlock=false;
 for(const line of text.split('\n')){const v=/^\s*(?:\*\*\*\s*)?(\S+)\s+\d+\s*$/.exec(line);if(v){inBlock=v[1]===candidate;continue;}if(inBlock){const u=/^\s+\d+\s+(https?:\/\/\S+|\/\S+)/.exec(line);if(u)origins.push(u[1]!);}}
 return {candidate,installed,origins};
}
export const parseRequest=(r:ToolRequest)=>{if(typeof r!=='string')return {name:r.name.trim().toLowerCase(),minVersion:r.minVersion};const m=/^([^>]+?)(?:>=\s*(\d+(?:\.\d+){0,3}))?$/.exec(r.trim());return {name:(m?.[1]??r).trim().toLowerCase(),minVersion:m?.[2]};};

export async function ensureTool(request:ToolRequest,deps:EnsureDeps):Promise<ToolOutcome>{
 const {name,minVersion}=parseRequest(request);const now=deps.now??Date.now;const catalog=deps.catalog??CATALOG;const maxAttempts=deps.maxAttemptsPer24h??2;
 // Every command runs in the neutral tools directory — never in a task/project directory.
 await mkdir(deps.toolsDir,{recursive:true,mode:0o700});
 const base=deps.runner??runCommand;const runner:CommandRunner=(c,a,t)=>base(c,a,t,{cwd:deps.toolsDir});
 const blank=(status:ToolOutcome['status'],attempts:Attempt[],extra:Partial<ToolOutcome>={}):ToolOutcome=>({tool:name.slice(0,60),status,version:null,method:null,license:null,licenseStatus:'n/a',source:null,capabilityVerified:false,attempts,discovered:[],...extra});
 if(!NAME.test(name))return blank('rejected',[{method:'-',pkg:name.slice(0,60),status:'rejected',detail:'invalid tool name'}]);
 const known=catalog[name];
 const spec:ToolSpec=known??{name,binary:name,versionArgs:['--version'],candidates:[]};const versionArgs=spec.versionArgs??['--version'];
 // 1. Is a working tool already there? Check its real version AND (when defined) its real behaviour. Never reinstall or upgrade a working tool.
 const existing=await runner(spec.binary,versionArgs,15_000);const haveVersion=existing.code===0?version(existing.stdout):null;
 let capabilityVerified=false;let insufficient:string|null=null;
 if(existing.code===0){
  if(minVersion&&!versionAtLeast(haveVersion,minVersion))insufficient=`installed version ${haveVersion??'unknown'} is below required ${minVersion}`;
  else if(spec.functional){const f=await runner(spec.binary,spec.functional.args,15_000);if(f.code===0&&spec.functional.expect.test(f.stdout))capabilityVerified=true;else insufficient='installed tool failed its functional check';}
  if(!insufficient)return blank('present',[],{version:haveVersion,capabilityVerified});
 }
 const attempts:Attempt[]=[];const discovered:string[]=[];
 // 2. Candidate discovery (official sources only).
 let candidates:Candidate[]=[...spec.candidates];
 if(!candidates.length){
  const direct:Candidate={method:'apt',pkg:name};candidates=[direct];
  const search=await runner('apt-cache',['search','--names-only',`^${name.replace(/[^a-z0-9+.-]/g,'')}(-[a-z0-9+.-]+)?$`],20_000);
  for(const line of search.stdout.split('\n')){const alt=/^(\S+)\s+-\s/.exec(line)?.[1];if(alt&&alt!==name&&NAME.test(alt)&&discovered.length<3){discovered.push(alt);candidates.push({method:'apt',pkg:alt});}}
 }
 for(const c of candidates){
  const record=(r:Partial<ToolReceipt>&{status:string})=>deps.ledger?.toolReceipt({name,method:c.method,pkg:c.pkg,version:null,license:null,licenseStatus:'unknown',source:null,smokeExit:null,detail:'',...r});
  if(c.method!=='npm'&&c.method!=='apt'&&c.method!=='vendor'){attempts.push({method:c.method,pkg:c.pkg,status:'rejected',detail:'unsupported or unverifiable distribution method'});record({status:'rejected',detail:'unsupported method'});continue;}
  if(!NAME.test(c.pkg)&&!/^@[a-z0-9._-]+\/[a-z0-9._-]+$/.test(c.pkg)){attempts.push({method:c.method,pkg:c.pkg,status:'rejected',detail:'invalid package name'});continue;}
  if(deps.ledger&&deps.ledger.toolFailures(name,c.method,c.pkg,now()-86400000)>=maxAttempts){attempts.push({method:c.method,pkg:c.pkg,status:'skipped',detail:`failed ${maxAttempts} times in 24h; not retrying`});continue;}
  try{
   if(c.method==='vendor'){
    // Official vendor channel: HTTPS from an allow-listed host, content pinned by SHA-256 BEFORE anything is placed or run.
    const url=new URL(c.url??'');const hosts=spec.vendorHosts??[];
    if(url.protocol!=='https:'||!hosts.includes(url.hostname)||!/^[0-9a-f]{64}$/.test(c.sha256??'')||!deps.fetchBinary){attempts.push({method:'vendor',pkg:c.pkg,status:'rejected',detail:'vendor download needs an https URL on an allow-listed host, a pinned SHA-256 and a fetcher'});record({status:'rejected',detail:'vendor source unverified'});continue;}
    const bytes=await deps.fetchBinary(url.href);const hash=createHash('sha256').update(bytes).digest('hex');
    if(hash!==c.sha256){attempts.push({method:'vendor',pkg:c.pkg,status:'rejected',detail:'checksum mismatch: downloaded content discarded, nothing executed'});record({status:'rejected',detail:'sha256 mismatch'});continue;}
    const dir=join(deps.toolsDir,'vendor',`${name}-${hash.slice(0,12)}`);await mkdir(dir,{recursive:true,mode:0o700});const file=join(dir,spec.binary);const tmp=file+'.tmp';await writeFile(tmp,bytes,{mode:0o700});await chmod(tmp,0o755);await rename(tmp,file);
    await linkBin(deps.toolsDir,dir,spec.binary);
    const smoke=await runner(join(deps.toolsDir,'bin',spec.binary),versionArgs,15_000);
    if(smoke.code!==0){attempts.push({method:'vendor',pkg:c.pkg,status:'smoke_failed',detail:'vendor binary smoke test failed'});record({status:'smoke_failed',source:url.href,smokeExit:smoke.code});continue;}
    record({status:'installed',version:c.version??version(smoke.stdout),licenseStatus:'unknown',source:url.href,smokeExit:0,detail:'pinned sha256 verified'});
    attempts.push({method:'vendor',pkg:c.pkg,status:'installed',detail:`${c.pkg} sha256 ${hash.slice(0,12)}…`});
    return blank('installed',attempts,{version:version(smoke.stdout)??c.version??null,method:'vendor',licenseStatus:'unknown',source:url.href,discovered});
   }
   if(c.method==='npm'){
    // Publisher trust: only catalog entries that pin the publisher's source repository are installable. Popularity, a licence field or a matching
    // executable name prove nothing about WHO published a package, so unknown npm packages are refused outright.
    if(!c.trust){attempts.push({method:'npm',pkg:c.pkg,status:'rejected',detail:'publisher cannot be verified: unknown npm packages are never installed automatically (add the tool to the verified catalog with its pinned source repository)'});record({status:'rejected',detail:'no pinned publisher'});continue;}
    const view=await runner('npm',['view',c.pkg,'--json','--registry=https://registry.npmjs.org/'],30_000);
    let meta:any;try{meta=JSON.parse(view.stdout);}catch{throw new Error('official npm metadata lookup failed');}
    const v=c.version??String(meta.version??'');
    const bins=typeof meta.bin==='string'?[String(meta.name).split('/').at(-1)]:Object.keys(meta.bin||{});
    const repo=normalizeRepo(typeof meta.repository==='string'?meta.repository:meta.repository?.url);
    const reject=(detail:string)=>{attempts.push({method:'npm',pkg:c.pkg,status:'rejected',detail});record({status:'rejected',detail});};
    if(view.code!==0||!/^\d+\.\d+\.\d+$/.test(v)){reject('official npm version lookup failed');continue;}
    if(meta.name!==c.pkg){reject(`registry package name "${meta.name}" does not match the requested package "${c.pkg}"`);continue;}
    if(!bins.includes(spec.binary)){reject(`package does not provide the expected executable "${spec.binary}"`);continue;}
    if(repo!==c.trust.repository){reject(`publisher verification failed: registry names source repository "${repo||'none'}", expected "${c.trust.repository}" (${c.trust.publisher})`);continue;}
    if(!/^sha512-[A-Za-z0-9+/]{86}==$/.test(String(meta.dist?.integrity??''))){reject('registry metadata carries no valid SHA-512 integrity value for the tarball');continue;}
    const declared=typeof meta.license==='string'&&meta.license.trim()?meta.license.trim():null;
    if(deps.requireLicense&&!declared){reject('licence is not declared in the registry metadata (policy requires one); it cannot be verified');continue;}
    if(deps.allowedLicenses&&declared&&!deps.allowedLicenses.includes(declared)){reject(`declared licence ${declared} is not in the allowed list`);continue;}
    const receipt=await installNpmPackage({name:c.pkg,version:v,prefix:join(deps.toolsDir,'npm'),smokeArgs:versionArgs,runner});
    await linkBin(deps.toolsDir,join(deps.toolsDir,'npm','node_modules','.bin'),spec.binary);
    if(spec.versionMatchesPackage){const out=await runner(join(deps.toolsDir,'npm','node_modules','.bin',spec.binary),versionArgs,15_000);if(out.code!==0||version(out.stdout)!==receipt.version){attempts.push({method:'npm',pkg:c.pkg,status:'smoke_failed',detail:`installed executable reports ${version(out.stdout)??'no version'}, expected ${receipt.version}`});record({status:'smoke_failed',version:receipt.version,license:receipt.license,licenseStatus:'declared-unverified',source:receipt.source,smokeExit:out.code,detail:'version mismatch'});continue;}}
    record({status:'installed',version:receipt.version,license:receipt.license,licenseStatus:'declared-unverified',source:receipt.source,smokeExit:receipt.smoke.exitCode,detail:`publisher ${c.trust.publisher} (${c.trust.repository}); integrity ${String(meta.dist.integrity).slice(0,18)}…`});
    attempts.push({method:'npm',pkg:c.pkg,status:'installed',detail:`${c.pkg}@${receipt.version} ${receipt.license} (publisher ${c.trust.publisher})`});
    return blank('installed',attempts,{version:receipt.version,method:'npm',license:receipt.license,licenseStatus:'declared-unverified',source:receipt.source,discovered});
   }
   // apt: official Ubuntu archive only
   const policy=await runner('apt-cache',['policy',c.pkg],20_000);const {candidate,installed:installedVersion,origins}=parseAptPolicy(policy.stdout);
   if(!candidate){attempts.push({method:'apt',pkg:c.pkg,status:'failed',detail:'no installable candidate in configured apt sources'});record({status:'failed',detail:'no candidate'});continue;}
   const official=origins.find(o=>OFFICIAL_UBUNTU.test(o));
   if(!official){attempts.push({method:'apt',pkg:c.pkg,status:'rejected',detail:`candidate ${candidate} is not served from the official Ubuntu archive`});record({status:'rejected',version:candidate,detail:'unofficial origin'});continue;}
   if(minVersion&&!versionAtLeast(candidate.replace(/^\d+:/,''),minVersion)){attempts.push({method:'apt',pkg:c.pkg,status:'rejected',detail:`archive version ${candidate} does not satisfy required ${minVersion}`});record({status:'rejected',version:candidate,detail:'version requirement not met'});continue;}
   const pkgState=await runner('dpkg-query',['-W','-f=${Status}','--',c.pkg],10_000);
   const alreadyInstalled=/install ok installed/.test(pkgState.stdout);
   // An installed package is only touched when the requirement is demonstrably unmet (insufficient version/behaviour), and then only upgraded.
   if(!alreadyInstalled||insufficient){const run=await runner(...aptInstall(deps,c.pkg,alreadyInstalled&&!!insufficient));if(run.code!==0)throw new Error('apt-get install failed');}
   void installedVersion;
   const smoke=await runner(spec.binary,versionArgs,15_000);
   const license=await readLicense(c.pkg);
   if(smoke.code!==0){attempts.push({method:'apt',pkg:c.pkg,status:'smoke_failed',detail:`${spec.binary} ${versionArgs.join(' ')} exited ${smoke.code}`});record({status:'smoke_failed',version:candidate,license,licenseStatus:license?'declared-unverified':'unknown',source:official,smokeExit:smoke.code});continue;}
   if(minVersion&&!versionAtLeast(version(smoke.stdout),minVersion)){attempts.push({method:'apt',pkg:c.pkg,status:'smoke_failed',detail:`installed ${version(smoke.stdout)??'unknown'} still below ${minVersion}`});record({status:'smoke_failed',version:candidate,source:official,smokeExit:0,detail:'version requirement not met after install'});continue;}
   // For tools that are not pinned in the catalog, the executable that now answers to the requested name must belong to the package we just
   // installed (dpkg ownership); otherwise a similarly named package must not be trusted, and a package we installed ourselves is removed again.
   if(!known){
    const where=(await runner('which',[spec.binary],10_000)).stdout.trim().split('\n')[0]??'';
    const resolved=where?(await runner('readlink',['-f',where],10_000)).stdout.trim()||where:'';
    const owner=resolved?/^([^\s:]+)(?::[a-z0-9]+)?:\s/.exec((await runner('dpkg-query',['-S',resolved],10_000)).stdout.trim().split('\n')[0]??'')?.[1]:undefined;
    if(!owner||owner!==c.pkg){
     if(!alreadyInstalled)await runner(...aptRemove(deps,c.pkg));
     attempts.push({method:'apt',pkg:c.pkg,status:'rejected',detail:`executable ${spec.binary} is not owned by package ${c.pkg} (owner: ${owner??'unknown'}); package ${alreadyInstalled?'left untouched':'removed again'}`});record({status:'rejected',version:candidate,source:official,smokeExit:smoke.code,detail:'executable not owned by the installed package'});continue;}
   }
   let functional=false;
   if(spec.functional){const f=await runner(spec.binary,spec.functional.args,15_000);if(f.code!==0||!spec.functional.expect.test(f.stdout)){attempts.push({method:'apt',pkg:c.pkg,status:'smoke_failed',detail:'functional check failed'});record({status:'smoke_failed',version:candidate,license,source:official,smokeExit:f.code,detail:'functional'});continue;}functional=true;}
   record({status:'installed',version:candidate,license,licenseStatus:license?'declared-unverified':'unknown',source:official,smokeExit:0});
   attempts.push({method:'apt',pkg:c.pkg,status:'installed',detail:`${c.pkg} ${candidate}`});
   return blank('installed',attempts,{version:version(smoke.stdout)??candidate,method:'apt',license,licenseStatus:license?'declared-unverified':'unknown',source:official,capabilityVerified:functional,discovered,note:deps.requireLicense&&!license?'licence could not be determined; recorded as unknown (not verified compliant)':undefined});
  }catch(e:any){const detail=redact(String(e?.message||e)).slice(0,300);attempts.push({method:c.method,pkg:c.pkg,status:'failed',detail});record({status:'failed',detail});}
 }
 const rejectedOnly=attempts.length>0&&attempts.every(a=>a.status==='rejected');
 return blank(rejectedOnly?'rejected':attempts.length?'failed':'unknown',attempts,{discovered,note:insufficient??undefined});
}
function aptRemove(deps:EnsureDeps,pkg:string):[string,string[],number]{const sudo=deps.sudo??(process.getuid?.()===0?[]:['sudo','-n']);const cmd=[...sudo,'env','DEBIAN_FRONTEND=noninteractive','apt-get','remove','-y','--',pkg];return [cmd[0]!,cmd.slice(1),300_000];}
function aptInstall(deps:EnsureDeps,pkg:string,upgradeOnly:boolean):[string,string[],number]{
 const sudo=deps.sudo??(process.getuid?.()===0?[]:['sudo','-n']);const args=['env','DEBIAN_FRONTEND=noninteractive','apt-get','install','-y','--no-install-recommends',...(upgradeOnly?['--only-upgrade']:[]),'--',pkg];
 const cmd=[...sudo,...args];return [cmd[0]!,cmd.slice(1),300_000];
}
/** Licence as DECLARED by the package's copyright file; never presented as verified compliance. */
async function readLicense(pkg:string){try{const t=await readFile(`/usr/share/doc/${pkg}/copyright`,'utf8');const fields=[...new Set([...t.matchAll(/^License:\s*(.+)$/gm)].map(m=>m[1]!.trim().split(/\s+/)[0]!))].slice(0,6);if(fields.length)return fields.join(', ');
  const known:[RegExp,string][]=[[/GNU Lesser General Public/i,'LGPL'],[/GNU General Public License/i,'GPL'],[/Apache License/i,'Apache-2.0'],[/Permission is hereby granted, free of charge/i,'MIT'],[/Redistribution and use in source and binary forms/i,'BSD'],[/public domain/i,'public-domain']];
  const hit=known.filter(([re])=>re.test(t)).map(([,n])=>n);return hit.length?hit.join(', ')+' (from copyright text)':`unrecognized (see /usr/share/doc/${pkg}/copyright)`;}catch{return null;}}
async function linkBin(toolsDir:string,from:string,binary:string){const dir=join(toolsDir,'bin');await mkdir(dir,{recursive:true,mode:0o700});const target=join(dir,binary);await rm(target,{force:true});await symlink(join(from,binary),target);}
