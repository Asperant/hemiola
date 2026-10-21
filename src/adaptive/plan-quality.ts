import {hasCycle,redundantEdges} from './graph.js';
import {overlapsPath} from './scopes.js';
import {estimateNode} from './sizing.js';
/** Deterministic plan quality control (no model call): finds waste and hazards in a plan and, optionally, repairs the safe ones. */
export type PNode={key:string;goal:string;dependsOn:string[];scopes:string[];priority?:number;effort?:string;kind?:string;complexity?:number;tools?:string[];readOnly:boolean;acceptance?:string;/** keys merged into this node by the optimizer */mergedFrom?:string[]};
export type Finding={code:'duplicate'|'redundant_dependency'|'tiny_node'|'broad_scope'|'vague_output'|'missing_acceptance'|'overlapping_unordered'|'cycle'|'over_split'|'chain_merged'|'too_many_nodes'|'doc_before_code'|'context_cost';severity:'info'|'warning'|'error';nodes:string[];message:string;fixed?:boolean};
export type QualityOptions={maxNodes:number;optimize:boolean;strict:boolean;/** deadline of one writer call: a merge that would produce a node that is not comfortably small for it is skipped */callTimeoutMs?:number};
export type QualityReport={nodes:PNode[];findings:Finding[];valid:boolean;merged:{into:string;from:string}[];removedEdges:{from:string;to:string}[];dropped:{key:string;duplicateOf:string}[]};

