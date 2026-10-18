import {lstatSync,realpathSync,readdirSync} from 'node:fs';
import {isAbsolute,join,relative,sep,posix} from 'node:path';

/** A write/read claim of a node on part of the project tree. `path` is project-root-relative (posix), '*' = the whole project. */
export type Claim={path:string;/** the scope could not be resolved safely (e.g. a symlink leaving the project): it conflicts with everything */exclusive:boolean;note?:string};
export const overlapsPath=(a:string,b:string)=>a==='*'||b==='*'||a===b||a.startsWith(b+'/')||b.startsWith(a+'/');

/**
 * Canonical form of a scope. Symlinked path components are resolved (so two scopes that reach the same file through a link
 * conflict); a link that leaves the project makes the claim exclusive.
 */
export function canonicalClaim(root:string,scope:string):Claim{
 if(scope==='*')return {path:'*',exclusive:false};
 const realRoot=realpathSync(root);const parts=scope.split('/').filter(Boolean);
 let current=realRoot;let i=0;
 for(;i<parts.length;i++){
  const next=join(current,parts[i]!);let st;try{st=lstatSync(next);}catch{break;}// first missing component: the rest cannot be a link
  if(st.isSymbolicLink()){let target:string;try{target=realpathSync(next);}catch{return {path:scope,exclusive:true,note:`dangling symlink at ${parts.slice(0,i+1).join('/')}`};}
   const rel=relative(realRoot,target);if(rel.startsWith('..')||isAbsolute(rel))return {path:scope,exclusive:true,note:`symlink ${parts.slice(0,i+1).join('/')} leaves the project`};
   current=target;continue;}
  current=next;
 }
 const base=relative(realRoot,current).split(sep).join('/');
 const rest=parts.slice(i).join('/');
 const path=posix.normalize([base,rest].filter(Boolean).join('/')||'.');
 return {path:path==='.'?'*':path,exclusive:false};
}
export const claimsOverlap=(a:Claim,b:Claim)=>a.exclusive||b.exclusive||overlapsPath(a.path,b.path);

export type Active={key:string;write:boolean;claims:Claim[];startedAt:number};
/** First active entry that cannot run together with `candidate` (write/write and read/write overlaps conflict; read/read does not). */
export function conflictWith(active:Iterable<Active>,candidate:{key:string;write:boolean;claims:Claim[]}):Active|null{
 for(const a of active){if(a.key===candidate.key)continue;if(!a.write&&!candidate.write)continue;
  if(a.claims.some(x=>candidate.claims.some(y=>claimsOverlap(x,y))))return a;}
 return null;
}

export type Manifest=Record<string,string>;
export type Change={path:string;change:'added'|'modified'|'deleted'};
export type Violation=Change&{/** nodes that could have produced the change; empty = no running node's claim covers it */candidates:string[];reason:'outside_all_claims'|'read_only_node'|'cross_scope_move'|'ambiguous_owner'};
export type SettleReport={accepted:Change[];deferred:Change[];violations:Violation[];ambiguous:boolean};

export const diffManifests=(a:Manifest,b:Manifest):Change[]=>[...new Set([...Object.keys(a),...Object.keys(b)])].filter(p=>a[p]!==b[p]).sort().map(p=>({path:p,change:a[p]===undefined?'added' as const:b[p]===undefined?'deleted' as const:'modified' as const}));
const covers=(c:Claim,path:string)=>c.exclusive||c.path==='*'||path===c.path||path.startsWith(c.path+'/');

/**
 * Accepted project state shared by concurrently running nodes. A global before/after comparison cannot tell WHICH node (or which
 * outside actor) changed a file while several run, so ownership is derived from the claims of the nodes that were running:
 *  - a change inside exactly one running writer's claim belongs to that writer (claims of concurrent writers never overlap);
 *  - a change inside several/none of the claims, or only inside a read-only node's claim, has no provable owner -> violation;
 *  - a file that disappeared from one owner's claim and (same mode+content) appeared in another's is a cross-scope move -> violation.
 * Changes owned by a node that is still running are deferred (they are accepted when that node settles), never attributed to the completer.
 */
export class Ledger{
 constructor(private base:Manifest){}
 get snapshot():Manifest{return this.base;}
 /** `running` includes the node that is settling. `settling` = that node's key. */
 settle(current:Manifest,running:Active[],settling:string):SettleReport{
  const report:SettleReport={accepted:[],deferred:[],violations:[],ambiguous:false};
  const changes=diffManifests(this.base,current);const writers=running.filter(a=>a.write);
  const owners=new Map<string,Active[]>();
  for(const ch of changes)owners.set(ch.path,writers.filter(w=>w.claims.some(c=>covers(c,ch.path))));
  // cross-scope moves: identical content disappearing under one owner and appearing under another
  const deleted=changes.filter(c=>c.change==='deleted'),added=changes.filter(c=>c.change==='added');
  const movedPaths=new Set<string>();
  for(const d of deleted)for(const a of added){if(this.base[d.path]!==current[a.path])continue;const od=owners.get(d.path)??[],oa=owners.get(a.path)??[];
   const same=od.length===1&&oa.length===1&&od[0]!.key===oa[0]!.key;if(!same){movedPaths.add(d.path);movedPaths.add(a.path);}}
  for(const ch of changes){
   const o=owners.get(ch.path)!;const candidates=writers.map(w=>w.key);
   if(movedPaths.has(ch.path)){report.violations.push({...ch,candidates:[...new Set([...o.map(x=>x.key),settling])],reason:'cross_scope_move'});continue;}
   if(o.length===0){const readers=running.filter(a=>!a.write&&a.claims.some(c=>covers(c,ch.path))).map(a=>a.key);report.violations.push({...ch,candidates:readers.length?readers:candidates,reason:readers.length?'read_only_node':'outside_all_claims'});continue;}
   if(o.length>1){report.violations.push({...ch,candidates:o.map(x=>x.key),reason:'ambiguous_owner'});continue;}
   if(o[0]!.key===settling)report.accepted.push(ch);else report.deferred.push(ch);
  }
  report.ambiguous=report.violations.some(v=>v.reason!=='read_only_node'||v.candidates.length!==1)&&running.length>1;
  return report;
 }
 /** Accepts the settling node's changes into the baseline (violations and other nodes' in-flight changes stay untouched). */
 absorb(current:Manifest,accepted:Change[]){const next={...this.base};for(const c of accepted){if(c.change==='deleted')delete next[c.path];else next[c.path]=current[c.path]!;}this.base=next;}
 /** Re-bases onto a verified-clean state (e.g. after the user resolved a violation). */
 reset(m:Manifest){this.base={...m};}
}
export const listTree=(root:string):string[]=>{const out:string[]=[];const walk=(d:string,rel:string)=>{for(const e of readdirSync(d,{withFileTypes:true})){const r=rel?rel+'/'+e.name:e.name;if(e.isDirectory())walk(join(d,e.name),r);else out.push(r);}};walk(root,'');return out;};
