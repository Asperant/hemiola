# Adaptive multi-agent orchestration — technical report

Status: implemented on branch `feat/adaptive-multi-agent` (based on `4aff996`). **Opt-in**: the default `schedulerMode` is `batch` and the batch scheduler is unchanged. Nothing described here runs until `"schedulerMode": "adaptive"` is set in `config.json` and the services are restarted.

> **Superseded in part.** The sections dated 2026-10-25 below (generated output / bounded scope-violation recovery, scope closure, fresh-session recovery retries and the acceptance guard) and every statement that a change outside a claim, a malformed result contract, a partial writer, a missing checkpoint match or `remainingWork` stops the task describe the earlier fail-closed model. The current model is in [observe-first.md](observe-first.md).

## 1. What was examined and what was kept

| Area | Finding in the previous design | Decision |
|---|---|---|
| `coordinator.ts` execution loop | `readyNodes(nodes, maxAgents)` → `planParallelism` → one `Promise.allSettled` **batch**; the next batch starts only after *every* agent of the batch finished (barrier); scope check once per batch with a global before/after manifest | Kept as `batch` mode. Adaptive mode replaces the loop with an event-driven pool (`src/adaptive/pool.ts`). |
| `parallelism.ts` | `slots = min(resources, quota, ready, maxAgents)` — a fixed `maxAgents` constant; CPU slots were scaled by `maxAgents` | New `adaptiveCapacity()`; `maxAgents` is **not** used in adaptive mode. |
| `scheduler.ts` | sort by `priority` only; read-only and writing nodes never share a batch | Replaced (adaptive) by critical-path + priority + aging ranking and a per-file conflict table. |
| `planner.ts` | fixed 24-node schema limit, no acceptance criterion, no plan review | `parsePlan(text,{maxNodes})` (24 stays the batch limit), `acceptance`, `remainingWork`, deterministic plan review. |
| `router.ts` / `selection.ts` | task-aware routing with verified capability tiers, effort control, cost, history — good | Kept. Added: planner-complexity cross-check, escalation boost, over-qualification penalty (adaptive only). |
| `file-locks.ts` | one project-wide `*` lock per task | Kept (a task owns its project). Intra-task file ownership is new (`src/adaptive/scopes.ts`). |
| `quota-guard.ts` | atomic reservations, persisted, per scope/group, 5 % / weekly rules | Unchanged and still the single place where quota is reserved. |
| `task-store.ts` | nodes persisted, events append-only | Added `claimNode` (atomic READY→RUNNING) and `expandGraph` (atomic transactional graph growth). **No schema migration.** |
| crash recovery | Fingerprint equality previously allowed blind `RUNNING` → `READY` replay | Adaptive recovery now blocks unresolved `RUNNING` agents even when files match; see `adaptive-audit-fixes.md`. |

## 2. Architecture

```
tick → run(task) ─ planning (leader) ─ plan review (adaptive) ─ execution ─ verification ─ commit ─ final answer
                                         │                         │
                                  analyzePlan()           AdaptiveRunner.execute()
                                                               │  loops while remainingWork
                                                               ▼
                                                         AgentPool.run()
                                          wakes on: start, EVERY agent completion
                              pump(): ready nodes ─ rank ─ file-conflict filter ─ capacity ─ claim ─ start
                              settle(): ownership check ─ accept/reject ─ expansion ─ release
```

* **No batch barrier, no polling.** `AgentPool` sleeps on a promise that is resolved by an agent completion. When an agent finishes, it is settled synchronously (result accepted or rejected, file claims and provider slot released), dependencies are re-evaluated and every node that can run *now* is started — while the other agents keep running.
* **No node count.** The number of agents at any moment is whatever resources, provider capacity, quota and file ownership allow; it rises and falls during the run (`pool.history` is recorded for the panel).
* The engine (`pool.ts`) is host-injected and deterministic; the coordinator-specific parts live in `runner.ts`.

## 3. Agent capacity (`adaptiveCapacity`)

`newSlots = min(memorySlots, cpuSlots, quotaSlots, startable, operatorCap)`

