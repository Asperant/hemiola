/**
 * Work-size estimation for plan nodes (pure, deterministic, no model call). The estimate is a HEURISTIC with stated inputs, not a prediction: it exists to
 * catch the case that failed in practice (one writer node owning a whole multi-module package and hitting the call deadline) BEFORE any file is written,
 * when re-planning is still free of side effects. Signals: files named in the goal/acceptance, file and directory scopes, complexity, node kind, a size
 * hint in the user's request ("about 1,000 lines"), and the call deadline. Constants are documented here and calibrated against one observation
 * (≈620 lines written in ≈300 s by a medium-effort writer ⇒ ≈0.45 s per line plus a fixed start-up).
 */
export type SizeNode={key:string;goal:string;scopes:string[];readOnly?:boolean;complexity?:number;kind?:string;acceptance?:string;dependsOn?:string[]};
export type Level='ok'|'large'|'oversized';
export type SizeEstimate={key:string;writer:boolean;files:number;lines:number;seconds:number;level:Level;reasons:string[];/** average cost weight of the files (tests/docs/config are cheaper than code) */weight:number};
export const SIZING={dirDefaultFiles:3,baseSeconds:25,secondsPerLine:0.45,oversizedRatio:0.75,largeRatio:0.5,oversizedFiles:8,largeFiles:5,tinyLines:60,minFragmentedNodes:5,maxMergeGroup:3};
const FILE_RE=/(?:^|[\s"'`(\[,:;])((?:[\w.-]+\/)*[\w.-]+\.(?:py|pyi|ts|tsx|js|jsx|mjs|cjs|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|sql|css|scss|html|vue|svelte|lua|jl|md|rst|toml|ya?ml|json|ini|cfg|txt|csv))\b/gi;
const WRITES=new Set(['code','debug','mechanical','architecture']);
const base=(p:string)=>p.replace(/^.*\//,'').toLowerCase();
const hasExt=(p:string)=>/\.[A-Za-z0-9]{1,8}$/.test(base(p));
const perFile=(kind:string|undefined)=>kind==='debug'?50:kind==='mechanical'?40:kind==='architecture'?70:100;
const cf=(c:number|undefined)=>0.6+0.2*Math.min(5,Math.max(1,c??3));
const dirWeight=(d:string):number=>/(^|\/)(tests?|spec|__tests__)(\/|$)/i.test(d)?0.9:/(^|\/)(docs?|examples?|fixtures|samples?|data|assets)(\/|$)/i.test(d)?0.4:1;
const fileWeight=(f:string):number=>/(^|[/_.-])(tests?|spec)([/_.-]|$)/i.test(f)?0.9:/\.(md|rst|txt)$/i.test(f)?0.5:/\.(json|ya?ml|toml|ini|cfg|csv)$/i.test(f)?0.3:1;

/** "about 1,000-1,200 lines", "~800 lines", "5000 to 7500 LOC" in the request -> the upper figure; null when absent. */
export function lineHint(prompt:string):number|null{
 const m=/(\d[\d.,]*)\s*(?:-|–|—|to)\s*(\d[\d.,]*)\s*(?:meaningful\s+|total\s+|new\s+)?(?:lines|LOC\b)/i.exec(prompt)??/(\d[\d.,]*)\s*\+?\s*(?:meaningful\s+|total\s+|new\s+)?(?:lines\s+of\s+(?:code|implementation|python|source)|LOC\b)/i.exec(prompt)??/(?:about|around|approximately|~)\s*(\d[\d.,]*)\s*(?:lines|LOC\b)/i.exec(prompt);
 if(!m)return null;const num=(s:string)=>Number(s.replace(/[.,](?=\d{3}(\D|$))/g,'').replace(',','.'));
 const v=Math.max(...[m[1],m[2]].filter(Boolean).map(x=>num(x!)).filter(Number.isFinite));
 return Number.isFinite(v)&&v>=50&&v<=200000?Math.round(v):null;
}
export const namedFiles=(text:string):Set<string>=>{const out=new Set<string>();for(const m of text.matchAll(FILE_RE))out.add(m[1]!.toLowerCase());return out;};
export const isWriter=(n:SizeNode)=>!n.readOnly&&n.scopes.length>0&&(n.kind===undefined||WRITES.has(n.kind));

export function estimateNode(n:SizeNode,ctx:{callTimeoutMs:number}):SizeEstimate{
 if(!isWriter(n))return {key:n.key,writer:false,files:0,lines:0,seconds:0,level:'ok',reasons:[],weight:1};
 const reasons:string[]=[];
 const fileScopes=n.scopes.filter(s=>s!=='*'&&!/[*?]/.test(s)&&hasExt(s));const dirScopes=n.scopes.filter(s=>!fileScopes.includes(s));
 const covered=new Set(fileScopes.map(base));
 const named=[...namedFiles(n.goal+' '+(n.acceptance??''))].filter(f=>!covered.has(base(f)));
 const whole=n.scopes.includes('*')?8:0;
 const files=Math.max(1,fileScopes.length+(dirScopes.length?Math.max(named.length,dirScopes.length*SIZING.dirDefaultFiles):named.length)+whole);
 const weight:number[]=fileScopes.map(f=>fileWeight(f)).concat(named.map(fileWeight),dirScopes.map(dirWeight));
 const avgWeight=weight.length?weight.reduce((a,b)=>a+b,0)/weight.length:1;
 const lines=Math.round(files*perFile(n.kind)*cf(n.complexity)*avgWeight);
 reasons.push(`${files} file(s) (${fileScopes.length} file scope(s), ${dirScopes.length} directory/pattern scope(s), ${named.length} more named in the goal)`);
 return finish(n.key,files,lines,reasons,ctx.callTimeoutMs,avgWeight);
}
function finish(key:string,files:number,lines:number,reasons:string[],callTimeoutMs:number,weight=1):SizeEstimate{
 const seconds=Math.round(SIZING.baseSeconds+lines*SIZING.secondsPerLine);const T=callTimeoutMs/1000;
 const level:Level=seconds>=SIZING.oversizedRatio*T||files>=SIZING.oversizedFiles?'oversized':seconds>=SIZING.largeRatio*T||files>=SIZING.largeFiles?'large':'ok';
 return {key,writer:true,files,lines,seconds,level,reasons,weight};
}

export type SizingAnalysis={estimates:SizeEstimate[];oversized:string[];large:string[];fragmented:string[];totalLines:number;hint:number|null;/** estimated seconds the writer nodes run BEYOND one call's deadline, summed: the time-out exposure of the plan (finer nodes lower it; tiny extra nodes cannot dilute it) */excessSeconds:number};
/**
 * Estimates every node; when the request carries a size hint, the hinted total is apportioned over the writer nodes by file weight and a node's estimate
 * never falls below its apportioned share (a directory scope with a vague goal is then still recognised as the big node it is).
 */
export function analyzeSizing(nodes:SizeNode[],ctx:{callTimeoutMs:number;prompt?:string}):SizingAnalysis{
 const hint=ctx.prompt?lineHint(ctx.prompt):null;
 let est=nodes.map(n=>estimateNode(n,ctx));
 if(hint){
  const writers=est.filter(e=>e.writer);const wt=(e:SizeEstimate)=>Math.max(1,e.files)*e.weight;const sum=writers.reduce((a,e)=>a+wt(e),0)||1;
  est=est.map(e=>{if(!e.writer)return e;const share=Math.round(hint*wt(e)/sum);if(share<=e.lines)return e;
   return {...finish(e.key,e.files,share,[...e.reasons,`apportioned ${share} lines of the requested ~${hint}`],ctx.callTimeoutMs,e.weight)};});
 }
 const writers=est.filter(e=>e.writer);
 return {estimates:est,oversized:writers.filter(e=>e.level==='oversized').map(e=>e.key),large:writers.filter(e=>e.level==='large').map(e=>e.key),
  fragmented:writers.length>=SIZING.minFragmentedNodes&&writers.filter(e=>e.lines<=SIZING.tinyLines).length>=SIZING.minFragmentedNodes?writers.filter(e=>e.lines<=SIZING.tinyLines).map(e=>e.key):[],
  totalLines:writers.reduce((a,e)=>a+e.lines,0),hint,excessSeconds:writers.reduce((a,e)=>a+Math.max(0,e.seconds-ctx.callTimeoutMs/1000),0)};
}

export type ManualConstraints={maxNodes:number|null;maxNodeMinutes:number|null;preferredNodeFiles:number|null};
export type SizingProblems={/** violate an explicit user constraint: the plan is not acceptable as is */hard:string[];/** exceed the safe size for one call or a preference: one refinement is attempted */soft:string[]};
const fmt=(e:SizeEstimate)=>`node "${e.key}" is estimated at ~${e.lines} lines / ~${e.seconds} s (${e.files} file(s))`;
export function sizingProblems(a:SizingAnalysis,nodeCount:number,callTimeoutMs:number,manual:ManualConstraints|null):SizingProblems{
 const hard:string[]=[],soft:string[]=[];const T=Math.round(callTimeoutMs/1000);
 for(const e of a.estimates.filter(x=>x.writer)){
  if(e.level==='oversized')soft.push(`${fmt(e)}, which is too much for one agent call (deadline ${T} s). Split it into nodes of at most ~3 files / ~250 lines each with disjoint scopes (name the files in each scope or goal), ordering them with dependsOn only where one really needs the other`);
  if(manual?.maxNodeMinutes&&e.seconds/60>manual.maxNodeMinutes)hard.push(`${fmt(e)}, above the requested limit of ${manual.maxNodeMinutes} min per node`);
  if(manual?.preferredNodeFiles&&e.files>manual.preferredNodeFiles)soft.push(`${fmt(e)}, above the preferred ${manual.preferredNodeFiles} file(s) per node`);
 }
 if(manual?.maxNodes&&nodeCount>manual.maxNodes)hard.push(`the plan has ${nodeCount} nodes, above the requested limit of ${manual.maxNodes}`);
 return {hard,soft:[...new Set(soft)]};
}

/**
 * Deterministic repair of excessive fragmentation: independent tiny writer nodes with the same prerequisites are merged (at most 3 per agent) — fewer
 * model calls. Merging never reduces the plan below `keepAtLeast` nodes (the caller passes two waves of the agents that could run in parallel): fragments are only
 * merged when they clearly outnumber the parallel slots, so no parallel speedup is given up. Never merges read-only, hard or dependent nodes.
 */
export function mergeFragments<N extends SizeNode&{dependsOn:string[];priority?:number;tools?:string[]}>(nodes:N[],est:SizeEstimate[],keepAtLeast=1):{nodes:N[];merged:{into:string;from:string[]}[]}{
 const tiny=new Set(est.filter(e=>e.writer&&e.lines<=SIZING.tinyLines).map(e=>e.key));
 const candidates=nodes.filter(n=>tiny.has(n.key)&&(n.complexity??3)<=2&&!n.scopes.includes('*'));
 const groups=new Map<string,N[]>();for(const n of candidates){const k=JSON.stringify([...n.dependsOn].sort())+'|'+(n.kind??'');(groups.get(k)??groups.set(k,[]).get(k)!).push(n);}
 const dependedOn=new Set(nodes.flatMap(n=>n.dependsOn));const merged:{into:string;from:string[]}[]=[];let out=[...nodes];
 for(const g of groups.values()){
  const free=g.filter(n=>!dependedOn.has(n.key));// something depends on it: leave it alone (keeps every edge valid)
  for(let i=0;i<free.length;i+=SIZING.maxMergeGroup){
   const part=free.slice(i,i+SIZING.maxMergeGroup);if(part.length<2)continue;const head=part[0]!;
   if(out.length-(part.length-1)<keepAtLeast)continue;
   const goal=part.map((n,k)=>`${k+1}. ${n.goal}`).join('\n');
   const into={...head,goal:`Do all of the following small subtasks, in this order:\n${goal}`,scopes:[...new Set(part.flatMap(n=>n.scopes))],priority:Math.max(...part.map(n=>n.priority??0)),
    acceptance:part.map(n=>n.acceptance).filter(Boolean).join(' AND ')||undefined,tools:[...new Set(part.flatMap(n=>n.tools??[]))]} as N;
   if(!(into.tools?.length))delete (into as {tools?:string[]}).tools;if(!into.acceptance)delete (into as {acceptance?:string}).acceptance;
   const drop=new Set(part.slice(1).map(n=>n.key));out=out.filter(n=>!drop.has(n.key)).map(n=>n.key===head.key?into:n);merged.push({into:head.key,from:part.slice(1).map(n=>n.key)});
  }
 }
 return {nodes:out,merged};
}
