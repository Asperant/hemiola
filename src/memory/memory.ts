import {execFileSync} from 'node:child_process';
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {basename,join,resolve} from 'node:path';
import type {Store} from '../queue/task-store.js';
import {createHash} from 'node:crypto';
import {redact} from '../security.js';

/**
 * Project and general technical memory on the existing SQLite store (no second database, no vector service).
 * Entries are curated, kind-tagged, source-linked and versioned: a newer fact with the same key supersedes the old one
 * but the old row stays as history. Retrieval is deterministic keyword scoring (idf-weighted overlap + kind weight + recency).
 */
export const PROJECT_KINDS=['purpose','architecture','decision','technology','constraint','completed','open_task','known_issue','test_result','important_file','next_step','task_result','note'] as const;
export type ProjectKind=typeof PROJECT_KINDS[number];
export type ProjectEntry={id:number;kind:ProjectKind;key:string;topic:string;content:string;source_task:string|null;verified:boolean;confidence:string|null;status:string;created_at:number;task_status:string|null};
export type GlobalEntry={id:number;topic:string;content:string;source:string|null;context:string|null;origin_project:string|null;verified:boolean;confidence:string|null;evidence:string|null;status:string;created_at:number;verified_at:number|null};

/** One identity per Git repository (any subdirectory maps to the repository root); otherwise the real path of the directory. */
export function projectKey(cwd:string):string{
 try{return realpathSync(execFileSync('git',['-C',cwd,'rev-parse','--show-toplevel'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000}).trim());}catch{/* not a repository */}
 try{return realpathSync(cwd);}catch{return resolve(cwd);}
}

