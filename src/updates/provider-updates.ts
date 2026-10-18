import {withMaintenance} from './maintenance.js';
import {join} from 'node:path';
import {mkdir,writeFile} from 'node:fs/promises';
import {updateProviderCli,type NativeProvider} from './provider-cli-updater.js';
import {providerHealth,type ProviderHealth} from './provider-health.js';
import type {Store} from '../queue/task-store.js';
export async function updateProviderClis(stateDir:string,store?:{receipt:(table:'updates',payload:any)=>void;tasks?:()=>{status:string}[]},validateSuite?:()=>Promise<boolean>){
 return withMaintenance(stateDir,async()=>{
 if(store?.tasks?.().some(t=>['RUNNING','RECOVERING'].includes(t.status)))return {status:'blocked',reason:'Existing tasks must finish before activation',providers:[],health:[]};
 // One suite gate before any pointer switch; each release also validates auth/capabilities/quota.
 if(validateSuite&&!await validateSuite())return {status:'blocked',reason:'Orchestrator regression suite failed before provider activation',providers:[],health:[]};
 const results=[];const health:ProviderHealth[]=[];
 for(const provider of ['claude','codex','antigravity'] as NativeProvider[]){
  results.push(await updateProviderCli({provider,stateDir,health:async bin=>{const check=await providerHealth(provider,bin);health.push(check);return check.ok;}}));
 }
 const report={checkedAt:new Date().toISOString(),inferenceRequests:0,providers:results,health,modelStepsDeferred:health.some(h=>h.deferModelSteps),deferredReason:health.filter(h=>h.deferModelSteps).map(h=>`${h.provider}: ${h.reason??'quota insufficient'}`),status:results.every(r=>r.status==='activated'||r.status==='up_to_date')?'verified':'partial'};
 await mkdir(join(stateDir,'reports'),{recursive:true,mode:0o700});await writeFile(join(stateDir,'reports/provider-updates.json'),JSON.stringify(report,null,2),{mode:0o600});store?.receipt('updates',report);return report;
 });
}
