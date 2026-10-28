import {z} from 'zod';
/**
 * Structured repair request. A node that finds, while running its own tests/checks, a defect in files it does NOT own must not edit them (any write outside its claims stops
 * the task). It finishes its own files and ends its answer with one line
 *     REPAIR_REQUEST: {"files":["src/analyze.ts"],"problem":"what fails, with the failing assertion"}
 * The orchestrator validates the request deterministically (see AdaptiveRunner.queueRepair), directs named files to their canonical planned owner when one exists, and reruns the requester only after that owner.
 */
export const REPAIR_MAX_FILES=5;
export const repairSchema=z.object({files:z.array(z.string().min(1).max(240)).min(1).max(REPAIR_MAX_FILES),problem:z.string().min(10).max(2000)});
export type RepairRequest=z.infer<typeof repairSchema>;
const MARKER=/(?:^|\n)[ \t]*REPAIR_REQUEST[ \t]*:[ \t]*(?:```(?:json)?\s*)?(\{[\s\S]*?\})\s*(?:```)?\s*$/;
const INTENT=/(?:^|\n)[ \t]*REPAIR_REQUEST\b/i;
/** `found` = the answer carries the marker (even if unreadable: an unreadable request is refused, never silently ignored). `text` = the answer without the request. */
export function extractRepairRequest(text:string):{found:boolean;request?:RepairRequest;error?:string;text:string}{
 if(!INTENT.test(text))return {found:false,text};
 const trimmed=text.trimEnd();const m=MARKER.exec(trimmed);
 if(!m)return {found:true,error:'REPAIR_REQUEST is not followed by a JSON object at the end of the answer',text};
 const stripped=trimmed.slice(0,m.index).trimEnd();
 try{return {found:true,request:repairSchema.parse(JSON.parse(m[1]!)),text:stripped};}
 catch(e:any){return {found:true,error:'invalid repair request: '+String(e?.message||e).replace(/\s+/g,' ').slice(0,200),text:stripped};}
}
/** Goal text of the repair node (one line: it is shown as the subtask). */
export function repairGoal(requester:string,files:string[],problem:string):string{
 const p=problem.replace(/\s+/g,' ').trim().slice(0,1200);
 return `Repair request from node "${requester}": fix the defect it found, changing ONLY these files: ${files.join(', ')}. Do not edit tests or any other file, and never weaken or delete a test to make it pass. If this fix also needs a change in a DIFFERENT file you do not own, finish your own files and end with REPAIR_REQUEST naming only that file (you are not run again; a follow-up repair is scheduled and the original requester reruns after all repairs). Reported problem: ${p}`;
}
