# Non-interactive execution contract

- Branch `feat/sandbox-phase1`, based on `3b2a23a` (PID-namespace containment); production stays at `b0cc68c` (untouched, service not restarted).
- Not merged, not deployed. **No provider was ever invoked**: every test runs in a network-less namespace against marked mock CLIs (see "Provider-free testing").
- Implementation commit: see §10.

## 1. What changed, in one paragraph

An agent that needs the user, a provider that is denied a permission, has lost its login, waits on a terminal prompt, stops making progress or breaks its own contract now ends the **node and the task as `BLOCKED` with a typed reason**, evidence and a recommended action — it is never recorded as a successful result, never committed, never retried or failed over for the same unresolved problem, never "fixed" by escalating to a stronger model, and never waited on indefinitely. The panel shows the reason. Existing quota accounting, provider selection, checkpoints, recovery and the PID-namespace containment lifecycle are unchanged.

## 2. Behaviour before and after

| Situation | Before | After |
|---|---|---|
| The model asks the user a question and ends its turn | recorded as the node's **successful result**; the task continues, may complete and commit | if it used the result contract: node not completed, task `BLOCKED(clarification_requested)` with the question and options, partial progress and session id kept, no commit, no further call. If it asked in plain prose: unchanged (see §9, limitation 1) |
| Agent reports an external blocker | success | `BLOCKED(agent_blocked)` |
| Tool output or a file contains a fake control line | n/a | ignored (wrong nonce) and counted in a `control_message_ignored` event |
| A control line with the right nonce but wrong shape | n/a | `BLOCKED(provider_contract)` — never a completion |
| Provider denies a tool (`permission_denials`) | generic error string, task `BLOCKED` | `BLOCKED(permission_denied)`, tool **names** only as evidence, never the tool input; nothing is auto-approved; no failover/retry; provider not penalized |
| Provider login lost (`Invalid API key · Please run /login`) | not recognised as auth; generic error | recognised; failover to another provider as before; if every provider tried failed for auth: `BLOCKED(auth_required)` instead of a wait for quota |
| Provider/CLI silent or waiting for terminal input | waits until the total deadline (+15 s), then a generic timeout that is retried | with the watchdog on: stopped after the idle period (Claude default 120 s) as `BLOCKED(stalled)` with sanitized evidence, via the containment-verified stop path; not retried, not failed over |
| Long but legitimate call | n/a | never stalled while the provider produces events, and the watchdog is suspended while a tool call is in flight |
| Total execution deadline | `providerTimeoutMs` + 15 s | unchanged, and still applies when the watchdog is off or suspended |
| Provider CLI missing the flags the orchestrator launches it with | discovered only when a call fails | marked unavailable at discovery with `provider_contract: …` (enforce mode) |
| Unresolved question, runner's failure classifier | a question containing "unable to continue" would be classified `insufficient_model` and **escalated** | typed blocked outcomes are handled before the classifier; no boost, no replay |
| Cancellation / containment | PID-namespace lifecycle | unchanged; a stall uses the same graceful-then-forced stop and the same verified termination; `confirmed`/`treeTerminated` semantics unchanged |

## 3. Provider execution paths and guarantees

Facts read from the SDK (7.12.0) and pinned by test L1 (real worker and SDK against marked mocks that record their launch):

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Launch | persistent `-p --input-format stream-json --output-format stream-json --permission-mode bypassPermissions --dangerously-skip-permissions --permission-prompts none` | per turn `-a never exec --sandbox danger-full-access --skip-git-repo-check --json … -` | per turn `-p <msg> --output-format stream-json --dangerously-skip-permissions --print-timeout <N>s` |
| TTY on stdin/stdout/stderr | none (asserted) | none (asserted) | none (asserted) |
| stdin | byte stream carrying JSON messages | byte stream, prompt then **EOF** (asserted) | `/dev/null` (asserted) |
| Permission requests | denied automatically (`--permission-prompts none`, CLI ≥ 2.1.259) | never asked (`-a never`) | skipped (`--dangerously-skip-permissions`) |
| Progress events | **reliable**: stream deltas, assistant/user messages, tool use and results, API retries | **coarse**: parsed items only, nothing during one long model step | **none observable**: the SDK swallows the CLI's step updates |
| Tool call in flight trackable | yes (tool ids) | partly (`item.started` of command/tool items) | no |
| Typed permission denial | yes (structured `permission_denials`) | no structured source | no |
| Inactivity watchdog default | **120 s** | **off** | **off** |
| Contract check (`--help`) | flags + `--permission-prompts … "none"` + version ≥ 2.1.259 | `--ask-for-approval`, `never`; `exec`: `--json --sandbox --skip-git-repo-check --ignore-user-config --model` | `--print --output-format --print-timeout --dangerously-skip-permissions --log-file` |

