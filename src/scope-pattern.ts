/**
 * File-scope grammar, shared by EVERY consumer of a scope (plan validation, expansion envelope, scheduler/locks, ledger ownership, batch scope check).
 * One implementation means authorization, locking and overlap detection cannot disagree.
 *
 * A scope is a project-root-relative posix path. Without `*`/`?` it is a LITERAL: that path and everything beneath it (unchanged behaviour), or `*` for the
 * whole project. With `*`/`?` it is a bounded PATTERN:
 *   `*`   any run of characters inside ONE path segment (never `/`)        `?`   exactly one character inside one segment
 *   `**`  as a WHOLE segment: zero or more directories
 * Nothing else is special (no `[]`, `{}`, `!`, `\`): a pattern containing them is rejected as ambiguous.
 *
 * Semantics (deterministic; no regular expressions, no backtracking blow-up, every input is length/segment bounded):
 *  - a path is covered when some leading run of its segments matches the whole pattern (a matched directory covers its subtree, as a literal directory does;
 *    for patterns that subtree never extends into the protected names below);
 *  - wildcards never match a name starting with `.` unless the pattern segment itself starts with a literal `.` (so `src/*` never grants `src/.env`);
 *  - wildcards never match the protected names `.git`, `node_modules`, `.cache`, `.venv`;
 *  - PROTECTED PATHS, two tiers. (1) NO WRITE AUTHORITY: a WRITE scope (the default) may not contain `.git` or `node_modules` as ANY path component, literal or
 *    pattern (`.git`, `.git/hooks`, `pkg/node_modules/x`, `.GIT`): version-control metadata and dependency trees are never granted to an agent by a plan, and the
 *    orchestrator's own Git manager (not an agent) is unaffected. (2) TOOL SCRATCH AREAS `.cache` and `.venv` stay nameable as LITERAL scopes (real plans need
 *    `.cache/uv`, `.cache/pip` for their QA tooling) but, like every protected name, are never reached by a wildcard and never covered IMPLICITLY: no scope —
 *    project-wide `*` and plain directory scopes included — covers a path beneath a protected name that the scope did not itself name. A READ-ONLY node's scope is
 *    only a scheduling claim (it authorizes no write), so {access:'read'} keeps the lexical grammar without tier 1;
 *  - the first segment must contain a literal character and the last segment must not be `**`, so no pattern is project-wide or an alias for a directory.
 *
 * Overlap is conservative (two scopes are disjoint only when provably so) and containment (`within`) is sound but incomplete: whenever either answer cannot
 * be established the safe answer is given (overlap / not contained).
 */
export const MAX_SCOPE_CHARS=256;
export const MAX_SEGMENTS=16;
export const MAX_WILDCARD_SEGMENTS=4;
export const MAX_DOUBLESTAR_SEGMENTS=2;
export const PROTECTED_NAMES:ReadonlySet<string>=new Set(['.git','node_modules','.cache','.venv']);

export type Seg={k:'lit';t:string}|{k:'glob';t:string}|{k:'any'};
export type Compiled={raw:string;/** project-root-relative segments; empty = the whole project */segs:Seg[];/** true when `raw` used wildcards */pattern:boolean};
export type Parsed={ok:true;scope:Compiled}|{ok:false;reason:string};

const WILD=/[*?]/;
/** Compared case-insensitively: the supported platform is Linux (case-sensitive), but a case-folding or foreign filesystem mounted under the project would alias `.GIT` to `.git`. */
const PROTECTED_LOWER:ReadonlySet<string>=new Set([...PROTECTED_NAMES].map(n=>n.toLowerCase()));
export const isProtectedName=(n:string)=>PROTECTED_LOWER.has(n.toLowerCase());
/** Tier 1: names no plan may grant write authority over (version-control metadata, dependency trees). Subset of {@link PROTECTED_NAMES}. */
export const NO_WRITE_AUTHORITY_NAMES:ReadonlySet<string>=new Set(['.git','node_modules']);
export const isNoWriteAuthorityName=(n:string)=>NO_WRITE_AUTHORITY_NAMES.has(n.toLowerCase());
const isDot=(n:string)=>n.charCodeAt(0)===46;
const lit=(t:string):Seg=>({k:'lit',t});

/**
 * Parses and validates one scope. `prefix` (a trusted, already-canonical project-relative directory such as the task's sub-directory) is prepended as LITERAL
 * segments whatever characters it contains. `allowWhole` = whether the bare `*` (whole project) is acceptable here.
 */
