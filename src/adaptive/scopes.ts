import {lstatSync,realpathSync,readdirSync,readlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {hashFileStreaming,DEFAULT_FINGERPRINT_LIMITS,NAME_EXCLUDED,isMarkerDirectory} from '../execution/checkpoints.js';
import {isAbsolute,join,relative,sep} from 'node:path';
import {parseScope,compile,covers as scopeCovers,overlap,scopesOverlap,segMatches,type Compiled,type Seg} from '../scope-pattern.js';

/** A write/read claim of a node on part of the project tree. `path` is project-root-relative (posix), '*' = the whole project. */
export type Claim={path:string;/** Scheduling lock only: conflicts with every other write/read claim, never grants file access. */exclusive:boolean;/** The scope cannot safely authorize any file access. */unsafe?:boolean;note?:string;/** The compiled scope (literal or bounded pattern) every authorization, ownership and overlap decision uses; absent = parsed from `path`. */scope?:Compiled};
export const overlapsPath=(a:string,b:string)=>scopesOverlap(a,b);
const lits=(parts:string[]):Seg[]=>parts.map(t=>({k:'lit',t}) as Seg);
const segText=(g:Seg)=>g.k==='any'?'**':g.t;
const scopeOf=(c:Claim):Compiled|null=>c.scope??(c.path==='*'?{raw:'*',segs:[],pattern:false}:compile(c.path));

/**
 * Canonical form of a scope. Symlinked path components are resolved (so two scopes that reach the same file through a link
 * conflict); unsafe resolution fails closed and retains an exclusive scheduling lock. Wildcard patterns (see scope-pattern.ts) are
 * canonicalised up to their first wildcard segment; the wildcard remainder is matched lexically against manifest paths and is
 * checked for symlinks separately (`patternSymlinkProblem`). `prefix` is a trusted literal directory the scope lives under.
 */
export function canonicalClaim(root:string,scope:string,prefix=''):Claim{
 const unsafe=(note:string):Claim=>({path:prefix?prefix+'/'+scope:scope,exclusive:true,unsafe:true,note});
 let realRoot:string;try{realRoot=realpathSync(root);}catch{return unsafe('project root cannot be resolved safely');}
 const parsed=parseScope(scope,{prefix});
 if(!parsed.ok)return unsafe(parsed.reason);
 const sc=parsed.scope;
 if(!sc.segs.length)return {path:'*',exclusive:false,scope:sc};
 const outside=(path:string)=>{const rel=relative(realRoot,path);return rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel);};
 const parts:string[]=[];for(const g of sc.segs){if(g.k!=='lit')break;parts.push(g.t);}// the literal prefix that can be resolved on disk
 let current=realRoot;let i=0;
 for(;i<parts.length;i++){
  const next=join(current,parts[i]!);if(outside(next))return unsafe('scope leaves the project');
  let st;try{st=lstatSync(next);}catch(err){if((err as NodeJS.ErrnoException).code==='ENOENT')break;return unsafe(`scope component ${parts.slice(0,i+1).join('/')} cannot be resolved safely`);}// a genuinely missing component may be a new file/directory
  if(st.isSymbolicLink()){let target:string;try{target=realpathSync(next);}catch{return unsafe(`symlink ${parts.slice(0,i+1).join('/')} is dangling or cannot be resolved safely`);}
   if(outside(target))return unsafe(`symlink ${parts.slice(0,i+1).join('/')} leaves the project`);
   current=target;continue;}
  current=next;
 }
 const base=relative(realRoot,current).split(sep).filter(Boolean);
 const segs=[...lits(base),...sc.segs.slice(i)];
 if(!segs.length)return {path:'*',exclusive:false,scope:{...sc,segs}};
 return {path:segs.map(segText).join('/'),exclusive:false,scope:{raw:sc.raw,segs,pattern:sc.pattern}};
}
/**
 * Pre-dispatch symlink inspection of a wildcard scope. A wildcard never follows a link, and (policy):
 *  - a link a wildcard would TRAVERSE (matched before the last segment, or by `**`) refuses the scope;
 *  - a link that is itself the final match, or that sits ANYWHERE inside the subtree of a directory the final segment matches (the subtree is authorized,
 *    see scope-pattern.ts), refuses the scope when it is dangling, unresolvable, looping or leaves the project; a link whose target stays inside the
 *    project is accepted (its writes land on the target path, which the ledger owns or reports as a violation).
 * Directories the project manifest excludes (.git, node_modules, .cache, .venv, pyvenv.cfg / signed CACHEDIR.TAG directories) are not inspected: nothing
 * in them is tracked, so a link there changes neither detection nor authorization.
 * The walk is bounded by `limit` (default: the fingerprint file limit, which already stops tasks on larger projects) for files/links and, separately, for
 * directories. Exceeding it, or failing to list a directory, REFUSES the scope: "cannot verify" is never "safe".
 * Returns a diagnostic, or null. This is a point-in-time check (no TOCTOU guarantee) and is not OS isolation.
 */
