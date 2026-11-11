import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {providerCommand} from '../providers/provider-command.js';
import {command} from '../security.js';
import type {Provider} from '../quota/cclimits-adapter.js';
import {checkContract,type ContractResult} from '../providers/contract.js';
/** Verified CLI-provided facts about one model (never guessed): description text, per-model reasoning levels, catalog priority. */
export type ModelMeta={description?:string;efforts?:string[];priority?:number;/** Antigravity 3p catalog entries are retained for visibility but never routed. */routing?:'eligible'|'disabled'};
export type Capability={provider:Provider;available:boolean;/** the CLI exists but listing its models failed because the login looks invalid: shown to the person instead of silently dropping the provider's models */discoveryNote?:string;version:string;efforts:string[];models:string[];fullAccess:boolean;health:'healthy'|'unknown'|'unavailable';metadata?:Record<string,ModelMeta>;imageInput?:'file-read'|'none'|'unverified';/** Result of the local non-interactive contract check (absent when not checked). */contract?:ContractResult;/** Why the provider is unavailable when that is a contract failure (`provider_contract: ...`). */reason?:string};
export type ContractMode='off'|'warn'|'enforce';
const ROUTABLE_EFFORTS=new Set(['low','medium','high','xhigh','max']);
/** `--effort <level>  Effort level for the current session (low, medium, …)`: the option text wraps, so the level list can sit a few hundred characters after the flag (Claude Code 2.1.312 puts it ~120 away; a 100-character window silently found nothing and left every Claude model without effort choices). */
export function parseHelpEfforts(helpText:string):string[]{const m=/--effort[\s\S]{0,400}?\(([^)]+)\)/i.exec(helpText);return m?.[1]?.split(/[,|]/).map(e=>e.trim()).filter(e=>ROUTABLE_EFFORTS.has(e))??[];}
/** The current adapter contract only routes Gemini models; other CLI catalog entries stay visible as unsupported. */
export const antigravityModelEligible=(model:string)=>/^gemini-/i.test(model);
/** `opts.contract`: 'off' (default for programmatic callers) skips the check; 'warn' records it; 'enforce' marks a provider that definitely lacks what the orchestrator launches it with as unavailable. Only `--version`/`--help` are run: no model call, no credentials. */
export async function discover(provider:Provider,overrideCommand?:string,opts:{contract?:ContractMode}={}):Promise<Capability>{
 const bin=overrideCommand||providerCommand(provider);const mode=opts.contract??'off';
 // help text is read raw (byte-exact): redaction would mangle flags such as --ask-for-approval
 const [version,help,execHelp]=await Promise.all([command(bin,['--version']),command(bin,['--help'],undefined,15000,undefined,true),mode!=='off'&&provider==='codex'?command(bin,['exec','--help'],undefined,15000,undefined,true):Promise.resolve(null)]);
 let health:Capability['health']=version.ok?'unknown':'unavailable';
 if(provider==='codex'){const r=await command(bin,['login','status']);health=r.ok&&/ChatGPT/i.test(r.stdout+r.stderr)?'healthy':'unavailable';}
 if(provider==='claude'){const r=await command(bin,['auth','status','--json']);try{const auth=JSON.parse(r.stdout);health=auth.loggedIn&&auth.authMethod==='claude.ai'?'healthy':'unavailable';}catch{health='unknown';}}
 let models:string[]=[];let discoveryNote:string|undefined;const metadata:Record<string,ModelMeta>={};
 const helpText=help.stdout+help.stderr;
 if(provider==='claude')for(const alias of ['fable','opus','sonnet','haiku'])if(new RegExp(`['"]${alias}['"]`).test(helpText))models.push(alias);
 if(provider==='codex'){try{const catalog=JSON.parse(readFileSync(join(process.env.CODEX_HOME||join(homedir(),'.codex'),'models_cache.json'),'utf8'));const age=Date.now()-Date.parse(catalog.fetched_at);if(Number.isFinite(age)&&age<86400000){const listed=catalog.models.filter((m:any)=>typeof m.slug==='string'&&m.visibility!=='hide').sort((a:any,b:any)=>(a.priority||0)-(b.priority||0));models=listed.map((m:any)=>m.slug);for(const m of listed){const levels=Array.isArray(m.supported_reasoning_levels)?m.supported_reasoning_levels.map((l:any)=>l?.effort).filter((e:any)=>ROUTABLE_EFFORTS.has(e)):[];metadata[m.slug]={description:typeof m.description==='string'?m.description.slice(0,200):undefined,efforts:levels,priority:typeof m.priority==='number'?m.priority:undefined};}}}catch{}}

 if(provider==='antigravity'){const r=await command(bin,['models']);if(!r.ok&&/UNAUTHENTICATED|\b401\b|invalid authentication/i.test(`${r.stdout}\n${r.stderr}`))discoveryNote='Model listesi alınamadı: giriş geçersiz görünüyor (401). Antigravity CLI’ında yeniden giriş yapın.';if(r.ok){const discovered=[...new Set([...r.stdout.matchAll(/\b(?:gemini|claude|gpt)-[a-z0-9.]+(?:-[a-z0-9.]+)*/g)].map(m=>m[0]))];for(const line of r.stdout.split('\n')){const [id,label]=line.split('\t');if(id&&label&&discovered.includes(id.trim()))metadata[id.trim()]={description:label.trim().slice(0,120),routing:antigravityModelEligible(id.trim())?'eligible':'disabled'};}models=discovered;health='healthy';}}
 // Runtime provider defaults are valid fallback; no guessed model id is sent.
 const helpEfforts=parseHelpEfforts(helpText);
 if(provider==='claude')for(const model of models){
  const supported=model==='opus'?helpEfforts:helpEfforts.filter(e=>['low','medium','high'].includes(e));
  metadata[model]={efforts:supported};
 }
 const efforts=provider==='codex'?['low','medium','high','xhigh','max']:helpText.includes('--effort')?(helpEfforts.length?helpEfforts:['low','medium','high']):[];
 // The contract is judged ONLY on help text from a command that SUCCEEDED. For a failed, killed or timed-out command `stdout+stderr` is an error message (non-empty!), and "no flags in an error message" is not
 // evidence that the CLI lacks them: such a command yields '' here, which `checkContract` reports as unknown (ok:null), never as incompatible. Nothing is retried.
 const contract=mode==='off'||!version.ok?undefined:checkContract(provider,{version:version.stdout,help:help.ok?helpText:'',execHelp:execHelp?.ok?execHelp.stdout+execHelp.stderr:undefined});
 const broken=mode==='enforce'&&contract?.ok===false;
 return {provider,...(discoveryNote?{discoveryNote}:{}),available:version.ok&&!broken,version:version.stdout.trim().slice(0,120),efforts,models:[...new Set(models)],metadata,fullAccess:helpText.includes(provider==='codex'?'danger-full-access':'--dangerously-skip-permissions'),health,...(contract?{contract}:{}),...(broken?{reason:'provider_contract: '+contract!.problems.join('; ').slice(0,300)}:{})};
}
