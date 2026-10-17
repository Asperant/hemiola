import type {Provider} from './cclimits-adapter.js';
/** Claw can estimate missing token counts. Such values must never be reported as provider observations. */
export function usageRecords(provider:Provider,promptLength:number,resultLength:number,usage?:any){
 const records:any[]=[{provider,source:'estimated',method:'characters-divided-by-four',input:Math.ceil(promptLength/4),output:Math.ceil(resultLength/4),requests:1}];
 if(usage?.source==='reported')records.push({...usage,provider,source:'reported'});
 else {records.push({provider,source:'reported',input:null,output:null,requests:1});if(usage?.source==='estimated')records.push({...usage,provider,source:'estimated',method:'claw-fallback'});}
 return records;
}