export function parseScope(raw:unknown,opts:{prefix?:string;allowWhole?:boolean;/** 'write' (default): fail closed on protected path components. 'read': scheduling claim of a read-only node. */access?:'write'|'read'}={}):Parsed{
 const prefix=(opts.prefix??'').split('/').filter(Boolean).map(lit);
 if(typeof raw!=='string')return {ok:false,reason:'a scope must be a string'};
 if(raw==='*'){return opts.allowWhole===false?{ok:false,reason:"the whole-project scope '*' is not allowed here; name explicit relative paths"}:{ok:true,scope:{raw,segs:prefix,pattern:false}};}
 if(raw.startsWith('/'))return {ok:false,reason:'absolute paths are not allowed'};
 const parts=raw.split('/');
 const bad=parts.find(p=>p===''||p==='.'||p==='..');
 if(bad!==undefined)return {ok:false,reason:bad===''?'empty path segment (leading, trailing or doubled slash)':`'${bad}' path segment is not allowed (traversal or no-op)`};
 if(!WILD.test(raw)){// literal scope: the historical rules, plus protected components and control characters (a newline would otherwise reach the agent prompt and the event log verbatim)
  if(opts.access!=='read'){const prot=parts.find(isNoWriteAuthorityName);if(prot!==undefined)return {ok:false,reason:`a write scope may not contain the protected path component '${prot}' (version-control metadata and dependency trees are never granted to agents by a plan; the orchestrator manages them itself)`};}
  if(/[\u0000-\u001f\u007f]/.test(raw))return {ok:false,reason:'scope contains control characters'};
  return {ok:true,scope:{raw,segs:[...prefix,...parts.map(lit)],pattern:false}};
 }
 // ---- pattern ----
 if(raw.length>MAX_SCOPE_CHARS)return {ok:false,reason:`pattern is longer than ${MAX_SCOPE_CHARS} characters`};
 if(parts.length>MAX_SEGMENTS)return {ok:false,reason:`pattern has more than ${MAX_SEGMENTS} path segments`};
 if(/[\u0000-\u001f\u007f]/.test(raw))return {ok:false,reason:'pattern contains control characters'};
 const unsupported=/[\\[\]{}]/.exec(raw);
 if(unsupported)return {ok:false,reason:`'${unsupported[0]}' cannot be combined with wildcards (only '*', '?' and a whole-segment '**' are supported)`};
 if(raw.startsWith('!'))return {ok:false,reason:"a leading '!' (negation) is not supported"};
 const segs:Seg[]=[];let wild=0,stars=0;
 for(const p of parts){
  if(p==='**'){segs.push({k:'any'});wild++;stars++;continue;}
  if(p.includes('**'))return {ok:false,reason:`'**' must be a whole path segment (found in '${p}')`};
  if(WILD.test(p)){segs.push({k:'glob',t:p});wild++;continue;}
  if(opts.access!=='read'&&isProtectedName(p))return {ok:false,reason:`a pattern may not reach into the protected name '${p}'`};
  segs.push(lit(p));
 }
 if(segs[0]!.k==='any'||(segs[0]!.k==='glob'&&!/[^*?]/.test((segs[0] as {t:string}).t)))return {ok:false,reason:'the first path segment must contain a literal character, otherwise the pattern spans the whole project'};
 if(segs[segs.length-1]!.k==='any')return {ok:false,reason:"a trailing '**' is redundant; name the directory itself"};
 for(let i=1;i<segs.length;i++)if(segs[i]!.k==='any'&&segs[i-1]!.k==='any')return {ok:false,reason:"consecutive '**' segments are ambiguous"};
 if(wild>MAX_WILDCARD_SEGMENTS)return {ok:false,reason:`pattern has more than ${MAX_WILDCARD_SEGMENTS} wildcard segments`};
 if(stars>MAX_DOUBLESTAR_SEGMENTS)return {ok:false,reason:`pattern has more than ${MAX_DOUBLESTAR_SEGMENTS} '**' segments`};
 return {ok:true,scope:{raw,segs:[...prefix,...segs],pattern:true}};
}
/** Message for a rejected scope. Keeps the historical "Unsafe scope" wording so failure classification is unchanged. */
export const scopeError=(raw:unknown,reason:string,kind='scope')=>`Unsafe ${kind} ${JSON.stringify(typeof raw==='string'?raw.slice(0,120):String(raw))}: ${reason}`;

