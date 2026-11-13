import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/queue/task-store.js';
import { ChatStore } from '../src/chat/store.js';
import { projectChatTasks } from '../src/chat/projector.js';

function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-projector-'));
  const store = new Store(join(dir, 'state.sqlite3'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const chat = new ChatStore(store.db), conversation = chat.createConversation({});
  return { store, chat, conversation };
}

function linkedTask(store: Store, conversationId: string, status: string, payload: Record<string, unknown> = {}) {
  const taskId = store.submit('projector fixture', '/tmp');
  store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run(status, JSON.stringify(payload), taskId);
  store.event(taskId, status, {});
  store.db.prepare(`INSERT INTO chat_actions(conversation_id,kind,status,payload,task_id,created_at,decided_at)
    VALUES(?,'start_task','started','{}',?,1,1)`).run(conversationId, taskId);
  return taskId;
}

test('projector deduplicates milestones and completion results across repeated calls/restarts', (t) => {
  const f = setup(t), taskId = linkedTask(f.store, f.conversation.id, 'RUNNING', {});
  assert.equal(projectChatTasks(f.store, 20), 1);
  assert.equal(projectChatTasks(f.store, 30), 0);
  const running = f.chat.detail(f.conversation.id)!.messages;
  assert.equal(running.filter((m: any) => m.dedupe.startsWith(`task:${taskId}:RUNNING:`)).length, 1);
  f.store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('COMPLETED', JSON.stringify({ result: 'Verified result' }), taskId);f.store.event(taskId,'COMPLETED',{});
  assert.equal(projectChatTasks(f.store, 40), 2, 'completion milestone and result are inserted atomically');
  assert.equal(projectChatTasks(f.store, 50), 0, 'restarting projector does not duplicate either row');
  const rows = f.chat.detail(f.conversation.id)!.messages;
  assert.deepEqual(rows.filter((m: any) => m.task_id === taskId).map((m: any) => m.kind), ['task_card', 'task_card', 'task_result']);
  assert.equal(rows.at(-1)!.content, 'Verified result');
});

test('projector emits each terminal state and user-waiting clarification with stable dedupe keys', (t) => {
  const f = setup(t);
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['BLOCKED', { outcome: { code: 'clarification_requested' }, blocked: { reason: 'clarification_requested', question: 'Which layout?' } }, 'user_waiting'],
    ['BLOCKED', { outcome: { code: 'security_refused', retrySafe: false, reconcilable: false, partialNodes: [] }, blocked: { reason: 'security_refused' } }, 'blocked'],
    ['FAILED', { outcome: { code: 'provider_error', retrySafe: true, reconcilable: true, cleanupVerified: true, partialNodes: [] } }, 'failed'],
    ['COMPLETED', { result: 'Done' }, 'completed'],
    ['CANCELLED', {}, 'cancelled'],
  ];
  for (const [status, payload, expected] of cases) {
    const taskId = linkedTask(f.store, f.conversation.id, status, payload);
    assert.equal(projectChatTasks(f.store, 100), 1 + (status === 'COMPLETED' ? 1 : 0));
    const row = f.store.db.prepare("SELECT content,dedupe,meta FROM messages WHERE task_id=? AND kind='task_card' ORDER BY id DESC LIMIT 1").get(taskId) as any;
    assert.match(row.dedupe, new RegExp(`^task:${taskId}:${status}:`));
    assert.equal(JSON.parse(row.meta).milestone, expected);
    if (payload.blocked && typeof (payload.blocked as any).question === 'string') assert.match(row.content, /Which layout/);
  }
  assert.equal(projectChatTasks(f.store, 101), 0);
});

test('a second failure after a retry receives a new stable transition key', (t) => {
  const f = setup(t), taskId = linkedTask(f.store, f.conversation.id, 'FAILED', { outcome: { code: 'provider_error', retrySafe: true, reconcilable: true, cleanupVerified: true, partialNodes: [] } });
  assert.equal(projectChatTasks(f.store, 300), 1);
  f.store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('READY', '{}', taskId);f.store.event(taskId,'READY',{});
  f.store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('FAILED', JSON.stringify({ outcome: { code: 'provider_error', retrySafe: true, reconcilable: true, cleanupVerified: true, partialNodes: [] }, result: 'second attempt failed' }), taskId);f.store.event(taskId,'FAILED',{});
  assert.equal(projectChatTasks(f.store, 400), 1);
  const rows=f.store.db.prepare("SELECT dedupe FROM messages WHERE task_id=? AND kind='task_card'").all(taskId) as Array<{dedupe:string}>;
  assert.equal(rows.length,2);assert.notEqual(rows[0]!.dedupe,rows[1]!.dedupe);
});

test('projector redacts and bounds results, and ignores tasks not linked to a chat action', (t) => {
  const f = setup(t);
  const linked = linkedTask(f.store, f.conversation.id, 'COMPLETED', { result: `api_key=supersecret ${'x'.repeat(5000)}` });
  const unrelated = f.store.submit('not a chat task', '/tmp');
  f.store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('COMPLETED', JSON.stringify({ result: 'unrelated' }), unrelated);
  assert.equal(projectChatTasks(f.store, 200), 2);
  const result = f.store.db.prepare("SELECT content FROM messages WHERE task_id=? AND kind='task_result'").get(linked) as { content: string };
  assert.ok(result.content.length <= 4000);
  assert.doesNotMatch(result.content, /supersecret/);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM messages WHERE task_id=?').get(unrelated) && (f.store.db.prepare('SELECT COUNT(*) n FROM messages WHERE task_id=?').get(unrelated) as any).n, 0);
});

test('projector continues past the first 500 already-linked tasks to project task 501',t=>{
 const f=setup(t);let last='';
 for(let i=0;i<501;i++)last=linkedTask(f.store,f.conversation.id,'RUNNING',{});
 assert.equal(projectChatTasks(f.store,500),500);
 assert.equal(projectChatTasks(f.store,600),1);
 const row=f.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE task_id=? AND kind='task_card'").get(last) as {n:number};
 assert.equal(row.n,1,'the 501st task is not starved by the stable first 500');
});

test('a task that re-enters RUNNING at every phase posts one "started" message; after a pause it posts a second one', (t) => {
  const f = setup(t), taskId = linkedTask(f.store, f.conversation.id, 'RUNNING', {});
  const started = () => f.chat.detail(f.conversation.id)!.messages.filter((m: any) => m.task_id === taskId && m.content === 'Görev çalışmaya başladı.').length;
  assert.equal(projectChatTasks(f.store, 20), 1);
  // planning -> execution -> verification: the worker patches RUNNING again each time
  for (let phase = 0; phase < 3; phase++) { f.store.event(taskId, 'RUNNING', { phase }); projectChatTasks(f.store, 30 + phase); }
  assert.equal(started(), 1, 'phase changes are not new milestones');
  f.store.db.prepare('UPDATE tasks SET status=? WHERE id=?').run('PAUSED', taskId); f.store.event(taskId, 'PAUSED', {}); projectChatTasks(f.store, 40);
  f.store.db.prepare('UPDATE tasks SET status=? WHERE id=?').run('RUNNING', taskId); f.store.event(taskId, 'RUNNING', {}); projectChatTasks(f.store, 50);
  assert.equal(started(), 2, 'resuming after a pause is announced again');
  f.store.event(taskId, 'RUNNING', {}); projectChatTasks(f.store, 60);
  assert.equal(started(), 2);
});
