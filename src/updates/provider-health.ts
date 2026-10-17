import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {discover} from '../claw/capability-check.js';
import {subscriptionEnv} from '../security.js';
import {parseQuota,type Provider,type Snapshot} from '../quota/cclimits-adapter.js';
import {readAgyQuota} from '../quota/agy-quota-adapter.js';
const exec=promisify(execFile);
export type ProviderHealth={provider:Provider;ok:boolean;inferenceRequests:0;authenticated:boolean;capabilities:boolean;quota:Snapshot[];reason?:string};
/** Metadata/auth/quota RPC only. Never sends a prompt to a model. Raw auth output is discarded. */
export async function providerHealth(provider:Provider,bin:string):Promise<ProviderHealth>{
 const result:ProviderHealth={provider,ok:false,inferenceRequests:0,authenticated:false,capabilities:false,quota:[]};
 try{
  const cap=await discover(provider,bin);result.authenticated=cap.health==='healthy';result.capabilities=cap.available&&cap.fullAccess&&cap.efforts.length>0&&cap.models.length>0;
  if(!result.authenticated||!result.capabilities){result.reason='Candidate subscription authentication or CLI capability check failed';return result;}
  if(provider==='antigravity')result.quota=await readAgyQuota(bin);
  else{
   const script=fileURLToPath(new URL('../../../node_modules/cclimits/bin/cclimits.js',import.meta.url));
   const raw=await exec(process.execPath,[script,'--json',provider==='claude'?'--claude':'--codex','--no-cache-write','--no-stale-fallback'],{encoding:'utf8',timeout:45000,maxBuffer:2*1024*1024,env:{...subscriptionEnv(),...(provider==='codex'?{CODEX_BIN:bin}:{})},killSignal:'SIGKILL'});
   const payload=JSON.parse(raw.stdout);
   if(provider==='codex'&&payload.codex?.source!=='codex_app_server'){result.reason='Candidate Codex native subscription RPC did not succeed';return result;}
   result.quota=parseQuota(payload).filter(q=>q.provider===provider);
  }
  result.ok=result.quota.some(q=>q.freshness==='fresh'&&q.remaining!==null&&q.resetsAt!==null);
  if(provider==='antigravity')result.ok=['five_hour','seven_day'].every(window=>result.quota.some(q=>q.window.endsWith(':'+window)&&q.freshness==='fresh'&&q.remaining!==null&&q.resetsAt!==null));
  if(!result.ok)result.reason='No fresh observed subscription quota/reset evidence; activation withheld';
 }catch{result.reason='Candidate health check failed or timed out; no raw provider output retained';}
 return result;
}
