import {lstatSync,realpathSync,readdirSync,readlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {hashFileStreaming,DEFAULT_FINGERPRINT_LIMITS,NAME_EXCLUDED,markerKind} from '../execution/checkpoints.js';
import {isAbsolute,join,relative,sep} from 'node:path';
import {parseScope,isNoWriteAuthorityName,compile,covers as scopeCovers,overlap,scopesOverlap,segMatches,type Compiled,type Seg} from '../scope-pattern.js';

/** A write/read claim of a node on part of the project tree. `path` is project-root-relative (posix), '*' = the whole project. */
export type Claim={path:string;/** Scheduling lock only: conflicts with every other write/read claim, never grants file access. */exclusive:boolean;/** The scope cannot safely authorize any file access. */unsafe?:boolean;note?:string;/** The compiled scope (literal or bounded pattern) every authorization, ownership and overlap decision uses; absent = parsed from `path`. */scope?:Compiled;/** Project-relative marker-excluded directories (pyvenv.cfg / signed CACHEDIR.TAG) found inside this wildcard claim's authorized area: the manifest does not track their content, so the claim does not cover it (the marker file itself stays covered). Claim-level bookkeeping, not isolation. */untracked?:string[]};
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
/**
 * Pre-dispatch symlink inspection of a wildcard scope. Filesystem accessibility, authorization and manifest coverage are different things: an
 * excluded directory (.git, node_modules, .cache, .venv, pyvenv.cfg / signed CACHEDIR.TAG directories) is always accessible to a full-access agent, is
 * never tracked by the project manifest and is never authorized by a wildcard scope (covers() does not extend into it). Policy:
 *  - a link a wildcard would TRAVERSE (matched before the last segment, or under any directory `**` walks) refuses the scope;
 *  - a link that is the final match, or sits anywhere inside the subtree of a directory the final segment matches (that subtree is authorized), refuses the
 *    scope when it is dangling, unresolvable, looping or leaves the project, AND when its target resolves into an excluded area (no tracking, so neither
 *    authorization nor the ledger can ever apply to a write through it). A link between tracked project paths is accepted: its writes land on the target
 *    path, which the ledger owns or reports as a violation;
 *  - excluded areas INSIDE the authorized subtree are inspected for links that leave the project or dangle (an agent told it may write there could be
 *    sent out of the project), except the EXEMPT ones: virtualenvs (`.venv`, `pyvenv.cfg`: interpreter links out of the project are inherent) and
 *    `node_modules` (dependency trees: very large, legitimately link out via npm link / pnpm). Nothing inside exempt directories is inspected;
 *  - a literal prefix that resolves into an excluded area makes the scope unsafe (canonicalClaim);
 *  - when `untracked` is given, every marker-excluded directory met inside the walked area is appended to it (the caller attaches it to the claim, so covers()
 *    agrees with the manifest: tracked marker files stay covered, their directory's content is not claimed).
 * Manifest exclusion is NOT filesystem isolation: nothing here stops an agent from writing to an exempt or excluded directory, or through a link created or
 * retargeted after the check. Bounds: `limit` (default: the fingerprint file limit, which already stops tasks on larger projects) for files/links and,
 * separately, for directories, counted separately for tracked and excluded areas. Exceeding it, or failing to list a directory, REFUSES the scope.
 * Returns a diagnostic, or null. Point-in-time (TOCTOU) and not OS isolation.
 */
export function patternSymlinkProblem(root:string,claim:Claim,limit:number=DEFAULT_FINGERPRINT_LIMITS.maxFiles,untracked?:string[]):string|null{
 const sc=claim.scope;if(!sc||!sc.pattern||claim.unsafe)return null;
 let realRoot:string;try{realRoot=realpathSync(root);}catch{return 'project root cannot be resolved safely';}
 const segs=sc.segs;let k=0;while(k<segs.length&&segs[k]!.k==='lit')k++;
 const rel=(dir:string,name:string)=>dir?dir+'/'+name:name;
 const outside=(path:string)=>{const r=relative(realRoot,path);return r==='..'||r.startsWith('..'+sep)||isAbsolute(r);};
 const SUBTREE=-1,XSUBTREE=-2;// tracked authorized subtree / excluded area inside it
 const EXEMPT=new Set(['.venv','node_modules']);
 const count={files:0,dirs:0,xfiles:0,xdirs:0};
 const incomplete=(what:string)=>`symlink inspection incomplete: more than ${limit} ${what} under the directories this pattern can reach (limit follows fingerprintMaxFiles); its symlinks cannot be verified`;
 // which excluded area (if any) does the project-relative path lie in? Name rule first, then the same markers as the manifest. Memoised per directory.
 const markerMemo=new Map<string,string|null|'error'>();
 const markerOf=(dir:string):string|null|'error'=>{
  const hit=markerMemo.get(dir);if(hit!==undefined)return hit;
  let r:string|null|'error';
  try{r=markerKind(join(realRoot,dir),readdirSync(join(realRoot,dir),{withFileTypes:true}));}catch(err){r=['ENOTDIR','ENOENT'].includes((err as NodeJS.ErrnoException).code??'')?null:'error';}
  markerMemo.set(dir,r);return r;
 };
 const excludedArea=(relPath:string):string|null=>{
  const parts=relPath.split('/').filter(Boolean);let cur='';
  for(const n of parts){
   if(NAME_EXCLUDED.has(n))return `${rel(cur,n)} (excluded by name)`;
   cur=rel(cur,n);
   const m=markerOf(cur);if(m==='error')return `${cur} (cannot be inspected)`;if(m)return `${cur} (${m})`;
  }
  return null;
 };
 const base=segs.slice(0,k).map(segText).join('/');
 const startArea=base?excludedArea(base):null;
 if(startArea)return `scope resolves into ${startArea}, an excluded (untracked) area that a wildcard scope may not authorize`;
 /** a link that is the final match or lies in the tracked authorized subtree */
 const trackedLink=(path:string,where:string):string|null=>{
  let target:string;try{target=realpathSync(join(realRoot,path));}catch{return `${where} dangling or unresolvable symlink ${path}`;}
  if(outside(target))return `${where} symlink ${path} that leaves the project`;
  const area=excludedArea(relative(realRoot,target).split(sep).join('/'));
  return area?`${where} symlink ${path} that resolves into ${area}; that area is untracked, so writes through the link could never be authorized or detected`:null;
 };
 /** a link inside an excluded area: only leaving the project / dangling matters */
 const excludedLink=(path:string):string|null=>{
  let target:string;try{target=realpathSync(join(realRoot,path));}catch{return `excluded directory inside the authorized subtree contains dangling or unresolvable symlink ${path}`;}
  return outside(target)?`excluded directory inside the authorized subtree contains symlink ${path} that leaves the project`:null;
 };
 const seen=new Set<string>();const stack:[string,number][]=[[base,k]];
 while(stack.length){
  const [dir,s]=stack.pop()!;const key=dir+'\0'+s;if(seen.has(key))continue;seen.add(key);
  if(s>=0&&s>=segs.length)continue;
  let entries:import('node:fs').Dirent[];
  try{entries=readdirSync(join(realRoot,dir),{withFileTypes:true});}catch(err){if((err as NodeJS.ErrnoException).code==='ENOENT'||(err as NodeJS.ErrnoException).code==='ENOTDIR')continue;return `directory ${dir||'.'} cannot be listed safely; symlinks under it cannot be verified`;}
  if(dir){
   const m=markerKind(join(realRoot,dir),entries);
   if(m&&s!==XSUBTREE&&untracked&&!untracked.includes(dir)){// the manifest does not track this directory's content: remember it so the claim does not cover it
    if(untracked.length>=MAX_UNTRACKED_DIRS)return `more than ${MAX_UNTRACKED_DIRS} marker-excluded directories under the directories this pattern can reach; the untracked areas cannot be listed`;
    untracked.push(dir);
   }
   if(m==='virtualenv')continue;// exempt: interpreter links out of the project are inherent
   if(m==='cache-dir'&&s!==XSUBTREE){stack.push([dir,XSUBTREE]);continue;}// untracked, but inspected for links out of the project
  }
  const excl=s===XSUBTREE;
  for(const e of entries){
   if(NAME_EXCLUDED.has(e.name)&&!excl)continue;
   if(e.isDirectory()){if(excl?++count.xdirs>limit:++count.dirs>limit)return incomplete(excl?'directories in excluded areas':'directories');}
   else if(excl?++count.xfiles>limit:++count.files>limit)return incomplete(excl?'files and links in excluded areas':'files and links');
  }
  if(excl){
   for(const e of entries){
    if(EXEMPT.has(e.name))continue;const path=rel(dir,e.name);
    if(e.isSymbolicLink()){const p=excludedLink(path);if(p)return p;}
    else if(e.isDirectory())stack.push([path,XSUBTREE]);
   }
   continue;
  }
  if(s===SUBTREE){
   for(const e of entries){
    const path=rel(dir,e.name);
    if(NAME_EXCLUDED.has(e.name)){// an excluded entry inside the authorized subtree: not tracked, never authorized; inspect it unless exempt
     if(EXEMPT.has(e.name))continue;
     if(e.isSymbolicLink()){const p=excludedLink(path);if(p)return p;}
     else if(e.isDirectory())stack.push([path,XSUBTREE]);
     continue;
    }
    if(e.isSymbolicLink()){const p=trackedLink(path,'directory authorized by this pattern contains');if(p)return p;}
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
    const p=trackedLink(path,'pattern matches');if(p)return p;
    continue;
   }
   if(seg.k==='any'){if(e.isDirectory())stack.push([path,s]);}
   else if(e.isDirectory())stack.push([path,last?SUBTREE:s+1]);// the last segment authorizes the whole subtree: inspect it too
  }
 }
 return null;
}
const MARKER_FILES=new Set(['pyvenv.cfg','CACHEDIR.TAG']);
/** Is `path` inside one of the marker-excluded directories `dirs`, other than their marker file (which the manifest does track)? */
export const untrackedPath=(dirs:readonly string[]|undefined,path:string)=>!!dirs?.some(d=>path.startsWith(d+'/')&&!MARKER_FILES.has(path.slice(d.length+1)));
const MAX_UNTRACKED_DIRS=1000;
/**
 * Claims of a RUNNING node for SETTLEMENT (ownership / violation decisions). The pool captures `Active.claims` when it starts the node, and those stay as they are for
 * locking and conflict detection. The pre-dispatch inspection that follows may know more marker-excluded directories (an earlier node created a virtualenv inside the
 * scope in between). Settlement therefore uses COPIES whose per-scope marker lists are the UNION of the captured and the latest list: authorization can only narrow
 * relative to either previously validated claim (a marker that vanished meanwhile never widens it; a marker that appeared is honoured). Path, exclusivity and compiled
 * scope are never touched. Literal, whole-project and already-unsafe claims are returned as they are.
 * FAIL CLOSED: if the captured claims do not line up one-to-one with the node's scope strings (count, or the compiled scope's original string), or the node is unknown
 * (`scopes` undefined), every claim is replaced by an unsafe one that authorizes nothing (all changes become violations with an explicit note) instead of falling back
 * to possibly broader claims. A node without scope strings (read-only whole-project read claim) keeps its claims.
 */
export function settlementClaims(captured:readonly Claim[],scopes:readonly string[]|undefined,latest:ReadonlyMap<string,string[]>|undefined):Claim[]{
 const closed=(why:string):Claim[]=>captured.map(claim=>({path:claim.path,exclusive:true,unsafe:true,note:`claims cannot be matched to the node's scopes (${why}); nothing is authorized`}));
 if(!scopes)return closed('node unknown');
 if(!scopes.length)return [...captured];
 if(captured.length!==scopes.length)return closed(`${captured.length} claims for ${scopes.length} scopes`);
 for(let i=0;i<captured.length;i++){const c=captured[i]!;if(!c.unsafe&&c.scope&&c.scope.raw!==scopes[i])return closed(`claim ${i} is for ${JSON.stringify(c.scope.raw)}, scope is ${JSON.stringify(scopes[i])}`);}
 if(!latest?.size)return [...captured];
 return captured.map((claim,i)=>{
  if(claim.unsafe||!claim.scope?.pattern)return claim;
  const merged=[...new Set([...(claim.untracked??[]),...(latest.get(scopes[i]!)??[])])].sort();
  return merged.length===(claim.untracked?.length??0)?claim:{...claim,untracked:merged};
 });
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
export type SettleReport={accepted:Change[];deferred:Change[];violations:Violation[];/** Safe out-of-scope changes are recorded for audit and final diff review, but do not act as a filesystem allowlist failure. */advisory:Violation[];ambiguous:boolean;/** generated output (see generated.ts): tolerated, owned by nobody, never a violation */generated:Change[]};

export const diffManifests=(a:Manifest,b:Manifest):Change[]=>[...new Set([...Object.keys(a),...Object.keys(b)])].filter(p=>a[p]!==b[p]).sort().map(p=>({path:p,change:a[p]===undefined?'added' as const:b[p]===undefined?'deleted' as const:'modified' as const}));
const covers=(c:Claim,path:string)=>{if(c.unsafe)return false;const sc=scopeOf(c);return !!sc&&scopeCovers(sc,path)&&!untrackedPath(c.untracked,path);};
/** Public ownership predicate for bounded pre-call recovery snapshots. */
export const claimCovers=(c:Claim,path:string)=>covers(c,path);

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
 /** Paths this task's agents created as generated output (ignored by the repository's .gitignore). Later changes to them are tolerated too. Bounded by the caller. */
 private generated=new Set<string>();
 get generatedPaths():string[]{return [...this.generated];}
 restoreGenerated(paths:readonly string[]){for(const p of paths)this.generated.add(p);}
 /** Records tolerated generated output in the accepted state (so the state on disk and the baseline agree) and remembers the NEW paths. */
 absorbGenerated(current:Manifest,generated:Change[],provenance:Provenance={}):string[]{
  if(!generated.length)return [];
  const fresh=generated.filter(c=>c.change==='added').map(c=>c.path);
  this.absorb(current,generated,provenance);for(const p of fresh)this.generated.add(p);return fresh;
 }
 /** `running` includes the node that is settling. `settling` = that node's key. */
 settle(current:Manifest,running:Active[],settling:string,provenance:Provenance={},ignoredAdded:ReadonlySet<string>=new Set()):SettleReport{
  const report:SettleReport={accepted:[],deferred:[],violations:[],advisory:[],ambiguous:false,generated:[]};
  const all=diffManifests(this.base,current);const writers=running.filter(a=>a.write);
  // generated output is nobody's work and nobody's violation: NEW files the caller proved ignored by the accepted .gitignore, and later changes to files already tolerated that way
  const changes:Change[]=[];for(const ch of all){if(this.generated.has(ch.path)||(ch.change==='added'&&ignoredAdded.has(ch.path)))report.generated.push(ch);else changes.push(ch);}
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
  const issue=(ch:Change,candidates:string[],reason:Violation['reason'])=>{
   // A shared repository deliberately does not treat every harmless source/tool side effect as an OS-level write violation.
   // Protected paths, cross-scope moves and actual writer overlap remain fail-closed.
   if(reason==='outside_all_claims'&&!hardProtectedPath(ch.path))report.advisory.push({...ch,candidates,reason});else report.violations.push({...ch,candidates,reason});
  };
  for(const ch of changes){
   const o=owners.get(ch.path)!;const candidates=writers.map(w=>w.key);
   const moveReason=moveReasons.get(ch.path);if(moveReason){issue(ch,[...new Set([...o.map(x=>x.key),settling])],moveReason);continue;}
   if(o.length===0){const readers=running.filter(a=>!a.write&&a.claims.some(c=>covers(c,ch.path))).map(a=>a.key);issue(ch,readers.length?readers:candidates,readers.length?'read_only_node':'outside_all_claims');continue;}
   if(o.length>1){issue(ch,o.map(x=>x.key),'ambiguous_owner');continue;}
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

/** Paths that remain hard boundaries even in the shared-repository model. */
export function hardProtectedPath(path:string):boolean{
 const parts=path.split('/').filter(Boolean);
 if(!parts.length||parts.some(p=>p==='.'||p==='..')||parts.includes('.git'))return true;
 const protectedDirs=new Set(['.ssh','.gnupg','.aws','.gemini','.codex','.claude','credentials','secrets']);
 if(parts.slice(0,-1).some(p=>protectedDirs.has(p.toLowerCase())))return true;
 return /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|kdbx|jks|keystore|gpg|asc))$/i.test(parts.at(-1)!);
}
export const listTree=(root:string):string[]=>{const out:string[]=[];const walk=(d:string,rel:string)=>{for(const e of readdirSync(d,{withFileTypes:true})){const r=rel?rel+'/'+e.name:e.name;if(e.isDirectory())walk(join(d,e.name),r);else out.push(r);}};walk(root,'');return out;};