export function patternSymlinkProblem(root:string,claim:Claim,limit:number=DEFAULT_FINGERPRINT_LIMITS.maxFiles):string|null{
 const sc=claim.scope;if(!sc||!sc.pattern||claim.unsafe)return null;
 let realRoot:string;try{realRoot=realpathSync(root);}catch{return 'project root cannot be resolved safely';}
 const segs=sc.segs;let k=0;while(k<segs.length&&segs[k]!.k==='lit')k++;
 const rel=(dir:string,name:string)=>dir?dir+'/'+name:name;
 const outside=(path:string)=>{const r=relative(realRoot,path);return r==='..'||r.startsWith('..'+sep)||isAbsolute(r);};
 let files=0,dirs=0;const SUBTREE=-1;
 const seen=new Set<string>();const stack:[string,number][]=[[segs.slice(0,k).map(segText).join('/'),k]];
 const incomplete=(what:string)=>`symlink inspection incomplete: more than ${limit} ${what} under the directories this pattern can reach (limit follows fingerprintMaxFiles); its symlinks cannot be verified`;
 /** a link that is the final match or lies in an authorized subtree */
 const linkProblem=(path:string,where:string):string|null=>{
  let target:string;try{target=realpathSync(join(realRoot,path));}catch{return `${where} dangling or unresolvable symlink ${path}`;}
  return outside(target)?`${where} symlink ${path} that leaves the project`:null;
 };
 while(stack.length){
  const [dir,s]=stack.pop()!;const key=dir+'\0'+s;if(seen.has(key))continue;seen.add(key);
  if(s!==SUBTREE&&s>=segs.length)continue;
  let entries:import('node:fs').Dirent[];
  try{entries=readdirSync(join(realRoot,dir),{withFileTypes:true});}catch(err){if((err as NodeJS.ErrnoException).code==='ENOENT'||(err as NodeJS.ErrnoException).code==='ENOTDIR')continue;return `directory ${dir||'.'} cannot be listed safely; symlinks under it cannot be verified`;}
  if(dir&&isMarkerDirectory(join(realRoot,dir),entries))continue;// untracked by the manifest
  for(const e of entries){if(NAME_EXCLUDED.has(e.name))continue;if(e.isDirectory()){if(++dirs>limit)return incomplete('directories');}else if(++files>limit)return incomplete('files and links');}
  if(s===SUBTREE){
   for(const e of entries){
    if(NAME_EXCLUDED.has(e.name))continue;const path=rel(dir,e.name);
    if(e.isSymbolicLink()){const p=linkProblem(path,'directory authorized by this pattern contains');if(p)return p;}
    else if(e.isDirectory())stack.push([path,SUBTREE]);
   }
   continue;
  }
  const seg=segs[s]!,last=s===segs.length-1;
  if(seg.k==='any')stack.push([dir,s+1]);
  for(const e of entries){
   if(!segMatches(seg,e.name))continue;
   const path=rel(dir,e.name);
   if(e.isSymbolicLink()){
    if(!last||seg.k==='any')return `pattern would traverse symlink ${path}; wildcard scopes never follow links`;
    const p=linkProblem(path,'pattern matches');if(p)return p;
    continue;
   }
   if(seg.k==='any'){if(e.isDirectory())stack.push([path,s]);}
   else if(e.isDirectory())stack.push([path,last?SUBTREE:s+1]);// the last segment authorizes the whole subtree: inspect it too
  }
 }
 return null;
}
export const claimsOverlap=(a:Claim,b:Claim)=>{
 if(a.exclusive||b.exclusive)return true;
 const x=scopeOf(a),y=scopeOf(b);return !x||!y||overlap(x,y);
};

