/**
 * CLI-argument compatibility of a model, kept apart from its capability (tier / reasoning level).
 * A provider CLI can reject a --model/--effort pair before doing any work ("invalid model selection (--model "M" --effort "E"): --effort is not
 * supported for model "M""). That says nothing about how capable M is; it says which ARGUMENTS M accepts. The orchestrator learns it from the rejection,
 * stores it per provider/model (provider-state `compat`, expiring), and selection then (a) never repeats the rejected invocation and (b) keeps
 * enforcing the task's required capability: a model that takes no effort argument can only serve work that needs effort "low" (selection.ts).
 */
export type CompatKind='effort-unsupported'|'effort-required'|'model-invalid';
export type Incompatibility={model:string;effort:string|null;kind:CompatKind;reason:string};
export type CompatRecord={kind:CompatKind;reason:string;at:number;/** CLI version when it was learned: a different version re-opens the question */version:string};
export const COMPAT_TTL_MS=24*3600*1000;

export function parseIncompatibility(error:string,call:{model?:string;effort?:string}={}):Incompatibility|null{
 const text=String(error||'');
 const wrapped=/invalid model selection\s*\(\s*--model\s+"([^"]+)"(?:\s+--effort\s+"([^"]+)")?\s*\)\s*:\s*([^\n]*)/i.exec(text);
 // older/shorter forms ("invalid model selection: --effort is not supported for model") name no model: the model of the call is meant
 const bare=/--effort[^\n]{0,60}not supported(?: for model(?:\s+"([^"]+)")?)?/i.exec(text);
 // A model the provider itself refuses (observed wording: Codex "The 'X' model is not supported when using Codex with a ChatGPT account.", Claude Code "There's an issue with the selected model (X). It may not exist or you may not have access to it.").
 const refused=/The ['"`]([^'"`\n]{1,120})['"`] model is not supported[^\n]{0,120}|issue with the selected model \(([^)\n]{1,120})\)[^\n]{0,120}|model ['"`]?([\w.:\/-]{1,120})['"`]? (?:does not exist|was not found|is not available|not found)[^\n]{0,80}/i.exec(text);
 if(!wrapped&&!bare&&refused){const model=(refused[1]??refused[2]??refused[3]??call.model??'').trim();if(!model)return null;return {model,effort:call.effort??null,kind:'model-invalid',reason:refused[0].trim().slice(0,200)};}
 if(!wrapped&&!bare)return null;
 const model=wrapped?.[1]??bare?.[1]??call.model??'';const effort=wrapped?.[2]??call.effort??null;const reason=(wrapped?.[3]??bare?.[0]??'').trim().slice(0,200);
 if(!model)return null;
 const kind:CompatKind=/requires?[^\n]{0,40}--?effort|--?effort[^\n]{0,40}(?:is |are )?required|must (?:specify|provide)[^\n]{0,20}--?effort/i.test(reason)?'effort-required':/--?effort[^\n]{0,60}(?:not supported|unsupported|invalid)/i.test(reason)||bare?'effort-unsupported':'model-invalid';
 return {model,effort,kind,reason:reason||'rejected by the provider CLI'};
}
/** Active (unexpired, same CLI version) record for a model, or null. */
export function activeCompat(records:Record<string,CompatRecord>|undefined,model:string,version:string,now=Date.now()):CompatRecord|null{
 const r=records?.[model];if(!r)return null;
 return now-r.at>COMPAT_TTL_MS||(r.version&&version&&r.version!==version)?null:r;
}
