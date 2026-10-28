import {lstatSync,realpathSync,readlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {hashFileStreaming,NAME_EXCLUDED} from '../execution/checkpoints.js';
import {isAbsolute,join,relative,sep} from 'node:path';
import {parseScope,isNoWriteAuthorityName,compile,covers as scopeCovers,overlap,scopesOverlap,type Compiled,type Seg} from '../scope-pattern.js';

/** A write/read claim of a node on part of the project tree. `path` is project-root-relative (posix), '*' = the whole project. */
export type Claim={path:string;/** Scheduling lock only: conflicts with every other write/read claim, never grants file access. */exclusive:boolean;/** The scope could not be resolved inside the project; the scheduler treats the node as a whole-project writer. */unsafe?:boolean;note?:string;/** The compiled scope (literal or bounded pattern) every authorization, ownership and overlap decision uses; absent = parsed from `path`. */scope?:Compiled;/** Project-relative marker-excluded directories (pyvenv.cfg / signed CACHEDIR.TAG) found inside this wildcard claim's authorized area: the manifest does not track their content, so the claim does not cover it (the marker file itself stays covered). Claim-level bookkeeping, not isolation. */untracked?:string[]};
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
const access0='write' as const;
export function canonicalClaim(root:string,scope:string,prefix='',access:'write'|'read'=access0):Claim{
 const unsafe=(note:string):Claim=>({path:prefix?prefix+'/'+scope:scope,exclusive:true,unsafe:true,note});
 let realRoot:string;try{realRoot=realpathSync(root);}catch{return unsafe('project root cannot be resolved safely');}
 const parsed=parseScope(scope,{prefix,access});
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
 // A symlink alias must not smuggle write authority into a protected area: the RESOLVED location is judged. Patterns: every excluded name; write literals: .git and node_modules (tier 1);
 // read claims only schedule.
 if(sc.pattern){const x=base.find(n=>NAME_EXCLUDED.has(n));if(x)return unsafe(`scope resolves into ${x}, an excluded (untracked) area that a wildcard scope may not authorize`);}
 if(access==='write'){const x=base.find(isNoWriteAuthorityName);if(x)return unsafe(`scope resolves into ${x}, a protected area that a write scope may not authorize`);}
 const segs=[...lits(base),...sc.segs.slice(i)];
 if(!segs.length)return {path:'*',exclusive:false,scope:{...sc,segs}};
 return {path:segs.map(segText).join('/'),exclusive:false,scope:{raw:sc.raw,segs,pattern:sc.pattern}};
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

export type SettleReport={accepted:Change[];deferred:Change[];/** Changes with no single provable owner (outside every claim, several claims, read-only claim, moves). Observed, never a stop: claims are scheduling/ownership metadata. */advisory:Violation[];/** Only Git metadata / traversal paths (see hardProtectedPath). */violations:Violation[]};

export const diffManifests=(a:Manifest,b:Manifest):Change[]=>[...new Set([...Object.keys(a),...Object.keys(b)])].filter(p=>a[p]!==b[p]).sort().map(p=>({path:p,change:a[p]===undefined?'added' as const:b[p]===undefined?'deleted' as const:'modified' as const}));
const covers=(c:Claim,path:string)=>{if(c.unsafe)return false;const sc=scopeOf(c);return !!sc&&scopeCovers(sc,path);};

/**
 * Accepted project state shared by concurrently running nodes. A global before/after comparison cannot tell WHICH node (or which
 * outside actor) changed a file while several run, so ownership is derived from the claims of the nodes that were running:
 *  - a change inside exactly one running writer's claim belongs to that writer (claims of concurrent writers never overlap);
 *  - a change inside several/none of the claims, or only inside a read-only node's claim, has no provable owner -> advisory (observed, never a stop);
 *  - the same stable file identity disappearing under one claim and appearing under another is reported as a cross-scope move;
 * Changes owned by a node that is still running are deferred (they are accepted when that node settles), never attributed to the completer.
 */
export class Ledger{
 constructor(private base:Manifest,private provenance:Provenance={}){}
 get snapshot():Manifest{return this.base;}
 /** `running` includes the node that is settling. `settling` = that node's key. */
 settle(current:Manifest,running:Active[],settling:string,provenance:Provenance={}):SettleReport{
  const report:SettleReport={accepted:[],deferred:[],violations:[],advisory:[]};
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
  const issue=(ch:Change,candidates:string[],reason:Violation['reason'])=>{(hardProtectedPath(ch.path)?report.violations:report.advisory).push({...ch,candidates,reason});};
  for(const ch of changes){
   const o=owners.get(ch.path)!;const candidates=writers.map(w=>w.key);
   const moveReason=moveReasons.get(ch.path);if(moveReason){issue(ch,[...new Set([...o.map(x=>x.key),settling])],moveReason);continue;}
   if(o.length===0){const readers=running.filter(a=>!a.write&&a.claims.some(c=>covers(c,ch.path))).map(a=>a.key);issue(ch,readers.length?readers:candidates,readers.length?'read_only_node':'outside_all_claims');continue;}
   if(o.length>1){issue(ch,o.map(x=>x.key),'ambiguous_owner');continue;}
   if(o[0]!.key===settling)report.accepted.push(ch);else report.deferred.push(ch);
  }
  return report;
 }
 /** Accepts changes into the baseline (other nodes' in-flight changes stay untouched). */
 absorb(current:Manifest,accepted:Change[],provenance:Provenance={}){const next={...this.base},identities={...this.provenance};for(const c of accepted){delete identities[c.path];if(c.change==='deleted')delete next[c.path];else{next[c.path]=current[c.path]!;if(provenance[c.path])identities[c.path]=provenance[c.path]!;}}this.base=next;this.provenance=identities;}
}

/**
 * The only project-tree paths that stay a hard boundary: Git metadata (a `.git` component) and traversal. Nothing is decided by file NAME guesses (".env", "credentials", "*.key", ...):
 * those are ordinary project files. Real host credentials and orchestrator state are protected by the provider sandbox, not by pattern matching inside the project.
 */
export function hardProtectedPath(path:string):boolean{
 const parts=path.split('/').filter(Boolean);
 return !parts.length||parts.some(p=>p==='.'||p==='..'||p==='.git');
}