* `memorySlots = ⌊(freeRAM − minFreeMemoryMb − young·agentMemoryMb) / agentMemoryMb⌋` — free RAM (`MemAvailable`) already contains the memory of running agents, so only *new* agents are counted; agents started less than 2 s ago (`young`) are reserved explicitly because their memory is not visible yet.
* `cpuSlots = ⌊(maxCpuRatio − cpuRatio) · cores / adaptiveAgentCpuCores⌋ − young` (default 0.25 core per I/O-bound agent). Above the ceiling → 0. Unknown core count → at most one agent.
* `quotaSlots = Σ providerHeadroom` — per provider: free concurrency (its own dynamic limit, §6) bounded by 5 h headroom (`remaining − stop − reserved` / estimate) and by the weekly window; unknown/ineligible provider → 0. Minus only runner-local `unrouted` reservations: agents preparing a call or awaiting settlement after provider release. Routed young agents already appear in provider `inFlight` and are not subtracted twice.
* `operatorCap` = optional `adaptiveMaxAgents` (total running agents). **There is no default cap**; `maxAgents` is ignored in adaptive mode.
* Any non-finite measurement ⇒ 0 new agents (conservative) and the reason is recorded.
* Proof that more than five agents run: with three providers at 2 calls each the capacity is 6 and six agents run at once; with `providerPolicy.*.maxConcurrency = 4` twelve do (tests *büyük görevde 5'ten fazla…*, *…12 ajan*).

## 4. Smart sub-task creation (deterministic plan review, no extra model call)

The planner prompt (adaptive) tells the leader: a small task is **one** node; split only for different files/components that can run in parallel or for an independent review; every node needs goal, disjoint scopes and an `acceptance` criterion; very large work may be planned in phases (`remainingWork`).

`analyzePlan` then checks the plan without a model call: duplicates (similar goal + overlapping scope + same read-only flag → later node dropped, dependants re-pointed), redundant transitive dependency edges (removed), cycles (rejected), over-wide `*` scopes, vague/short goals and missing acceptance (warnings; **errors** with `adaptiveStrictPlan`), overlapping unordered scopes (reported; the scheduler serialises them), tiny nodes, and **over-splitting**: a chain `A → B` of small (complexity ≤ 2) writing nodes of the same kind where B only follows A and A has no other dependant is merged into one agent (≤ 3 per node; read-only review nodes, hard nodes and fan-in/fan-out are never merged). Every change is recorded in a `plan_quality` event.

## 5. Dynamic task graph

* **Proposal**: an accepted node may end its answer with an `ORCHESTRATOR_EXPANSION` JSON block (new analysis/fix/test nodes, optional `before` edges), and the leader is asked **once per phase** to continue a plan that declared `remainingWork`.
* **Validation (`validateExpansion`)**: budgets (`adaptiveMaxExpansions`, `adaptiveMaxExpansionNodes`, `adaptiveMaxNodes`), depth ≤ 2 (a node created by expansion may expand once more, no unbounded recursion), keys unique, dependencies exist, scopes **inside the envelope of the original plan**; leader continuations may additionally use bounded explicit `continuationScopes` declared by the initial plan (agent proposals retain their original envelope), no commit/push work, no duplicate of an existing node, no cycle (including `before` edges), `before` targets must still be `READY`.
* **Application**: `Store.expandGraph` re-validates against the rows inside one SQLite transaction and writes all nodes/edges or none. Completed nodes are never modified. Events: `plan_expanded` / `plan_expansion_rejected`.
* **Budgets** for the whole task: wall time (`adaptiveTaskBudgetMs`), tokens (`adaptiveTaskTokenBudget`; provider-reported where available, local estimate only for calls without a report), expansions. Exhaustion stops admission, keeps completed work, and ends the task `BLOCKED` with an explicit message (never retried automatically).

## 6. Scheduling, model/provider selection, provider concurrency

* **Ranking**: `score = criticalPathSeconds + 2·priority + aging(≤30)`; nodes waiting longer than `adaptiveStarvationMs` outrank everything and, if blocked by running writers, nothing that would extend their wait may start (starvation guard).
* **Selection** (per node, per call): minimum capability first (tier + effort), then cost/quality/latency among those that qualify. Added in adaptive mode: the planner's complexity is cross-checked against task type/scope/wording (raised when far below, limited when far above); an option stronger than required is penalised; escalation after a *classified* failure.
* **Failure classes** (`escalation.ts`): quota, transient, auth, insufficient_model, tool, test_failure, code, scope, unknown. Only insufficient_model/test_failure/code escalate, one step at a time: same model first → effort +1 → effort max → tier +1. Quota/transient/auth/tool/scope never change the model.
* **Provider concurrency (`provider-capacity.ts`)**: every provider has its own *ceiling* (`providerPolicy.<p>.maxConcurrency`, default = the legacy `providerConcurrency`, never unlimited, hard max 32) and a *current limit* that moves inside it: halved on a rate limit, −1 after two consecutive transient failures, halved under CPU/RAM pressure, and raised **one step at a time** after a quiet period with successes. States are kept apart: `ready`, `degraded`, `rate_limited`, `quota_exhausted` (temporary), `auth_error`, `no_subscription`, `disabled_by_user`, `unavailable`. A provider disabled by the operator (`providerPolicy.<p>.enabled=false` or a stored flag) is never re-enabled automatically; a missing subscription is never answered with a paid-API fallback (provider processes get no API keys at all). Quota can never lift a provider above its ceiling. One provider's trouble does not change another's capacity. State is persisted in `provider_state`.

## 7. File conflicts and file integrity

1. **Claims** (`scopes.ts`): each node claims canonical, project-root-relative paths. Symlinked components are resolved (aliases conflict); a link that leaves the project makes the claim *exclusive* (runs alone).
2. **Conflict rule**: write/write and read/write overlaps (path prefix) never run together; read/read may. A waiting node starts on the *current* file state.
3. **Ownership instead of a global diff** (`Ledger`): while several agents run, a changed file is attributed from the claims of the agents that were running, not from "everything that changed". A change inside exactly one running writer's claim belongs to it and is accepted when *that* node settles; a change owned by a node still running is deferred (never blamed on the node that happens to finish first); a change with **no provable owner** (outside every claim, only inside a read-only node's claim, in overlapping claims, or an identical file moving from one agent's scope into another's) is a violation.
4. **On a violation**: `scope_violation` event (candidates, `attribution: certain|ambiguous`, reasons, ≤ 20 relative paths with added/modified/deleted), none of the candidate nodes is accepted (they return to `READY`), no new agent starts, running agents finish, the task becomes `BLOCKED`. Nothing is deleted or rolled back silently. The existing batch-mode `scope_violation` check is unchanged.
5. **What this cannot prove** (stated, not hidden): logical claims do not prove authorship. A change made *inside* a running agent's own claim by someone else (the user, a background process) is indistinguishable from the agent's own work; an agent that writes into the claim of *another running* agent (and not as a recognisable move of existing content) is attributed to that other agent. Both are mitigated by disjoint claims, move detection and the acceptance check, not eliminated. Decisions that need certainty (`*`, escaping symlinks) run alone.
6. Rollback and verification happen only after the pool has drained, so they never overlap active writes. A failed agent never reverts another agent's accepted work.

