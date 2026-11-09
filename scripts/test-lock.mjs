import {mkdirSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';

function processStart(pid){
 try{const stat=readFileSync(`/proc/${pid}/stat`,'utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];}catch{return null;}
}
function bootId(){try{return readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();}catch{return 'unknown';}}
function ownerAlive(owner){return owner.boot===bootId()&&processStart(owner.pid)===owner.start;}
export function workspaceTestLockPath(root=process.cwd()){
 const key=createHash('sha256').update(resolve(root)).digest('hex').slice(0,24);
 return `${tmpdir()}/ai-orchestrator-test-${key}.lock`;
}
export function acquireWorkspaceTestLock(root=process.cwd()){
 const path=workspaceTestLockPath(root), owner={pid:process.pid,start:processStart(process.pid),boot:bootId()};
 try{mkdirSync(path,{mode:0o700});writeFileSync(`${path}/owner.json`,JSON.stringify(owner),{mode:0o600,flag:'wx'});}
 catch(error){
  if(error.code!=='EEXIST')throw error;
  try{
   const current=JSON.parse(readFileSync(`${path}/owner.json`,'utf8'));
   if(ownerAlive(current))throw new Error(`Another test suite is already using this workspace (pid ${current.pid}).`);
   rmSync(path,{recursive:true,force:true});mkdirSync(path,{mode:0o700});writeFileSync(`${path}/owner.json`,JSON.stringify(owner),{mode:0o600,flag:'wx'});
  }catch(inner){if(inner.message?.startsWith('Another test suite'))throw inner;throw new Error('Test lock exists but its owner could not be safely checked; refusing to run tests.',{cause:inner});}
 }
 let released=false;
 return ()=>{if(released)return;released=true;try{const current=JSON.parse(readFileSync(`${path}/owner.json`,'utf8'));if(current.pid===owner.pid&&current.start===owner.start&&current.boot===owner.boot)rmSync(path,{recursive:true,force:true});}catch{/* lock was already removed */}};
}
export async function withWorkspaceTestLock(fn,root=process.cwd()){
 const release=acquireWorkspaceTestLock(root);
 const cleanup=()=>release();
 process.once('SIGINT',cleanup);process.once('SIGTERM',cleanup);
 try{return await fn();}finally{process.removeListener('SIGINT',cleanup);process.removeListener('SIGTERM',cleanup);release();}
}
export function testLockExists(root=process.cwd()){return existsSync(workspaceTestLockPath(root));}