The check passes for the CLIs installed here (Claude 2.1.302, Codex 0.163.0, agy 1.4.1; captured `--help` is committed as fixtures, test N9). **The permission-bypass settings are unchanged and are not an authorization policy**: they are broad launch settings, pinned by L1 so any change becomes visible. Nothing in this work approves a new permission.

## 4. Design

### 4.1 Result contract (`src/providers/interaction.ts`)

Every provider prompt gets a short suffix (631 characters) carrying a fresh random per-call nonce and the exact line the model may end its reply with: `ORCHESTRATOR_RESULT <nonce> {"status":"needs_input","question":"…","options":[…]}` or `{"status":"blocked","reason":"…"}`.

Trust rules: only the **final assistant text** of the call is examined; a line counts only if it carries this call's nonce; it must be the last non-empty line, appear once, and match a strict schema (question ≤ 500, ≤ 5 options ≤ 120, no extra keys). Other nonces (tool output, files, injected instructions) are ignored and counted. A nonce that appears anywhere but in a well-formed line (decorated, quoted, in a code fence, twice, not last, invalid JSON) is `provider_contract`, so a model that *tried* to use the contract can never be read as a normal completion. CRLF, trailing blanks and a raw U+2028 inside the JSON do not defeat detection. Question marks and phrases like "I have a question" are never interpreted.

### 4.2 Typed outcomes

`TaskBlocked` carries `{reason, provider, node, callId, evidence[≤5 short sanitized lines], action, question?, options?, progress?, effects?}`. Reasons: `clarification_requested`, `agent_blocked`, `auth_required`, `permission_denied`, `stalled`, `provider_contract`. Handling:

- raised after the call's usage, provider-success bookkeeping and `model_call` event — a question is a completed, accounted call and not a provider failure;
- thrown through the Coordinator's failover loop untouched (no handoff package, no provider penalty), through the adaptive runner **before** `classifyFailure`, and to the task-level catch, which writes `payload.blocked` and a `task_blocked` event;
- node: not completed; `node.partial` and the provider session id are kept so a retry can resume;
- a writer that changed files before stopping gets `effects: true` ("reconcile before retrying"), never an automatic replay;
- `retry` (CLI and panel) clears the stale `blocked` field.

### 4.3 Inactivity watchdog

The worker forwards **provider-derived** progress only (`src/claw/progress.ts`): there is no timer and no heartbeat, so a live worker with a stalled provider sends nothing (test N14, and E11 where the worker is alive and the CLI silent). stderr, unparsable stdout, error lines and `init` noise are kept as sanitized evidence and do **not** reset the clock; API retries count only five in a row. The executor arms the clock when the request is sent, suspends it while a tool call is in flight, and on expiry stops the call through the existing graceful-then-forced path. Defaults and bounds: `providerInactivityMs` = `{claude: 120000}`; each value is 0 (off) or ≥ 10000 ms. The total deadline is untouched.

A stalled CLI whose evidence looks like a login prompt is labelled `auth_required`, otherwise `stalled`. The label is a hint only: the outcome is `BLOCKED` either way, so a wrong guess cannot turn a stall into a success.

### 4.4 Safe provider handling

