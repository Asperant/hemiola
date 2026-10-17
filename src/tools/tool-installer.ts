import {readFile} from 'node:fs/promises';
import {symlink,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {runCommand,installNpmPackage,type CommandRunner} from './tool-registry.js';
import {redact} from '../security.js';

/** Missing-tool resolution for the task planner: check -> resolve official source -> install -> smoke/functional test -> receipt. */
export type Candidate={method:'npm'|'apt'|string;pkg:string;version?:string};
export type ToolSpec={name:string;binary:string;versionArgs?:string[];candidates:Candidate[];functional?:{args:string[];expect:RegExp}};
const apt=(name:string,pkg=name,binary=name,versionArgs=['--version']):ToolSpec=>({name,binary,versionArgs,candidates:[{method:'apt',pkg}]});
const npm=(name:string,pkg=name,binary=name):ToolSpec=>({name,binary,versionArgs:['--version'],candidates:[{method:'npm',pkg}]});
/** Curated names agents/planner commonly need. Anything else may only come from the official Ubuntu archive under the same name. */
export const CATALOG:Record<string,ToolSpec>={
 jq:{...apt('jq'),functional:{args:['-n','1+1'],expect:/^2$/m}},ripgrep:apt('ripgrep','ripgrep','rg'),rg:apt('rg','ripgrep','rg'),fd:apt('fd','fd-find','fdfind'),sqlite3:apt('sqlite3','sqlite3','sqlite3'),
 pandoc:apt('pandoc'),ffmpeg:apt('ffmpeg','ffmpeg','ffmpeg',['-version']),imagemagick:apt('imagemagick','imagemagick','convert'),tree:apt('tree','tree','tree'),curl:apt('curl'),wget:apt('wget'),unzip:apt('unzip','unzip','unzip',['-v']),zip:apt('zip','zip','zip',['-v']),
 shellcheck:apt('shellcheck'),pdftotext:apt('pdftotext','poppler-utils','pdftotext',['-v']),tesseract:apt('tesseract','tesseract-ocr','tesseract',['--version']),pip3:apt('pip3','python3-pip','pip3'),
 typescript:npm('typescript','typescript','tsc'),tsc:npm('tsc','typescript','tsc'),prettier:npm('prettier'),eslint:npm('eslint')};
export const NAME=/^[a-z0-9][a-z0-9+._-]{0,60}$/;
const OFFICIAL_UBUNTU=/^https?:\/\/(?:[a-z0-9-]+\.)*(?:archive|security|ports)\.ubuntu\.com\//i;

export type ToolLedger={toolFailures:(name:string,method:string,pkg:string,since:number)=>number;toolReceipt:(r:ToolReceipt)=>void};
export type ToolReceipt={name:string;method:string;pkg:string;version:string|null;license:string|null;source:string|null;status:string;smokeExit:number|null;detail:string};
export type Attempt={method:string;pkg:string;status:'installed'|'failed'|'rejected'|'skipped'|'smoke_failed';detail:string};
export type ToolOutcome={tool:string;status:'present'|'installed'|'failed'|'rejected'|'unknown';version:string|null;method:string|null;license:string|null;source:string|null;attempts:Attempt[]};
export type EnsureDeps={runner?:CommandRunner;ledger?:ToolLedger;toolsDir:string;now?:()=>number;catalog?:Record<string,ToolSpec>;maxAttemptsPer24h?:number;sudo?:string[]};
const version=(out:string)=>out.match(/(?<![\d.])\d+(?:\.\d+){1,3}(?:[-+~][0-9A-Za-z.]+)?\b/)?.[0]??null;

/** Official-origin check for an apt package: the candidate version must be served from the Ubuntu archive. */
export function parseAptPolicy(text:string):{candidate:string|null;origins:string[]}{
 const candidate=/^\s*Candidate:\s*(\S+)/m.exec(text)?.[1]??null;if(!candidate||candidate==='(none)')return {candidate:null,origins:[]};
 const origins:string[]=[];let inBlock=false;
 for(const line of text.split('\n')){const v=/^\s*(?:\*\*\*\s*)?(\S+)\s+\d+\s*$/.exec(line);if(v){inBlock=v[1]===candidate;continue;}if(inBlock){const u=/^\s+\d+\s+(https?:\/\/\S+|\/\S+)/.exec(line);if(u)origins.push(u[1]!);}}
 return {candidate,origins};
}

export async function ensureTool(rawName:string,deps:EnsureDeps):Promise<ToolOutcome>{
 const runner=deps.runner??runCommand;const now=deps.now??Date.now;const catalog=deps.catalog??CATALOG;const maxAttempts=deps.maxAttemptsPer24h??2;
 const name=rawName.trim().toLowerCase();
 if(!NAME.test(name))return {tool:rawName.slice(0,60),status:'rejected',version:null,method:null,license:null,source:null,attempts:[{method:'-',pkg:name.slice(0,60),status:'rejected',detail:'invalid tool name'}]};
 const spec=catalog[name]??{name,binary:name,versionArgs:['--version'],candidates:[{method:'apt',pkg:name}]};
 const versionArgs=spec.versionArgs??['--version'];
 // 1. already available? never reinstall or upgrade a working tool.
 const existing=await runner(spec.binary,versionArgs,15_000);
 if(existing.code===0)return {tool:name,status:'present',version:version(existing.stdout),method:null,license:null,source:null,attempts:[]};
 const attempts:Attempt[]=[];
 for(const c of spec.candidates){
  const record=(r:Partial<ToolReceipt>&{status:string})=>deps.ledger?.toolReceipt({name,method:c.method,pkg:c.pkg,version:null,license:null,source:null,smokeExit:null,detail:'',...r});
  if(c.method!=='npm'&&c.method!=='apt'){attempts.push({method:c.method,pkg:c.pkg,status:'rejected',detail:'unsupported or unverifiable distribution method'});record({status:'rejected',detail:'unsupported method'});continue;}
  if(!NAME.test(c.pkg)&&!/^@[a-z0-9._-]+\/[a-z0-9._-]+$/.test(c.pkg)){attempts.push({method:c.method,pkg:c.pkg,status:'rejected',detail:'invalid package name'});continue;}
  if(deps.ledger&&deps.ledger.toolFailures(name,c.method,c.pkg,now()-86400000)>=maxAttempts){attempts.push({method:c.method,pkg:c.pkg,status:'skipped',detail:`failed ${maxAttempts} times in 24h; not retrying`});continue;}
  try{
   if(c.method==='npm'){
    let v=c.version;
    if(!v){const view=await runner('npm',['view',c.pkg,'version','--registry=https://registry.npmjs.org/'],30_000);v=view.stdout.trim();if(view.code!==0||!/^\d+\.\d+\.\d+$/.test(v))throw new Error('official npm version lookup failed');}
    const receipt=await installNpmPackage({name:c.pkg,version:v,prefix:join(deps.toolsDir,'npm'),smokeArgs:versionArgs,runner});
    await linkBin(deps.toolsDir,join(deps.toolsDir,'npm','node_modules','.bin'),spec.binary);
    record({status:'installed',version:receipt.version,license:receipt.license,source:receipt.source,smokeExit:receipt.smoke.exitCode});
    attempts.push({method:'npm',pkg:c.pkg,status:'installed',detail:`${c.pkg}@${receipt.version} ${receipt.license}`});
    return {tool:name,status:'installed',version:receipt.version,method:'npm',license:receipt.license,source:receipt.source,attempts};
   }
   // apt: official Ubuntu archive only
   const policy=await runner('apt-cache',['policy',c.pkg],20_000);const {candidate,origins}=parseAptPolicy(policy.stdout);
   if(!candidate){attempts.push({method:'apt',pkg:c.pkg,status:'failed',detail:'no installable candidate in configured apt sources'});record({status:'failed',detail:'no candidate'});continue;}
   const official=origins.find(o=>OFFICIAL_UBUNTU.test(o));
   if(!official){attempts.push({method:'apt',pkg:c.pkg,status:'rejected',detail:`candidate ${candidate} is not served from the official Ubuntu archive`});record({status:'rejected',version:candidate,detail:'unofficial origin'});continue;}
   const installed=await runner('dpkg-query',['-W','-f=${Status}','--',c.pkg],10_000);
   if(!/install ok installed/.test(installed.stdout)){
    const run=await runner(...aptInstall(deps,c.pkg));
    if(run.code!==0)throw new Error('apt-get install failed');
   }
   const smoke=await runner(spec.binary,versionArgs,15_000);
   const license=await readLicense(c.pkg);
   if(smoke.code!==0){attempts.push({method:'apt',pkg:c.pkg,status:'smoke_failed',detail:`${spec.binary} ${versionArgs.join(' ')} exited ${smoke.code}`});record({status:'smoke_failed',version:candidate,license,source:official,smokeExit:smoke.code});continue;}
   if(spec.functional){const f=await runner(spec.binary,spec.functional.args,15_000);if(f.code!==0||!spec.functional.expect.test(f.stdout)){attempts.push({method:'apt',pkg:c.pkg,status:'smoke_failed',detail:'functional check failed'});record({status:'smoke_failed',version:candidate,license,source:official,smokeExit:f.code,detail:'functional'});continue;}}
   record({status:'installed',version:candidate,license,source:official,smokeExit:0});
   attempts.push({method:'apt',pkg:c.pkg,status:'installed',detail:`${c.pkg} ${candidate}`});
   return {tool:name,status:'installed',version:version(smoke.stdout)??candidate,method:'apt',license,source:official,attempts};
  }catch(e:any){const detail=redact(String(e?.message||e)).slice(0,300);attempts.push({method:c.method,pkg:c.pkg,status:'failed',detail});record({status:'failed',detail});}
 }
 const rejectedOnly=attempts.length>0&&attempts.every(a=>a.status==='rejected');
 return {tool:name,status:rejectedOnly?'rejected':attempts.length?'failed':'unknown',version:null,method:null,license:null,source:null,attempts};
}
function aptInstall(deps:EnsureDeps,pkg:string):[string,string[],number]{
 const sudo=deps.sudo??(process.getuid?.()===0?[]:['sudo','-n']);const args=['env','DEBIAN_FRONTEND=noninteractive','apt-get','install','-y','--no-install-recommends','--',pkg];
 const cmd=[...sudo,...args];return [cmd[0]!,cmd.slice(1),300_000];
}
async function readLicense(pkg:string){try{const t=await readFile(`/usr/share/doc/${pkg}/copyright`,'utf8');const fields=[...new Set([...t.matchAll(/^License:\s*(.+)$/gm)].map(m=>m[1]!.trim().split(/\s+/)[0]!))].slice(0,6);if(fields.length)return fields.join(', ');
  const known:[RegExp,string][]=[[/GNU Lesser General Public/i,'LGPL'],[/GNU General Public License/i,'GPL'],[/Apache License/i,'Apache-2.0'],[/Permission is hereby granted, free of charge/i,'MIT'],[/Redistribution and use in source and binary forms/i,'BSD'],[/public domain/i,'public-domain']];
  const hit=known.filter(([re])=>re.test(t)).map(([,n])=>n);return hit.length?hit.join(', ')+' (from copyright text)':`unrecognized (see /usr/share/doc/${pkg}/copyright)`;}catch{return null;}}
async function linkBin(toolsDir:string,from:string,binary:string){const dir=join(toolsDir,'bin');await mkdir(dir,{recursive:true,mode:0o700});const target=join(dir,binary);await rm(target,{force:true});await symlink(join(from,binary),target);}
