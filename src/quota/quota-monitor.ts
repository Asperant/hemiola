import {readQuota,type Snapshot} from './cclimits-adapter.js';
import {readAgyQuota} from './agy-quota-adapter.js';
/** Native agy is preferred when observed; failed legacy discovery never overwrites working quota. */
export function mergeQuotaObservations(primary:Snapshot[],native:Snapshot[]):Snapshot[]{
 const reliable=native.some(q=>q.provider==='antigravity'&&q.remaining!==null&&q.freshness==='fresh');
 if(reliable)return [...primary.filter(q=>q.provider!=='antigravity'),...native];
 const legacyReliable=primary.some(q=>q.provider==='antigravity'&&q.remaining!==null&&q.freshness==='fresh');
 return legacyReliable?primary:[...primary.filter(q=>q.provider!=='antigravity'),...native];
}
export async function readQuotas(cclimitsCommand:string,agyCommand='agy'){
 const [primary,native]=await Promise.all([readQuota(cclimitsCommand),readAgyQuota(agyCommand)]);
 return mergeQuotaObservations(primary,native);
}