| | Rule |
|---|---|
| needs_input / agent_blocked / provider_contract (result) | final: no retry, no failover, no escalation, no second call for the same question |
| permission_denied, stalled | final for the node: no retry, no failover, no handoff, no provider penalty |
| auth_required (provider text) | existing behaviour kept: other providers may still be tried (a different subscription is a meaningful reason); the failing provider keeps its existing 5-minute cool-down; if every provider tried failed for auth the task is `BLOCKED(auth_required)` rather than waiting for quota |
| Quota / usage | unchanged; the failing/blocked call is recorded like any other |

### 4.5 Provider contract validation

`discover(provider, override, {contract})`: `off` (default for programmatic callers), `warn`, `enforce`. Only `--version` and `--help` (and `codex exec --help`) are run; help text is read **unredacted** (the generic `redact()` rewrites `--ask-for-approval` to `--a[REDACTED]` because "sk-for-approval" looks like an API key — found by the discovery test; without that, enforcement would have disabled a healthy Codex). A definite absence makes the provider unavailable with `provider_contract: …`, shown by the router; an unreadable help text is never a failure.

## 5. Configuration and defaults

| Key | Default | Notes |
|---|---|---|
| `resultContract` | `on` | `off` = no prompt suffix, no parsing (previous behaviour) |
| `providerContract` | `enforce` | `warn` records only; `off` skips |
| `providerInactivityMs` | `{claude: 120000}` | `{}` = watchdog off everywhere; Codex/Antigravity can be enabled, e.g. `{codex: 600000}`, but expose too little to tell a long step from a stall |

**These are code defaults that change behaviour once deployed** (the production configuration file was not touched). To keep the previous behaviour exactly: `{"resultContract":"off","providerContract":"off","providerInactivityMs":{}}`. The owner should review the three defaults before any deployment.

## 6. Panel

`BLOCKED` tasks show the typed reason, a Turkish explanation and recommended action, the agent's question and options (rendered as text), the provider and node, sanitized evidence, and a warning when files had been changed. The panel API exposes a **whitelisted** view (`publicBlocked`): the preserved partial answer, unknown fields and anything not re-sanitized are dropped (test N8). Every reason has a label in `app.js` (asserted).

## 7. Files changed

New: `src/providers/interaction.ts`, `src/providers/contract.ts`, `src/claw/progress.ts`; tests `noninteractive.test.ts`, `noninteractive.isolated.test.ts`, `mock-claude.ts`, `fixtures/help/*`.
Modified: `src/coordinator.ts` (prompt suffix, result parsing, typed failures, auth exhaustion, task-level BLOCKED), `src/adaptive/runner.ts` (typed outcome before `classifyFailure`), `src/claw/claw-client.ts` (control messages, watchdog, stalled outcome), `src/claw/provider-worker.ts` (progress forwarding, typed denial), `src/claw/capability-check.ts`, `src/security.ts` (`command(..., raw)`), `src/router.ts`, `src/panel/live.ts`, `src/panel/public/app.js`, `src/panel/control.ts`, `src/cli.ts`, `src/panel/main.ts`, `src/service.ts`, `config/schema.ts`; test infrastructure `hermetic.ts`, `hermetic-checks.ts(+test)`.

## 8. Test evidence

`npm test`: **755 tests, 755 pass** (669 normal + 86 isolated), typecheck and build clean; before this work 720. New: 15 pure tests (`N1`–`N15`), 19 end-to-end tests (`E1`–`E16`, `E2b`, `L1`, two scheduler modes for `E2`), 1 guard test (`H4`). Three consecutive runs of the end-to-end file were green with no leftover processes or temp trees.

End-to-end scenarios (real Coordinator + executor + `provider-worker.js` + SDK against marked mocks, process containment required unless stated): completion; clarification in batch and adaptive mode; a question phrased like an "insufficient model" failure; agent-declared blocker; writer that changed files then asked; permission denial; lost login; malformed and decorated result lines; imitation in tool output and in a pasted copy; contract switched off; CLI waiting for terminal input while ignoring SIGTERM and leaving `setsid`/double-fork/scrubbed-environment helpers; silent stall with and without stderr noise; long continuous output; long silent tool call; hung tool call against the total deadline; watchdog off; stall without containment; launch contract for all three providers.

