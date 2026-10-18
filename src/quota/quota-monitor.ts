import {readQuota,type Snapshot,type Provider} from './cclimits-adapter.js';
import {readAgyQuota} from './agy-quota-adapter.js';
/** Native agy is preferred when observed; failed legacy discovery never overwrites working quota. */
export function mergeQuotaObservations(primary:Snapshot[],native:Snapshot[]):Snapshot[]{
 const reliable=native.some(q=>q.provider==='antigravity'&&q.remaining!==null&&q.freshness==='fresh');
 if(reliable)return [...primary.filter(q=>q.provider!=='antigravity'),...native];
 const legacyReliable=primary.some(q=>q.provider==='antigravity'&&q.remaining!==null&&q.freshness==='fresh');
 return legacyReliable?primary:[...primary.filter(q=>q.provider!=='antigravity'),...native];
}
export async function readQuotas(cclimitsCommand:string,agyCommand='agy',wanted:Provider[]=['claude','codex','antigravity']){
 // Only the requested providers are queried: one provider's rate limit never forces re-reads of the others.
 const [primary,native]=await Promise.all([readQuota(cclimitsCommand,Date.now(),wanted),wanted.includes('antigravity')?readAgyQuota(agyCommand):Promise.resolve([] as Snapshot[])]);
 return wanted.includes('antigravity')?mergeQuotaObservations(primary,native):primary;
}