## 8. Persistence and recovery

* A node is *claimed* with one conditional `UPDATE … WHERE status='READY'` (`claimNode`) — it cannot start twice. Provider success keeps the node `RUNNING`; it becomes `COMPLETED` only after settle (ownership check) — so a crash never leaves an unchecked `COMPLETED`.
* Each acceptance fingerprints only the accepted ledger snapshot, excluding concurrent unverified effects. Recovery blocks on a fingerprint mismatch **or any unresolved adaptive `RUNNING` node**, even when files match. Completed independent nodes and all files are preserved; reconciliation is required before interrupted work can run again. Quota reservations are restored as before.
* Pause/cancel: admission stops at once, running agents finish and are settled, then the request is applied at that safe boundary; resume continues with the remaining nodes exactly once.
* Failed provider calls are checked against the accepted ledger before effort retry or provider fallback. File effects require permanent reconciliation; adaptive wait/error paths preserve the accepted checkpoint. Scope violations use a typed permanent error, so filenames cannot trigger transient retry.
* Limitation: shared files and non-file side effects are not isolated or transactionally rolled back. Interrupted agents require manual reconciliation. See [audit corrections](adaptive-audit-fixes.md) for evidence and limitations.

## 9. Panel

Task detail gains: live pool card (active agents with provider/model/effort, ready, waiting by reason — files / capacity / starvation guard / dependencies —, completed/total, dynamic nodes, peak, capacity decision, per-provider capacity table, active-agent history), model-call table (task/node/provider/model/effort/duration, **reported and estimated tokens separate**, no cache figures), dynamic nodes and rejected proposals, plan quality summary, model-selection reasons and escalations. `model_call` events exist in batch mode too. No extra model calls are made for telemetry.