// ---------------------------------------------------------------- canonicalization
/** Rewrites applied by {@link canonicalizeScope}; each one maps a REJECTED spelling onto an accepted scope that authorizes exactly the same paths. */
export type ScopeRule='trailing_slash'|'trailing_globstar';
const PROBE='x*';
/**
 * Deterministic, narrowly scoped normalization of the two scope spellings a planner writes naturally for "this directory" but {@link parseScope} rejects:
 *  - `a/`   -> `a`   (a trailing slash names the same directory),
 *  - `a/**` -> `a`   (a trailing whole-segment `**` is subtree closure, which every scope already has: "a trailing '**' is redundant; name the directory itself").
 * Deliberately NOT normalized (they stay rejected by the earlier safe-scope policy): leading `./`, doubled slashes, `.`/`..` segments, absolute paths.
 * The `a/**` rewrite additionally requires that the PREFIX would be accepted as the parent of a wildcard segment (`a/x*`): that re-applies every
 * pattern-only rule (protected names such as `.git`/`node_modules` may not be named, the first segment needs a literal character, segment limits), so
 * `.git/**`, `node_modules/**`, a bare `**`, a wildcard-only first segment, two consecutive `**`, absolute paths and traversal stay REJECTED. Nothing resolves symlinks
 * here: escaping links are still caught by the claim/ledger checks at execution time, for the canonical scope exactly as before.
 * A scope that is already valid is returned untouched (never "improved"), and a scope that cannot be normalized safely is returned untouched so the
 * validator reports the original error.
 */
export function canonicalizeScope(raw:unknown):{scope:unknown;rules:ScopeRule[]}{
 if(typeof raw!=='string'||parseScope(raw).ok)return {scope:raw,rules:[]};
 let s=raw;const rules:ScopeRule[]=[];
 if(s.length>1&&/\/+$/.test(s)){s=s.replace(/\/+$/,'');rules.push('trailing_slash');}
 if(s.endsWith('/**')&&s.length>3){
  const prefix=s.slice(0,-3);
  if(parseScope(prefix).ok&&parseScope(prefix+'/'+PROBE).ok){s=prefix;rules.push('trailing_globstar');}
 }
 return rules.length&&parseScope(s).ok?{scope:s,rules}:{scope:raw,rules:[]};
}
const cache=new Map<string,Compiled|null>();
/** Cached parse for string-only callers; unparseable scopes yield null (callers fail closed). The cache is bounded. */
export function compile(raw:string):Compiled|null{
 const hit=cache.get(raw);if(hit!==undefined)return hit;
 const p=parseScope(raw);const v=p.ok?p.scope:null;
 if(cache.size>=2048)cache.clear();cache.set(raw,v);return v;
}

// ---------------------------------------------------------------- matching
/** Glob (`*`, `?`) against one name; iterative with single-star backtracking: O(pattern*name), no recursion. */
export function globMatch(pat:string,name:string):boolean{
 let p=0,n=0,star=-1,mark=0;
 while(n<name.length){
  if(p<pat.length&&(pat[p]==='?'||(pat[p]!=='*'&&pat[p]===name[n]))){p++;n++;}
  else if(p<pat.length&&pat[p]==='*'){star=p++;mark=n;}
  else if(star>=0){p=star+1;n=++mark;}
  else return false;
 }
 while(p<pat.length&&pat[p]==='*')p++;
 return p===pat.length;
}
/** Does one path segment satisfy a pattern segment (dot and protected-name rules included)? */
export function segMatches(seg:Seg,name:string):boolean{
 if(seg.k==='lit')return name===seg.t;
 if(PROTECTED_NAMES.has(name))return false;
 if(seg.k==='any')return !isDot(name);
 if(isDot(name)&&!seg.t.startsWith('.'))return false;
 return globMatch(seg.t,name);
}
/** Is `path` (project-root-relative, posix) inside the scope? A leading run of the path must match every pattern segment. */
export function covers(s:Compiled,path:string):boolean{
 const p=path.split('/');
 if(s.segs.length===0)return !p.some(isProtectedName);// project-wide: everything except protected areas
 let cur=new Set<number>([0]);
 for(const seg of s.segs){
  const next=new Set<number>();
  for(const j of cur){
   if(seg.k==='any'){next.add(j);for(let k=j;k<p.length&&segMatches(seg,p[k]!);)next.add(++k);}
   else if(j<p.length&&segMatches(seg,p[j]!))next.add(j+1);
  }
  if(!next.size)return false;cur=next;
 }
 // Subtree closure never reaches into a protected name (.git, node_modules, .cache, .venv): those areas are excluded from the project manifest, so they are
 // neither tracked nor authorized by ANY scope — a literal directory and the project-wide `*` included (accessibility of such a path on disk is a different
 // matter; see docs/safe-scope-patterns.md). Components the scope itself matched are not examined: a read-only claim may name one deliberately.
 for(const j of cur)if(!p.slice(j).some(isProtectedName))return true;
 return false;
}

