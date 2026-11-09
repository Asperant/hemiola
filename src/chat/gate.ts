import type { ChatAction } from './actions.js';
import type { UserIntent } from './intent.js';
import type { ChatRisk } from './risk.js';

export type ChatGateContext = {
  projectPresent: boolean;
  gitPinned: boolean;
  autoStart: boolean;
  rateLimited: boolean;
  activeTask: boolean;
  predecessorStatus: string | null;
  sandboxReady: boolean;
  workerReady: boolean;
  retryAttempt: number;
};
export type ChatGateDecision =
  | { kind: 'auto'; reason: 'safe_change' }
  | { kind: 'queued'; reason: 'active_task' }
  | { kind: 'confirm'; reason: string; risks: ChatRisk[] }
  | { kind: 'wait'; reason: 'project_required' | 'git_pin_required' | 'sandbox_unavailable' | 'worker_unavailable' }
  | { kind: 'reject'; reason: 'user_negated' }
  | { kind: 'noop'; reason: 'no_action' | 'clarify' | 'unsupported_action' };

const predecessorIsGood = (status: string | null): boolean => status === null || status.toUpperCase() === 'COMPLETED';

/** Pure, fail-closed action gate. Only a narrow, first-attempt safe change can auto-start. */
export function decideChatAction(input: {
  action: ChatAction | null | undefined;
  intent: UserIntent;
  risks: ChatRisk[];
  context: ChatGateContext;
}): ChatGateDecision {
  const { action, intent, risks, context } = input;
  if (!action) return { kind: 'noop', reason: 'no_action' };
  if (action.action === 'clarify') return { kind: 'noop', reason: 'clarify' };
  if (action.action === 'suggest_revert') return { kind: 'confirm', reason: 'revert_requires_confirmation', risks };
  if (action.action !== 'start_task') return { kind: 'noop', reason: 'unsupported_action' };
  if (intent === 'negated') return { kind: 'reject', reason: 'user_negated' };
  if (!context.projectPresent) return { kind: 'wait', reason: 'project_required' };
  if (!context.gitPinned) return { kind: 'wait', reason: 'git_pin_required' };
  if (!context.sandboxReady) return { kind: 'wait', reason: 'sandbox_unavailable' };
  if (!context.workerReady) return { kind: 'wait', reason: 'worker_unavailable' };
  if (risks.length) return { kind: 'confirm', reason: 'risk_detected', risks };
  if (intent !== 'change') return { kind: 'confirm', reason: 'intent_uncertain', risks };
  if (!context.activeTask && !predecessorIsGood(context.predecessorStatus)) return { kind: 'confirm', reason: 'predecessor_not_completed', risks };
  if (!context.autoStart) return { kind: 'confirm', reason: 'auto_start_disabled', risks };
  if (context.rateLimited) return { kind: 'confirm', reason: 'rate_limited', risks };
  if (context.retryAttempt !== 1) return { kind: 'confirm', reason: 'not_first_attempt', risks };
  if (context.activeTask) return { kind: 'queued', reason: 'active_task' };
  return { kind: 'auto', reason: 'safe_change' };
}
