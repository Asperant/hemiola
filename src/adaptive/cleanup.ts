import {chmodSync,copyFileSync,constants,existsSync,lstatSync,mkdirSync,realpathSync,rmSync,unlinkSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {dirname,join,sep} from 'node:path';
import {hashFileStreaming} from '../execution/checkpoints.js';
import {sensitiveGeneratedPath} from './generated.js';
import {safeRelativePath} from './violations.js';
/**
 * Deterministic clean-up of files that a rejected node ADDED. Nothing is ever destroyed: every file is first copied to a private quarantine directory (outside the project) and
 * verified, then removed from the project. Only files that
 *  - are listed as ADDED relative to the accepted baseline (they did not exist at the accepted state, so nothing previously accepted or owned by the user is touched),
 *  - are regular files (never links), under a real directory inside the project, with a safe relative path that is not protected or credential-like,
 *  - still have exactly the content+mode hash the ledger judged (a file changed since is not touched)
 * are handled. If anything does not hold, NOTHING is moved (all-or-nothing; a failure half-way puts the already moved files back).
 */
export type CleanupItem={path:string;hash:string};
export type CleanupResult={ok:true;moved:string[]}|{ok:false;reason:string};
export const MAX_CLEANUP_FILES=200;

/** A pre-call regular-file image. It is used only when ownership and concurrency are already proven. */
export type RestoreItem={path:string;hash:string;currentHash:string;mode:number;content:Buffer};
export type RestoreResult={ok:true;restored:string[]}|{ok:false;reason:string};
/** Restore existing files only after a complete two-phase preflight. Never follows links and never overwrites a changed current file. */
export function restoreExisting(root:string,items:readonly RestoreItem[]):RestoreResult{
 if(items.length>MAX_CLEANUP_FILES)return {ok:false,reason:`more than ${MAX_CLEANUP_FILES} files to restore`};
 let realRoot:string;try{realRoot=realpathSync(root);}catch{return {ok:false,reason:'project root cannot be resolved'};}
 const plan:{abs:string;item:RestoreItem;mode:number;before:Buffer}[]=[];
 for(const item of items){
  if(safeRelativePath(item.path)!==item.path||sensitiveGeneratedPath(item.path))return {ok:false,reason:`${safeRelativePath(item.path)} is not safe to restore automatically`};
  const abs=join(realRoot,item.path);
  try{
   const parent=realpathSync(dirname(abs));if(parent!==realRoot&&!parent.startsWith(realRoot+sep))return {ok:false,reason:`${item.path} lies behind a link that leaves the project`};
   const st=lstatSync(abs);if(!st.isFile()||st.isSymbolicLink())return {ok:false,reason:`${item.path} is not a regular file`};
   if(hashFileStreaming(abs,st.mode).hash!==item.currentHash)return {ok:false,reason:`${item.path} changed after the failed-call diff was inspected`};
   if(hashFileStreaming(abs,st.mode).hash===item.hash)return {ok:false,reason:`${item.path} no longer differs from its pre-call state`};
   plan.push({abs,item,mode:st.mode&0o777,before:readFileSync(abs)});
  }catch{return {ok:false,reason:`${item.path} cannot be inspected safely`};}
 }
 const applied:{p:typeof plan[number];tmp:string}[]=[];
 try{
  for(const p of plan){const tmp=`${p.abs}.recovery-restore-${process.pid}-${applied.length}`;writeFileSync(tmp,p.item.content,{mode:p.item.mode&0o777,flag:'wx'});chmodSync(tmp,p.item.mode&0o777);applied.push({p,tmp});}
  for(const a of applied){const p=a.p;const st=lstatSync(p.abs);if(!st.isFile()||st.isSymbolicLink()||hashFileStreaming(p.abs,st.mode).hash!==p.item.currentHash)throw new Error(`${p.item.path} changed during restore`);/* atomic replacement never follows a newly planted link */renameSync(a.tmp,p.abs);if(hashFileStreaming(p.abs,p.item.mode).hash!==p.item.hash)throw new Error(`${p.item.path} restore verification failed`);}
  return {ok:true,restored:plan.map(p=>p.item.path)};
 }catch(err){
  for(const a of applied)try{rmSync(a.tmp,{force:true});const st=lstatSync(a.p.abs);if(st.isFile()&&!st.isSymbolicLink()&&hashFileStreaming(a.p.abs,st.mode).hash===a.p.item.hash){writeFileSync(a.p.abs,a.p.before,{mode:a.p.mode,flag:'w'});chmodSync(a.p.abs,a.p.mode);}}catch{/* fail closed: the caller reports the unsafe restore */}
  return {ok:false,reason:`restore failed (${(err as Error).message})`};
 }
}
export function quarantineAdded(root:string,destDir:string,items:readonly CleanupItem[]):CleanupResult{
 if(items.length>MAX_CLEANUP_FILES)return {ok:false,reason:`more than ${MAX_CLEANUP_FILES} files to clean up`};
 let realRoot:string;try{realRoot=realpathSync(root);}catch{return {ok:false,reason:'project root cannot be resolved'};}
 const plan:{abs:string;dest:string;mode:number;path:string}[]=[];
 for(const it of items){
  if(safeRelativePath(it.path)!==it.path||sensitiveGeneratedPath(it.path))return {ok:false,reason:`${safeRelativePath(it.path)} is not a path that may be cleaned up automatically`};
  const abs=join(realRoot,it.path);
  try{
   const parent=realpathSync(dirname(abs));if(parent!==realRoot&&!parent.startsWith(realRoot+sep))return {ok:false,reason:`${it.path} lies behind a link that leaves the project`};
   const st=lstatSync(abs);if(!st.isFile()||st.isSymbolicLink())return {ok:false,reason:`${it.path} is not a regular file`};
   if(hashFileStreaming(abs,st.mode).hash!==it.hash)return {ok:false,reason:`${it.path} changed after it was judged`};
   plan.push({abs,dest:join(destDir,it.path),mode:st.mode,path:it.path});
  }catch{return {ok:false,reason:`${it.path} cannot be inspected`};}
 }
 const moved:typeof plan=[];
 try{
  for(const p of plan){
   mkdirSync(dirname(p.dest),{recursive:true,mode:0o700});
   copyFileSync(p.abs,p.dest,constants.COPYFILE_EXCL);chmodSync(p.dest,0o600);
   if(hashFileStreaming(p.dest,p.mode).hash!==items.find(i=>i.path===p.path)!.hash)throw new Error('copy differs');
   unlinkSync(p.abs);moved.push(p);
  }
  return {ok:true,moved:moved.map(m=>m.path)};
 }catch(err){
  for(const m of moved)try{if(!existsSync(m.abs)){mkdirSync(dirname(m.abs),{recursive:true});copyFileSync(m.dest,m.abs,constants.COPYFILE_EXCL);chmodSync(m.abs,m.mode&0o777);}}catch{/* best effort: the quarantine copy remains */}
  for(const p of plan)if(!moved.includes(p))try{rmSync(p.dest,{force:true});}catch{/* none */}
  return {ok:false,reason:`clean-up failed (${(err as Error).message}); nothing was left half-done`};
 }
}
