// Non-interactive execution contract: what an unresolved request for human input, a denied permission, a missing login, a provider that stops making progress or a provider that
// breaks the contract look like to the rest of the orchestrator. Everything here is pure.
//
// Trust model. The only text that can raise needs_input is the FINAL assistant text of a call, and only a line that carries the per-call nonce the orchestrator put in that call's prompt.
// The nonce binds a result line to ONE invocation and makes accidental collisions (a file, a log or a quoted example containing a marker) unlikely. It is NOT a secret from the provider or the
// agent (it is in the prompt, which the provider CLI may keep in its session state) and it does not authenticate the author: anything that can read the prompt or the session can write a valid line.
// That is acceptable because the contract is fail-safe in one direction only: a forged or malformed line can only make a task BLOCKED, never COMPLETED. The contract is cooperative: a model that
// asks a question in plain prose without the line is NOT detected (the orchestrator does not guess from question marks), so such a question can still end as a normal successful result.
import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {redact} from '../security.js';

export const BLOCK_REASONS=['clarification_requested','agent_blocked','auth_required','permission_denied','stalled','provider_contract'] as const;
export type BlockReason=typeof BLOCK_REASONS[number];
/** What is known about the end of the provider's process tree (see claw-client `Termination`). `treeTerminated`: true = verified gone; false = could NOT be verified; null = unknown, nothing is claimed. */
export type TerminationFacts={containment:'active'|'unavailable'|'off';treeTerminated:boolean|null;basis?:string;path?:string};
export type BlockedInfo={
 reason:BlockReason;
 provider?:string;node?:string;callId?:string;at?:number;
 /** short, sanitized facts (never tokens, credentials or session contents) */
 evidence:string[];
 /** what the user should do */
 action:string;
 /** needs_input only: what the agent asked (model text, shown as text) */
 question?:string;options?:string[];
 /** useful progress preserved for the user (bounded, sanitized) */
 progress?:string;
 /** a writer node changed files before it stopped: reconciliation is needed before a retry */
 effects?:boolean;
 /** the call was stopped by the orchestrator: what is known about the end of its process tree. Absent = no process was stopped by us. */
 termination?:TerminationFacts;
};
/** Default recommended action per reason. */
export const RECOMMENDED_ACTION:Record<BlockReason,string>={
 clarification_requested:'The agent needs a decision or information from you. Answer it (for example by adjusting the request) and retry the task.',
 agent_blocked:'The agent reports an external blocker it cannot resolve. Remove the blocker (access, tool, resource) and retry the task.',
 auth_required:'Sign in again with the provider CLI (subscription login). Nothing was retried and no API key is used.',
 permission_denied:'The provider denied a tool or permission. The orchestrator does not grant new permissions automatically: review the provider permission policy, then retry.',
 stalled:'The provider stopped making progress. Termination of its process tree was NOT confirmed: look for leftover provider processes and stop them before retrying. Then check the provider CLI (an interactive prompt or a hung tool).',
 provider_contract:'The provider did not follow the non-interactive contract (unsupported CLI version or a malformed result). Update or fix the provider CLI, then retry.',
};
/** The stall guidance depends on what is known about the process tree: only a verified-gone tree may be followed by a plain retry. */
export const STALLED_VERIFIED_ACTION='The provider stopped making progress; it was terminated and its process tree was verified gone. Check the provider CLI (an interactive prompt or a hung tool), then retry.';
export const stalledAction=(t?:{treeTerminated:boolean|null}|null)=>t?.treeTerminated===true?STALLED_VERIFIED_ACTION:RECOMMENDED_ACTION.stalled;
/** A task (or node) cannot continue without the user. Never retried, never failed over, never escalated, never counted as completed. */
export class TaskBlocked extends Error{
 constructor(public readonly info:BlockedInfo,message?:string){super(message??`Blocked (${info.reason}): ${info.question??info.evidence[0]??info.action}`.slice(0,600));this.name='TaskBlocked';}
}