const STOP=new Set(['the','and','for','with','that','this','from','into','then','are','was','will','all','any','use','using','should','must','can','not','but','its','has','have','create','write','add','make','implement','update','file','files','code','module','test','tests']);
const tokens=(s:string)=>new Set(s.toLowerCase().split(/[^a-z0-9ığüşöç_.]+/).map(t=>t.replace(/^\.+|\.+$/g,'')).filter(t=>t.length>2&&!STOP.has(t)));
export function similarity(a:string,b:string):number{const x=tokens(a),y=tokens(b);if(!x.size&&!y.size)return a.trim().toLowerCase()===b.trim().toLowerCase()?1:0;let both=0;for(const t of x)if(y.has(t))both++;return both/(x.size+y.size-both||1);}
const scopesOverlap=(a:string[],b:string[])=>a.some(x=>b.some(y=>overlapsPath(x,y)));
const reachable=(nodes:PNode[],from:string,to:string)=>{const by=new Map(nodes.map(n=>[n.key,n]));const seen=new Set<string>();const st=[from];while(st.length){const k=st.pop()!;if(seen.has(k))continue;seen.add(k);if(k===to)return true;for(const d of by.get(k)?.dependsOn??[])st.push(d);}return false;};
const ordered=(nodes:PNode[],a:string,b:string)=>reachable(nodes,a,b)||reachable(nodes,b,a);
const DOC_SCOPE=/(^|\/)(readme[^/]*|docs?(\/.*)?|[^/]*\.(md|rst|adoc|txt))$/i;
const mentions=(goal:string,c:PNode)=>{const keys=[c.key,...c.scopes.map(sc=>sc.replace(/^.*\//,'').replace(/\.[^.]*$/,''))].map(k=>k.toLowerCase()).filter(k=>k.length>=3&&k!=='*');return keys.some(k=>goal.includes(k)||goal.includes(k.replace(/[-_]/g,' ')));};
const MERGEABLE=new Set(['code','mechanical','summarize',undefined]);

export function analyzePlan(input:PNode[],opts:QualityOptions):QualityReport{
 let nodes=input.map(n=>({...n,dependsOn:[...n.dependsOn],scopes:[...n.scopes]}));const findings:Finding[]=[];const merged:QualityReport['merged']=[];const removedEdges:QualityReport['removedEdges']=[];const dropped:QualityReport['dropped']=[];
 if(hasCycle(nodes))findings.push({code:'cycle',severity:'error',nodes:nodes.map(n=>n.key),message:'the dependency graph contains a cycle'});
 if(nodes.length>opts.maxNodes)findings.push({code:'too_many_nodes',severity:'error',nodes:[],message:`plan has ${nodes.length} nodes, the limit is ${opts.maxNodes}`});

 // 1. duplicates: same intent and overlapping scope -> keep the first, remap dependants
 for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++){const a=nodes[i]!,b=nodes[j]!;
  if(a.readOnly!==b.readOnly||!scopesOverlap(a.scopes,b.scopes))continue;
  if(similarity(a.goal,b.goal)>=0.85||a.goal.trim().toLowerCase()===b.goal.trim().toLowerCase()){
   findings.push({code:'duplicate',severity:'warning',nodes:[a.key,b.key],message:`"${b.key}" repeats "${a.key}" (same scope, goals ${Math.round(similarity(a.goal,b.goal)*100)}% alike)`,fixed:opts.optimize});
   if(opts.optimize){dropped.push({key:b.key,duplicateOf:a.key});nodes=nodes.filter(n=>n.key!==b.key).map(n=>({...n,dependsOn:[...new Set(n.dependsOn.map(d=>d===b.key?a.key:d))].filter(d=>d!==n.key)}));j--;}
  }}
 // 2. redundant (transitive) dependency edges
 const red=redundantEdges(nodes);for(const e of red)findings.push({code:'redundant_dependency',severity:'info',nodes:[e.from,e.to],message:`"${e.from}" already depends on "${e.to}" through another dependency`,fixed:opts.optimize});
 if(opts.optimize&&red.length){nodes=nodes.map(n=>({...n,dependsOn:n.dependsOn.filter(d=>!red.some(e=>e.from===n.key&&e.to===d))}));removedEdges.push(...red);}
 // 3. over-splitting: a chain of small writer nodes gains no parallelism and costs one model call each
 if(opts.optimize){
  let again=true;while(again){again=false;
   for(const b of nodes){if(b.dependsOn.length!==1)continue;const a=nodes.find(n=>n.key===b.dependsOn[0]);if(!a)continue;
    const dependentsOfA=nodes.filter(n=>n.dependsOn.includes(a.key));
    if(dependentsOfA.length!==1||a.readOnly||b.readOnly)continue;
    if(!MERGEABLE.has(a.kind)||!MERGEABLE.has(b.kind))continue;
    if((a.complexity??3)>2||(b.complexity??3)>2)continue;
    if(a.goal.length+b.goal.length>1200)continue;
    if((a.mergedFrom?.length??0)>=2)continue;// never grow a mega-node
    if([...(a.tools??[]),...(b.tools??[])].length>8)continue;
    const into:PNode={...a,goal:`${a.goal}\nThen, in the same assignment: ${b.goal}`,scopes:[...new Set([...a.scopes,...b.scopes])],priority:Math.max(a.priority??0,b.priority??0),complexity:Math.max(a.complexity??1,b.complexity??1),tools:[...new Set([...(a.tools??[]),...(b.tools??[])])],acceptance:[a.acceptance,b.acceptance].filter(Boolean).join(' AND ')||undefined,mergedFrom:[...(a.mergedFrom??[a.key]),b.key]};
    if(estimateNode(into as never,{callTimeoutMs:opts.callTimeoutMs??300000}).level!=='ok')continue;// merging must not re-create a node that is too big for one agent call
    if(!into.tools?.length)delete into.tools;if(!into.acceptance)delete into.acceptance;
    nodes=nodes.filter(n=>n.key!==b.key).map(n=>n.key===a.key?into:{...n,dependsOn:[...new Set(n.dependsOn.map(d=>d===b.key?a.key:d))]});
    merged.push({into:a.key,from:b.key});findings.push({code:'chain_merged',severity:'info',nodes:[a.key,b.key],message:`"${b.key}" only follows "${a.key}" and both are small: one agent does both (no parallel gain, one model call fewer)`,fixed:true});again=true;break;}
  }}
 // 3b. documentation that describes code produced by another node must run AFTER it, or it documents code that does not exist yet
 {const docish=(n:PNode)=>!n.readOnly&&n.scopes.length>0&&n.scopes.every(sc=>DOC_SCOPE.test(sc));
  const generic=/\b(all|every|each)\s+(module|component|part|package|file|function)s?\b|\bthe (whole |entire )?(project|library|package|tool|cli|api)\b/i;
  for(const doc of nodes.filter(docish)){const g=doc.goal.toLowerCase();
   const unordered=nodes.filter(c=>c.key!==doc.key&&!c.readOnly&&!docish(c)&&!ordered(nodes,doc.key,c.key)&&(mentions(g,c)||generic.test(doc.goal)));
   for(const code of unordered){
    findings.push({code:'doc_before_code',severity:'warning',nodes:[doc.key,code.key],message:`"${doc.key}" documents "${code.key}" but is not ordered after it: it would describe code that does not exist yet`,fixed:opts.optimize});
    if(opts.optimize)nodes=nodes.map(n=>n.key===doc.key?{...n,dependsOn:[...new Set([...n.dependsOn,code.key])]}:n);}}}
 // 3c. fixed per-agent context cost (informational): many small independent writers each pay the provider's fixed context cost
 {const small=nodes.filter(n=>!n.readOnly&&(n.complexity??3)<=2);
  if(small.length>=3)findings.push({code:'context_cost',severity:'info',nodes:small.map(n=>n.key),message:`${small.length} small writer nodes: each agent pays a fixed provider context cost (first step ≈11–17k input tokens measured in E2E #01) on top of its own work; fewer, larger nodes cost fewer tokens but finish later`});}
 // 4. reports that need a human-readable decision but are not auto-fixed
 const writers=nodes.filter(n=>!n.readOnly);
 for(const n of writers)if(n.scopes.includes('*')&&nodes.length>1)findings.push({code:'broad_scope',severity:'warning',nodes:[n.key],message:`"${n.key}" claims the whole project ('*'): it cannot run in parallel with anything`});
 for(const n of nodes){
  if(n.goal.trim().length<15)findings.push({code:'vague_output',severity:opts.strict?'error':'warning',nodes:[n.key],message:`"${n.key}" has a goal too short to define its output`});
  if(!n.acceptance||n.acceptance.trim().length<8)findings.push({code:'missing_acceptance',severity:opts.strict?'error':'info',nodes:[n.key],message:`"${n.key}" states no acceptance criterion`});
  if(n.complexity!==undefined&&n.complexity<=1&&n.goal.trim().length<40&&nodes.length>2&&!n.readOnly)findings.push({code:'tiny_node',severity:'info',nodes:[n.key],message:`"${n.key}" is a very small task for its own agent`});
 }
 for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++){const a=nodes[i]!,b=nodes[j]!;if((a.readOnly&&b.readOnly)||!scopesOverlap(a.scopes,b.scopes)||ordered(nodes,a.key,b.key))continue;
  findings.push({code:'overlapping_unordered',severity:'info',nodes:[a.key,b.key],message:`"${a.key}" and "${b.key}" have overlapping scopes and no ordering: the scheduler will run them one after the other`});}
 if(nodes.length>=6&&writers.length>1&&writers.every(w=>writers.every(o=>scopesOverlap(w.scopes,o.scopes))))findings.push({code:'over_split',severity:'warning',nodes:writers.map(w=>w.key),message:'every writer node touches the same files: splitting gives no parallelism'});
 const valid=!findings.some(f=>f.severity==='error');
 return {nodes,findings,valid,merged,removedEdges,dropped};
}