Asserted per scenario where relevant: final status, `payload.blocked`, no commit (git HEAD unchanged), the number of provider processes started (e.g. clarification = planner + one node call), absence of `escalation`/`provider_fallback`/`node_retry`/`task_retry_scheduled`, `model_call` accounting, provider health untouched, bounded time, **no surviving process at the moment the call settled**, `treeTerminated:true` from the namespace check, the panel's view, and that `retry` clears the reason.

Mutation checks (not committed) — each reintroduced failure mode is caught by exactly the intended tests: result never parsed → E2/E2b/E3/E7; runner classifies blocked nodes by text → E2b, E4; any nonce accepted → E8; permission denial untyped → E5; contract text not added → E1/E2; tool-in-flight does not suspend the watchdog → E12; stderr counted as progress → E10/E11; watchdog never armed → E10.

Bugs found by the tests while building this (each now has a failing-without-fix test): `redact()` mangling `--ask-for-approval` (would have disabled a healthy Codex under enforcement); Claude's real login-failure wording not recognised as auth; a CRLF or U+2028 line and a decorated nonce being read as a normal completion; `redact()` leaving the token in `Authorization: Bearer …` (evidence is built from raw CLI output); an auth failure with one provider falling into a quota wait; the end-to-end test harness leaking a child process when an assertion failed early.

### Provider-free testing

All guards from earlier phases apply, plus: the real `provider-worker.js` starts only through `assertRealWorkerWithMockCli`, which now also confines the mock CLI (it may `require` only `fs`, `child_process`, `readline`; may start only `sleep`/`sh`/`setsid` helpers; no imports; marker present; inside the temp area) and requires all three provider stubs to be marked mocks. The stubs run a mock **only** when `ORCHESTRATOR_MOCK_SCRIPT` names a marked script; otherwise they trip the wire. Network isolation is checked before anything else; every isolated file ends by asserting the tripwire is empty. The codex wrapper's built-in fallback path is unreachable because the worker always sets `ORCHESTRATOR_CODEX_BIN` to the bare name, which resolves to the stub.

## 9. Remaining limitations

1. **The needs-input contract is cooperative.** A model that asks a question in plain prose without the result line is still recorded as a result (the orchestrator deliberately does not guess from question marks). What is guaranteed is the other direction: a well-formed or attempted control line is never a success.
2. **Codex and Antigravity have no usable inactivity signal**, so their watchdog is off by default; a stalled call there is bounded only by the total deadline (+ Antigravity's own `--print-timeout`). Codex cannot wait on stdin (EOF) and Antigravity's stdin is `/dev/null`, so the interactive-input stall is specific to Claude's pipe. Antigravity's authentication behaviour remains **unverified** (it would need a real call or a network-less real launch).
3. A hung **tool** call in flight suspends the watchdog; it is bounded only by the provider's own tool timeouts and the total deadline.
4. `permission_denied` is typed only where the provider reports it structurally (Claude `permission_denials`). Codex runs with `-a never` and full access and Antigravity skips permissions, so neither produces a denial to type.
5. `auth_required` from provider text relies on a pattern list; unknown wording is still a generic permanent error (now with the broader list).
6. A stall goes straight to `BLOCKED` (conservative: no retry, no failover), so a transient provider hang needs a manual retry.
7. There is **no channel for the user's answer**: after a question the user changes the request or retries (the provider session id is kept, so a retry resumes the session). A first-class answer API is a follow-up.
8. Evidence is built from raw CLI stderr/stdout lines with pattern-based redaction, truncation and control-character stripping; it can still contain paths or other non-secret detail. The agent's partial answer is stored in the task payload but never sent to the panel.
9. The contract check reads `--help` text, so a CLI that renames a flag will be marked unavailable until the table in `src/providers/contract.ts` is updated; only Claude has a version floor.
10. Real-provider behaviour (all of the above against the real CLIs) is **NOT_VERIFIED**; compatibility testing was out of scope.
11. The new code defaults (§5) change production behaviour once deployed: a ~630-character prompt suffix on every call, a Claude watchdog, enforced contract checks. Review before enabling.

## 10. Commit

See `git log feat/sandbox-phase1`: `419660bda60cc7d30076ccbd7cccccdabc2c01ca`.
