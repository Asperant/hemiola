import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {discover} from '../claw/capability-check.js';
import {subscriptionEnv} from '../security.js';
import {parseQuota,type Provider,type Snapshot} from '../quota/cclimits-adapter.js';
import {readAgyQuota} from '../quota/agy-quota-adapter.js';
import {evaluateQuota,type QuotaPolicy,type WindowVerdict} from '../quota/quota-guard.js';
import {resolveQuotaScope} from '../quota/quota-groups.js';
const exec=promisify(execFile);
/** Policy used by the update gate: both windows must be known and current (a single fresh window is never enough). */
export const UPDATE_QUOTA_POLICY:QuotaPolicy={stopPercent:5,staleMs:300000,requireKnown:true,requireWeekly:true,weeklyStopPercent:0,defaultEstimate:0.5,weeklyEstimate:0.1};
export type WindowHealth={state:WindowVerdict['state'];remaining:number|null;ageMs:number|null;resetsAt:number|null;reason:string};
export type ProviderHealth={provider:Provider;ok:boolean;inferenceRequests:0;authenticated:boolean;capabilities:boolean;quota:Snapshot[];windows?:{five_hour:WindowHealth;seven_day:WindowHealth};
 /** data quality: every required window is known and current */quotaDataCurrent?:boolean;
 /** enough quota left to start model-calling steps (5h above the stop limit, weekly not exhausted) */quotaSufficient?:boolean;
 /** model-calling update steps must wait */deferModelSteps?:boolean;
 groupMapping?:{groups:string[];verifiedModels:string[];unverifiedModels:string[]};reason?:string};
const win=(w:WindowVerdict):WindowHealth=>({state:w.state,remaining:w.remaining,ageMs:w.ageMs,resetsAt:w.resetsAt,reason:w.reason});
/** Pure gate over observations: both windows are judged separately; antigravity needs every quota group's windows (and reports the model->group mapping). */
export function assessQuota(provider:Provider,quota:Snapshot[],now=Date.now(),models:{id:string;label?:string}[]=[]){
 const v=evaluateQuota(provider,quota,UPDATE_QUOTA_POLICY,now);
 const dataCurrent=v.windows.five_hour.source==='observed'&&v.windows.seven_day.source==='observed'&&!['unknown','stale','error'].includes(v.windows.five_hour.state)&&!['unknown','stale','error'].includes(v.windows.seven_day.state);
 const mapping=provider==='antigravity'?(()=>{const groups=[...new Set(quota.filter(q=>/:(five_hour|seven_day)$/.test(q.window)).map(q=>q.window.split(':')[0]!))];const verified:string[]=[],unverified:string[]=[];for(const m of models){(resolveQuotaScope(provider,m.id,m.label,quota).verified?verified:unverified).push(m.id);}return {groups,verifiedModels:verified,unverifiedModels:unverified};})():undefined;
 const resets=[v.windows.five_hour,v.windows.seven_day].every(w=>w.resetsAt!==null);
 const current=dataCurrent&&resets;
 return {windows:{five_hour:win(v.windows.five_hour),seven_day:win(v.windows.seven_day)},quotaDataCurrent:current,quotaSufficient:current&&v.allowed,mapping,reason:v.reason};
}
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
  const a=assessQuota(provider,result.quota,Date.now(),cap.models.map(id=>({id,label:cap.metadata?.[id]?.description})));
  result.windows=a.windows;result.quotaDataCurrent=a.quotaDataCurrent;result.quotaSufficient=a.quotaSufficient;result.deferModelSteps=!a.quotaSufficient;result.groupMapping=a.mapping;
  // Healthy = authenticated + capable + BOTH quota windows known, current and with reset evidence. One fresh window is not enough.
  result.ok=a.quotaDataCurrent;
  if(!result.ok)result.reason=`Quota evidence incomplete: ${a.reason}; activation withheld`;
  else if(!a.quotaSufficient)result.reason=`Healthy, but quota is not sufficient for model-calling steps (${a.reason}); they are deferred`;
 }catch{result.reason='Candidate health check failed or timed out; no raw provider output retained';}
 return result;
}
