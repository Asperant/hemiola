/**
 * Canonical classification of the append-only event log for the operations console. The log itself carries only `type` + JSON; category and severity are
 * assigned HERE (one place, server side) so that filtering, paging and the UI agree. Unknown types are never hidden: they land in `system`/`info`, flagged `mapped:false`.
 */
export const CATEGORIES=['scheduler','provider','quota','security','task','planning','verification','recovery','git','system','chat'] as const;
export type Category=typeof CATEGORIES[number];
export const SEVERITIES=['info','warning','error'] as const;
export type Severity=typeof SEVERITIES[number];
type Entry=[Category,Severity];
const T:Record<string,Entry>={};
const add=(c:Category,s:Severity,...types:string[])=>{for(const t of types)T[t]=[c,s];};
// task lifecycle and control
add('task','info','submitted','submitted_via_panel','READY','RUNNING','RECOVERING','PAUSED','COMPLETED','CANCELLED','task_metrics','control_requested','control_applied','control_signal_dispatched','control_message_ignored','task_retry_requested','task_recovery_requested','task_recovery_scope_applied','task_git_reverted','final_prepared','final_report_status','leader_changed','agent_selection','memory_update_ok');
add('task','info','quota_wait_reevaluated');
add('task','info','control_superseded');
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
add('verification','info','verification','verification_side_effects');
add('verification','warning','verification_failure_typed');
add('verification','error','verification_refused');
// recovery
add('recovery','info','node_partial_recovered','fresh_session_required');
add('recovery','warning','user_changes_protected','recovery_paused','node_interrupted');
// git / files
add('git','info','git_diff_observed');
add('git','warning','commit_withheld','git_untrusted');
add('system','info','project_added','model_preference_changed','provider_preference_changed','role_model_preference_changed','role_model_preference_skipped','routing_preference_changed','task_defaults_changed','config_settings_changed');
// security
add('security','info','worker_sandbox','worker_containment');
add('security','info','scratch_audit');
add('security','info','scope_audit');
add('security','error','user_dirty_overwrite');
add('recovery','info','node_repair_requested','agent_blocked_repair_handoff');
add('recovery','info','node_repair_redirected');
add('recovery','warning','repair_owner_ambiguity');
add('recovery','warning','result_contract_invalid','node_repair_refused','checkpoint_mismatch');
add('planning','info','planner_changed_project','final_reporter_changed_project');
add('security','error','security_refused','scope_violation');
add('system','info','tool_check');
add('chat','info','chat_turn_started','chat_turn_finished','chat_action_parsed','chat_action_decided','chat_action_confirmed','chat_action_dismissed','chat_summary_written','chat_summary_updated','chat_session_reset');
add('chat','warning','chat_turn_interrupted','chat_action_malformed','chat_summary_failed','chat_model_mismatch');
add('chat','error','chat_turn_failed','chat_turn_cancelled');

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
export const SECURITY_FEED_TYPES=['security_refused','scope_violation','user_dirty_overwrite','git_untrusted','commit_withheld','verification_refused','provider_terminated','worker_containment','worker_sandbox'];