export type Active={key:string;write:boolean;claims:Claim[];startedAt:number};
/** First active entry that cannot run together with `candidate` (write/write and read/write overlaps conflict; read/read does not). */
export function conflictWith(active:Iterable<Active>,candidate:{key:string;write:boolean;claims:Claim[]}):Active|null{
 for(const a of active){if(a.key===candidate.key)continue;if(!a.write&&!candidate.write)continue;
  if(a.claims.some(x=>candidate.claims.some(y=>claimsOverlap(x,y))))return a;}
 return null;
}

export type Manifest=Record<string,string>;
/** Stable file identities are separate from content fingerprints; missing entries mean unknown provenance. */
export type Provenance=Record<string,string>;
export function captureProvenance(root:string,manifest:Manifest):Provenance{
 const identities:Provenance={};const buf=Buffer.allocUnsafe(1024*1024);
 for(const path of Object.keys(manifest))try{
  const file=join(root,path),st=lstatSync(file,{bigint:true});
  // Bind identity to the content manifest; a replacement/change during either scan leaves provenance unknown.
  let digest:string;// streamed through one shared buffer: the largest file never has to fit in memory
  if(st.isSymbolicLink())digest=createHash('sha256').update(String(Number(st.mode)&0o777)).update(readlinkSync(file)).digest('hex');
  else if(st.isFile())digest=hashFileStreaming(file,Number(st.mode),buf).hash;else continue;
  const after=lstatSync(file,{bigint:true});
  const stable=st.dev===after.dev&&st.ino===after.ino&&st.birthtimeNs===after.birthtimeNs&&st.mtimeNs===after.mtimeNs&&st.ctimeNs===after.ctimeNs&&st.size===after.size&&st.mode===after.mode;
  // A positive birthtime also prevents recycled inodes from masquerading as the original file.
  if(stable&&st.ino>0n&&st.birthtimeNs>0n&&digest===manifest[path])identities[path]=`${st.dev}:${st.ino}:${st.birthtimeNs}`;
 }catch{/* A concurrently removed/unreadable file has no reliable identity. */}
 return identities;
}
export type Change={path:string;change:'added'|'modified'|'deleted'};
export type Violation=Change&{/** nodes that could have produced the change; empty = no running node's claim covers it */candidates:string[];reason:'outside_all_claims'|'read_only_node'|'cross_scope_move'|'ambiguous_move'|'ambiguous_owner'};
export type SettleReport={accepted:Change[];deferred:Change[];violations:Violation[];ambiguous:boolean};

export const diffManifests=(a:Manifest,b:Manifest):Change[]=>[...new Set([...Object.keys(a),...Object.keys(b)])].filter(p=>a[p]!==b[p]).sort().map(p=>({path:p,change:a[p]===undefined?'added' as const:b[p]===undefined?'deleted' as const:'modified' as const}));
const covers=(c:Claim,path:string)=>{if(c.unsafe)return false;const sc=scopeOf(c);return !!sc&&scopeCovers(sc,path);};

