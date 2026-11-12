# Project map

Personal Linux CLI/service orchestration using pinned Claw 7.12.0 sessions, Claude Code, Codex and Antigravity `agy` subscription logins. Node >=24, TypeScript ESM, SQLite WAL through better-sqlite3. No frontend or API-key billing fallback.

## Active flow

`src/cli.ts` submits the prompt and actual cwd to `src/queue/task-store.ts`. `src/service.ts` owns the durable worker loop. `src/coordinator.ts` plans a DAG, selects providers, obtains project locks, schedules independent nodes, checkpoints results, runs verification, commits eligible task changes locally and produces the requested final response. Unknown quota remains distinct from exhausted quota. Waiting tasks remain durable.

| Area | Files | Responsibility |
| --- | --- | --- |
| Planning/routing | `src/planner.ts`, `src/router.ts`, `src/scheduler.ts` | Plan validation, provider/model/effort fallback, dependency/priority/write-scope scheduling |
| Providers | `src/claw/claw-client.ts`, `provider-worker.ts`, `capability-check.ts`, `scripts/codex-session` | Actual cwd, Claw SDK sessions, bounded child processes, installed CLI capability discovery |
| Persistence | `src/queue/task-store.ts`, `src/execution/checkpoints.ts` | Tasks, append-only events, checkpoints, usage/update receipts, durable model/workspace/task defaults and revisioned settings |
| Quota/resources | `src/quota/cclimits-adapter.ts`, `usage-ledger.ts`, `src/resources/resource-monitor.ts` | Observed quota freshness/windows, separate estimates, CPU/RAM capacity |
| Shared writes/Git | `src/execution/file-locks.ts`, `git-manager.ts`, `verifier.ts` | Cooperative locks, preexisting user changes, task diff/commit/rollback, independent command execution |
| Handoff/memory | `src/handoff/`, `src/memory/` | Text/artifact handoffs, project memory and verified reusable knowledge |
| Chat attachments | `src/chat/attachments.ts`, chat API, SQLite v13 | Private per-conversation blobs; pending deletion is durably marked before unlink and recovered at panel startup |
| Panel singleton | `src/panel/singleton-lock.ts`, `src/panel/server.ts`, `scripts/install-panel.sh` | Kernel `flock` on the opened data-directory inode prevents concurrent attachment sweeps; the lock is released on shutdown or process death |
| Tools | `src/tools/tool-registry.ts`, `browser.ts` | Exact package/license/source receipts, bounded smoke tests, Playwright MCP browsing |
| Updates | `src/updates/` | Weekly idle service checks, exact dependency upgrades in staging, online DB backups, validation and rollback |
| Operations | `config/schema.ts`, `src/config.ts`, `scripts/ai-orchestrator.service` | Defaults, private runtime directories, systemd restart and linger |

## Runtime boundaries

Source is `/home/user/ai-orchestrator`; state defaults to `~/.local/share/ai-orchestrator`; config defaults to `~/.config/ai-orchestrator/config.json`. `ORCHESTRATOR_DATA_DIR` and `ORCHESTRATOR_CONFIG` override these. Update source and live state must occupy separate directory trees. State directories use 0700; the main database uses 0600; service UMask is 0077. Provider credentials remain in provider-owned stores. Raw provider stdout/stderr is discarded; selected results, errors and verification output are redacted before retention.

## Inspect before changing

Provider permission/session changes require real CLI/source verification and a harmless cwd test. Persistence changes require checkpoint/recovery and WAL-backup tests. Git changes require dirty index/working-tree tests. Full-access scope rules are cooperative, not an OS security boundary. Preserve user changes and existing authentication; never publish, push or open a PR automatically.

## Evidence and project memory

Historical evidence in `reports/evidence/real-providers.json` records real calls for all three providers. `e2e-results.json` records two separate project directories with exact output, correct cwd, passing checks and local commits. `mcp-browser.json` records actual browser navigation and 78 Claw MCP tools. `service-recovery.json` records actual SIGKILL restart and task recovery; physical reboot was not performed. These dated records were not revalidated in the 2026-11-11 run; current scope and results are in `docs/final-real-user-acceptance.md`.

Project-specific architecture, risks and scenarios belong in these `docs/` files. A reusable lesson worth proposing to project memory is to keep fault-injection evidence separate from real provider evidence and distinguish unknown quota from exhaustion. No project memory files were modified.

Panel- and CLI-created tasks retain the settings revision and task-default values applied at submission in `payload.settingsSnapshot`; `Store.submit` applies task defaults to every caller. Model, provider, role-model and quality/money preferences remain live at each new routing decision so disabled choices are excluded from fallback; soft preferences cannot bypass capability, quota, config pins or operator controls. Already-started provider calls are allowed to finish. Local provider preferences can further restrict configured providers, never re-enable a provider disabled by system config. Settings writes use a persisted optimistic revision and append their audit event in the same SQLite transaction.

C8 chat integration evidence is in `tests/chat-e2e.isolated.test.ts`. It runs against disposable SQLite/Git fixtures and an injected executor, with network isolation and a provider-binary tripwire enforced by the test harness. It covers the chat/task handoff, task result context, explicit revert-action confirmation through production `revertTaskCommit` against the fixture repository, hostile inherited Git path overrides, quota/auth states, chat/task-node recovery, clarification linkage, hostile prompt inputs and 200-message bounds. It does not exercise real provider sessions or image ingestion; those remain separate checks, with real-provider checks requiring authorization under plan §15.

Stable boot: the systemd unit runs `~/.local/lib/ai-orchestrator/launcher.mjs` from that stable directory; standalone `boot-recovery.mjs` restores a missing source before loading the app. Default configPath is included in update backups. Real `model-capabilities.json` verifies discovered model/effort routing for all three providers. Shared-repository manifests audit safe out-of-scope writes for final Git diff review; claims remain cooperative ownership/scheduling metadata. Protected paths, credentials, traversal and `.git` control files remain fail-closed.