// ---------------- screening (several independent layers; no single regex is trusted) ----------------
const entropy=(s:string)=>{const f=new Map<string,number>();for(const c of s)f.set(c,(f.get(c)||0)+1);let h=0;for(const n of f.values()){const p=n/s.length;h-=p*Math.log2(p);}return h;};
const SECRET_ASSIGN=/\b(pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|credential)\b\s*[:=]\s*(?!\[REDACTED\])\S+/i;
const EMAIL=/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const BLOCKS=/-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE|PGP)|\bssh-(?:rsa|ed25519)\s+AAAA|\bAKIA[0-9A-Z]{16}\b|:\/\/[^\s/:@]+:[^\s/@]+@/;
export type Screen={ok:true;text:string;redacted:boolean}|{ok:false;reason:string};
/** Layered: (1) known-secret redaction, (2) structural markers (keys, emails, URL credentials, assignments), (3) entropy of long tokens, (4) for general memory: private paths and the origin project's own path/name. */
export function screenText(text:string,opts:{general?:boolean;originProject?:string}={}):Screen{
 const sanitized=redact(text);const redacted=sanitized!==text;
 if(BLOCKS.test(sanitized))return {ok:false,reason:'contains key material, cloud credentials or credentials inside a URL'};
 if(EMAIL.test(sanitized))return {ok:false,reason:'contains an e-mail address'};
 if(SECRET_ASSIGN.test(sanitized))return {ok:false,reason:'contains a secret-style assignment'};
 // Task ids are UUIDs (looks random, is not a secret): excluded from the entropy layer only.
 for(const tok of sanitized.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,'ID').match(/[A-Za-z0-9+/=_-]{28,}/g)||[])if(/[A-Za-z]/.test(tok)&&/\d/.test(tok)&&entropy(tok)>=3.6)return {ok:false,reason:'contains a high-entropy token'};
 if(opts.general){
  if(redacted)return {ok:false,reason:'contains redacted secret material'};
  if(/(?:^|[\s"'(])\/(?:home|Users|root)\/[^\s]+/.test(sanitized))return {ok:false,reason:'contains a private home-directory path'};
  if(opts.originProject){const root=opts.originProject;const name=basename(root);if(sanitized.includes(root)||(name.length>=5&&new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\b`,'i').test(sanitized)))return {ok:false,reason:'is specific to the originating project (its path or name appears); general memory must be reusable'};}
 }
 return {ok:true,text:sanitized,redacted};
}

const STOP=new Set(['the','and','for','with','that','this','from','are','was','not','you','your','can','will','has','have','into','about','then','than','when','what','which','use','using','used','task','file','files','please','return','only']);
const tokens=(t:string)=>[...new Set(t.toLowerCase().split(/[^a-z0-9_]+/).filter(x=>x.length>=3&&!STOP.has(x)))];
const KIND_WEIGHT:Record<ProjectKind,number>={purpose:3,architecture:3,open_task:3,constraint:2.5,decision:2,known_issue:1.5,technology:1.5,next_step:1.5,test_result:1,important_file:.8,completed:.5,task_result:.3,note:.5};
const MANDATORY:ProjectKind[]=['purpose','architecture','open_task','constraint'];
const slug=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,80)||'entry';
const clip=(s:string,n:number)=>s.length>n?s.slice(0,n-1)+'…':s;

// ---------------- deterministic facts (no model call) ----------------
const SKIP_DIRS=new Set(['.git','node_modules','dist','build','coverage','.cache','.venv','venv','__pycache__','target','.next','.idea','.vscode']);
function readSmall(root:string,rel:string,max=65536):string|null{try{const full=join(root,rel);const st=lstatSync(full);if(!st.isFile())return null;return readFileSync(full,'utf8').slice(0,max);}catch{return null;}}
const clean=(t:string,n:number)=>t.replace(/\s+/g,' ').trim().slice(0,n);
export type DerivedFact={kind:ProjectKind;key:string;topic:string;content:string;source:string};
/**
 * Facts that can be read reliably and deterministically from the project's own files at the repository root: purpose (package/pyproject/Cargo
 * description, else the first README paragraph), technology (manifests), layout (top-level entries). Anything not present is simply absent —
 * nothing is inferred or invented. The result also says which facts are unknown.
 */
export function deriveProjectFacts(root:string):{facts:DerivedFact[];unknown:string[]}{
 const facts:DerivedFact[]=[];const unknown:string[]=[];
 const pkgText=readSmall(root,'package.json');let pkg:any=null;if(pkgText){try{pkg=JSON.parse(pkgText);}catch{pkg=null;}}
 const pyproject=readSmall(root,'pyproject.toml'),cargo=readSmall(root,'Cargo.toml'),gomod=readSmall(root,'go.mod'),req=readSmall(root,'requirements.txt');
 // purpose
 let purpose:{text:string;source:string}|null=null;
 if(pkg&&typeof pkg.description==='string'&&pkg.description.trim())purpose={text:pkg.description,source:'package.json description'};
 else{const d=/^\s*description\s*=\s*"([^"]{5,300})"/m.exec(pyproject??'')||/^\s*description\s*=\s*"([^"]{5,300})"/m.exec(cargo??'');if(d)purpose={text:d[1]!,source:pyproject&&/description/.test(pyproject)?'pyproject.toml description':'Cargo.toml description'};}
 if(!purpose){const readme=readSmall(root,'README.md')??readSmall(root,'README');if(readme){const para=readme.split(/\n\s*\n/).map(x=>x.trim()).find(x=>x&&!/^#/.test(x)&&!/^(\[!\[|!\[|<)/.test(x)&&x.length>=20);if(para)purpose={text:para,source:'README first paragraph'};}}
 if(purpose)facts.push({kind:'purpose',key:'purpose',topic:'project purpose',content:clean(purpose.text,300),source:purpose.source});else unknown.push('purpose');
 // technology
 const tech:string[]=[];
 if(pkg){const deps=Object.keys(pkg.dependencies||{}).slice(0,12),dev=Object.keys(pkg.devDependencies||{}).slice(0,12);tech.push(`Node.js project${pkg.engines?.node?` (engines.node ${pkg.engines.node})`:''}${deps.length?`; dependencies: ${deps.join(', ')}`:''}${dev.length?`; devDependencies: ${dev.join(', ')}`:''}${pkg.scripts?.test?`; test script: ${clean(String(pkg.scripts.test),80)}`:''}`);}
 if(readSmall(root,'tsconfig.json')!==null)tech.push('TypeScript (tsconfig.json present)');
 if(pyproject||req){const names=(req??'').split('\n').map(l=>/^([A-Za-z0-9_.-]+)/.exec(l.trim())?.[1]).filter(Boolean).slice(0,15);tech.push(`Python project${names.length?`; requirements: ${names.join(', ')}`:''}`);}
 if(cargo){const names=[...(/\[dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(cargo)?.[1]??'').matchAll(/^([A-Za-z0-9_-]+)\s*=/gm)].map(m=>m[1]).slice(0,12);tech.push(`Rust (Cargo)${names.length?`; dependencies: ${names.join(', ')}`:''}`);}
 if(gomod){const mod=/^module\s+(\S+)/m.exec(gomod)?.[1],gv=/^go\s+(\S+)/m.exec(gomod)?.[1];tech.push(`Go module${mod?` ${mod}`:''}${gv?` (go ${gv})`:''}`);}
 if(tech.length)facts.push({kind:'technology',key:'stack',topic:'technology stack',content:clean(tech.join(' | '),780),source:'project manifest files'});else unknown.push('technology');
 // layout (observed structure, not a claim about design intent)
 try{const names=readdirSync(root,{withFileTypes:true}).filter(d=>!SKIP_DIRS.has(d.name)&&!d.name.startsWith('.')).map(d=>d.isDirectory()?d.name+'/':d.name).sort();
  if(names.length)facts.push({kind:'architecture',key:'layout',topic:'top-level layout',content:clean(`Observed top-level layout: ${names.slice(0,40).join(', ')}`,780),source:'directory listing'});else unknown.push('architecture');}catch{unknown.push('architecture');}
 return {facts,unknown};
}
const CONSTRAINT=/\b(must not|must|never|do not|don't|only|without|always|at least|at most|no more than|zorunlu|asla|yalnızca|sadece|olmamalı|etme|yapma|kullanma|şart)\b/i;
/** Constraints the USER stated in the request: sentences carrying an explicit constraint marker (verbatim, capped). Nothing is paraphrased or invented. */
export function extractConstraints(prompt:string):string[]{
 return [...new Set(prompt.split(/(?<=[.!?\n])\s+/).map(x=>x.replace(/\s+/g,' ').trim()).filter(x=>x.length>=12&&x.length<=240&&CONSTRAINT.test(x)))].slice(0,3);
}

export class Memory {
 constructor(private store:Store){}
 private get db(){return this.store.db;}

 // ---------------- project memory ----------------
 /** Stores one curated entry. Identical current entries are not duplicated; a changed value for the same kind+key supersedes (history kept). */
 remember(project:string,e:{kind:ProjectKind;key?:string;topic?:string;content:string;source_task?:string|null;verified?:boolean;confidence?:string;task_status?:string}):{id:number|null;superseded:number[];rejected?:string}{
  if(!PROJECT_KINDS.includes(e.kind))return {id:null,superseded:[],rejected:'unknown memory kind'};
  const screen=screenText(e.content+' '+(e.topic||''));if(!screen.ok)return {id:null,superseded:[],rejected:screen.reason};
  const content=clip(screen.redacted?redact(e.content):e.content,800);const topic=redact(e.topic||e.kind);const key=slug(e.key??e.topic??e.kind);
  const same=this.db.prepare("SELECT id FROM project_memory WHERE project=? AND kind=? AND mem_key=? AND status='current' AND content=?").get(project,e.kind,key,content) as any;
  if(same)return {id:same.id,superseded:[]};
  return this.db.transaction(()=>{
   const id=Number(this.db.prepare('INSERT INTO project_memory(project,topic,content,source_task,verified,created_at,kind,mem_key,status,confidence,task_status) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(project,topic,content,e.source_task??null,+!!e.verified,Date.now(),e.kind,key,'current',screen.redacted?'redacted':e.confidence??null,e.task_status??null).lastInsertRowid);
   const old=this.db.prepare("SELECT id FROM project_memory WHERE project=? AND kind=? AND mem_key=? AND status='current' AND id<>?").all(project,e.kind,key,id) as any[];
   for(const o of old)this.db.prepare("UPDATE project_memory SET status='superseded',superseded_by=? WHERE id=?").run(id,o.id);
   return {id,superseded:old.map(o=>o.id as number)};
  })();
 }
 /** Legacy entry point kept for callers that pass a project path as key. */
 saveProject(project:string,topic:string,content:string,source:string,verified=false){return this.remember(projectKey(project),{kind:'note',topic,content,source_task:source,verified});}

 entries(project:string,opts:{status?:'current'|'superseded'|'all';kind?:ProjectKind;key?:string}={}):ProjectEntry[]{
  const where=['project=?'];const args:any[]=[project];
  if((opts.status??'current')!=='all'){where.push('status=?');args.push(opts.status??'current');}
  if(opts.kind){where.push('kind=?');args.push(opts.kind);}if(opts.key){where.push('mem_key=?');args.push(opts.key);}
  return (this.db.prepare(`SELECT id,kind,mem_key,topic,content,source_task,verified,confidence,status,created_at,task_status FROM project_memory WHERE ${where.join(' AND ')} ORDER BY id`).all(...args) as any[]).map(r=>({id:r.id,kind:(r.kind||'note') as ProjectKind,key:r.mem_key||'',topic:r.topic,content:r.content,source_task:r.source_task,verified:!!r.verified,confidence:r.confidence,status:r.status||'current',created_at:r.created_at,task_status:r.task_status}));
 }
 history(project:string,kind:ProjectKind,key:string){return this.entries(project,{status:'all',kind,key:slug(key)});}

 /** Relevance-ranked selection for a task. Purpose, architecture and open work are always included; the rest is scored against the task text. */
 select(project:string,query='',opts:{limit?:number;budgetChars?:number}={}):ProjectEntry[]{
  const limit=opts.limit??14,budget=opts.budgetChars??6000;const all=this.entries(project);if(!all.length)return [];
  const q=tokens(query);const docs=all.map(e=>({e,t:new Set(tokens(`${e.topic} ${e.key} ${e.content}`))}));
  const df=new Map<string,number>();for(const d of docs)for(const t of d.t)df.set(t,(df.get(t)||0)+1);
  const now=Date.now();
  const scored=docs.map(({e,t})=>{let overlap=0;for(const w of q)if(t.has(w))overlap+=Math.log(1+docs.length/(df.get(w)||1));
   const age=(now-e.created_at)/86400000;return {e,score:overlap*2+KIND_WEIGHT[e.kind]+(e.verified?.5:0)+.5*Math.exp(-age/30),overlap};});
  const picked=new Map<number,ProjectEntry>();
  for(const kind of MANDATORY)for(const s of scored.filter(x=>x.e.kind===kind).sort((a,b)=>b.score-a.score||b.e.id-a.e.id).slice(0,kind==='open_task'?4:kind==='constraint'?6:2))picked.set(s.e.id,s.e);
  let chars=[...picked.values()].reduce((n,e)=>n+e.content.length,0);
  const rest=scored.filter(x=>!picked.has(x.e.id)).sort((a,b)=>b.score-a.score||b.e.id-a.e.id);
  const relevant=rest.filter(x=>x.overlap>0||KIND_WEIGHT[x.e.kind]>=1.5);
  // Relevant items only; when nothing is relevant (e.g. no query) the best-scored few form a small baseline so a project is never "forgotten".
  const queue=relevant.length?relevant:rest.slice(0,4);
  for(const s of queue){if(picked.size>=limit||chars+s.e.content.length>budget)continue;picked.set(s.e.id,s.e);chars+=s.e.content.length;}
  return [...picked.values()].sort((a,b)=>a.id-b.id);
 }
 /** Prompt-ready JSON: relevant project entries + verified general knowledge; unverified/superseded items are never mixed in silently. */
 retrieve(cwd:string,query=''){
  const project=projectKey(cwd);const entries=this.select(project,query);
  const superseded=(this.db.prepare("SELECT COUNT(*) n FROM project_memory WHERE project=? AND status='superseded'").get(project) as any).n as number;
  return JSON.stringify({project:entries.map(e=>({kind:e.kind,key:e.key,content:e.content,source_task:e.source_task,verified:e.verified,confidence:e.confidence,recorded:new Date(e.created_at).toISOString().slice(0,10)})),supersededEntriesInHistory:superseded,general:this.retrieveGlobal(query).map(g=>({topic:g.topic,content:g.content,source:g.source,context:g.context,verifiedAt:g.verified_at?new Date(g.verified_at).toISOString().slice(0,10):null}))});
 }

 /** Curated end-of-task write. Never dumps history; failures are reported to the caller, never swallowed here. */
 recordTaskOutcome(cwd:string,task:{id:string;prompt:string},status:string,payload:any,changedFiles:string[]=[]):{written:number;rejected:string[];coverage:{derived:string[];unknown:string[];stated:string[]}}{
  const project=projectKey(cwd);let written=0;const rejected:string[]=[];const coverage:{derived:string[];unknown:string[];stated:string[]}={derived:[],unknown:[],stated:[]};
  const put=(e:Parameters<Memory['remember']>[1])=>{const r=this.remember(project,{source_task:task.id,task_status:status,...e});if(r.rejected)rejected.push(`${e.kind}:${r.rejected}`);else if(r.id!==null)written++;};
  const goal=clip(task.prompt.replace(/\s+/g,' '),240);
  const checks:any[]=Array.isArray(payload?.checksResult)?payload.checksResult:[];const allPass=checks.length>0&&checks.every(c=>c.ok);
  if(status==='COMPLETED'){
   put({kind:'task_result',key:task.id,topic:'task result',content:`Goal: ${goal} | Result: ${clip(String(payload?.result??'').replace(/\s+/g,' '),400)} | independent checks: ${payload?.validated?(allPass?'passed':'FAILED'):'none (unvalidated)'}${payload?.commit?` | commit ${String(payload.commit).slice(0,12)}`:''}`,verified:!!payload?.validated&&allPass});
   // Deterministic, non-invented project facts from the repository's own files and the user's stated constraints.
   const derived=deriveProjectFacts(project);coverage.derived=derived.facts.map(f=>f.kind);coverage.unknown=derived.unknown;
   for(const f of derived.facts)put({kind:f.kind,key:f.key,topic:f.topic,content:`${f.content} [derived from: ${f.source}]`,verified:false,confidence:'derived-from-project-files'});
   for(const c of extractConstraints(task.prompt))put({kind:'constraint',key:'c-'+createHash('sha1').update(c).digest('hex').slice(0,10),topic:'user constraint',content:`User stated: ${c}`,verified:false,confidence:'user-stated'});
   put({kind:'completed',key:slug(goal),topic:'completed work',content:`${goal}${payload?.commit?` (commit ${String(payload.commit).slice(0,12)})`:''}`,verified:!!payload?.validated&&allPass});
   if(checks.length)put({kind:'test_result',key:'latest',topic:'latest verification',content:`${new Date().toISOString().slice(0,10)}: ${checks.map(c=>`${[c.cmd,...(c.args||[])].join(' ').slice(0,80)} ${c.ok?'passed':'FAILED'}`).join('; ')}`,verified:true});
   for(const f of changedFiles.slice(0,15))put({kind:'important_file',key:f,topic:'changed file',content:`${f} changed by task ${task.id.slice(0,8)}: ${goal.slice(0,120)}`});
   if((payload?.repairs||0)>0)put({kind:'known_issue',key:'repair-'+task.id,topic:'verification needed repair',content:`Task "${goal.slice(0,120)}" initially failed independent verification and needed ${payload.repairs} repair round(s); check changes in this area carefully.`});
   for(const open of this.entries(project,{kind:'open_task'}).filter(o=>o.source_task===task.id))this.db.prepare("UPDATE project_memory SET status='superseded' WHERE id=?").run(open.id);
  }else if(['BLOCKED','FAILED','CANCELLED','PAUSED'].includes(status)){
   const nodes=Array.isArray(payload?.plan?.nodes)?payload.plan.nodes.length:0;
   put({kind:'open_task',key:task.id,topic:'open task',content:`${status}: ${goal} | phase ${payload?.phase??'unknown'}${payload?.error?` | reason: ${clip(String(payload.error),200)}`:''}${nodes?` | plan has ${nodes} node(s)`:''} | resume with: orchestrator retry ${task.id}`,verified:false});
  }
  // Decisions (and their rationales) stated in the plan output the orchestrator already has — structured, no extra model call, nothing invented.
  // (Only for completed tasks: the decisions of a plan that did not complete were not carried out.)
  // `decisions` ABSENT (the planner never answered the question) is different from `decisions: []` (the planner explicitly stated that the plan makes none).
  const planned=payload?.plan&&typeof payload.plan==='object'?payload.plan:null;
  const decisions=status==='COMPLETED'&&Array.isArray(planned?.decisions)?planned.decisions.slice(0,5):[];
  if(status==='COMPLETED'){
   if(!planned)coverage.unknown.push('decisions (no plan output was available)');
   else if(!('decisions' in planned)||planned.decisions===undefined||planned.decisions===null)coverage.unknown.push('decisions (the plan output has no decisions field: unknown, not "none")');
   else if(!Array.isArray(planned.decisions))coverage.unknown.push('decisions (the plan output has a malformed decisions field)');
   else if(!decisions.length)coverage.stated.push('decisions: the plan explicitly stated none');
  }
  for(const d of decisions)if(d&&typeof d.decision==='string'&&typeof d.key==='string'){
   const why=typeof d.rationale==='string'&&d.rationale.trim()?clip(d.rationale.trim(),400):null;if(!why)coverage.unknown.push(`decision rationale: ${slug(d.key)}`);
   put({kind:'decision',key:d.key,topic:'decision',content:`${clip(d.decision,400)} | rationale: ${why??'not stated in the plan output'}`,verified:false,confidence:'planner-stated (plan output)',task_status:status});
  }
  // The planner may propose durable facts; each is validated, screened and capped.
  const proposals=Array.isArray(payload?.plan?.memory)?payload.plan.memory.slice(0,5):[];
  for(const p of proposals)if(p&&['purpose','architecture','decision','technology','known_issue','next_step'].includes(p.kind)&&typeof p.content==='string')put({kind:p.kind,key:typeof p.key==='string'?p.key:p.kind,topic:p.kind,content:p.content+(typeof p.rationale==='string'&&p.rationale.trim()?` | rationale: ${clip(p.rationale,300)}`:''),verified:false,confidence:'planner-proposed',task_status:status});
  return {written,rejected,coverage};
 }

 // ---------------- general (cross-project) technical memory ----------------
 /** New general entries are UNVERIFIED. They become retrievable by other projects only after verifyGlobal*. */
 saveGlobal(topic:string,content:string,opts:{source:string;context?:string;originProject?:string}|string):number{
  const o=typeof opts==='string'?{source:opts}:opts;
  if(!o.source||!o.source.trim())throw new Error('General memory requires a source');
  for(const [label,text] of [['topic',topic],['content',content],['source',o.source],['context',o.context||'']] as const){
   const r=screenText(text,{general:true,originProject:o.originProject});if(!r.ok)throw new Error(`Rejected from general memory (${label}): ${r.reason}; project/private data rejected`);}
  const id=Number(this.db.prepare("INSERT INTO global_memory(topic,content,source_task,verified,created_at,source,context,status,confidence,origin_project) VALUES(?,?,?,?,?,?,?,'current','unverified',?)").run(topic,content,o.source,0,Date.now(),o.source,o.context||null,o.originProject??null).lastInsertRowid);
  return id;
 }
 /** Verification needs recorded evidence (user attestation text) — or a reference to a task whose independent checks passed. */
 verifyGlobal(id:number,evidence:string,by:'user'|'task'='user'){
  const row=this.db.prepare('SELECT id,topic FROM global_memory WHERE id=?').get(id) as any;if(!row)throw new Error('Unknown general memory entry');
  if(evidence.trim().length<15)throw new Error('Verification evidence is required (what was checked, how)');
  // Evidence written by a person is screened; evidence generated here from a verified task id is trusted (task ids look like high-entropy tokens).
  if(by==='user'){const r=screenText(evidence,{general:true});if(!r.ok)throw new Error(`Evidence rejected: ${r.reason}`);}
  this.db.transaction(()=>{
   this.db.prepare("UPDATE global_memory SET verified=1,verified_at=?,evidence=?,confidence=? WHERE id=?").run(Date.now(),evidence.slice(0,400),by==='task'?'verified-by-validated-task':'verified-by-user-attestation',id);
   for(const old of this.db.prepare("SELECT id FROM global_memory WHERE topic=? AND status='current' AND verified=1 AND id<>?").all(row.topic,id) as any[])this.db.prepare("UPDATE global_memory SET status='superseded',superseded_by=? WHERE id=?").run(id,old.id);
  })();
 }
 verifyGlobalFromTask(id:number,taskId:string){
  const t=this.store.get(taskId);if(!t||t.status!=='COMPLETED'||!JSON.parse(t.payload).validated)throw new Error('Task is not a completed task with passed independent checks');
  this.verifyGlobal(id,`Confirmed by completed task ${taskId} whose independent checks passed`,'task');
 }
 globalEntries(opts:{verified?:boolean;status?:'current'|'superseded'|'all'}={}):GlobalEntry[]{
  const where:string[]=[];const args:any[]=[];if(opts.verified!==undefined){where.push('verified=?');args.push(+opts.verified);}
  if((opts.status??'current')!=='all'){where.push("status=?");args.push(opts.status??'current');}
  return (this.db.prepare(`SELECT id,topic,content,source,source_task,context,origin_project,verified,confidence,evidence,status,created_at,verified_at FROM global_memory${where.length?' WHERE '+where.join(' AND '):''} ORDER BY id`).all(...args) as any[]).map(r=>({id:r.id,topic:r.topic,content:r.content,source:r.source??r.source_task,context:r.context,origin_project:r.origin_project,verified:!!r.verified,confidence:r.confidence,evidence:r.evidence,status:r.status||'current',created_at:r.created_at,verified_at:r.verified_at}));
 }
 /** Relevance retrieval for other projects: verified, current entries only (unless asked), ranked by overlap with the query. */
 retrieveGlobal(query='',opts:{limit?:number;includeUnverified?:boolean}={}):GlobalEntry[]{
  const pool=this.globalEntries({status:'current'}).filter(g=>opts.includeUnverified||g.verified);if(!pool.length)return [];
  const q=tokens(query);const docs=pool.map(g=>({g,t:new Set(tokens(`${g.topic} ${g.content} ${g.context||''}`))}));const df=new Map<string,number>();for(const d of docs)for(const t of d.t)df.set(t,(df.get(t)||0)+1);
  const scored=docs.map(({g,t})=>{let o=0;for(const w of q)if(t.has(w))o+=Math.log(1+docs.length/(df.get(w)||1));return {g,o,score:o*2+(g.verified?1:0)};});
  const limit=opts.limit??6;
  return scored.filter(s=>s.o>0||!q.length).sort((a,b)=>b.score-a.score||b.g.id-a.g.id).slice(0,limit).map(s=>s.g);
 }
}
