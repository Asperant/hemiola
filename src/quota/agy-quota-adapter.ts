import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {subscriptionEnv} from '../security.js';
import type {Snapshot} from './cclimits-adapter.js';

const execute=promisify(execFile);
const object=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
function unavailable(now:number,freshness:'unknown'|'error'):Snapshot[]{return ['five_hour','seven_day'].map(window=>({provider:'antigravity',window,remaining:null,resetsAt:null,fetchedAt:now,freshness,source:'observed'}));}

/** Native CLI /usage is handled locally and queries quota, without an inference turn. */
export function parseAgyQuota(input:unknown,now=Date.now()):Snapshot[]{
 const root=object(input);const command=object(root.command);const usage=object(root.usage);
 if(root.status!=='SUCCESS'||command.name!=='usage'||root.num_turns!==0||Object.values(usage).some(value=>typeof value==='number'&&value!==0))return unavailable(now,'error');
 const groups=object(command.data).groups;if(!Array.isArray(groups))return unavailable(now,'unknown');
 const snapshots:Snapshot[]=[];const groupFamilies=new Map<string,string[]>();
 let unresolved=0;
 for(const rawGroup of groups){const buckets=object(rawGroup).buckets;let recognized=false;
  // The CLI states which models share a group ("Models within this group: Gemini Flash, Gemini Pro"); only plain family names are kept.
  const description=typeof object(rawGroup).description==='string'?object(rawGroup).description as string:'';const listed=/Models within this group:\s*(.+)$/i.exec(description)?.[1];
  const families=listed?listed.split(',').map(x=>x.trim()).filter(x=>/^[A-Za-z0-9][A-Za-z0-9 .+-]{0,39}$/.test(x)).slice(0,12):[];
  for(const rawBucket of Array.isArray(buckets)?buckets:[]){const bucket=object(rawBucket);const window=bucket.window==='5h'?'five_hour':bucket.window==='weekly'?'seven_day':null;if(!window)continue;
   // Native bucket IDs carry the shared model-family identity. Never retain email/descriptions.
   const id=typeof bucket.id==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(bucket.id)?bucket.id.replace(/-(?:5h|weekly)$/,''):null;if(!id)continue;
   const fraction=bucket.remaining_fraction;const remaining=typeof fraction==='number'&&Number.isFinite(fraction)&&fraction>=0&&fraction<=1?fraction*100:null;
   const parsed=typeof bucket.reset_time==='string'?Date.parse(bucket.reset_time):NaN;
   groupFamilies.set(id,families);recognized=true;
   snapshots.push({provider:'antigravity',window:`${id}:${window}`,remaining,resetsAt:Number.isFinite(parsed)?parsed:null,fetchedAt:now,freshness:remaining===null?'unknown':'fresh',source:'observed',...(families.length?{groupFamilies:families}:{})});
  }
  // A reported group with no safe id and recognised window (empty/missing buckets, unsupported windows, unsafe ids, a non-object entry) is NOT skipped: it is kept as an
  // anonymous unresolved group whose windows are explicit unknown, so the all-groups scope cannot start a call. Raw names/ids are never retained.
  if(!recognized)groupFamilies.set(`unresolved#${++unresolved}`,families);
 }
 // A group that reports only one of its two windows gets the other as an EXPLICIT unknown row (never borrowed from another group).
 for(const [group,families] of groupFamilies)for(const window of ['five_hour','seven_day'])if(!snapshots.some(sn=>sn.window===`${group}:${window}`))snapshots.push({provider:'antigravity',window:`${group}:${window}`,remaining:null,resetsAt:null,fetchedAt:now,freshness:'unknown',source:'observed',...(families.length?{groupFamilies:families}:{})});
 for(const window of ['five_hour','seven_day'])if(!snapshots.some(snapshot=>snapshot.window.endsWith(`:${window}`)))snapshots.push({...unavailable(now,'unknown')[0]!,window});
 return snapshots;
}

/** Only an executable path is accepted; raw stdout/stderr and auth material are never persisted. */
export async function readAgyQuota(command='agy',now?:number):Promise<Snapshot[]>{
 try{const result=await execute(command,['-p','/usage','--output-format','json'],{encoding:'utf8',timeout:30_000,maxBuffer:512*1024,killSignal:'SIGKILL',env:subscriptionEnv()});return parseAgyQuota(JSON.parse(result.stdout),now??Date.now());}
 catch{return unavailable(now??Date.now(),'error');}
}