/**
 * Accepted project state shared by concurrently running nodes. A global before/after comparison cannot tell WHICH node (or which
 * outside actor) changed a file while several run, so ownership is derived from the claims of the nodes that were running:
 *  - a change inside exactly one running writer's claim belongs to that writer (claims of concurrent writers never overlap);
 *  - a change inside several/none of the claims, or only inside a read-only node's claim, has no provable owner -> violation;
 *  - the same stable file identity disappearing under one claim and appearing under another proves a cross-scope move;
 *  - equal content with distinct/unknown identity cannot distinguish independent writes from copy+delete and fails closed.
 * Changes owned by a node that is still running are deferred (they are accepted when that node settles), never attributed to the completer.
 */
export class Ledger{
 constructor(private base:Manifest,private provenance:Provenance={}){}
 get snapshot():Manifest{return this.base;}
 /** `running` includes the node that is settling. `settling` = that node's key. */
 settle(current:Manifest,running:Active[],settling:string,provenance:Provenance={}):SettleReport{
  const report:SettleReport={accepted:[],deferred:[],violations:[],ambiguous:false};
  const changes=diffManifests(this.base,current);const writers=running.filter(a=>a.write);
  const owners=new Map<string,Active[]>();
  for(const ch of changes)owners.set(ch.path,writers.filter(w=>w.claims.some(c=>covers(c,ch.path))));
  const deleted=changes.filter(c=>c.change==='deleted'),added=changes.filter(c=>c.change==='added');
  const moveReasons=new Map<string,'cross_scope_move'|'ambiguous_move'>();
  const mark=(path:string,reason:'cross_scope_move'|'ambiguous_move')=>{if(moveReasons.get(path)!=='cross_scope_move')moveReasons.set(path,reason);};
  for(const d of deleted)for(const a of added){
   const od=owners.get(d.path)??[],oa=owners.get(a.path)??[];
   if(od.length===1&&oa.length===1&&od[0]!.key===oa[0]!.key)continue;
   const before=this.provenance[d.path],after=provenance[a.path];
   if(before&&after&&before===after){mark(d.path,'cross_scope_move');mark(a.path,'cross_scope_move');continue;}
   if(this.base[d.path]!==current[a.path])continue;
   mark(d.path,'ambiguous_move');mark(a.path,'ambiguous_move');
  }
  for(const ch of changes){
   const o=owners.get(ch.path)!;const candidates=writers.map(w=>w.key);
   const moveReason=moveReasons.get(ch.path);if(moveReason){report.violations.push({...ch,candidates:[...new Set([...o.map(x=>x.key),settling])],reason:moveReason});continue;}
   if(o.length===0){const readers=running.filter(a=>!a.write&&a.claims.some(c=>covers(c,ch.path))).map(a=>a.key);report.violations.push({...ch,candidates:readers.length?readers:candidates,reason:readers.length?'read_only_node':'outside_all_claims'});continue;}
   if(o.length>1){report.violations.push({...ch,candidates:o.map(x=>x.key),reason:'ambiguous_owner'});continue;}
   if(o[0]!.key===settling)report.accepted.push(ch);else report.deferred.push(ch);
  }
  report.ambiguous=report.violations.some(v=>v.reason!=='read_only_node'||v.candidates.length!==1)&&running.length>1;
  return report;
 }
 /** Accepts the settling node's changes into the baseline (violations and other nodes' in-flight changes stay untouched). */
 absorb(current:Manifest,accepted:Change[],provenance:Provenance={}){const next={...this.base},identities={...this.provenance};for(const c of accepted){delete identities[c.path];if(c.change==='deleted')delete next[c.path];else{next[c.path]=current[c.path]!;if(provenance[c.path])identities[c.path]=provenance[c.path]!;}}this.base=next;this.provenance=identities;}
 /** Re-bases onto a verified-clean state (e.g. after the user resolved a violation). */
 reset(m:Manifest,provenance:Provenance={}){this.base={...m};this.provenance={...provenance};}
}
export const listTree=(root:string):string[]=>{const out:string[]=[];const walk=(d:string,rel:string)=>{for(const e of readdirSync(d,{withFileTypes:true})){const r=rel?rel+'/'+e.name:e.name;if(e.isDirectory())walk(join(d,e.name),r);else out.push(r);}};walk(root,'');return out;};
