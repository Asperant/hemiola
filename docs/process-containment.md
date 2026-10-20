# PID-namespace process containment

- Branch `feat/sandbox-phase1`, based on `860b9d6`; production stays at `b0cc68c` (untouched).
- Default: **off**. Not merged, not deployed. No provider was ever invoked (see "Provider-free testing").
- Audit that motivated it: `/home/user/ai-orchestrator-sandbox-phase1-final-audit.md` §4.

## 1. Root cause

The Claude SDK starts its CLI `detached:true` (own session and process group). The executor signalled only the worker's group, the worker's SIGTERM handler lost the SDK's SIGKILL escalation by calling `process.exit()`, a worker killed without its handler left everything running, and `ProviderAborted.confirmed` meant only "the worker exited". Descendants that used `setsid`, double fork, a scrubbed environment or ignored signals could never be reached by any signal-based or `/proc`-scanning scheme (the audit demonstrated an evader that defeats ancestry, environment-marker and process-group scans).

## 2. Architecture

| Piece | What it does |
|---|---|
| `src/sandbox/contain.ts` | PID-only profile: `bwrap --die-with-parent --unshare-pid --bind / / --dev-bind /dev /dev --proc /proc --chdir <cwd> -- node <execArgv> <entry>`. Deterministic, validated, golden-tested. **No** tmpfs, hidden path, read-only mount, env filtering, capability drop or other namespace. The environment is exactly `agentEnv()`. |
| Trusted launcher | Reuses `resolveTrustedBwrap` (pinned `/usr/bin/bwrap`, root-owned ELF, non-writable ancestors, never `PATH`); one resolver for the probe, the strict sandbox and containment. |
| `verifyContainment` | Host-side proof before the worker gets its request: `/proc/<supervisor>/exe` is the trusted binary; the worker (exactly `node <entry>`) is a descendant in its **own child pid namespace** (`NSpid` depth ≥ 2, namespace identity ≠ host). It claims nothing about the filesystem. The namespace identity is recorded. |
| Supervised lifecycle (`claw-client.ts`) | One lifecycle for every bwrap-supervised worker (PID-only containment *and* the strict read-only sandbox): proof → request → graceful stop → hard kill → verified end. The plain `fork` path is unchanged. |
| `provider-worker.ts` | New IPC stop handler (only ever triggered by the executor): `session.stop()` (SIGTERM to the CLI), bounded wait for the CLI pid/group to disappear, SIGKILL leftovers, exit. It owns the exit while stopping, so the SDK's failing `send()` cannot cut the provider's shutdown short. The existing SIGTERM handler is untouched. |
| Structural verification | After the supervisor exits, `/proc/*/ns/pid` is read for the recorded namespace identity: **kernel membership, not ancestry**. It is used to *verify*, never as the cleanup mechanism (a leftover would only be SIGKILLed as defence in depth, and `confirmed` would still depend on the namespace being empty). |
| Coordinator / panel | `worker_containment` task events; `provider_terminated` events carry `containment`, `treeTerminated`, `basis`, `path`; the panel line appends "process tree verified gone" when true (one-line change, not covered by a test). `confirmed:false` keeps its existing safe handling (`control_warning`). |

## 3. Configuration

| Key | Values | Meaning |
|---|---|---|
| `processContainment` | `off` (default) | exactly today's behaviour |
| | `pidns` | best effort: a cached capability probe decides (positive 60 s, negative 15 s). Unavailable → the worker runs **uncontained**, a `worker_containment{state:"unavailable"}` event says so, and a cancel is **never** `confirmed`. A launch/verification failure *after* a positive probe fails the call (it indicates something unexpected). |
| | `pidns-required` | **fail closed**: missing/untrusted bwrap, spawn failure, failed proof → `ContainmentError` (permanent, task BLOCKED); the worker is never started or given work; no uncontained fallback exists. |
| `processStopGraceMs` | 500–60000, default 5000 | graceful-stop budget; the worker itself waits at most `max(500, grace − 1.5 s)` for the provider. |
| `sandboxBwrapPath` | default `/usr/bin/bwrap` | shared by sandbox and containment |

Independence and honesty: containment works with `sandboxMode: off`, applies to writers too, and every containment report carries `profile:"pid-only"` and `filesystemIsolation:false`. When both features are on, a read-only call uses the strict sandbox (which is itself supervised); everything else uses PID-only containment.

