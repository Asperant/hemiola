import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {providerCommand} from '../providers/provider-command.js';
import {command} from '../security.js';
import type {Provider} from '../quota/cclimits-adapter.js';
/** Verified CLI-provided facts about one model (never guessed): description text, per-model reasoning levels, catalog priority. */
export type ModelMeta={description?:string;efforts?:string[];priority?:number};
export type Capability={provider:Provider;available:boolean;version:string;efforts:string[];models:string[];fullAccess:boolean;health:'healthy'|'unknown'|'unavailable';metadata?:Record<string,ModelMeta>};
export async function discover(provider:Provider,overrideCommand?:string):Promise<Capability>{
 const bin=overrideCommand||providerCommand(provider);
 const [version,help]=await Promise.all([command(bin,['--version']),command(bin,['--help'])]);
 let health:Capability['health']=version.ok?'unknown':'unavailable';
 if(provider==='codex'){const r=await command(bin,['login','status']);health=r.ok&&/ChatGPT/i.test(r.stdout+r.stderr)?'healthy':'unavailable';}
 if(provider==='claude'){const r=await command(bin,['auth','status','--json']);try{const auth=JSON.parse(r.stdout);health=auth.loggedIn&&auth.authMethod==='claude.ai'?'healthy':'unavailable';}catch{health='unknown';}}
 let models:string[]=[];const metadata:Record<string,ModelMeta>={};
 if(provider==='claude'&&/['"]sonnet['"]/.test(help.stdout+help.stderr))models=['sonnet','opus'];
 if(provider==='codex'){try{const catalog=JSON.parse(readFileSync(join(process.env.CODEX_HOME||join(homedir(),'.codex'),'models_cache.json'),'utf8'));const age=Date.now()-Date.parse(catalog.fetched_at);if(Number.isFinite(age)&&age<86400000){const listed=catalog.models.filter((m:any)=>typeof m.slug==='string'&&m.visibility!=='hide').sort((a:any,b:any)=>(a.priority||0)-(b.priority||0));models=listed.map((m:any)=>m.slug);for(const m of listed){const levels=Array.isArray(m.supported_reasoning_levels)?m.supported_reasoning_levels.map((l:any)=>l?.effort).filter((e:any)=>['low','medium','high'].includes(e)):[];metadata[m.slug]={description:typeof m.description==='string'?m.description.slice(0,200):undefined,efforts:levels,priority:typeof m.priority==='number'?m.priority:undefined};}}}catch{}}

 if(provider==='antigravity'){const r=await command(bin,['models']);if(r.ok){models=[...r.stdout.matchAll(/\b(?:gemini|claude|gpt)-[a-z0-9.]+(?:-[a-z0-9.]+)*/g)].map(m=>m[0]);for(const line of r.stdout.split('\n')){const [id,label]=line.split('\t');if(id&&label&&models.includes(id.trim()))metadata[id.trim()]={description:label.trim().slice(0,120)};}health='healthy';}}
 // Runtime provider defaults are valid fallback; no guessed model id is sent.
 const helpText=help.stdout+help.stderr;const efforts=helpText.includes('--effort')?['low','medium','high']:provider==='codex'?['low','medium','high']:[];
 return {provider,available:version.ok,version:version.stdout.trim().slice(0,120),efforts,models:[...new Set(models)],metadata,fullAccess:helpText.includes(provider==='codex'?'danger-full-access':'--dangerously-skip-permissions'),health};
}
