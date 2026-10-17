import type {Provider,Snapshot} from './cclimits-adapter.js';
import {ALL_SCOPE,type QuotaScope} from './quota-guard.js';

/**
 * Model -> quota-group matching for Antigravity. The CLI itself states which model families share a group
 * ("Models within this group: Gemini Flash, Gemini Pro") and `agy models` gives each model a display label.
 * A match is accepted only when exactly one group's family list matches the label; anything else keeps the
 * conservative all-groups behaviour and says why.
 */
const NOISE=new Set(['low','medium','high','thinking','preview','latest']);
const tokens=(text:string)=>text.toLowerCase().split(/[^a-z0-9]+/).filter(t=>t&&!/^\d+(?:\.\d+)*$/.test(t)&&!/^\d+b$/.test(t)&&!NOISE.has(t));
const familyMatches=(family:string,labelTokens:Set<string>)=>{const t=tokens(family);return t.length>0&&t.every(x=>labelTokens.has(x));};

export function resolveQuotaScope(provider:Provider,model:string|undefined,label:string|undefined,snaps:Snapshot[]):QuotaScope{
 if(provider!=='antigravity')return {key:'*',group:null,verified:true,reason:'provider-wide quota pool (no model groups)'};
 const groups=new Map<string,string[]>();
 for(const s of snaps)if(s.provider===provider&&/:(five_hour|seven_day)$/.test(s.window)){const g=s.window.split(':')[0]!;if(!groups.has(g))groups.set(g,[]);if(s.groupFamilies?.length)groups.set(g,[...new Set([...groups.get(g)!,...s.groupFamilies])]);}
 if(!groups.size)return {...ALL_SCOPE,reason:'no quota groups reported: all windows must be usable'};
 if(!model||!label)return {...ALL_SCOPE,reason:`model display label unavailable from the CLI: cannot match a quota group, using all ${groups.size} groups`};
 const withFamilies=[...groups].filter(([,f])=>f.length);
 if(!withFamilies.length)return {...ALL_SCOPE,reason:'the CLI did not list model families per quota group: using all groups'};
 const labelTokens=new Set(tokens(label));
 const matches=withFamilies.filter(([,families])=>families.some(f=>familyMatches(f,labelTokens))).map(([g])=>g);
 if(matches.length===1){
  // Groups without a family list could also contain the model; only a group set that is fully described is verifiable.
  if(withFamilies.length!==groups.size)return {...ALL_SCOPE,reason:`some quota groups have no family list, so ${model} cannot be verified against ${matches[0]}: using all groups`};
  return {key:matches[0]!,group:matches[0]!,verified:true,reason:`CLI lists "${label}" under quota group ${matches[0]}`};
 }
 return {...ALL_SCOPE,reason:matches.length?`"${label}" matches several quota groups (${matches.join(', ')}): using all groups`:`"${label}" matches no quota group description: using all groups`};
}
