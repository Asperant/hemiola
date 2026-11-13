import type { Store } from '../queue/task-store.js';
import { redact } from '../security.js';
import { retryAdvice } from '../panel/retry-advice.js';
import { taskDiff } from '../panel/task-git-review.js';

type LinkedTask = {
  conversation_id: string;
  task_id: string;
  status: string;
  payload: string;
  cwd: string;
  transition_id: number;
};
const json = (raw: string): any => { try { return JSON.parse(raw) ?? {}; } catch { return {}; } };

function milestone(row: LinkedTask, payload: any) {
  const status = row.status;
  if (status === 'READY' || status === 'WAITING_FOR_QUOTA' || status === 'WAITING_FOR_RESOURCES') return null;
  if (status === 'RUNNING' || status === 'RECOVERING') return { label: 'Görev çalışmaya başladı.', type: 'started' };
  if (status === 'PAUSED') return { label: 'Görev duraklatıldı.', type: 'stopped' };
  if (status === 'BLOCKED' || status === 'FAILED') {
    const advice = retryAdvice({ status, outcome: payload.outcome, blocked: payload.blocked });
    const hasQuestion = typeof payload.blocked?.question === 'string' && payload.blocked.question.trim().length > 0;
    const waiting = payload.outcome?.code === 'clarification_requested' || payload.blocked?.reason === 'clarification_requested' || payload.outcome?.userInputRequired === true || (payload.outcome?.code !== 'security_refused' && hasQuestion) || (payload.outcome?.code !== 'security_refused' && advice.allowed && advice.level === 'caution');
    if (waiting) {
      const question = typeof payload.blocked?.question === 'string' ? `\n${redact(payload.blocked.question).slice(0, 500)}` : '';
      return { label: `Görev sizden bilgi veya onay bekliyor.${question}`, type: 'user_waiting' };
    }
    return { label: status === 'FAILED' ? 'Görev başarısız oldu.' : 'Görev engellendi.', type: status.toLowerCase() };
  }
  if (status === 'COMPLETED') return { label: 'Görev tamamlandı.', type: 'completed' };
  if (status === 'CANCELLED') return { label: 'Görev iptal edildi.', type: 'cancelled' };
  return null;
}

/** Projects durable task milestones into chat using unique dedupe keys; safe to call after every worker restart. */
export function projectChatTasks(store: Store, now = Date.now()): number {
  const rows = store.db.prepare(`WITH linked AS (
      SELECT a.id action_id,a.conversation_id,t.id task_id,t.status,t.payload,t.cwd,
        -- A running task re-enters RUNNING at every phase (planning, each node batch, verification): that is ONE "started" milestone, not one per phase.
        -- It becomes a new milestone only after the task actually stopped in between (paused, blocked, failed, cancelled).
        CASE WHEN t.status IN ('RUNNING','RECOVERING') THEN COALESCE((SELECT MAX(e.id) FROM events e WHERE e.task_id=t.id AND e.type IN ('PAUSED','BLOCKED','FAILED','CANCELLED')),0)
        ELSE COALESCE((SELECT MAX(e.id) FROM events e WHERE e.task_id=t.id AND e.type=t.status),t.updated_at) END transition_id
      FROM chat_actions a JOIN tasks t ON t.id=a.task_id
      WHERE a.task_id IS NOT NULL AND a.kind='start_task'
    )
    SELECT linked.* FROM linked WHERE status IN ('RUNNING','RECOVERING','PAUSED','BLOCKED','FAILED','COMPLETED','CANCELLED') AND (
      NOT EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=linked.conversation_id AND m.dedupe='task:'||linked.task_id||':'||linked.status||':'||linked.transition_id)
      OR (linked.status='COMPLETED' AND json_type(linked.payload,'$.result')='text' AND length(trim(json_extract(linked.payload,'$.result')))>0
        AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=linked.conversation_id AND m.dedupe='task:'||linked.task_id||':'||linked.status||':'||linked.transition_id||':result'))
    ) ORDER BY action_id LIMIT 500`).all() as LinkedTask[];
  let inserted = 0;
  for (const row of rows) {
    const payload = json(row.payload), update = milestone(row, payload);
    if (!update) continue;
    const transitionKey = `${row.task_id}:${row.status}:${row.transition_id}`;
    let resultText = '';
    const resultDedupe = `task:${transitionKey}:result`;
    const resultExists = !!store.db.prepare('SELECT 1 FROM messages WHERE conversation_id=? AND dedupe=?').get(row.conversation_id, resultDedupe);
    if (!resultExists && row.status === 'COMPLETED' && typeof payload.result === 'string' && payload.result.trim()) {
      const sections = [redact(payload.result).slice(0, 2600)];
      try {
        const diff = taskDiff(store, row.task_id);
        if (diff.files.length) sections.push(`Files changed:\n${diff.files.slice(0, 12).map((file: any) => `- ${redact(typeof file==='string'?file:file.path).slice(0, 180)}`).join('\n')}`);
        if (diff.commit) sections.push(`Commit: ${diff.commit.slice(0, 12)}`);
      } catch { /* task result is still useful if the repository can no longer be safely inspected */ }
      if (Array.isArray(payload.checksResult?.results) && payload.checksResult.results.length) {
        const checks = payload.checksResult.results.slice(0, 8).map((check: any) => `${check.ok === true || check.code === 0 ? 'PASS' : check.ok === false || check.code !== undefined ? 'FAIL' : 'CHECK'} ${redact(String(check.cmd || 'verification')).slice(0, 120)}`);
        sections.push(`Verification${payload.validated === true ? ' (validated)' : ''}:\n${checks.join('\n')}`);
      }
      resultText = redact(sections.join('\n\n')).slice(0, 4000);
    }
    inserted += store.db.transaction(() => {
      const event = store.db.prepare(`INSERT OR IGNORE INTO messages
        (conversation_id,role,kind,content,meta,task_id,dedupe,created_at)
        VALUES(?,'event','task_card',?,?,?, ?,?)`).run(
        row.conversation_id, update.label, JSON.stringify({ status: row.status, milestone: update.type }), row.task_id,
        `task:${transitionKey}`, now,
      ).changes;
      const result = resultText ? store.db.prepare(`INSERT OR IGNORE INTO messages
        (conversation_id,role,kind,content,meta,task_id,dedupe,created_at)
        VALUES(?,'event','task_result',?,'{}',?,?,?)`).run(
        row.conversation_id, resultText, row.task_id, resultDedupe, now,
      ).changes : 0;
      if (event || result) store.db.prepare('UPDATE conversations SET updated_at=MAX(?,updated_at+1) WHERE id=?').run(now, row.conversation_id);
      return event + result;
    }).immediate();
  }
  return inserted;
}
