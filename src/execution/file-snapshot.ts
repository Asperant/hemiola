import {createHash,randomUUID} from 'node:crypto';
import {chmodSync,existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,readlinkSync,renameSync,rmSync,rmdirSync,symlinkSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';

/**
 * Task snapshot/rollback for projects outside Git and for files Git ignores. Complements GitManager (which is left untouched).
 * Principles: record path/kind/size/hash/mode and a content backup; refuse (never guess) when the backup is incomplete;
 * roll back only files the TASK changed, and only while their current hash still equals the task's own output;
 * any external change is a conflict that stops the whole rollback (two-phase: verify everything, then apply).
 */
export type FileEntry={kind:'file'|'symlink';hash:string;mode:number;size:number;backed:boolean;note?:string};
export type Manifest={version:1;id:string;root:string;takenAt:number;/** false whenever ANY scan/hash/listing step failed or a limit/policy left something out */complete:boolean;reason?:string;errors:string[];files:Record<string,FileEntry>;dirs:string[];skipped:string[];/** special files (FIFO, socket, device): neither snapshotted nor restorable, so they are explicitly out of scope */unsupported:{path:string;type:string}[]};
export type RollbackResult={status:'restored'|'nothing_to_do'|'refused'|'failed';restored:string[];deleted:string[];removedDirs:string[];conflicts:{path:string;reason:string}[];notes:string[];/** 'partial' whenever anything is out of scope: the files listed in outOfScope are NOT rolled back */guarantee:'full'|'partial';/** what a rollback can NOT cover (excluded directories, over-limit and credential-like files) */outOfScope:string[];/** after a failure: what was changed, what was reverted, what could not be reverted */failure?:{error:string;applied:string[];reverted:string[];notReverted:string[]}};
export type Logger=(type:string,payload:unknown)=>void;
const CREDENTIAL=/(^|\/)(\.env(?:\..*)?|credentials(?:\..*)?|auth\.json|id_(?:rsa|ed25519)[^/]*|[^/]+\.(?:pem|key|p12|pfx))$/i;
export const DEFAULT_SKIP=['.git','node_modules','.cache','.venv','venv','__pycache__','.mypy_cache','.pytest_cache','.gradle','target'];

const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export class FileSnapshotManager{
 readonly root:string;readonly backupDir:string;
 constructor(root:string,backupDir:string,private opts:{maxFileBytes?:number;maxTotalBytes?:number;skipDirs?:string[];/** restricts scans to these relative paths (e.g. Git-ignored files); default: whole tree */scope?:()=>string[]|undefined;/** fault-injection seam for tests only */hooks?:{beforeStage?:(path:string)=>void;beforeCommit?:(path:string,index:number)=>void;beforeRevert?:(path:string)=>void}}={}){
  this.root=resolve(root);this.backupDir=resolve(backupDir);
  const rel=relative(this.root,this.backupDir);if(!rel||(!rel.startsWith('..')&&!isAbsolute(rel)))throw new Error('Snapshot backups must be outside the project');
  mkdirSync(this.backupDir,{recursive:true,mode:0o700});chmodSync(this.backupDir,0o700);
 }
 private get maxFile(){return this.opts.maxFileBytes??10*1024*1024;}
 private get maxTotal(){return this.opts.maxTotalBytes??100*1024*1024;}
 private get skip(){return new Set(this.opts.skipDirs??DEFAULT_SKIP);}

 /** Walks the project (or only `only` relative paths). `save` stores content backups (baseline); without it only hashes are taken (observation). */
 scan(save:boolean,only?:string[]):Manifest{
  const m:Manifest={version:1,id:randomUUID(),root:this.root,takenAt:Date.now(),complete:true,errors:[],files:Object.create(null),dirs:[],skipped:[],unsupported:[]};
  let total=0;
  const incomplete=(why:string)=>{m.errors.push(why);if(m.complete){m.complete=false;m.reason=why;}};
  if(only===undefined&&this.opts.scope){try{only=this.opts.scope();}catch(e:any){incomplete(`listing the in-scope files failed: ${String(e?.message||e).slice(0,160)}`);return m;}}
  const take=(rel:string)=>{
   const full=join(this.root,rel);let st;try{st=lstatSync(full);}catch(e:any){incomplete(`cannot stat ${rel}: ${e?.code||'error'}${e?.code==='ENOENT'?' (file vanished during the scan)':''}`);return;}
   try{
   if(st.isSymbolicLink()){const target=Buffer.from(readlinkSync(full));m.files[rel]={kind:'symlink',hash:sha(target),mode:st.mode&0o7777,size:target.length,backed:save};if(save)this.store(target);return;}
   if(!st.isFile()){const type=st.isFIFO()?'fifo':st.isSocket()?'socket':st.isBlockDevice()?'block device':st.isCharacterDevice()?'character device':'special file';m.unsupported.push({path:rel,type});m.skipped.push(`${rel} (unsupported ${type}: not snapshotted, not restorable)`);return;}
   if(CREDENTIAL.test(rel)){m.skipped.push(rel+' (credential-like: hash only, not restorable)');const buf=readFileSync(full);m.files[rel]={kind:'file',hash:sha(buf),mode:st.mode&0o7777,size:st.size,backed:false,note:'credential-like file: hash only, content never copied; cannot be restored'};return;}
   if(st.size>this.maxFile){m.skipped.push(rel+' (over the per-file limit: not backed up)');m.files[rel]={kind:'file',hash:'oversize:'+st.size,mode:st.mode&0o7777,size:st.size,backed:false,note:'larger than the per-file limit; not backed up'};incomplete(`file ${rel} exceeds ${this.maxFile} bytes`);return;}
   total+=st.size;if(total>this.maxTotal){incomplete(`project exceeds ${this.maxTotal} bytes`);return;}
   const buf=readFileSync(full);m.files[rel]={kind:'file',hash:sha(buf),mode:st.mode&0o7777,size:st.size,backed:save};if(save)this.store(buf);
   }catch(e:any){incomplete(`cannot read/hash ${rel}: ${e?.code||String(e?.message||e).slice(0,80)}`);}
  };
  let entries=0;const MAX_ENTRIES=200_000;
  const walk=(rel:string)=>{
   if(!m.complete&&entries>MAX_ENTRIES)return;
   const full=rel?join(this.root,rel):this.root;let list;try{list=readdirSync(full,{withFileTypes:true});}catch(e:any){incomplete(`cannot list directory ${rel||'.'}: ${e?.code||'error'}`);return;}
   if(rel)m.dirs.push(rel);
   for(const d of list){if(++entries>MAX_ENTRIES){incomplete(`more than ${MAX_ENTRIES} entries`);return;}const r=rel?`${rel}/${d.name}`:d.name;
    if(d.isDirectory()){if(this.skip.has(d.name)){m.skipped.push(r+'/ (excluded directory)');continue;}walk(r);}
    else take(r);}
  };
  if(only){for(const rel of only){if(rel.split('/').some(p=>this.skip.has(p))){m.skipped.push(rel+' (in excluded directory)');continue;}take(rel);}}
  else walk('');
  return m;
 }
 private store(buf:Buffer){const p=join(this.backupDir,sha(buf));if(!existsSync(p)){writeFileSync(p,buf,{mode:0o600,flag:'wx'});}chmodSync(p,0o600);}
 baselineBytes(entry:FileEntry){const p=join(this.backupDir,entry.hash);return existsSync(p)?readFileSync(p):null;}

 private safe(rel:string):string{
  const full=resolve(this.root,rel);const r=relative(this.root,full);
  if(!r||r.startsWith('..')||isAbsolute(r))throw new Error('path escapes the project');
  // No symlink may sit in the parent chain: writes could be redirected outside the project.
  let parent=dirname(full);while(parent!==this.root&&parent.length>this.root.length){if(existsSync(parent)&&lstatSync(parent).isSymbolicLink())throw new Error('a parent directory is a symlink');parent=dirname(parent);}
  return full;
 }
 private same(a?:FileEntry,b?:FileEntry){return !!a&&!!b?a.hash===b.hash&&a.kind===b.kind&&(a.mode&0o777)===(b.mode&0o777):a===b;}

 /** Pure planning/preflight step: nothing is modified. Any incompleteness or doubt makes the plan a refusal. */
 plan(baseline:Manifest,expected:Manifest,current:Manifest){
  const conflicts:{path:string;reason:string}[]=[];const toRestore:string[]=[];const toDelete:string[]=[];const notes:string[]=[];
  // A rollback is only as good as its three views of the project: before the task, after the task, and right now.
  for(const [name,m] of [['baseline (before the task)',baseline],['task-output (after the task)',expected],['pre-rollback (current)',current]] as const)
   if(!m.complete)conflicts.push({path:'*',reason:`${name} snapshot is incomplete (${m.reason??'unknown reason'}); a rollback guarantee cannot be given and nothing is restored`});
  if(conflicts.length)return {conflicts,toRestore,toDelete,newDirs:[] as string[],notes};
  const paths=[...new Set([...Object.keys(baseline.files),...Object.keys(expected.files)])];
  for(const p of paths){
   const b=baseline.files[p],e=expected.files[p],c=current.files[p];
   if(this.same(b,e))continue;// the task did not change this file
   if(!this.same(c,e)){conflicts.push({path:p,reason:'changed outside the task after the task finished (current content differs from the task output); not overwritten'});continue;}
   try{this.safe(p);}catch(err:any){conflicts.push({path:p,reason:`unsafe path: ${err.message}`});continue;}
   let full:string;try{full=this.safe(p);}catch{continue;}
   if(!b){toDelete.push(p);continue;}
   if(!b.backed||b.hash.startsWith('oversize:')){conflicts.push({path:p,reason:b.note||'no content backup exists, so the original cannot be restored'});continue;}
   const bytes=this.baselineBytes(b);
   if(!bytes||(b.kind==='file'&&sha(bytes)!==b.hash)||(b.kind==='symlink'&&sha(bytes)!==b.hash)){conflicts.push({path:p,reason:'baseline backup is missing or corrupt'});continue;}
   try{const st=lstatSync(full);if(st.isDirectory()&&!st.isSymbolicLink()){conflicts.push({path:p,reason:'a directory now occupies the restore target'});continue;}}catch{/* target absent: fine */}
   toRestore.push(p);
  }
  const newDirs=expected.dirs.filter(d=>!baseline.dirs.includes(d));
  if(newDirs.length)notes.push(`${newDirs.length} task-created director${newDirs.length===1?'y':'ies'} will be removed if empty`);
  return {conflicts,toRestore,toDelete,newDirs,notes};
 }
 private outOfScope(...ms:Manifest[]){return [...new Set(ms.flatMap(m=>m.skipped))].sort();}

 /**
  * Preflight everything first (completeness of all three views, paths, hashes, targets); then STAGE every replacement beside its target;
  * then commit with an undo journal. A failure at any point reverts what was already applied; a rollback that cannot be fully reverted is
  * reported as 'failed' with the exact list of touched files — never as success.
  */
 rollback(baseline:Manifest,expected:Manifest,log:Logger=()=>undefined):RollbackResult{
  const current=this.scan(false);const {conflicts,toRestore,toDelete,newDirs,notes}=this.plan(baseline,expected,current);
  const oos=this.outOfScope(baseline,expected,current);
  const result:RollbackResult={status:'nothing_to_do',restored:[],deleted:[],removedDirs:[],conflicts,notes:oos.length?[...notes,`rollback coverage is PARTIAL: ${oos.length} path(s) are out of scope and were NOT rolled back (see outOfScope)`]:notes,guarantee:oos.length?'partial':'full',outOfScope:oos};
  if(conflicts.length){result.status='refused';log('rollback_conflict',{conflicts,outOfScope:result.outOfScope.slice(0,50)});return result;}
  if(!toRestore.length&&!toDelete.length){log('rollback_nothing_to_do',{outOfScope:result.outOfScope.length});return result;}
  log('rollback_planned',{restore:toRestore,delete:toDelete,outOfScope:result.outOfScope.length});
  const journalDir=join(this.backupDir,'rollback-journal-'+randomUUID());mkdirSync(journalDir,{mode:0o700});
  const staged=new Map<string,string>();const applied:{path:string;kind:'restore'|'delete';undo:string|null;undoMode:number;undoKind:'file'|'symlink'|null}[]=[];
  const journal=(p:string,n:number)=>{const full=this.safe(p);try{const st=lstatSync(full);const f=join(journalDir,String(n));if(st.isSymbolicLink()){writeFileSync(f,readlinkSync(full),{mode:0o600});return {undo:f,mode:st.mode&0o7777,kind:'symlink' as const};}writeFileSync(f,readFileSync(full),{mode:0o600});return {undo:f,mode:st.mode&0o777,kind:'file' as const};}catch(e:any){if(e?.code==='ENOENT')return {undo:null,mode:0o644,kind:null};throw e;}};
  const cleanupStaged=()=>{for(const t of staged.values())try{rmSync(t,{force:true});}catch{/* best effort */}};
  try{
   // Stage 1: write every replacement next to its target (nothing visible changes yet).
   for(const p of toRestore){this.opts.hooks?.beforeStage?.(p);const entry=baseline.files[p]!;const full=this.safe(p);mkdirSync(dirname(full),{recursive:true});const tmp=`${full}.restore-${process.pid}-${staged.size}`;
    if(entry.kind==='symlink'){rmSync(tmp,{force:true});symlinkSync(this.baselineBytes(entry)!.toString(),tmp);}else{writeFileSync(tmp,this.baselineBytes(entry)!,{mode:entry.mode&0o777,flag:'w'});chmodSync(tmp,entry.mode&0o777);}
    staged.set(p,tmp);}
   // Stage 2: commit with an undo journal.
   let n=0;
   for(const p of toDelete){this.opts.hooks?.beforeCommit?.(p,n);const j=journal(p,n++);rmSync(this.safe(p),{force:true});applied.push({path:p,kind:'delete',undo:j.undo,undoMode:j.mode,undoKind:j.kind});result.deleted.push(p);log('rollback_deleted',{path:p});}
   for(const p of toRestore){this.opts.hooks?.beforeCommit?.(p,n);const j=journal(p,n++);renameSync(staged.get(p)!,this.safe(p));staged.delete(p);applied.push({path:p,kind:'restore',undo:j.undo,undoMode:j.mode,undoKind:j.kind});result.restored.push(p);log('rollback_restored',{path:p,kind:baseline.files[p]!.kind,mode:baseline.files[p]!.mode&0o777});}
  }catch(err:any){
   cleanupStaged();const reverted:string[]=[],notReverted:string[]=[];
   for(const a of applied.reverse()){try{this.opts.hooks?.beforeRevert?.(a.path);const full=this.safe(a.path);
    if(a.undo===null)rmSync(full,{force:true});
    else if(a.undoKind==='symlink'){rmSync(full,{force:true});symlinkSync(readFileSync(a.undo).toString(),full);}
    else{const t=`${full}.undo-${process.pid}`;writeFileSync(t,readFileSync(a.undo),{mode:a.undoMode});chmodSync(t,a.undoMode);renameSync(t,full);}
    reverted.push(a.path);}catch{notReverted.push(a.path);}}
   result.status='failed';result.failure={error:String(err?.message||err).slice(0,200),applied:[...result.restored,...result.deleted],reverted,notReverted};
   log('rollback_failed',{...result.failure,journal:notReverted.length?journalDir:undefined});
   if(!notReverted.length)rmSync(journalDir,{recursive:true,force:true});
   result.restored=[];result.deleted=[];return result;
  }
  for(const d of newDirs.sort((a,b)=>b.length-a.length)){const full=join(this.root,d);try{if(!lstatSync(full).isSymbolicLink()&&readdirSync(full).length===0){rmdirSync(full);result.removedDirs.push(d);log('rollback_removed_dir',{path:d});}}catch{/* already gone */}}
  rmSync(journalDir,{recursive:true,force:true});
  result.status='restored';return result;
 }
}
export const saveManifest=(file:string,m:Manifest)=>writeFileSync(file,JSON.stringify(m),{mode:0o600});
export const loadManifest=(file:string):Manifest=>JSON.parse(readFileSync(file,'utf8'));
