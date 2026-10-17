import {command} from '../security.js';
export const adminHelper='/usr/local/libexec/orchestrator-admin';
export async function adminOperation(operation:'doctor'|'install-build-deps'){
 if(!['doctor','install-build-deps'].includes(operation))throw new Error('Unsupported fixed admin operation');
 const result=await command('sudo',['-n',adminHelper,operation],undefined,operation==='doctor'?5000:940000);
 if(!result.ok)return {status:'BLOCKED',operation,reason:'Fixed admin authorization or operation failed; no password prompt attempted'};
 try{const value=JSON.parse(result.stdout);if(value.apiVersion!==1||value.operation!==operation||value.status!=='VERIFIED')throw new Error();return {status:'VERIFIED',operation,root:operation==='doctor'?value.root===true:undefined,packages:operation==='install-build-deps'?value.packages:undefined};}
 catch{return {status:'BLOCKED',operation,reason:'Admin helper returned an incompatible response'};}
}
