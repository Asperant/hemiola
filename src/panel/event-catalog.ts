/**
 * Canonical classification of the append-only event log for the operations console. The log itself carries only `type` + JSON; category and severity are
 * assigned HERE (one place, server side) so that filtering, paging and the UI agree. Unknown types are never hidden: they land in `system`/`info`, flagged `mapped:false`.
 */
export const CATEGORIES=['scheduler','provider','quota','security','task','planning','verification','recovery','git','system'] as const;
export type Category=typeof CATEGORIES[number];
export const SEVERITIES=['info','warning','error'] as const;
export type Severity=typeof SEVERITIES[number];
type Entry=[Category,Severity];
const T:Record<string,Entry>={};
const add=(c:Category,s:Severity,...types:string[])=>{for(const t of types)T[t]=[c,s];};
// task lifecycle and control
add('task','info','submitted','submitted_via_panel','READY','RUNNING','RECOVERING','PAUSED','COMPLETED','CANCELLED','task_metrics','control_requested','control_applied','control_signal_dispatched','control_message_ignored','task_retry_requested','final_prepared','final_report_status','leader_changed','agent_selection','memory_update_ok');
add('task','warning','BLOCKED','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','task_blocked','task_retry_scheduled','control_warning','agent_needs_attention','memory_entry_rejected','memory_update_failed','final_deterministic_refused','task_outcome');
add('task','error','FAILED');
// scheduler / budget / nodes
add('scheduler','info','parallelism_decision','batch_scheduled','node_started','node_accepted','budget_forecast','budget_reconciled','call_reserved','call_released');
add('scheduler','warning','node_retry','node_blocked');
add('scheduler','error','node_failed');
// provider calls and routing
add('provider','info','provider_assigned','provider_call_started','model_call','routing_decision','provider_terminated');
add('provider','warning','provider_timeout','provider_fallback','provider_call_skipped','routing_unavailable','model_incompatible');
add('provider','error','provider_error');
// quota
add('quota','info','quota_gate');
add('quota','warning','quota_stop_reached','reservation_orphaned');
// planning
add('planning','info','planning_attempt','planning_staged','plan_quality','plan_sizing','plan_fragments_merged','plan_oversized_accepted','plan_expanded','plan_refinement_requested','plan_refinement_discarded','plan_repaired','project_fingerprint_scope','escalation','failure_classified','planning_fallback_accepted');
add('planning','warning','plan_rejected','plan_expansion_rejected','plan_continuation_blocked');
add('planning','error','planning_circuit_breaker');
// verification
add('verification','info','verification','pre_verification_task_diff','verification_side_effects_isolated');
add('verification','warning','verification_side_effect_conflict');
add('verification','warning','verification_failure_typed');
add('verification','error','verification_refused');
// recovery
add('recovery','info','node_partial_recovered','failed_call_diff_inspected','recovery_safe','recovery_quarantine','recovery_restore','fresh_retry','fresh_session_required');
add('recovery','warning','recovery_unsafe');
add('recovery','warning','recovery_paused','node_interrupted');
add('recovery','error','recovery_blocked','node_partial_unrecoverable');
// git / files
add('git','info','file_snapshot_taken','rollback_result');
add('git','warning','commit_withheld','git_untrusted','file_snapshot_unavailable','file_snapshot_incomplete','file_snapshot_after_incomplete','file_snapshot_after_failed');
// security
add('security','info','worker_sandbox','worker_containment');
add('security','info','scratch_audit');
add('security','warning','scope_untracked_areas','scope_violation_cleanup','scope_violation_cleanup_failed');
add('security','info','scope_audit');
add('security','error','preexisting_change_conflict');
add('git','info','generated_output');
add('recovery','info','node_repair_requested');
add('recovery','info','node_repair_redirected');
add('recovery','warning','repair_owner_ambiguity');
add('recovery','info','result_contract_repair_started','result_contract_repaired');
add('recovery','warning','result_contract_invalid','result_contract_repair_advisory');
add('recovery','error','result_contract_repair_failed');
add('scheduler','info','scope_closure');
add('recovery','warning','node_outputs_missing');
add('recovery','error','node_repair_refused');
add('security','error','security_refused','scope_violation');
add('system','info','tool_check');

export type Classified={category:Category;severity:Severity;mapped:boolean};
export function classify(type:string,payload?:any):Classified{
 const e=T[type];if(!e)return {category:'system',severity:'info',mapped:false};
 let severity=e[1];
 // payload-dependent adjustments (display only; filtering uses the static severity so that SQL and UI agree on type lists)
 if(type==='verification'&&payload&&payload.ok===false)severity='error';
 if(type==='provider_terminated'&&payload&&payload.confirmed===false)severity='error';
 if((type==='worker_containment'||type==='worker_sandbox')&&payload?.state==='stopped'&&payload?.termination&&payload.termination.treeTerminated===false)severity='error';
 return {category:e[0],severity,mapped:true};
}
/** Types for a category/severity filter (static classification). */
export const typesOf=(f:{category?:string[];severity?:string[]}):string[]=>Object.entries(T).filter(([,[c,s]])=>(!f.category?.length||f.category.includes(c))&&(!f.severity?.length||f.severity.includes(s))).map(([t])=>t);
export const KNOWN_TYPES=Object.keys(T);
/** Event types that make up the security feed. */
export const SECURITY_FEED_TYPES=['security_refused','scope_violation','scope_untracked_areas','git_untrusted','commit_withheld','verification_refused','provider_terminated','worker_containment','worker_sandbox'];
