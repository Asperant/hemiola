import type {Capability} from './claw/capability-check.js';
import type {Snapshot,Provider} from './quota/cclimits-adapter.js';
export const DEFAULT_STOP_PERCENT=5;
export function chooseProvider(caps:Capability[],quota:Snapshot[],state:(p:Provider)=>any,options:{effort?:string;model?:string;exclude?:Provider[];now?:number;success?:(p:Provider)=>number;active?:(p:Provider)=>number;stopPercent?:number}={}){
 const now=options.now||Date.now();
 const ranked=caps.filter(c=>c.available&&c.fullAccess&&c.health!=='unavailable'&&!options.exclude?.includes(c.provider)&&state(c.provider).blockedUntil<=now).map(c=>{
  const windows=quota.filter(q=>q.provider===c.provider&&q.freshness==='fresh'&&now-q.fetchedAt<=60000&&q.remaining!==null);
  if(windows.some(q=>q.remaining!<=0||(q.window.endsWith('five_hour')&&q.remaining!<=(options.stopPercent??DEFAULT_STOP_PERCENT))))return null;
  const observed=windows.length?Math.min(...windows.map(q=>q.remaining!))/100:.25;
  const capability=options.model&&c.models.includes(options.model)?1:.8;
  const active=options.active?.(c.provider)||0;
  const history=state(c.provider);const efficiency=1/(1+(history.avgTokens||2000)/8000);const latency=.5/(1+active)+.5/(1+(history.avgLatencyMs||5000)/10000);
  const score=.35*capability+.25*observed+.20*(options.success?.(c.provider)??.5)+.1*efficiency+.1*latency;
  return {provider:c.provider,score,model:options.model&&c.models.includes(options.model)?options.model:(options.effort==='low'?c.models.find(m=>/luna|flash.*low|sonnet/.test(m))||c.models[0]:c.models[0]),effort:options.effort&&c.efforts.includes(options.effort)?options.effort:undefined,quotaKnown:windows.length>0};
 }).filter(x=>x!==null).sort((a,b)=>b.score-a.score);
 return ranked[0]||null;
}
export function classifyError(error:string):'quota'|'auth'|'transient'|'permanent'{
 if(/rate.?limit|quota.{0,40}(?:exceed|exhaust|limit)|usage limit|too many requests|\b429\b|hit your limit/i.test(error))return 'quota';
 if(/not logged|unauth|authenticat|expired.{0,10}token|\b401\b|\b403\b/i.test(error))return 'auth';
 if(/timeout|ECONN|network|\b50[0234]\b|temporar/i.test(error))return 'transient';return 'permanent';
}
export function nextQuotaCheck(quota:Snapshot[],attempt=0,now=Date.now(),stopPercent=DEFAULT_STOP_PERCENT){const resets=quota.filter(q=>q.remaining!==null&&(q.remaining<=0||(q.window.endsWith('five_hour')&&q.remaining<=stopPercent))&&q.resetsAt&&q.resetsAt>now).map(q=>q.resetsAt!);return resets.length?Math.min(...resets)+1000:now+Math.min(900000,15000*2**Math.min(attempt,6));}