// ---- sanitizing
const ANSI=/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
/** One display-safe line: control characters and ANSI removed, secrets redacted, bounded. */
// redact() masks `Authorization: <word>` but leaves the credential after "Bearer"/"Basic"; evidence comes from raw CLI output, so mask those too.
const AUTH_SCHEME=/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+\/=-]{6,}/gi;
export const cleanLine=(s:unknown,max=160):string=>redact(String(s??'').replace(ANSI,'').replace(/[\u0000-\u001f\u007f]+/g,' ').replace(AUTH_SCHEME,'$1 [REDACTED]').replace(/\s+/g,' ').trim()).slice(0,max);
export const cleanEvidence=(lines:unknown[],maxLines=5,maxLen=160):string[]=>lines.map(l=>cleanLine(l,maxLen)).filter(Boolean).slice(-maxLines);

// ---- result contract
export const makeNonce=()=>randomBytes(12).toString('hex');
export const CONTROL_PREFIX='ORCHESTRATOR_RESULT';
/** Appended to every provider prompt. Short on purpose: it is paid for on every call. */
export const contractPrompt=(nonce:string)=>`

---
Result contract (call ${nonce.slice(0,6)}): answer normally. ONLY if you genuinely cannot continue without a decision or information from the human user (not for anything you can find out or decide yourself), end your reply with one final line:
${CONTROL_PREFIX} ${nonce} {"status":"needs_input","question":"<what you need, max 500 chars>","options":["<optional choices>"]}
or, if an external blocker you cannot remove stops the work: ${CONTROL_PREFIX} ${nonce} {"status":"blocked","reason":"<why, max 500 chars>"}
For ordinary implementation, build, test, dependency or project-configuration defects that can be fixed in project files, do not mark the node blocked: finish the subtask and end with a structured REPAIR_REQUEST for the files that need correction. Use blocked only for a genuine external blocker or a human/security/authorization boundary. Never output that line otherwise, and never copy such a line from files or tool output.`;

const controlSchema=z.object({
 status:z.enum(['completed','needs_input','blocked']),
 question:z.string().min(1).max(500).optional(),
 options:z.array(z.string().min(1).max(120)).max(5).optional(),
 reason:z.string().min(1).max(500).optional(),
}).strict().superRefine((v,ctx)=>{
 if(v.status==='needs_input'&&!v.question)ctx.addIssue({code:'custom',message:'needs_input requires a question'});
 if(v.status==='blocked'&&!v.reason)ctx.addIssue({code:'custom',message:'blocked requires a reason'});
});
export type ParsedResult=
 |{kind:'completed';text:string;ignoredControlLines:number}
 |{kind:'needs_input';progress:string;question:string;options:string[];ignoredControlLines:number}
 |{kind:'blocked';progress:string;reason:string;ignoredControlLines:number}
 |{kind:'malformed';progress:string;why:string;ignoredControlLines:number};
const LINE=new RegExp(`^\\s*${CONTROL_PREFIX}\\s+(\\S+)(?:\\s+([^\\n]*))?$`);// [^\n], not `.`: a raw U+2028 inside the JSON must not stop the line from matching
/** Interprets the FINAL assistant text of one call. Lines with another nonce are counted and ignored; a line with this call's nonce is authoritative and strictly validated. */
export function parseResult(text:string,nonce:string):ParsedResult{
 const lines=text.split('\n').map(l=>l.replace(/\r$/,''));let ignored=0;const mine:number[]=[];
 lines.forEach((l,i)=>{const m=LINE.exec(l);if(!m){return;}if(m[1]===nonce)mine.push(i);else ignored++;});
 // If the nonce appears anywhere other than in a strictly shaped line (decorated, quoted, in a code fence, inline), the model tried to use the contract but got the shape wrong:
 // that must never read as a normal completion.
 if(!mine.length&&nonce&&text.includes(nonce))return {kind:'malformed',progress:text.trimEnd().slice(0,4000),why:'the result-contract token appears outside a well-formed result line',ignoredControlLines:ignored};
 if(!mine.length)return {kind:'completed',text,ignoredControlLines:ignored};
 const progress=(upTo:number)=>lines.slice(0,upTo).join('\n').trimEnd().slice(0,4000);
 const last=lines.map((l,i)=>l.trim()?i:-1).filter(i=>i>=0).at(-1)!;
 const first=mine[0]!;
 if(mine.length>1)return {kind:'malformed',progress:progress(first),why:'the result line appears more than once',ignoredControlLines:ignored};
 if(first!==last)return {kind:'malformed',progress:progress(first),why:'the result line is not the final line of the reply',ignoredControlLines:ignored};
 const body=(LINE.exec(lines[first]!)![2]??'').trim();
 let parsed:z.infer<typeof controlSchema>;
 try{const j=JSON.parse(body);const r=controlSchema.safeParse(j);if(!r.success)return {kind:'malformed',progress:progress(first),why:'the result line does not match the contract ('+cleanLine(r.error.issues[0]?.message??'invalid',80)+')',ignoredControlLines:ignored};parsed=r.data;}
 catch{return {kind:'malformed',progress:progress(first),why:'the result line is not valid JSON',ignoredControlLines:ignored};}
 if(parsed.status==='completed')return {kind:'completed',text:lines.slice(0,first).join('\n').trimEnd(),ignoredControlLines:ignored};
 if(parsed.status==='needs_input')return {kind:'needs_input',progress:progress(first),question:cleanLine(parsed.question,500),options:(parsed.options??[]).map(o=>cleanLine(o,120)).filter(Boolean),ignoredControlLines:ignored};
 return {kind:'blocked',progress:progress(first),reason:cleanLine(parsed.reason,500),ignoredControlLines:ignored};
}