## 10. Configuration (all optional; existing files stay valid)

`schedulerMode` (`batch` default | `adaptive`), `adaptiveMaxAgents` (optional operator ceiling), `adaptiveAgentCpuCores` (0.25), `adaptiveMaxNodes` (60), `adaptiveMaxExpansions` (3), `adaptiveMaxExpansionNodes` (8), `adaptiveTaskBudgetMs` (4 h), `adaptiveTaskTokenBudget` (5 M), `adaptiveStarvationMs` (120 s), `adaptiveOptimizePlan` (true), `adaptiveStrictPlan` (false), `providerPolicy` (`{claude:{enabled,maxConcurrency},…}`), `adaptiveProviderCooldownMs` (60 s), `adaptiveProviderRecoveryMs` (120 s). `maxAgents=5` and `providerConcurrency=2` keep their meaning in batch mode; in adaptive mode `providerConcurrency` is only the default ceiling per provider.

## 11. Known limitations

* One task runs at a time (the service loop is unchanged); the pool is per task.
* Memory per agent is a configured estimate (`agentMemoryMb`), not measured per process.
* Technical concurrency ceilings of the provider CLIs are not discoverable; they are configured (default 2). Raising them is the operator's decision.
* The attribution limits in §7.5; expansion proposals come from model output (validated, bounded, but model-originated).
* Not exercised against live providers (see the test report): the whole suite uses mocks.

## 12. Deployment and rollback plan

1. Merge the branch, `npm run build`, restart the services (with a backup of `dist/`, units and the SQLite database — see the previous deployment reports). The default mode stays `batch`, so a restart alone changes nothing.
2. Enable per installation by adding `"schedulerMode":"adaptive"` (and, if wanted, `providerPolicy`/`adaptiveMaxAgents`) to `~/.config/ai-orchestrator/config.json`; restart.
3. First live run: a task with 2–3 independent nodes; watch the panel pool card; confirm no `scope_violation` for clean work.
4. Rollback: set `"schedulerMode":"batch"` (or remove the key) and restart — no data migration exists; tasks started in adaptive mode keep their persisted nodes/events and can be resumed in batch mode (batch mode ignores `payload.pool`/`payload.adaptive`; nodes left `RUNNING` are reset to `READY` by `recover()`). A full rollback is the previous `dist/` backup.

## 13. Test evidence (real command output: `reports/evidence/adaptive-orchestration-tests.txt`)

* `npm run typecheck` exit 0, `npm run build` exit 0, `npm test` exit 0 — **378 tests, 378 pass, 0 fail, 0 skipped** (Node v24). Previous gate 292; **86 new tests** in `adaptive-pool`, `adaptive-coordinator` (1–4), `adaptive-panel`, `adaptive-units`, `adaptive-provider-capacity` and `panel`.
* The critical case — agent A (fast), B (slow), C (independent, ready), capacity 2 — is proven at engine level (`pool.test`: *critical…*) and through the real coordinator (`KRİTİK…`): A and B start, A finishes, **C starts while B is still running**, B is never waited for. Agents are manually controlled promises, resources/quota are mocks, so the test does not depend on machine load or wall-clock timing.
* More than five agents: 6 at once (3 providers × 2), 12 with raised provider ceilings; fewer under low RAM or high CPU and growth back when resources return; refill of exactly one agent per completion with capacity 3.
* File safety: same file / parent directory / symlink alias serialised; read-only vs writer; independent files parallel; stray, deleted, moved (rename across scopes) and user-edited files make the task `BLOCKED` with a `scope_violation` event (certain vs ambiguous attribution) and none of the candidate nodes accepted; interleaved legitimate writes (incl. subdirectories) produce no false positive; failed agent does not undo a sibling's accepted work; waiting agent starts on the current file state.
* Repetition: the 85 adaptive tests ×30 sequential runs, the whole suite ×2 under CPU burn and ×12 in parallel: all green. Mutation checks (barrier restored, ownership check off, file conflicts off, global provider constant, no envelope) each turn tests red.
* Race/deadlock review: the pool is single-threaded JavaScript; `settle` is synchronous so completions cannot interleave; wake-ups use a promise captured *before* each pump (no lost wake-up; 40 simultaneous completions test); nodes that cannot start are *held* until another agent finishes (no spin) and an idle pool with only held nodes ends as `waiting` (task-level wait), so there is no state in which nothing runs and nothing is scheduled to be re-examined; synchronous throws in `run`/`settle` become a fatal end after the others drained.
* Not proven: behaviour against the live provider CLIs, real concurrent provider sessions, and a real power-loss recovery. The first live use should be a small multi-node task (§12).

