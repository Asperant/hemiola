/**
 * Typed stop conditions. Free-text error messages stay for humans and legacy records, but nothing in the control flow parses them: a stop that the
 * orchestrator understands carries stable, machine-readable facts (`StopFacts`) that end up in `payload.outcome` (see outcome.ts).
 */
/** Incomplete or ambiguous work must be reconciled, never classified by error text for automatic retry. */
export class IncompleteWork extends Error{}
/** The task's time/token/call/re-planning budget is used up. */
export class BudgetExceeded extends IncompleteWork{constructor(message:string,public readonly kind:'calls'|'duration'|'tokens'|'unknown'='unknown',/** structured facts for the outcome: ceiling, used, reserved capacity, whether anything was dispatched */public readonly details:Record<string,unknown>={}){super(message);}}

export type StopCode=
 // planning
 |'plan_invalid'|'plan_constraints_unmet'|'planning_budget_exhausted'
 // budgets and recovery
 |'budget_exhausted'|'security_refused'|'partial_writer_unreconciled'|'resume_exhausted'|'recovery_ambiguous'|'scope_violation'|'containment_unverified'
 // verification, commit
 |'verification_failed'|'verification_unavailable'|'verification_unsafe'|'verification_timeout'|'verification_rollback_blocked'|'commit_blocked'
 // execution
 |'node_failed'|'node_timeout'|'incomplete_work'|'dependency_stalled'|'interrupted'
 // user / provider (mirrors BlockReason in providers/interaction.ts)
 |'clarification_requested'|'agent_blocked'|'auth_required'|'permission_denied'|'stalled'|'provider_contract';

export type StopFacts={
 code:StopCode;
 /** Re-running the task (orchestrator retry) cannot duplicate or corrupt work. */
 retrySafe:boolean;
 /** Partial work can be reconciled (true), cannot (false) or this is not about partial work (null). */
 reconcilable:boolean|null;
 userInputRequired:boolean;
 /** What the operator should do (plain sentence, no secrets). */
 action:string;
 /** Provider process-tree cleanup was positively verified for the work that stopped (null = not applicable / unknown). */
 cleanupVerified?:boolean|null;
 nodes?:{partial?:string[];failed?:string[]};
 files?:{path:string;change:string}[];
 details?:Record<string,unknown>;
};
export class StopError extends IncompleteWork{
 constructor(message:string,public readonly stop:StopFacts){super(message);this.name='StopError';}
}
