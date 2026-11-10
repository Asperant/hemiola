import {mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync,lstatSync,chmodSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

function processStart(pid){
 try{const stat=readFileSync(`/proc/${pid}/stat`,'utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];}catch{return null;}
}
function bootId(){try{return readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();}catch{return 'unknown';}}
function ownerAlive(owner){return owner.boot===bootId()&&processStart(owner.pid)===owner.start;}
function lockDirectory(){
 const uid=process.getuid?.();
 if(uid===undefined)throw new Error('Workspace test locks require a Linux user id.');
 const path=join(tmpdir(),`ai-orchestrator-test-locks-${uid}`);
 try{mkdirSync(path,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
 const info=lstatSync(path);
 if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==uid)throw new Error('Workspace test lock directory is not a private directory owned by this user.');
 if((info.mode&0o077)!==0)chmodSync(path,0o700);
 return path;
}
export function workspaceTestLockPath(root=process.cwd()){
 const key=createHash('sha256').update(resolve(root)).digest('hex').slice(0,24);
 return join(lockDirectory(),`ai-orchestrator-test-${key}.lock`);
}
function writeOwner(path,owner){
 mkdirSync(path,{mode:0o700});
 writeFileSync(join(path,'owner.json'),JSON.stringify(owner),{mode:0o600,flag:'wx'});
}
function releaseLock(path,owner){
 let released=false;
 return ()=>{if(released)return;released=true;try{const current=JSON.parse(readFileSync(join(path,'owner.json'),'utf8'));if(current.pid===owner.pid&&current.start===owner.start&&current.boot===owner.boot)rmSync(path,{recursive:true,force:true});}catch{/* lock was already removed */}};
}
function validScopeUnit(owner,scopeUnit){
 return Number.isSafeInteger(owner.pid)&&typeof scopeUnit==='string'&&new RegExp(`^orchestrator-browser-${owner.pid}-[0-9a-f]{8}\\.scope$`).test(scopeUnit);
}
function scopePathIsOwned(scopeUnit,controlGroup,uid=process.getuid?.()){
 const prefix=`/user.slice/user-${uid}.slice/user@${uid}.service/`,segments=typeof controlGroup==='string'?controlGroup.split('/'):[];
 return Number.isSafeInteger(uid)&&typeof controlGroup==='string'&&controlGroup.startsWith(prefix)&&controlGroup.endsWith(`/${scopeUnit}`)&&segments[0]===''&&!segments.slice(1).some(segment=>!segment||segment==='.'||segment==='..');
}
export function browserScopeRecoveryDecision({ownerPid,uid=process.getuid?.(),scopeUnit,loadState,activeState,subState,controlGroup,populated,scopeClientRunning=false}={}){
 if(!Number.isSafeInteger(ownerPid)||typeof scopeUnit!=='string'||!new RegExp(`^orchestrator-browser-${ownerPid}-[0-9a-f]{8}\\.scope$`).test(scopeUnit))return {safe:false,reason:'browser scope identity is missing or invalid'};
 if(scopeClientRunning)return {safe:false,reason:'systemd-run client for the browser scope is still running'};
 if(loadState==='not-found')return {safe:true,reason:null};
 if(loadState!=='loaded')return {safe:false,reason:'browser scope state is unknown'};
 if(!scopePathIsOwned(scopeUnit,controlGroup,uid))return {safe:false,reason:'browser scope cgroup identity is not verified'};
 if(activeState!=='inactive'||subState!=='dead'||populated!==0)return {safe:false,reason:'browser scope is active or not confirmed empty'};
 return {safe:true,reason:null};
}
function scopeClientRunning(scopeUnit){
 for(const entry of readdirSync('/proc',{withFileTypes:true})){
  if(!entry.isDirectory()||!/^\d+$/.test(entry.name))continue;
  try{
   const argv=readFileSync(`/proc/${entry.name}/cmdline`,'utf8').split('\0');
   if(argv[0]?.split('/').at(-1)==='systemd-run'&&argv.includes(`--unit=${scopeUnit}`))return true;
  }catch(error){if(error.code!=='ENOENT'&&error.code!=='ESRCH')continue;}
 }
 return false;
}
function systemctl(args){
 const result=spawnSync('systemctl',['--user',...args],{encoding:'utf8',timeout:2000,maxBuffer:4096});
 if(result.error||result.status!==0)return null;
 return result.stdout||'';
}
function scopeSnapshot(owner,scopeUnit){
 if(!validScopeUnit(owner,scopeUnit))return null;
 const output=systemctl(['show',scopeUnit,'--property=LoadState','--property=ControlGroup','--property=ActiveState','--property=SubState']);
 if(output===null)return null;
 const value=name=>output.match(new RegExp(`^${name}=(.*)$`,'m'))?.[1]??'';
 const loadState=value('LoadState'),controlGroup=value('ControlGroup');
 if(loadState==='not-found')return {loadState,scopeClientRunning:scopeClientRunning(scopeUnit)};
 if(loadState!=='loaded'||!scopePathIsOwned(scopeUnit,controlGroup))return null;
 let events;
 try{events=readFileSync(`/sys/fs/cgroup${controlGroup}/cgroup.events`,'utf8');}catch{return null;}
 const populated=Number(events.match(/^populated (\d+)$/m)?.[1]);
 if(!Number.isInteger(populated))return null;
 return {loadState,controlGroup,activeState:value('ActiveState'),subState:value('SubState'),populated,scopeClientRunning:scopeClientRunning(scopeUnit)};
}
function waitBriefly(ms){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);}
function staleScopeIsEmpty(owner,scopeUnit){
 if(!validScopeUnit(owner,scopeUnit))return false;
 const deadline=Date.now()+4000;
 let stopRequested=false;
 while(Date.now()<deadline){
  const snapshot=scopeSnapshot(owner,scopeUnit);
  if(!snapshot)return false;
  const decision=browserScopeRecoveryDecision({ownerPid:owner.pid,scopeUnit,scopeClientRunning:snapshot.scopeClientRunning,...snapshot});
  if(decision.safe)return true;
  if(snapshot.loadState==='loaded'&&!stopRequested){
   const killed=systemctl(['kill','--kill-who=all','--signal=SIGKILL',scopeUnit])!==null;
   if(!killed&&snapshot.controlGroup){
    try{writeFileSync(`/sys/fs/cgroup${snapshot.controlGroup}/cgroup.kill`,'1');}catch{/* keep the stale lock when exact-scope termination is unavailable */}
   }
   systemctl(['stop','--no-block',scopeUnit]);
   stopRequested=true;
  }
  waitBriefly(100);
 }
 return false;
}
function staleScopesAreEmpty(owner){
 if(!Array.isArray(owner.scopeUnits)||new Set(owner.scopeUnits).size!==owner.scopeUnits.length)return false;
 return owner.scopeUnits.every(scopeUnit=>staleScopeIsEmpty(owner,scopeUnit));
}
export function acquireWorkspaceTestLock(root=process.cwd(),{scopeUnits=[]}={}){
 if(!Array.isArray(scopeUnits)||scopeUnits.some(unit=>typeof unit!=='string'))throw new Error('Workspace test lock browser scope metadata is invalid.');
 const path=workspaceTestLockPath(root),owner={pid:process.pid,start:processStart(process.pid),boot:bootId(),scopeUnits};
 if(!owner.start)throw new Error('Could not identify this process for the workspace test lock.');
 try{writeOwner(path,owner);return releaseLock(path,owner);}catch(error){if(error.code!=='EEXIST')throw error;}

 // Serialize stale-owner recovery with a kernel lock. Without this second lock,
 // two callers could both remove one stale directory and then delete each
 // other's newly created live lock.
 const recoveryPath=`${path}.recovery`;
 const recovery=spawnSync('flock',['--nonblock',recoveryPath,process.execPath,fileURLToPath(import.meta.url),'--recover',path,JSON.stringify(owner)],{encoding:'utf8',timeout:15000,maxBuffer:4096});
 if(recovery.error)throw new Error(`Could not run atomic workspace lock recovery: ${recovery.error.message}`);
 const outcome=(recovery.stdout||'').trim();
 if(recovery.status===0&&outcome==='RECOVERED')return releaseLock(path,owner);
 if(recovery.status===0&&outcome.startsWith('ACTIVE '))throw new Error(`Another test suite is already using this workspace (pid ${outcome.slice(7)}).`);
 if(recovery.status===0&&outcome.startsWith('SCOPE_ACTIVE '))throw new Error(`A previous browser scope could not be confirmed empty; refusing to overlap tests (owner pid ${outcome.slice(13)}).`);
 if(recovery.status===0&&outcome==='RACED')throw new Error('Another test suite acquired this workspace while stale lock recovery was running; refusing to overlap.');
 if(recovery.status===1&&!outcome)throw new Error('Workspace test lock recovery is already in progress; refusing to overlap.');
 throw new Error('Test lock exists but its owner or browser scopes could not be safely checked; refusing to run tests.');
}
export async function withWorkspaceTestLock(fn,root=process.cwd(),options={}){
 const release=acquireWorkspaceTestLock(root,options);
 try{return await fn();}finally{release();}
}
function recoverWorkspaceLock(path,ownerText){
 let owner;
 try{owner=JSON.parse(ownerText);}catch{console.log('INVALID');return;}
 try{
  const current=JSON.parse(readFileSync(join(path,'owner.json'),'utf8'));
  if(ownerAlive(current)){console.log(`ACTIVE ${current.pid}`);return;}
  if(!staleScopesAreEmpty(current)){console.log(`SCOPE_ACTIVE ${current.pid}`);return;}
 }catch{console.log('INVALID');return;}
 try{rmSync(path,{recursive:true,force:true});writeOwner(path,owner);console.log('RECOVERED');}
 catch(error){if(error.code==='EEXIST')console.log('RACED');else console.log('INVALID');}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--recover')recoverWorkspaceLock(process.argv[3],process.argv[4]);
