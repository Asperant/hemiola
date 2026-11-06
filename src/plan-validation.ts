/**
 * Plan validation errors and the bounded plan-repair prompt. A planner response that fails strict validation is NOT trusted and NOT silently fixed: the
 * validator's precise (sanitized) findings are handed back to the planner exactly once per allowed repair, every attempt is a counted provider call,
 * and when the limit is reached the task stops with a structured `plan_invalid` outcome. Nothing here widens a scope or relaxes a rule.
 */
import {ZodError} from 'zod';
import {redact} from './security.js';

export class PlanValidationError extends Error{
 constructor(public readonly problems:string[],/** schema = invalid; constraint = violates an explicit user work-breakdown constraint */public readonly kind:'schema'|'constraint'='schema'){super('Plan rejected: '+problems.join('; ').slice(0,600));this.name='PlanValidationError';}
}
const clean=(s:string)=>redact(s.replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim()).slice(0,300);
/** Precise, bounded, display-safe problem list for any error thrown while parsing/validating/reviewing a plan. */
export function describePlanProblems(e:unknown):string[]{
 if(e instanceof PlanValidationError)return e.problems;
 if(e instanceof ZodError)return e.issues.slice(0,8).map(i=>clean(`${i.path.join('.')||'(root)'}: ${i.message}`));
 if(e instanceof SyntaxError)return [clean('the response is not valid JSON ('+e.message+')')];
 return [clean(String((e as Error)?.message??e))||'unknown plan problem'];
}
/** Appended to the planning prompt of a repair attempt. Carries the validator's findings and (bounded) the rejected plan, never any credential. */
export function repairPromptSuffix(problems:string[],rejectedText:string):string{
 const list=problems.slice(0,8).map(p=>'- '+p).join('\n');
 const plan=redact(rejectedText.trim()).slice(0,6000);
 return `\n\nYOUR PREVIOUS PLAN WAS REJECTED by the orchestrator's validator before any work started. Problems:\n${list}\nFix exactly these problems and return the COMPLETE corrected plan as ONLY the JSON object (same schema). Do not re-explore the project; you already know it. Scope rules: a scope is a project-relative file or directory path such as "src/pkg" (a directory scope covers everything beneath it, so never end a scope with "/**" or "/"); no absolute paths, no "..", no wildcard-only first segment.\nRejected plan (for reference):\n${plan}`;
}
/** Appended when a VALID plan has nodes that are estimated too large for one agent call. The plan is not wrong, only risky: the planner may improve it once. */
export function refinementPromptSuffix(problems:string[],planText:string):string{
 const list=problems.slice(0,6).map(p=>'- '+p).join('\n');const plan=redact(planText.trim()).slice(0,6000);
 return `\n\nYOUR PLAN IS VALID BUT TOO COARSE: the orchestrator estimates that some writer nodes are too large for a single agent call (a node that times out after writing files cannot simply be replayed). Estimates:\n${list}\nReturn the COMPLETE improved plan as ONLY the JSON object (same schema): split the large nodes as described, keep every requirement covered, keep scopes disjoint between nodes that may run in parallel, and keep tests and documentation as separate nodes depending on the code they cover. Do not re-explore the project. Use as many nodes as the work needs (do not merge nodes to reduce the count), make nodes depend on each other only where one truly needs the other's files or interfaces so independent nodes can run in parallel; small nodes stay as they are.\nPrevious plan (for reference):\n${plan}`;
}
