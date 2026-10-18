/** Task-graph helpers for the adaptive scheduler (pure functions over plain node objects). */
export type GNode={key:string;dependsOn:string[];status:string;priority?:number;complexity?:number;readOnly?:boolean};

export function indexByKey<T extends {key:string}>(nodes:T[]):Map<string,T>{return new Map(nodes.map(n=>[n.key,n]));}
/** Nodes whose every dependency is COMPLETED and that are waiting to run. */
export function readyNodes<T extends GNode>(nodes:T[]):T[]{const done=new Set(nodes.filter(n=>n.status==='COMPLETED').map(n=>n.key));return nodes.filter(n=>n.status==='READY'&&n.dependsOn.every(d=>done.has(d)));}
export function hasCycle(nodes:{key:string;dependsOn:string[]}[]):boolean{
 const deps=new Map(nodes.map(n=>[n.key,n.dependsOn]));const state=new Map<string,1|2>();
 const visit=(k:string):boolean=>{const s=state.get(k);if(s===2)return false;if(s===1)return true;state.set(k,1);for(const d of deps.get(k)??[])if(deps.has(d)&&visit(d))return true;state.set(k,2);return false;};
 return nodes.some(n=>visit(n.key));
}
/** Keys that (transitively) depend on `key`. */
export function dependentsOf(nodes:{key:string;dependsOn:string[]}[],key:string):Set<string>{
 const out=new Set<string>();let grew=true;while(grew){grew=false;for(const n of nodes)if(!out.has(n.key)&&(n.dependsOn.includes(key)||n.dependsOn.some(d=>out.has(d)))){out.add(n.key);grew=true;}}return out;
}
/** Estimated duration (ms) of a node: history-informed when available, otherwise a complexity-based prior. */
export const defaultEstimateMs=(n:{complexity?:number})=>20_000*(n.complexity??3);
/** Bottom level = estimated length of the longest path from the node to a sink (inclusive) — the node's weight on the critical path. */
export function bottomLevels(nodes:GNode[],estimateMs:(n:GNode)=>number=defaultEstimateMs):Map<string,number>{
 const byKey=indexByKey(nodes);const children=new Map<string,string[]>();for(const n of nodes)for(const d of n.dependsOn)if(byKey.has(d))children.set(d,[...(children.get(d)??[]),n.key]);
 const memo=new Map<string,number>();const level=(k:string,seen:Set<string>):number=>{const m=memo.get(k);if(m!==undefined)return m;if(seen.has(k))return 0;seen.add(k);const n=byKey.get(k)!;const own=n.status==='COMPLETED'?0:estimateMs(n);const best=Math.max(0,...(children.get(k)??[]).map(c=>level(c,seen)));seen.delete(k);const v=own+best;memo.set(k,v);return v;};
 for(const n of nodes)level(n.key,new Set());return memo;
}
/** Direct edges implied by other edges (A->C when A->B->C exists) — removable without changing ordering. */
export function redundantEdges(nodes:{key:string;dependsOn:string[]}[]):{from:string;to:string}[]{
 const byKey=new Map(nodes.map(n=>[n.key,n]));const out:{from:string;to:string}[]=[];
 const reach=(start:string,target:string,skip:string):boolean=>{const seen=new Set<string>();const stack=[start];while(stack.length){const k=stack.pop()!;if(seen.has(k))continue;seen.add(k);for(const d of byKey.get(k)?.dependsOn??[]){if(k===start&&d===skip)continue;if(d===target)return true;stack.push(d);}}return false;};
 for(const n of nodes)for(const d of n.dependsOn)if(n.dependsOn.some(o=>o!==d&&reach(o,d,'')))out.push({from:n.key,to:d});
 return out;
}
