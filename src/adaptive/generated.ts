import {existsSync,lstatSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
/**
 * Generated output: NEW files that the repository's own `.gitignore` says are not source (compiler output such as `dist-test/`, caches, coverage, reports…).
 * The project manifest deliberately tracks Git-ignored files too (an existing ignored file such as `.env` stays protected), so an agent that merely compiles or
 * tests its work would otherwise be accused of writing outside its scope. This module decides, conservatively and without running anything, which ADDED paths are
 * such output. It is a pure reader of `.gitignore` files:
 *  - only files that were NOT in the accepted baseline are ever classified (changes to files that existed are always judged by the claims);
 *  - only `.gitignore` files that are byte-identical to the accepted baseline count — an agent cannot widen the ignore rules and use them in the same breath;
 *  - the project must be a Git working tree (a `.gitignore` means nothing elsewhere);
 *  - only regular files; links, protected areas and credential-like names are never output;
 *  - any pattern this reader does not fully understand is skipped (an unsupported negation disables classification altogether), so a mistake errs towards "violation".
 */
type Rule={dir:string;negate:boolean;dirOnly:boolean;anchored:boolean;re:RegExp};
const MAX_GITIGNORE_FILES=64,MAX_GITIGNORE_BYTES=256*1024,MAX_RULES=2000;
export const MAX_GENERATED_PATHS=5000;

/** Names whose content is credentials or tooling state: never "generated output", whatever the ignore rules say. */
const SENSITIVE_DIRS=new Set(['.git','.ssh','.gnupg','.aws','.kube','.docker','.azure','.config','.password-store','node_modules']);
const SENSITIVE_FILE=/^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|kdbx|jks|keystore|gpg|asc))$/i;
export function sensitiveGeneratedPath(rel:string):boolean{
 const parts=rel.split('/').filter(Boolean);
 if(!parts.length||parts.some(p=>p==='..'||p==='.'))return true;
 if(parts.slice(0,-1).some(p=>SENSITIVE_DIRS.has(p)))return true;
 return SENSITIVE_FILE.test(parts[parts.length-1]!)||parts[parts.length-1]==='.git';
}

/** One gitignore glob as a regular expression over a '/'-separated path; null = not understood (the caller skips the pattern). */
function globToRegExp(glob:string):RegExp|null{
 let re='',i=0;const n=glob.length;
 while(i<n){
  const c=glob[i]!;
  if(c==='\\'){if(i+1>=n)return null;re+=glob[i+1]!.replace(/[.*+?^${}()|[\]\\\/]/g,'\\$&');i+=2;continue;}
  if(c==='*'){
   if(glob[i+1]==='*'){
    const before=i===0||glob[i-1]==='/',after=i+2>=n||glob[i+2]==='/';
    if(!before||!after)return null;// `a**b` is not a documented form
    if(i+2>=n){re+='.*';i+=2;continue;}// trailing `/**`: everything below
    re+='(?:.*/)?';i+=3;continue;// `**/`: zero or more directories
   }
   re+='[^/]*';i++;continue;
  }
  if(c==='?'){re+='[^/]';i++;continue;}
  if(c==='['){
   const end=glob.indexOf(']',i+2);if(end<0)return null;
   let body=glob.slice(i+1,end);if(body.includes('['))return null;
   if(body[0]==='!')body='^'+body.slice(1);
   if(body.includes('\\'))return null;
   re+='['+body.replace(/\//g,'')+']';i=end+1;continue;
  }
  re+=c.replace(/[.+^${}()|\/]/g,'\\$&');i++;
 }
 try{return new RegExp('^'+re+'$');}catch{return null;}
}
export type Parsed={rules:Rule[];unsureNegation:boolean};
export function parseGitignore(text:string,dir:string):Parsed{
 const rules:Rule[]=[];let unsureNegation=false;
 for(let line of text.split('\n')){
  if(rules.length>=MAX_RULES)break;
  line=line.replace(/\r$/,'');
  if(!line||line.startsWith('#'))continue;
  let negate=false;
  if(line.startsWith('\\#')||line.startsWith('\\!'))line=line.slice(1);else if(line.startsWith('!')){negate=true;line=line.slice(1);}
  line=line.replace(/(?<!\\)\s+$/,'');if(!line)continue;
  let dirOnly=false;if(line.endsWith('/')){dirOnly=true;line=line.slice(0,-1);}
  if(!line){continue;}
  const anchored=line.includes('/');if(line.startsWith('/'))line=line.slice(1);
  const re=globToRegExp(line);
  if(!re){if(negate)unsureNegation=true;continue;}
  rules.push({dir,negate,dirOnly,anchored,re});
 }
 return {rules,unsureNegation};
}
/** Last matching rule wins (deeper files are listed after shallower ones); a path under an ignored directory is ignored and cannot be re-included. */
export function ignoredBy(rules:readonly Rule[],rel:string):boolean{
 const segs=rel.split('/');
 for(let i=1;i<=segs.length;i++){
  const isDir=i<segs.length;const prefix=segs.slice(0,i).join('/');let verdict:boolean|null=null;
  for(const r of rules){
   if(r.dir&&!prefix.startsWith(r.dir+'/'))continue;
   if(r.dirOnly&&!isDir)continue;
   const sub=r.dir?prefix.slice(r.dir.length+1):prefix;
   const subject=r.anchored?sub:sub.split('/').pop()!;
   if(r.re.test(subject))verdict=!r.negate;
  }
  if(verdict===true)return true;
 }
 return false;
}

/**
 * Which of the ADDED paths are generated output? `base` = the accepted baseline, `current` = the manifest now. Returns an empty set whenever anything is uncertain.
 * `already` = how many generated paths the task has tolerated so far (the total is bounded).
 */
export function classifyGenerated(root:string,base:Record<string,string>,current:Record<string,string>,added:readonly string[],already=0):Set<string>{
 const out=new Set<string>();
 if(!added.length||already>=MAX_GENERATED_PATHS)return out;
 if(!isGitWorkTree(root))return out;
 const files=[...new Set([...Object.keys(base),...Object.keys(current)])].filter(p=>p==='.gitignore'||p.endsWith('/.gitignore')).sort((a,b)=>a.split('/').length-b.split('/').length||(a<b?-1:1));
 if(files.length>MAX_GITIGNORE_FILES)return out;
 if(files.some(p=>base[p]!==current[p]))return out;// ignore rules that changed since the accepted state are not trusted yet
 const rules:Rule[]=[];
 for(const p of files){
  const abs=join(root,p);let text:string;
  try{const st=lstatSync(abs);if(!st.isFile()||st.size>MAX_GITIGNORE_BYTES)return out;text=readFileSync(abs,'utf8');}catch{return out;}
  const parsed=parseGitignore(text,p==='.gitignore'?'':dirname(p));
  if(parsed.unsureNegation)return out;
  rules.push(...parsed.rules);
 }
 if(!rules.length)return out;
 for(const p of added){
  if(out.size+already>=MAX_GENERATED_PATHS)break;
  if(sensitiveGeneratedPath(p))continue;
  if(!ignoredBy(rules,p))continue;
  try{if(!lstatSync(join(root,p)).isFile())continue;}catch{continue;}
  out.add(p);
 }
 return out;
}
function isGitWorkTree(root:string):boolean{
 let d=root;for(let i=0;i<32;i++){if(existsSync(join(d,'.git')))return true;const up=dirname(d);if(up===d)return false;d=up;}
 return false;
}
