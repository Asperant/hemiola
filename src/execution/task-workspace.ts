import {chmodSync,copyFileSync,cpSync,existsSync,lstatSync,mkdirSync,readFileSync,readlinkSync,readdirSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {randomUUID} from 'node:crypto';
import {manifest,type FingerprintLimits} from './checkpoints.js';

export type WorkspaceState='creating'|'active'|'verified'|'merging'|'merged'|'discarded';
export type WorkspaceRecord={
 id:string;taskId:string;canonicalRoot:string;canonicalCwd:string;root:string;project:string;cwd:string;
 baselineFingerprint:string;state:WorkspaceState;createdAt:number;updatedAt:number;merge?:{changed:string[];at:number};discard?:{at:number;reason:string};
};

const WORKSPACE_DIR='task-workspaces';
const stateFile=(r:WorkspaceRecord)=>join(r.root,'workspace.json');
const within=(a:string,b:string)=>a===b||a.startsWith(b+sep);
const safeRel=(p:string)=>p&&p!=='.'&&!p.startsWith('/')&&!p.split('/').some(x=>x===''||x==='.'||x==='..'||x==='.git');

function writeState(r:WorkspaceRecord){writeFileSync(stateFile(r),JSON.stringify(r),{mode:0o600});}
function validateSymlinks(root:string,dir=root){for(const e of readdirSync(dir,{withFileTypes:true})){const p=join(dir,e.name);if(e.isSymbolicLink()){const target=resolve(dir,readlinkSync(p));if(!within(target,root))throw new Error(`Task workspace refused external symlink: ${relative(root,p)}`);}else if(e.isDirectory())validateSymlinks(root,p);}}
function real(path:string){return resolve(path);}

/** Create one private copy of the canonical project. All task phases use this same directory. */
export function createTaskWorkspace(input:{dataDir:string;taskId:string;canonicalRoot:string;canonicalCwd:string;baselineFingerprint:string;baselineManifest:Record<string,string>}):WorkspaceRecord{
 const canonicalRoot=real(input.canonicalRoot),canonicalCwd=real(input.canonicalCwd);
 if(!within(canonicalCwd,canonicalRoot))throw new Error('Task workspace refused: cwd is outside the canonical project root');
 const parent=join(real(input.dataDir),WORKSPACE_DIR);const root=join(parent,input.taskId);const project=join(root,'project');
 mkdirSync(parent,{recursive:true,mode:0o700});chmodSync(parent,0o700);
 if(existsSync(root))throw new Error('Task workspace already exists or is stale');
 mkdirSync(root,{recursive:false,mode:0o700});chmodSync(root,0o700);
 const record:WorkspaceRecord={id:randomUUID(),taskId:input.taskId,canonicalRoot,canonicalCwd,root,project,cwd:join(project,relative(canonicalRoot,canonicalCwd)),baselineFingerprint:input.baselineFingerprint,state:'creating',createdAt:Date.now(),updatedAt:Date.now()};
 try{
  validateSymlinks(canonicalRoot);
  // A private copy keeps the canonical tree untouched. Symlinks are copied as links and are never dereferenced by the merge gate.
  cpSync(canonicalRoot,project,{recursive:true,verbatimSymlinks:true,errorOnExist:true,filter:source=>source===canonicalRoot||!source.split(sep).includes('.git')});
  chmodSync(project,0o700);
  writeFileSync(join(root,'baseline-manifest.json'),JSON.stringify(input.baselineManifest),{mode:0o600});
  record.state='active';record.updatedAt=Date.now();writeState(record);
  return record;
 }catch(e){try{rmSync(root,{recursive:true,force:true});}catch{/* fail closed at caller */}throw e;}
}

export function loadTaskWorkspace(pathOrRecord:string|WorkspaceRecord):WorkspaceRecord{
 const r=typeof pathOrRecord==='string'?JSON.parse(readFileSync(join(pathOrRecord,'workspace.json'),'utf8')) as WorkspaceRecord:pathOrRecord;
 if(!r||typeof r.root!=='string'||typeof r.project!=='string'||typeof r.cwd!=='string')throw new Error('Task workspace metadata is invalid');
 const root=real(r.root),project=real(r.project),cwd=real(r.cwd),canonicalRoot=real(r.canonicalRoot),canonicalCwd=real(r.canonicalCwd);
 if(root!==r.root||project!==r.project||cwd!==r.cwd||canonicalRoot!==r.canonicalRoot||canonicalCwd!==r.canonicalCwd||!within(project,root)||!within(cwd,project)||!within(canonicalCwd,canonicalRoot)||canonicalRoot===project||within(canonicalRoot,root)||!existsSync(join(root,'workspace.json')))throw new Error('Task workspace metadata path is unsafe');
 const st=lstatSync(root);if(st.isSymbolicLink()||!st.isDirectory())throw new Error('Task workspace root is not a private directory');
 if((st.mode&0o077)!==0)throw new Error('Task workspace permissions are too broad');
 return r;
}

export function updateTaskWorkspace(r:WorkspaceRecord,state:WorkspaceState,extra:Partial<WorkspaceRecord>={}):WorkspaceRecord{
 const next={...r,...extra,state,updatedAt:Date.now()};writeState(next);return next;
}

export function baselineManifest(r:WorkspaceRecord):Record<string,string>{return JSON.parse(readFileSync(join(r.root,'baseline-manifest.json'),'utf8')) as Record<string,string>;}
export function workspaceManifest(r:WorkspaceRecord,limits?:FingerprintLimits):Record<string,string>{return manifest(r.project,limits);}

function safePath(root:string,p:string){
 if(!safeRel(p))throw new Error(`Unsafe workspace merge path: ${p}`);
 const full=resolve(root,p);if(!within(full,root))throw new Error(`Workspace merge path escapes project: ${p}`);
 let parent=dirname(full);while(parent!==root){if(existsSync(parent)&&lstatSync(parent).isSymbolicLink())throw new Error(`Workspace merge path has a symlink parent: ${p}`);parent=dirname(parent);}
 return full;
}
function same(a:Record<string,string>,b:Record<string,string>,p:string){return a[p]===b[p];}
function capture(full:string){
 try{const st=lstatSync(full);if(st.isSymbolicLink())return {kind:'symlink' as const,target:readlinkSync(full),mode:st.mode&0o777};if(st.isFile())return {kind:'file' as const,content:readFileSync(full),mode:st.mode&0o777};throw new Error('special file');}
 catch(e:any){if(e?.code==='ENOENT')return null;throw e;}
}
function restore(full:string,old:{kind:'file'|'symlink';content?:Buffer;target?:string;mode:number}|null){
 rmSync(full,{force:true});if(!old)return;
 mkdirSync(dirname(full),{recursive:true});if(old.kind==='symlink')symlinkSync(old.target!,full);else{writeFileSync(full,old.content!,{mode:old.mode});chmodSync(full,old.mode);}
}

export type WorkspaceMergeResult={changed:string[];discarded:string[];ignored:string[]};
/** Generic disposable output locations. These are deliberately directory/name based rather than project-specific allowlists. */
export function isWorkspaceTemporary(path:string):boolean{
 const parts=path.split('/').filter(Boolean).map(x=>x.toLowerCase());
 const dirs=new Set(['.build','build','dist','coverage','.cache','tmp','temp','__pycache__','.pytest_cache']);
 if(parts.some(p=>dirs.has(p)))return true;
 const base=parts.at(-1)||'';
 return /(?:\.map|\.log|\.tmp|\.temp|\.cache)$/.test(base);
}
/** Apply only a validated workspace diff. Existing canonical content is checked before any write. */
export function mergeTaskWorkspace(r:WorkspaceRecord,input:{baseline:Record<string,string>;current:Record<string,string>;workspace:Record<string,string>;allowed:(path:string)=>boolean;temporary?:(path:string)=>boolean}):WorkspaceMergeResult{
 if(r.state!=='verified'&&r.state!=='merging')throw new Error(`Task workspace is not ready to merge (${r.state})`);
 const paths=[...new Set([...Object.keys(input.baseline),...Object.keys(input.workspace)])].sort();
 const changed=paths.filter(p=>!same(input.baseline,input.workspace,p));
 const ignored:string[]=[];const accepted:string[]=[];
 for(const p of changed){
  if(!safeRel(p))throw new Error(`Workspace merge refused unsafe path: ${p}`);
  if(!input.allowed(p)){if(input.temporary?.(p)){ignored.push(p);continue;}throw new Error(`Workspace merge refused claim-outside artifact: ${p}`);}
  if(!same(input.baseline,input.current,p))throw new Error(`Canonical project changed during task: ${p}`);
  accepted.push(p);
 }
 const staged=accepted.map(p=>({p,src:safePath(r.project,p),dst:safePath(r.canonicalRoot,p),old:null as ReturnType<typeof capture>,next:null as ReturnType<typeof capture>}));
 for(const item of staged){item.next=capture(item.src);if(item.next?.kind==='file'&&item.next.content!.length>64*1024*1024)throw new Error(`Workspace merge file exceeds 64 MiB: ${item.p}`);if(item.next?.kind==='symlink'){const target=resolve(dirname(item.src),item.next.target!);if(!within(target,r.project))throw new Error(`Workspace merge symlink leaves project: ${item.p}`);const segments=relative(r.project,target).split(sep).filter(Boolean).map(x=>x.toLowerCase());if(segments.includes('.git')||segments.some(x=>['.ssh','.codex','.claude','credentials','secrets'].includes(x)))throw new Error(`Workspace merge symlink targets protected path: ${item.p}`);}item.old=capture(item.dst);}
 const applied:typeof staged=[];
 try{
  for(const item of staged){if(!item.next){rmSync(item.dst,{force:true});applied.push(item);continue;}const parent=dirname(item.dst);mkdirSync(parent,{recursive:true});const tmp=`${item.dst}.task-merge-${process.pid}-${randomUUID()}`;if(item.next.kind==='symlink')symlinkSync(item.next.target!,tmp);else{writeFileSync(tmp,item.next.content!,{mode:item.next.mode});chmodSync(tmp,item.next.mode);}renameSync(tmp,item.dst);applied.push(item);}
  return {changed:accepted,discarded:[],ignored};
 }catch(e){for(const item of applied.reverse())try{restore(item.dst,item.old);}catch{/* fail closed: caller reports merge failure */}throw e;}
}

export function discardTaskWorkspace(r:WorkspaceRecord,reason:string){
 const next={...r,state:'discarded' as const,updatedAt:Date.now(),discard:{at:Date.now(),reason}};try{if(existsSync(stateFile(r)))writeState(next);}catch{/* best effort metadata */}
 try{rmSync(r.root,{recursive:true,force:true});}catch{/* orphan sweeper/recovery will retry */}
}