## Audit corrections — 2026-10-18

The four independent-audit findings and deterministic regression evidence are documented in [adaptive-audit-fixes.md](adaptive-audit-fixes.md). With `remainingWork`, exhausted budgets, unreadable continuation JSON or rejected continuation nodes preserve that work and block verification, automatic commit and final success. Later areas must be declared as explicit bounded `continuationScopes` in the initial plan. Hash equality alone never proves a move: stable file identity proves a rename; equal-content delete/create without actor-operation evidence remains `ambiguous_move` and BLOCKED.

## Staged-plan response validation (format-only local repair)

A staged plan may legitimately defer dozens of items and include read-only inspection nodes. `src/plan-repair.ts` normalizes two recognized format-only deviations in the **already received** planning (and continuation) response, with no provider call and no retry:

* `remainingWork` as a list of strings is stored in the existing string format, one item per line, in order, nothing dropped (blank entries are the only thing discarded; `[]` means no deferred work). Bounds: at most 200 items, 4000 characters per item and 32000 characters in total. Input beyond a bound or with a non-string entry is **rejected, never truncated**. A non-empty `remainingWork` still blocks verification, commit and COMPLETED.
* `scopes: []` is accepted **only** for `readOnly: true` nodes. A node that writes must still name at least one explicit scope (schema and runner both refuse it). The stored scopes stay `[]`; for scheduling only, such a node holds a shared whole-project read claim (it waits for writers, runs beside other readers). It grants no write access and adds nothing to the continuation envelope. Read-only is enforced by the manifest comparison: any file change while it runs is a `scope_violation`.

