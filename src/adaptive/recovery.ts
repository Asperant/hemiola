/**
 * Safe reconciliation of a writer node that stopped after changing files (pure, deterministic).
 *
 * A stopped writer leaves two kinds of uncertainty: WHAT it left behind and whether anything is STILL running. Both are decided from evidence the orchestrator
 * can check itself — file-state attribution by the ledger, the executor's process-tree verification, and the set of files this task created — never from the
 * model's own account of what it did. Auto-resume is allowed only when every rule below holds; otherwise the partial work is preserved untouched and the task
 * stops with a structured outcome (nothing is deleted, rolled back or overwritten, and nothing is replayed with the original prompt).
 */
import type {StopCode} from '../errors.js';

export type Change={path:string;change:'added'|'modified'|'deleted'};
export type FailureKind='timeout'|'transient'|'quota'|'rate_limit'|'crash'|'auth'|'permanent'|'unknown';
export type FailureFacts={kind:FailureKind;message:string;/** executor verification of the provider process tree (null = not available) */termination:{containment:string;treeTerminated:boolean|null}|null;provider?:string;model?:string|null;callId?:string;role?:string};
/** Failures that say nothing about the quality of the work done so far: the same job may continue. Everything else (an explicit provider error, a denied permission, an unknown cause) is not continued automatically. */
export const RESUMABLE:ReadonlySet<FailureKind>=new Set<FailureKind>(['timeout','transient','quota','rate_limit','crash']);

/** The failure taxonomy of the upgrade (phases A-H) as a stable label for events and metrics. */
export type FailurePhase='before_execution'|'before_mutation'|'partial_mutation'|'auth_permission'|'invalid_plan'|'verification_failure'|'cancellation'|'containment_failure';
export function failurePhase(f:{kind?:FailureKind|'plan'|'verification'|'cancel';hasEffects?:boolean;cleanupVerified?:boolean|null;dispatched?:boolean}):FailurePhase{
 if(f.cleanupVerified===false)return 'containment_failure';
 if(f.kind==='plan')return 'invalid_plan';if(f.kind==='verification')return 'verification_failure';if(f.kind==='cancel')return 'cancellation';
 if(f.kind==='auth')return 'auth_permission';
 if(f.dispatched===false)return 'before_execution';
 return f.hasEffects?'partial_mutation':'before_mutation';
}

/** Largest set of retained partial files whose integrity is verified before a continuation. Above it automatic continuation is refused (fail closed): the verification set is never truncated. */
export const MAX_RESUME_FILES=1000;
export type ResumeInput={
 effects:Change[];
 /** retained files whose path or symlink is unsafe (dangling, resolving outside the project) */unsafePaths?:string[];
 /** paths this task created (added by an accepted or resumed node); null = unknown (list overflowed or absent) */
 created:ReadonlySet<string>|null;
 failure:FailureFacts|null;
 violations:number;tainted:boolean;ambiguous:boolean;
 nodeResumes:number;taskResumes:number;limits:{node:number;task:number};
};
export type ResumeVerdict={action:'resume'|'block';code:StopCode;reasons:string[]};
const ORDER:StopCode[]=['containment_unverified','recovery_ambiguous','resume_exhausted','partial_writer_unreconciled'];
export function assessResume(i:ResumeInput):ResumeVerdict{
 const why:{code:StopCode;reason:string}[]=[];const add=(code:StopCode,reason:string)=>why.push({code,reason});
 if(i.violations>0||i.tainted||i.ambiguous)add('recovery_ambiguous','a scope violation or a change that cannot be attributed to this node was detected');
 if(!i.failure)add('recovery_ambiguous','the cause of the failure is not known');
 else{
  if(!RESUMABLE.has(i.failure.kind))add('partial_writer_unreconciled',`the failure class "${i.failure.kind}" is not continued automatically`);
  const t=i.failure.termination;
  if(!t||t.treeTerminated!==true)add('containment_unverified',t&&t.treeTerminated===false?'the provider process tree could NOT be verified gone':'process-tree cleanup was not positively verified (no containment evidence)');
 }
 if(i.effects.length>MAX_RESUME_FILES)add('partial_writer_unreconciled',`${i.effects.length} files were retained, more than the ${MAX_RESUME_FILES} whose integrity can be verified before a continuation; automatic continuation is refused rather than verifying only part of them`);
 if(i.unsafePaths?.length)add('recovery_ambiguous',`${i.unsafePaths.length} retained path(s) are unsafe (dangling symlink, or a path that resolves outside the project): ${i.unsafePaths.slice(0,3).join(', ')}`);
 const deleted=i.effects.filter(c=>c.change==='deleted');
 if(deleted.length)add('partial_writer_unreconciled',`${deleted.length} file(s) were deleted (${deleted.slice(0,3).map(c=>c.path).join(', ')}); deletions are never continued automatically`);
 const foreign=i.effects.filter(c=>c.change==='modified'&&(i.created===null||!i.created.has(c.path)));
 if(foreign.length)add('partial_writer_unreconciled',i.created===null?'the list of files created by this task is unknown, so edits to existing files cannot be told from user files':`${foreign.length} existing file(s) not created by this task were modified (${foreign.slice(0,3).map(c=>c.path).join(', ')}); they may contain user changes`);
 if(i.nodeResumes>=i.limits.node)add('resume_exhausted',`this node was already continued ${i.nodeResumes} time(s) (limit ${i.limits.node})`);
 if(i.taskResumes>=i.limits.task)add('resume_exhausted',`the task already used ${i.taskResumes} automatic continuation(s) (limit ${i.limits.task})`);
 if(!why.length)return {action:'resume',code:'node_failed',reasons:[]};
 const code=ORDER.find(c=>why.some(w=>w.code===c))!;
 return {action:'block',code,reasons:why.map(w=>w.reason)};
}

export type NodeRecovery={state:'resumed'|'unreconciled';count:number;reason:string;at:number;files:{path:string;change:string;hash?:string}[];/** real number of retained files; `files` holds all of them (with hashes) only when `complete` */total?:number;complete?:boolean;reasons?:string[];callId?:string;kind?:string};
/** What a continued agent is told. It is context about files on disk, never a claim that they are correct. */
export function resumeContext(r:NodeRecovery):string{
 const more=(r.total??r.files.length)-Math.min(40,r.files.length);const files=r.files.slice(0,40).map(f=>`- ${f.path} (${f.change})`).join('\n')+(more>0?`\n- ... and ${more} more file(s) (list them with your tools; all are kept exactly as they are)`:'');
 return `\nRESUME CONTEXT (continuation #${r.count}): a previous run of THIS subtask stopped (${r.reason}) after writing the files below. They are kept exactly as they are and are NOT a verified result. First inspect them. Keep what is correct and complete, do NOT rewrite files that are already complete, and do only the work that is still missing for the acceptance criterion; then run the project's tests once. Files written so far:\n${files||'(none recorded)'}${r.files.length>40?`\n... and ${r.files.length-40} more`:''}`;
}
/** Paths remembered as "created by this task" are bounded; beyond the bound the set is unknown (fail closed). */
export const CREATED_MAX=5000;
export function addCreated(existing:string[]|undefined,paths:string[]):{list:string[];overflow:boolean}{
 const set=new Set(existing??[]);for(const p of paths)set.add(p);const list=[...set];
 return list.length>CREATED_MAX?{list:list.slice(0,CREATED_MAX),overflow:true}:{list,overflow:false};
}