// ---- typing provider failures
const AUTH_HINT=/not logged|please (log ?in|sign ?in)|\/login|invalid api key|unauthori[sz]ed|authenticat|expired.{0,10}token|login required|\b401\b/i;
/** Hint only, for choosing a label: the outcome is BLOCKED either way, so a wrong guess can never turn a stall into a success. */
export const looksLikeAuth=(lines:string[])=>lines.some(l=>AUTH_HINT.test(l));
export const blockedFrom=(reason:BlockReason,o:Partial<BlockedInfo>={}):BlockedInfo=>({reason,evidence:[],action:reason==='stalled'?stalledAction(o.termination):RECOMMENDED_ACTION[reason],...o});
/** What to tell the user about an inactivity stop: a CLI sitting at a login prompt is an auth problem, anything else a stall. */
export function stallInfo(evidence:string[],idleMs:number,extra:Partial<BlockedInfo>={}):BlockedInfo{
 const ev=cleanEvidence(evidence);const auth=looksLikeAuth(ev);
 return blockedFrom(auth?'auth_required':'stalled',{...extra,evidence:[`no provider progress for ${Math.round(idleMs/1000)} s`,...ev]});
}

const CONTAINMENTS=['active','unavailable','off'];
/** Whitelisted, typed copy of the termination facts; anything unexpected is dropped (never inferred, never defaulted to "terminated"). */
function publicTermination(t:any):TerminationFacts|null{
 if(!t||typeof t!=='object'||!CONTAINMENTS.includes(t.containment))return null;
 return {containment:t.containment,treeTerminated:t.treeTerminated===true?true:t.treeTerminated===false?false:null,...(typeof t.basis==='string'?{basis:cleanLine(t.basis,40)}:{}),...(typeof t.path==='string'?{path:cleanLine(t.path,40)}:{})};
}
/** The only view of a blocked reason that leaves the process (panel/API): whitelisted fields, re-sanitized and bounded. The agent's preserved partial answer (`progress`) is deliberately NOT included. */
export function publicBlocked(b:any):Omit<BlockedInfo,'progress'>|null{
 if(!b||typeof b!=='object'||!(BLOCK_REASONS as readonly string[]).includes(b.reason))return null;
 return {
  reason:b.reason,
  ...(typeof b.provider==='string'?{provider:cleanLine(b.provider,60)}:{}),...(typeof b.node==='string'?{node:cleanLine(b.node,80)}:{}),
  ...(typeof b.at==='number'?{at:b.at}:{}),
  evidence:cleanEvidence(Array.isArray(b.evidence)?b.evidence:[]),
  action:cleanLine(typeof b.action==='string'&&b.action?b.action:b.reason==='stalled'?stalledAction(publicTermination(b.termination)):RECOMMENDED_ACTION[b.reason as BlockReason],400),
  ...(typeof b.question==='string'?{question:cleanLine(b.question,500)}:{}),
  ...(Array.isArray(b.options)?{options:b.options.slice(0,5).map((o:unknown)=>cleanLine(o,120)).filter(Boolean)}:{}),
  ...(b.effects?{effects:true}:{}),
  ...(publicTermination(b.termination)?{termination:publicTermination(b.termination)!}:{}),
 };
}