`ProviderAborted.confirmed` and `termination` (`containment`, `treeTerminated`, `basis`, `path`):

| Situation | `confirmed` | `treeTerminated` |
|---|---|---|
| containment active | true **only** after the supervisor exited **and** the namespace was seen empty | true / false (verified) |
| containment off (default) | legacy meaning (the worker's group exited) — unchanged so the panel and recovery behave as before | `null`: nothing is claimed about descendants |
| containment requested but unavailable | always false | `null` |

## 4. Graceful and forced shutdown (bounded at every step)

1. **Graceful:** executor → IPC `{orchestrator:"stop", graceMs}`; worker stops the provider session, waits for the CLI (≤ grace − 1.5 s), SIGKILLs what is left, exits. The worker's exit takes the supervisor, and with it the namespace, down. No signal is sent to the supervisor group during this phase (that would kill it instantly).
2. **Forced:** if the supervisor is still alive after `processStopGraceMs` (worker ignores the request, is stuck, or crashed mid-stop) → SIGKILL of the supervisor group; the kernel removes the namespace. Waits for the exit ≤ `hardWaitMs` (3 s), then verifies the namespace ≤ `goneTimeoutMs` (2 s). Anything not verified is reported `confirmed:false`.
3. **No request sent yet** (stop during establishment): straight to step 2, nothing to preserve.
4. **Normal completion:** the reply is held until the supervisor exited and the namespace is empty (≤ `exitGraceMs` 3 s, then step 2), so a resolved call never has live descendants.
5. **Worker crash / SIGKILL:** the supervisor exits with the worker, the namespace is removed; the error is reported after verification (`termination.path:"exited"`).
6. **Executor timeout:** `timeout + 15 s` (configurable for supervised workers) → steps 1–2; the error text is unchanged (`Provider timeout; reconcile checkpoint before retry`).
7. **Orchestrator SIGKILL:** `--die-with-parent`.

## 5. Process lifecycle evidence (all MEASURED, provider-free; mock Claude CLI under the real worker and SDK)

Tree: worker → CLI (own pgrp/sid, `claudeInWorkerGroup:false`) → helper in the CLI's group, `setsid` helper, double-fork + `setsid` + `env -i` helper, helper started with SIGTERM/SIGHUP ignored.

| Event | Result |
|---|---|
| graceful cancel, CLI saves state instantly | confirmed, `path:graceful`, only SIGTERM used, state saved, namespace empty when the promise settles |
| graceful cancel, CLI needs 700 ms to save | the save **completes** (worker waits), `path:graceful` (P1b) |
| CLI ignores SIGTERM | worker waits its 1.5 s, kills it, exits; confirmed, namespace empty (P2) |
| worker frozen (SIGSTOP) then cancel | SIGTERM-level request, then SIGKILL of the supervisor after the grace; `path:forced`, confirmed, empty (P3) |
| worker frozen, executor timeout | timeout error, `treeTerminated:true`, `path:forced` (P4) |
| worker SIGKILLed from outside / crash / self-SIGKILL | whole tree gone before the error is reported (P5, P11) |
| normal reply, CLI ignores SIGTERM and left detached helpers | call resolves only after the namespace is empty (P6) |
| orchestrator SIGKILL | all gone ≤ 6 s (P7) |
| 3 concurrent workers, one cancelled | others untouched (checked while the cancelled one is already gone), all complete, nothing left (P8) |
| `pidns` unavailable | uncontained, loud, never confirmed; helpers outlive the worker (characterised) (P15) |
| default off | legacy `confirmed:true`, `termination:{containment:"off",treeTerminated:null}`; helpers outlive the worker as before (P19) |

Bugs found and fixed while building this (each now has a failing-without-fix test): the executor's `exit` could be processed before the last IPC message (a successful reply read as a crash) — now waits for the channel to close; the containment probe tested `NSpid` depth from inside the namespace, where only one level is visible — now compares namespace identity; and the worker's error path exited as soon as `session.stop()` made `send()` fail, truncating the provider's graceful shutdown (P1b/P2).

## 6. Compatibility risks (measured on this host)

Same as without containment: environment, network (shared), `/tmp`, `$HOME`, `/dev`, working directory, provider session/auth directories, executable discovery, supplementary-group access to `docker.sock`. **Different**:

- **setuid programs stop working** (`sudo` fails: no-new-privs + unmapped root). The orchestrator's own host-side `sudo` use is unaffected, but an agent running `sudo` inside a contained worker will fail.
- Root-owned files appear as `nobody`; `chown` to unmapped ids fails.
- Only the namespace's own processes are visible (`ps`, `/proc`, `kill` of outside pids).
- Needs unprivileged user namespaces and a mountable `/proc` (not available in some containers; restricted by default on Ubuntu 24.04). `pidns-required` then refuses to run; `pidns` degrades loudly.
- ~5 ms start-up; one extra supervisor process pair per worker.
- Writers get a pid namespace too (no filesystem change), so the above applies to them.

## 7. Tests

| File | Group | Covers |
|---|---|---|
| `tests/containment.test.ts` | normal | golden PID-only argv (and the forbidden flags), argument validation, trusted-launcher failures, proof against a fake `/proc` (8 defects), structural namespace check, config defaults/validation, probe ignores `PATH`, Coordinator events/`confirmed` handling (K1–K9) |
| `tests/containment.isolated.test.ts` | isolated, no network | P1–P22 (real worker + SDK + marked mock CLI, and a protocol-level mock worker): detached group, SIGTERM-ignoring provider, slow graceful save, stop-ignoring worker, frozen worker, executor timeout, worker SIGKILL, crash, normal completion, parent SIGKILL, 3 concurrent workers / no cross-kill, abort during establishment, truthful `confirmed`, strict-sandbox lifecycle, best-effort unavailable/available + probe cache, required fails closed (missing, untrusted, no namespace, throwing hook), default off, not-a-filesystem-boundary, writers contained, tripwire |
| existing sandbox tests | | adapted only where the supervised lifecycle changed timing (small grace in test settings) |

Mutation checks (not committed): no namespace verification → 7 tests fail; no graceful stop → 5; reply not held → 4; required mode falling back to plain → 17; profile without a pid namespace → 17; `confirmed` true when unavailable → P15; `confirmed` ignoring a non-empty namespace → P13; worker exiting early on `stop()` → P1b, P2. Three consecutive runs of the isolated file were green with no leftover processes or temp trees.

### Provider-free testing (what keeps it safe)

Everything from commit `860b9d6` applies: `tests/hermetic.ts` first import, loopback-only network required (refuses otherwise), `HOME`/`PATH`/data dir/SDK overrides pointed at marked mock stubs, tripwire asserted empty at the end of each file. New: the **real** `provider-worker.js` may be started only through `assertRealWorkerWithMockCli` — it must be this repository's own file, `ORCHESTRATOR_MOCK_SCRIPT` must name a script that carries the mock marker, lives in the temp area and may start only `sleep`/`sh` helpers, and all three stubs must be marked mocks. The stubs run **only** a marked mock script; without one they trip the wire and exit 97. This guard was exercised for real: a test helper restored the environment before the asynchronous probe finished, the real worker started the `claude` stub without a mock script, the **tripwire fired** and nothing else happened.

## 8. Remaining limitations

- Containment is process lifecycle control, **not** a security boundary: no filesystem, network, credential, ipc or uts isolation (use the strict sandbox for filesystem protection, which does not yet cover writers or providers).
- Real Claude/Codex/Antigravity behaviour under the user namespace (and the graceful save of the real CLIs within the grace) is NOT_VERIFIED: it needs real provider calls, which were out of scope. The worker's pid discovery uses SDK-internal fields (`proc`, `currentProc`) and falls back to "exit immediately, namespace removes the rest" if they change.
- `sudo`/setuid and `nobody` ownership (above) are real behavioural differences for agents; hence the default `off`.
- The default (`off`) still leaves the original orphan defect in place; enabling `pidns-required` is the fix.
- `pidns` (best effort) treats a failure *after* a positive probe as a call failure rather than silently degrading.
- Namespace emptiness is verified by reading `/proc/*/ns/pid`; processes of other users are unreadable but cannot be in this namespace.
- Not done by design: provider compatibility testing, non-interactive CLI implementation, writer filesystem sandboxing.
- The provider inactivity watchdog (`providerInactivityMs`, see `non-interactive-execution.md`) is only accepted together with `pidns-required`: it reports the end of a stalled call's process tree, which only verified, fail-closed containment can do. Best-effort `pidns` and `off` are rejected for it (configuration, Coordinator and executor).