// ---------------------------------------------------------------- overlap
/** May two glob segments match a common name? Over-approximation (dot/protected exclusions are ignored except the unambiguous literal-dot case). */
function globIntersect(a:string,b:string):boolean{
 if(a.startsWith('.')&&WILD.test(b[0]!))return false;
 if(b.startsWith('.')&&WILD.test(a[0]!))return false;
 const memo=new Map<number,boolean>();
 const f=(i:number,j:number):boolean=>{
  const key=i*(b.length+1)+j;const m=memo.get(key);if(m!==undefined)return m;
  let r=false;
  if(i===a.length&&j===b.length)r=true;
  else if(i<a.length&&a[i]==='*')r=f(i+1,j)||(j<b.length&&f(i,j+1));
  else if(j<b.length&&b[j]==='*')r=f(i,j+1)||(i<a.length&&f(i+1,j));
  else if(i<a.length&&j<b.length)r=(a[i]==='?'||b[j]==='?'||a[i]===b[j])&&f(i+1,j+1);
  memo.set(key,r);return r;
 };
 return f(0,0);
}
const dirLike=(s:Seg)=>s.k==='any'||(s.k==='lit'?!isDot(s.t)&&!PROTECTED_NAMES.has(s.t):!s.t.startsWith('.'));
function segIntersect(x:Seg,y:Seg):boolean{
 if(x.k==='any'&&y.k==='any')return true;
 if(x.k==='any')return dirLike(y);
 if(y.k==='any')return dirLike(x);
 if(x.k==='lit'&&y.k==='lit')return x.t===y.t;
 if(x.k==='lit')return segMatches(y,x.t);
 if(y.k==='lit')return segMatches(x,y.t);
 return globIntersect(x.t,y.t);
}
/**
 * Can any path be covered by both scopes? Equivalent to: some path matched by one scope is a prefix of (or equal to) a path matched by the other
 * (coverage is subtree-closed). Decided on the product automaton of the two segment lists; at most (16+prefix)^2 states.
 */
export function overlap(a:Compiled,b:Compiled):boolean{
 const A=a.segs,B=b.segs;if(!A.length||!B.length)return true;
 const seen=new Set<number>();const stack:[number,number][]=[[0,0]];let steps=0;
 while(stack.length){
  const [i,j]=stack.pop()!;
  if(i>=A.length||j>=B.length)return true;
  const key=i*(B.length+1)+j;if(seen.has(key))continue;seen.add(key);
  if(++steps>20000)return true;// unreachable for bounded inputs; fail closed
  const x=A[i]!,y=B[j]!;
  if(x.k==='any')stack.push([i+1,j]);
  if(y.k==='any')stack.push([i,j+1]);
  if(segIntersect(x,y))stack.push([x.k==='any'?i:i+1,y.k==='any'?j:j+1]);
 }
 return false;
}
/** Scope strings; a scope that does not parse is treated as overlapping everything (never as disjoint). */
export function scopesOverlap(a:string,b:string):boolean{
 if(a==='*'||b==='*')return true;
 const x=compile(a),y=compile(b);return !x||!y||overlap(x,y);
}

// ---------------------------------------------------------------- containment
const subsumes=(e:Seg,c:Seg):boolean=>{
 if(e.k==='lit')return c.k==='lit'&&c.t===e.t;
 if(e.k==='any')return false;
 if(c.k==='lit')return segMatches(e,c.t);
 if(c.k==='any')return false;
 if(e.t===c.t)return true;
 if(e.t==='*')return !c.t.startsWith('.');
 const star=e.t.indexOf('*');// `PREFIX*` with a wildcard-free PREFIX covers every glob that starts with that same literal PREFIX
 return star===e.t.length-1&&!e.t.includes('?')&&c.t.startsWith(e.t.slice(0,-1));
};
/**
 * Is every path covered by `cand` also covered by `env`? Sound but incomplete: true only when provable (literal directory envelopes, identical or
 * obviously narrower patterns); a candidate that cannot be shown to stay inside the envelope is NOT within it.
 */
export function within(cand:Compiled,env:Compiled):boolean{
 const E=env.segs,C=cand.segs;if(!E.length)return true;if(!C.length)return false;
 const memo=new Map<number,boolean>();
 const sub=(i:number,j:number):boolean=>{
  if(i>=E.length)return true;if(j>=C.length)return false;
  const key=i*(C.length+1)+j;const m=memo.get(key);if(m!==undefined)return m;
  const e=E[i]!,c=C[j]!;
  const r=e.k==='any'?(sub(i+1,j)||(dirLike(c)&&sub(i,j+1))):(subsumes(e,c)&&sub(i+1,j+1));
  memo.set(key,r);return r;
 };
 return sub(0,0);
}
export function scopeWithin(cand:string,env:string):boolean{
 if(env==='*')return true;if(cand==='*')return false;
 const c=compile(cand),e=compile(env);return !!c&&!!e&&within(c,e);
}