Every repair is recorded as a `plan_repaired` event (rule names and counts, never the model's text). Path, symlink, dependency and ownership validation run unchanged after the repair. Regression fixture: `tests/fixtures/staged-plan-response-96af15d8.json` (the real provider response of the failed 2026-10-19 planning call).

## Generated output and bounded scope-violation recovery (2026-10-25, live task `0fa52cc5`)

**Failure.** Agents compiled/tested into a Git-ignored `dist-test/` and one created a helper `src/utils.ts` outside every claim. The manifest deliberately tracks Git-ignored files, so all of it became a `scope_violation`; the rejected node's files stayed on disk and were blamed on the next node that settled; the task ended BLOCKED with `userInputRequired`.

**Generated output** (`src/adaptive/generated.ts`, used by the adaptive ledger and by the batch scheduler). A NEW regular file is tolerated as build/test output only if the repository's own `.gitignore` files ignore it. Conditions, all fail-closed: the project is a Git work tree; every `.gitignore` is byte-identical to the accepted baseline (an agent cannot widen the rules and use them in the same run); the path is not protected or credential-like (`.git`, `.ssh`, `.env*`, `*.pem`, `id_*`, `node_modules`, …); not a link; at most 5000 paths per task. Anything this reader does not understand is skipped, and an unsupported negation disables it. Tolerated paths are owned by nobody, recorded in a `generated_output` event, absorbed into the accepted state and persisted (`adaptive.generated`) so later changes — and a restart — keep tolerating them. Pre-existing ignored files stay fully protected; modifying or deleting them is still a violation. Nothing is special-cased by directory name.

**Recovery** (`scopeViolationRecoveries` per task, default 3; `scopeViolationNodeRetries` per node, default 2; 0 switches it off). A violation is recoverable only if the settling agent call succeeded, every violating path is a NEW regular file outside every claim (`outside_all_claims`), none is protected/credential-like, and the settling node's own changes are all NEW files too (nothing that existed can be undone without content snapshots). Then, deterministically: the violating files and the rejected node's own new files are copied to `<data>/scope-violations/<task>/<stamp>-<n>-<label>/` (verified, owner-only; nothing is destroyed; all-or-nothing) and removed from the project; every candidate node (several when attribution is ambiguous — none of their results is trusted) is queued again with a note that names the removed files and repeats its scopes; events `scope_violation` (with `recovery`/`recoveryNotApplied`), `scope_violation_cleanup`, `node_retry` (`class: scope_violation`). Because the leftovers are gone before any sibling settles, they can no longer be mistaken for a sibling's work. Everything else is unchanged and stops the task as before: modified/deleted files, links, cross-scope moves, ambiguous owners, read-only nodes, a failed settling call, exhausted budgets.

**Limits.** A human-created new file that appears during a run is treated like an agent's (quarantined, recoverable by the operator). A node that both strays and modifies an existing file is not recoverable. If two writers are concurrent and a stray appears, both candidates are re-run (cost), not guessed.

## Structured repair requests (2026-10-25, live task `166887d6`)

**Failure.** The node that owned `tests/` found a defect in the existing `src/analyze.ts` while running its tests, edited it (outside its claims) and wrote `test/` instead of `tests/`. Writing an existing file outside the claims is never rolled back or accepted, so the task stopped. That fail-closed rule is unchanged; what was missing was a legitimate way to report such a defect.

**Protocol.** Every writer node is told: do not edit files you do not own; finish your own files and end the answer with one line `REPAIR_REQUEST: {"files":["src/analyze.ts"],"problem":"…"}` (≤ 5 existing plain paths, problem 10–2000 chars; an optional code fence is accepted). `AdaptiveRunner.queueRepair` validates it deterministically and fails closed (`node_repair_refused`, task stops, the requester is never completed): the files must exist, be literal (no wildcard), not protected or credential-like, **not** in the requester's own scopes, and be covered by the scopes of **another planned node** (so the plan already granted write authority over them); a repair node cannot ask for another repair; `nodeRepairRounds` (default 2 per node) and `taskRepairRounds` (default 4 per task) bound the loop (0 switches it off).

**Flow.** The requester's own files are accepted into the baseline (they are valid and in its claims), the requester is set back to READY with a dependency on a new node `repair-<requester>-<n>` (scope = exactly the named files, kind `debug`, priority above the requester) and a note for its next run; the pool runs the repair node (the usual scope ledger judges it: touching any other existing file is the usual fail-closed violation), then runs the requester again, which reruns its tests. Event `node_repair_requested` records requester, round, repair node, files and a redacted problem excerpt. A new-file mistake such as `test/` instead of `tests/` (no existing file touched) is handled by the scope-violation quarantine + corrective retry above; the corrective prompt repeats the assigned scopes.

**Unchanged (fail-closed).** A node that modifies an existing file outside its claims, ambiguous owners, moves, a node that broke its scopes *and* asked for a repair (no repair is scheduled for it), an exhausted budget.

## Scope closure for package-manager side effects (2026-10-25, live task `ef2e0f04`)

**Failure.** `project-foundation` owned `package.json`, `tsconfig.json` and `src`; the agent ran `npm install`, which writes a NEW `package-lock.json` beside the manifest — outside the claims. The scope-violation recovery quarantined it and re-ran the node, but every retry ran the same command and recreated the same file, so the recovery budget was spent on the first node and the task stopped BLOCKED.

**Closure** (`src/adaptive/companions.ts`, applied in `AdaptiveRunner.closeScopes` when a READY writer's claims are computed, i.e. before the node starts). A small explicit table maps a manifest to its companions (`package.json` → `package-lock.json`). A writer whose scopes contain a plain LITERAL `…/package.json` also gets `…/package-lock.json` in the same directory, persisted in the node (`companions`), shown in its prompt and recorded once in a `scope_closure` event. Nothing else is widened: wildcard and directory scopes, read-only nodes, traversal, other directories and any companion an existing scope already covers get nothing; a stray file next to the manifest is not a companion. The lockfile stays a real project artifact judged by claims (it is *not* generated output and is never tolerated by the `.gitignore` rule). If another node also claims the lockfile, the ordinary overlap rules serialise the two writers — ownership is not taken from anyone, and the scheduler is unchanged. Adding a manager is one table row.

**No blind retry.** A file that was cleaned up for a node and is created AGAIN by the same node ends the recovery immediately (`… was created again after it had been cleaned up`): repeating the same command cannot help, and the budget is kept for different mistakes. Genuinely unknown out-of-claim files keep the quarantine/fail-closed behaviour.

## Planning deadline (2026-10-25, live runs 2 and 3)

**Failure.** The economy planner (Antigravity `gemini-3.8-flash-low`) sometimes answers nothing; it was only abandoned at the 300 s global call deadline (`providerTimeoutMs`), then a staged re-plan on the fallback provider followed. Five of the six minutes of a task were spent waiting for a planner that normally answers in 7–30 s.

**Now.** `planningTimeoutMs` (default 120 000 ms, 1 000–900 000) is the deadline of planning calls — the task's planning phase and the leader's plan continuations, i.e. `role: plan` — and is never above `providerTimeoutMs`. Worker, read-only and final calls keep their deadlines (`providerTimeoutMs`, `writerNodeTimeoutMs`, task `nodeDeadlineMs`). The expired call ends through the existing path (the executor stops the worker and verifies the process tree; the failure is classified `timeout` only by the engine's own timeout error, never by quota/auth/capability text), recorded once as `provider_timeout` + `planning_attempt (timeout)`, and the next eligible provider is tried (`provider_fallback`). Within the call the timed-out provider is excluded (no immediate repeat); across planning attempts the existing rule is unchanged (`planAvoid`: the same provider/model/effort/prompt variant is never repeated; a staged retry with a changed prompt is still allowed, which keeps single-provider setups working). Routing scores are unchanged.

## Repair waves (2026-10-25, live RUN 4)

**Failure.** A test node asked for a `package.json` repair; the narrow repair node found that `tsconfig.json` (owned by another node) also had to change and reported it with the same `REPAIR_REQUEST` its prompt teaches — the runtime refused ("a repair node cannot ask for another repair") and the task stopped although the repair node had done its part.

**Contract.** A repair node's request is a *follow-up of the original requester's repair wave*, managed by the coordinator. It is validated like any request (existing, literal, non-protected, not in the requesting repair node's or the original requester's own scopes, owned by another planned non-repair node). A new narrow repair node (`repair-<requester>-<n>`, scope = exactly the follow-up files, `repairRoot`/`repairDepth`/`repairRound` recorded) runs after the requesting repair node; the requesting repair node is **completed** (its own files accepted, never run again); the **original requester** gets the new node as a dependency too and reruns only after every repair node of the wave. Events: `node_repair_requested` (`followUp: true`, `originalRequester`, `depth`). The repair goal tells the node this contract, and the general writer prompt says only requesting nodes rerun.

**Bounds, all fail-closed (task BLOCKED, requester never completed):** `nodeRepairRounds` (original requests per requester, 2), `repairWaveDepth` (chain length, default 3), `taskRepairRounds` (all requests of the task, follow-ups included, default 6), the node limit; a file already assigned to a repair node of the same wave (duplicate or cycle) is refused; an invalid follow-up is refused. A repair node that writes any existing file outside its own scope is still a scope violation.

## Fresh-session recovery retries and the post-cleanup acceptance guard (2026-10-25, live RUN 5)

**Failure.** Two nodes strayed (`src/index.ts`, `scratch/testStats.ts`). The scope-violation clean-up moved the strays *and the nodes' own files* to the quarantine; the retries resumed the same provider session, whose memory said the files existed; the model wrote nothing, answered "implemented…", the coordinator accepted `changed: 0`, and downstream nodes found `package.json`, `tsconfig.json` and `src/analyzer.ts` missing.

**Fresh session.** A recovery retry after a clean-up (`retryRejected`) drops the node's `sessionId`, so the coordinator starts a new provider session (resume is only ever requested through that id). The corrective prompt says so ("from scratch in a fresh session: nothing from the earlier attempt is remembered and none of its files exist any more"). Visible as `node_retry … freshSession: true, sessionDropped` and as `resumedSession: false` on the following `provider_call_started`. Every other path (a requester rerunning after a repair, ordinary retries) keeps resuming as before.

**Acceptance guard.** The node's own outputs that a clean-up removed are recorded as `requiredOutputs` (package-manager by-products such as the lockfile are exempt: `companions.ts#isCompanionFile`). When the node finishes, every required output must be in the project again; the model's "done" is no evidence. Otherwise the node is not accepted: whatever it did produce stays in the accepted state (no stray-sibling confusion), a typed `node_outputs_missing` event names the missing files, and the node is retried in another fresh session within its `scopeViolationNodeRetries` budget; when the budget is spent the task stops BLOCKED (`expected outputs missing after recovery`). A zero-change result is accepted only when every required output already exists. Nothing is recreated by the orchestrator and no user or foreign file is assumed.
