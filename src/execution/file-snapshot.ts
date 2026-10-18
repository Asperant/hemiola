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
export type Manifest={version:1;id:string;root:string;takenAt:number;complete:boolean;reason?:string;files:Record<string,FileEntry>;dirs:string[];skipped:string[]};
export type RollbackResult={status:'restored'|'nothing_to_do'|'refused';restored:string[];deleted:string[];removedDirs:string[];conflicts:{path:string;reason:string}[];notes:string[]};
export type Logger=(type:string,payload:unknown)=>void;
const CREDENTIAL=/(^|\/)(\.env(?:\..*)?|credentials(?:\..*)?|auth\.json|id_(?:rsa|ed25519)[^/]*|[^/]+\.(?:pem|key|p12|pfx))$/i;
export const DEFAULT_SKIP=['.git','node_modules','.cache','.venv','venv','__pycache__','.mypy_cache','.pytest_cache','.gradle','target'];

const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export class FileSnapshotManager{
 readonly root:string;readonly backupDir:string;
 constructor(root:string,backupDir:string,private opts:{maxFileBytes?:number;maxTotalBytes?:number;skipDirs?:string[];/** restricts scans to these relative paths (e.g. Git-ignored files); default: whole tree */scope?:()=>string[]|undefined}={}){
  this.root=resolve(root);this.backupDir=resolve(backupDir);
  const rel=relative(this.root,this.backupDir);if(!rel||(!rel.startsWith('..')&&!isAbsolute(rel)))throw new Error('Snapshot backups must be outside the project');
  mkdirSync(this.backupDir,{recursive:true,mode:0o700});chmodSync(this.backupDir,0o700);
 }
 private get maxFile(){return this.opts.maxFileBytes??10*1024*1024;}
 private get maxTotal(){return this.opts.maxTotalBytes??100*1024*1024;}
 private get skip(){return new Set(this.opts.skipDirs??DEFAULT_SKIP);}

 /** Walks the project (or only `only` relative paths). `save` stores content backups (baseline); without it only hashes are taken (observation). */
 scan(save:boolean,only:string[]|undefined=this.opts.scope?.()):Manifest{
  const m:Manifest={version:1,id:randomUUID(),root:this.root,takenAt:Date.now(),complete:true,files:Object.create(null),dirs:[],skipped:[]};
  let total=0;
  const incomplete=(why:string)=>{if(m.complete){m.complete=false;m.reason=why;}};
  const take=(rel:string)=>{
   const full=join(this.root,rel);let st;try{st=lstatSync(full);}catch{return;}
   if(st.isSymbolicLink()){const target=Buffer.from(readlinkSync(full));m.files[rel]={kind:'symlink',hash:sha(target),mode:st.mode&0o7777,size:target.length,backed:save};if(save)this.store(target);return;}
   if(!st.isFile()){m.skipped.push(rel+' (special file)');return;}
   if(CREDENTIAL.test(rel)){const buf=readFileSync(full);m.files[rel]={kind:'file',hash:sha(buf),mode:st.mode&0o7777,size:st.size,backed:false,note:'credential-like file: hash only, content never copied; cannot be restored'};return;}
   if(st.size>this.maxFile){m.files[rel]={kind:'file',hash:'oversize:'+st.size,mode:st.mode&0o7777,size:st.size,backed:false,note:'larger than the per-file limit; not backed up'};incomplete(`file ${rel} exceeds ${this.maxFile} bytes`);return;}
   total+=st.size;if(total>this.maxTotal){incomplete(`project exceeds ${this.maxTotal} bytes`);return;}
   const buf=readFileSync(full);m.files[rel]={kind:'file',hash:sha(buf),mode:st.mode&0o7777,size:st.size,backed:save};if(save)this.store(buf);
  };
  let entries=0;const MAX_ENTRIES=200_000;
  const walk=(rel:string)=>{
   if(!m.complete&&entries>MAX_ENTRIES)return;
   const full=rel?join(this.root,rel):this.root;let list;try{list=readdirSync(full,{withFileTypes:true});}catch{return;}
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

 /** Pure planning step: nothing is modified. */
 plan(baseline:Manifest,expected:Manifest,current:Manifest){
  const conflicts:{path:string;reason:string}[]=[];const toRestore:string[]=[];const toDelete:string[]=[];const notes:string[]=[];
  if(!baseline.complete)conflicts.push({path:'*',reason:`baseline snapshot is incomplete (${baseline.reason}); a rollback guarantee cannot be given`});
  const paths=[...new Set([...Object.keys(baseline.files),...Object.keys(expected.files)])];
  for(const p of paths){
   const b=baseline.files[p],e=expected.files[p],c=current.files[p];
   if(this.same(b,e))continue;// the task did not change this file
   if(!this.same(c,e)){conflicts.push({path:p,reason:'changed outside the task after the task finished (current content differs from the task output); not overwritten'});continue;}
   try{this.safe(p);}catch(err:any){conflicts.push({path:p,reason:`unsafe path: ${err.message}`});continue;}
   if(!b){toDelete.push(p);continue;}
   if(!b.backed||b.hash.startsWith('oversize:')){conflicts.push({path:p,reason:b.note||'no content backup exists, so the original cannot be restored'});continue;}
   const bytes=b.kind==='symlink'?Buffer.from(''):this.baselineBytes(b);
   if(b.kind==='file'&&(!bytes||sha(bytes)!==b.hash)){conflicts.push({path:p,reason:'baseline backup is missing or corrupt'});continue;}
   if(b.kind==='symlink'&&!this.baselineBytes(b)){conflicts.push({path:p,reason:'symlink backup missing'});continue;}
   toRestore.push(p);
  }
  const newDirs=expected.dirs.filter(d=>!baseline.dirs.includes(d));
  if(newDirs.length)notes.push(`${newDirs.length} task-created director${newDirs.length===1?'y':'ies'} will be removed if empty`);
  return {conflicts,toRestore,toDelete,newDirs,notes};
 }

 /** Verify everything first; apply only when there is no conflict. Every action is logged. */
 rollback(baseline:Manifest,expected:Manifest,log:Logger=()=>undefined):RollbackResult{
  const current=this.scan(false);const {conflicts,toRestore,toDelete,newDirs,notes}=this.plan(baseline,expected,current);
  const result:RollbackResult={status:'nothing_to_do',restored:[],deleted:[],removedDirs:[],conflicts,notes};
  if(conflicts.length){result.status='refused';log('rollback_conflict',{conflicts});return result;}
  if(!toRestore.length&&!toDelete.length){log('rollback_nothing_to_do',{});return result;}
  log('rollback_planned',{restore:toRestore,delete:toDelete});
  for(const p of toDelete){const full=this.safe(p);rmSync(full,{force:true});result.deleted.push(p);log('rollback_deleted',{path:p});}
  for(const p of toRestore){
   const entry=baseline.files[p]!;const full=this.safe(p);mkdirSync(dirname(full),{recursive:true});const tmp=`${full}.restore-${process.pid}`;
   if(entry.kind==='symlink'){rmSync(tmp,{force:true});symlinkSync(this.baselineBytes(entry)!.toString(),tmp);renameSync(tmp,full);}
   else{writeFileSync(tmp,this.baselineBytes(entry)!,{mode:entry.mode&0o777,flag:'w'});chmodSync(tmp,entry.mode&0o777);renameSync(tmp,full);}
   result.restored.push(p);log('rollback_restored',{path:p,kind:entry.kind,mode:entry.mode&0o777});
  }
  for(const d of newDirs.sort((a,b)=>b.length-a.length)){const full=join(this.root,d);try{if(!lstatSync(full).isSymbolicLink()&&readdirSync(full).length===0){rmdirSync(full);result.removedDirs.push(d);log('rollback_removed_dir',{path:d});}}catch{/* already gone */}}
  result.status='restored';return result;
 }
}
export const saveManifest=(file:string,m:Manifest)=>writeFileSync(file,JSON.stringify(m),{mode:0o600});
export const loadManifest=(file:string):Manifest=>JSON.parse(readFileSync(file,'utf8'));
