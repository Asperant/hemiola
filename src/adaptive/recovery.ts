/**
 * A writer node that failed after changing files continues in a FRESH provider session on the current project state (pure helpers). Nothing is restored, quarantined or replayed with
 * the original prompt: the files it left are the project's state, the next run is told about them, and the final verification judges the result.
 */
export type FailureKind='timeout'|'transient'|'quota'|'rate_limit'|'crash'|'auth'|'permanent'|'unknown';
export type FailureFacts={kind:FailureKind;message:string;/** executor verification of the provider process tree (null = not available) */termination:{containment:string;treeTerminated:boolean|null}|null;provider?:string;model?:string|null;callId?:string;role?:string};
/** Failures that say nothing about the quality of the work done so far: the same job may continue. Everything else (an explicit provider error, a denied permission, an unknown cause) is not continued automatically. */
export const RESUMABLE:ReadonlySet<FailureKind>=new Set<FailureKind>(['timeout','transient','quota','rate_limit','crash']);

export type NodeRecovery={state:'resumed';count:number;reason:string;at:number;files:{path:string;change:string}[];total?:number};
/** What a continued agent is told. It is context about files on disk, never a claim that they are correct. */
export function resumeContext(r:NodeRecovery):string{
 const more=(r.total??r.files.length)-Math.min(40,r.files.length);const files=r.files.slice(0,40).map(f=>`- ${f.path} (${f.change})`).join('\n')+(more>0?`\n- ... and ${more} more file(s) (list them with your tools; all are kept exactly as they are)`:'');
 return `\nRESUME CONTEXT (continuation #${r.count}): a previous run of THIS subtask stopped (${r.reason}) after writing the files below. They are kept exactly as they are and are NOT a verified result. First inspect them. Keep what is correct and complete, do NOT rewrite files that are already complete, and do only the work that is still missing for the acceptance criterion; then run the project's tests once. Files written so far:\n${files||'(none recorded)'}${r.files.length>40?`\n... and ${r.files.length-40} more`:''}`;
}
