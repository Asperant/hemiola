import {parseScope,covers} from '../scope-pattern.js';
/**
 * Deterministic scope closure for package-manager side effects. A writer that owns a dependency MANIFEST necessarily runs the package manager (to install the compiler, to build, to test), and
 * the package manager writes its LOCKFILE next to the manifest. The lockfile is a real project artifact (never "generated output": it is committed and judged by claims like any other file),
 * so it must be inside the claims of the node that owns the manifest — decided BEFORE the node starts, not discovered afterwards as a violation that every retry would reproduce.
 *
 * The mapping is a small explicit table. Only a plain LITERAL manifest scope gets a companion (the same directory, the companion's name): wildcard scopes, directory scopes and anything else
 * are never widened, and a companion already covered by one of the node's scopes is not added. Overlap with another node's claim is not special-cased here: the scheduler's ordinary
 * conflict rules then serialise the two writers.
 */
export const COMPANIONS:readonly {manifest:string;companions:readonly string[]}[]=[
 {manifest:'package.json',companions:['package-lock.json']},
];
const PLAIN=/^(?:[A-Za-z0-9._@+-]+\/)*[A-Za-z0-9._@+-]+$/;
/** Is this path one of the table's companion files (a package-manager by-product such as the lockfile)? */
export const isCompanionFile=(path:string):boolean=>COMPANIONS.some(c=>c.companions.includes(path.slice(path.lastIndexOf('/')+1)));
/** The companion scopes a node with these write scopes should also own (empty when none). */
export function companionScopes(scopes:readonly string[]):string[]{
 const out:string[]=[];
 const owned=(path:string,list:readonly string[])=>list.some(s=>{const p=parseScope(s,{access:'write',allowWhole:true});return p.ok&&covers(p.scope,path);});
 for(const s of scopes){
  if(typeof s!=='string'||!PLAIN.test(s)||s.split('/').some(seg=>seg==='.'||seg==='..'))continue;
  const i=s.lastIndexOf('/');const dir=i<0?'':s.slice(0,i+1);const name=s.slice(i+1);
  const row=COMPANIONS.find(c=>c.manifest===name);if(!row)continue;
  for(const c of row.companions){
   const path=dir+c;
   if(!out.includes(path)&&!owned(path,[...scopes,...out]))out.push(path);
  }
 }
 return out;
}
