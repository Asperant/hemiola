# Provider (agent) filesystem sandbox — `sandboxMode: "enforce-agents"`

Status: **implemented, tested with fake providers, OFF by default, NOT enabled in production.** Real-provider compatibility: Codex and Claude PASSED in a separate validation instance (see `ai-orchestrator-provider-sandbox-activation.md`); Antigravity needs its DEDICATED login (section 9), which is implemented and tested with fake providers; real Antigravity sign-in through it is validated separately.
Evidence labels: **MEASURED** (run on this host with real Bubblewrap and mock workers), **OBSERVED** (read from code / installed layout), **UNVERIFIED** (needs a real provider call).

## 1. What it is, and what it is not

Three different mechanisms exist and must not be conflated:

| Mechanism | Setting | Controls |
|---|---|---|
| PID-namespace containment | `processContainment` | lifetime of the provider process tree (kernel removes it; the executor verifies the namespace empty). Not a filesystem or network boundary. |
| Verification isolation | `verificationIsolation` | the orchestrator's OWN verification commands (`verify-sandbox.ts`). Untouched by this work. |
| **Agent filesystem sandbox** | **`sandboxMode: "enforce-agents"`** | **what the provider worker, and every program the provider starts, can see and write.** |

`sandboxMode: "off"` keeps its meaning exactly (providers see the real filesystem). `"enforce-readonly"` keeps its phase-1 meaning (read-only calls only; real providers cannot run there). `"enforce-agents"` is new: **every** provider call (planner, node, reporter; read-only or writer) runs in Bubblewrap or does not run. There is no fallback to an unconfined launch on this path.

## 2. The profile (one per call, derived fresh every time)

Implemented in `src/sandbox/agent.ts` (separate from the phase-1 profile in `bwrap.ts`/`launch.ts` and from `verify-sandbox.ts`).

| Location | Writer call | Read-only call |
|---|---|---|
| repository root (nearest `.git` ancestor, else the working directory) | read-only (writable only when it IS the task directory) | read-only |
| task directory (the call's `cwd`) | **writable** | read-only |
| `.git` and every nested `.git` (directory or file) | **read-only overlay on top of the writable area** | read-only |
| `HOME` | empty tmpfs (all writes vanish with the call) | same |
| `/tmp`, `/run`, `/var/tmp` | private tmpfs | same |
| `/usr`, `/etc`, `/bin`… | read-only (as phase 1) | same |
| node prefix, worker runtime closure (`dist`, `node_modules`, `package.json`, `scripts/codex-session`) | read-only | same |
| provider program | a read-only link `/opt/orchestrator/bin/<name>` → real program (managed installs: the install directory and link directory, read-only) | same |
| provider authentication/session state | per `src/sandbox/provider-policy.ts`, **only that provider's** exact entries, read-write; program directories inside it (codex `packages/`) re-bound read-only. Antigravity: a **dedicated** host directory `~/.orchestrator-auth/antigravity/.gemini` bound AT `~/.gemini` (section 9); the user's own `~/.gemini`, `~/.config/Antigravity` and the desktop keyring are never mounted | same |
| other projects, `~/.ssh`, other providers' state, `~/.config/ai-orchestrator`, the data directory, database, backups, panel token | **not mounted** | same |
| network | **shared with the host (deliberately; providers need their API)** | same |
| namespaces / capabilities | own pid, ipc, uts, user, cgroup (try); every capability dropped; `--die-with-parent` | same |

The orchestrator's source is **not** hidden: the worker must run, so its runtime closure is mounted read-only (`dist/`, `node_modules/`, `package.json`, the codex wrapper) — never `src/`, docs, reports, `.git`, configuration or backups of the application root.

### Host-side proof before work is sent (`verifyAgentSandbox`)
The executor spawns bwrap, then inspects `/proc` from the host: the worker is a descendant of the trusted bwrap, in its own pid/mnt/ipc/uts/user namespaces, `CapEff` is zero, the root/tmp/home are tmpfs, the project (or task directory) has the required read-only/writable flag, every `.git` overlay is read-only, every reviewed state mount has the declared mode, every allow-list mount is read-only, and no denied location (the data directory) is mounted. Only then does the worker receive its request. If any property is missing the call fails with a `SandboxError` (code `verify`) and **the worker never receives work** (tests AS12).

## 3. What is prevented, what is only detected (MEASURED, `tests/security-agent-sandbox.isolated.test.ts`)

* PREVENTED by the kernel (EROFS/ENOENT): any write to `.git` or a nested `.git` (config, hooks, HEAD, refs, rename/delete); any write outside the task directory (rest of the repository, `/usr`, `/etc`); any read of other projects, `~/.ssh`, the orchestrator's data/config/DB/backups, other providers' credentials; writes through pre-existing symlinks that point outside the mounted tree; agent commits (`git commit` needs `.git` writable — commits belong to the trusted Git manager).
* PERMITTED by design: writes anywhere inside the task directory (scope enforcement inside the project remains the ledger's job — **detection**, not prevention); the provider's own state directories; the network.
* **Not isolated:** the network. A mounted credential is readable by the agent and can be sent over the network. A filesystem sandbox cannot change that; narrowing it needs a credential-brokering design that does not exist.

## 4. Configuration and compatibility

| Key | Default | Notes |
|---|---|---|
| `sandboxMode` | `off` | new value `enforce-agents`. `enforce-agents` **requires** `processContainment: "pidns-required"` (validated at start; same convention as the inactivity watchdog rule). |
| `sandboxReadOnlyPaths` | `[]` | extra read-only paths, same phase-1 rules (sensitive paths, the data directory and provider state can never be listed; there is no override). |
| `sandboxBwrapPath` | `/usr/bin/bwrap` | same trusted-binary resolver as containment. |

No database migration. No new table. `worker_sandbox` events gain a stable `code` on refusals (agent mode only). Rollback = set `sandboxMode` back to `off` and restart; nothing durable remains.

Interaction with the current production settings: `providerContract`, `resultContract`, `processContainment`, `verificationIsolation`, `providerInactivityMs` are unchanged and keep working: the sandbox preserves the provider/result contracts (the worker and its IPC are the same code), keeps the pid namespace and the namespace-empty cleanup evidence (`termination.basis: "namespace-empty"`), and does not touch verification isolation. Sessions (`sessionId`) resume from the persisted provider state directory.

## 5. Failure behaviour (structured, fail closed)

A refusal ends the node with `StopError` code **`security_refused`** (`payload.outcome.details`: `enforcement`, `refusal` code, `provider`, `role`, `node`, `workMayHaveStarted`) and a `security_refused` event; it is **not** retried, **not** failed over, **not** counted against provider health, and never `COMPLETED`; partial files are kept and the outcome says whether the work may have started. Codes: `provider-state` (required login directory missing/not a real directory/symlink), `provider-binary`, `provider-policy` (no reviewed policy for that provider), `exposes-hidden`, `data-dir`, `sensitive-path`, `git-symlink`, `scan-limit`, `reserved`, `rw-in-ro`, `writable-overlap`, `state-*`, `bin-*`, `path`, `trust`/`spawn`/`launch` (bwrap), `verify`, `hook`, `exit`, `channel`. `enforce-readonly`, `off` and containment-only keep their previous failure behaviour (tests AF3).

## 6. Provider compatibility — UNVERIFIED

`provider-policy.ts` is derived from the installed layout (**OBSERVED**: Claude is a single ELF under `~/.local/share/claude/versions/…`; Codex's standalone program lives **inside** `~/.codex/packages/…`; Antigravity `agy` is resolved through the managed `provider-cli` directory; Claude and Codex keep state in `~/.claude`, `~/.claude.json`, `~/.codex`). Nothing here was verified with a real CLI call. Known uncertainties:

1. `~/.claude.json` is a single-file bind: if the CLI replaces it by atomic rename the rename fails with EBUSY. (Optional entry; the call would then fail visibly, not insecurely.)
2. The Antigravity login location (`~/.gemini`, `~/.config/Antigravity`) is assumed.
3. Whether the CLIs need anything else (CA bundles outside `/etc`, `XDG_*` directories, GPU/dbus sockets, `~/.cache`, keyring/credential helpers) is unknown; any such need appears as a **provider failure inside the sandbox**, never as a silent widening.
4. `~/.claude` also contains transcripts of every project the user ran Claude in — readable by the agent (KNOWN_LIMITATION).
5. Provider self-updaters that write into their own program directory will fail where that directory is read-only.
6. A project whose `.git` is a *file* pointing outside the repository (a linked worktree) has no usable `git` inside (the target is not mounted).
7. User-namespace restrictions (Ubuntu 24.04 AppArmor) make every call fail closed; `orchestrator doctor` shows `agentSandbox`.

## 7. Controlled real-provider compatibility test (NOT executed)

Preconditions: operator approval, a throw-away project, `sandboxMode: "enforce-agents"` on a **separate** state directory and port, a small call ceiling, and an aggregate quota ceiling.
1. `orchestrator doctor` → `sandbox.agentSandbox.available && enforced`.
2. Per provider (Claude, Codex, Antigravity), one read-only call ("Return exactly OK") and one writer call (create one file). Record the exact refusal/ENOENT text and the `worker_sandbox` mounts, and whether login, token refresh and session resume work. Expect to extend `provider-policy.ts` by exact, justified entries only.
3. Cancel a running writer and a timeout case; confirm `termination.basis: "namespace-empty"`.
4. Confirm the production directories are unchanged and that no credential content appears in events/logs.
5. Only after all three providers pass: a separately approved pilot, then a deployment decision. The default must stay `off` until then.

## 8. KNOWN LIMITATIONS

* Network shared; credentials mounted for a provider are readable/exfiltratable by that provider's agent.
* Inside the task directory the sandbox is not scope-aware (the ledger detects out-of-scope writes after the fact).
* Writes to dependency/cache trees inside the task directory (`node_modules`, `.venv`, `.cache`) are allowed (needed for installs) and untracked.
* `.git` protection is established at call start: a `.git` the agent creates later (a `git init` in a non-repository, or in a task directory below the repository root) is writable by the agent. It does **not** reach the orchestrator, because trusted Git is pinned to the repository recorded before the task started and never runs in a directory that had none (`git-pin.ts`, `docs/safe-scope-patterns.md` F1). Before the F1 fix this was a real sandbox escape (reproduced). A `.git` *file* (linked worktree / separate git dir) has its git directory overlaid read-only when it lies inside the task directory.
* A kernel or Bubblewrap vulnerability defeats it; fail-open conditions (bwrap missing, untrusted, user namespaces unavailable) are refusals, never fallbacks.
* Host-wide effects are limited to the mounted writable paths: provider state directories and the task directory.

## 9. Antigravity: the dedicated login directory (no desktop keyring, no session bus)

**Why.** `agy` keeps its normal login in the desktop keyring, reached over the D-Bus session bus (`/run/user/<uid>/bus`). Giving the sandbox that socket would hand the agent the whole Secret Service (every stored secret of the user) and desktop services, so it is never mounted (the sandbox has no `/run/user`, no `DBUS_*` variable). Without a bus the CLI uses its **file credential store** (observed lookup: `~/.gemini/antigravity-cli/antigravity-oauth-token`; the vendor changelog documents the keyring bypass when no D-Bus session exists, and the file path is observed, not documented). A file exception alone cannot work, because the existing login is not in a file: a **separate, dedicated login** must be created.

**Design.**
* Host directory chain `~/.orchestrator-auth` (0700) / `antigravity` (0700) / `.gemini` (not group/other-writable), all real directories owned by the user. Policy entry `antigravity.state[0]`: `source` = that directory, mount target `~/.gemini`, read-write, `required: true`, `requiredFiles: [antigravity-cli/antigravity-oauth-token]`.
* Only the antigravity sandbox mounts it; the auth root is in every profile's `deny` list and in `sensitive.ts`, so codex/claude profiles, `sandboxReadOnlyPaths` extras and the project can never expose it. The user's own `~/.gemini` and `~/.config/Antigravity` are not mounted for any provider.
* Fail closed (`provider-state`, worker never started, no fallback to the user's own directory): missing directory, any symlink in the chain or leaf, wrong owner, group/other access on the auth root or its parent, group/other-writable leaf, `..`/odd path components, login file missing, empty, symlinked or not a regular file, directory overlapping the data directory, project or another state.
* Host-side proof before work is sent (`verifyAgentSandbox`): besides the usual mount flags, the mount's `mountinfo` root must come from the dedicated directory (a tampered launch that binds the user's own `~/.gemini` is refused).
* Events (`worker_sandbox`) show the target and the host `source` of the dedicated mount; never any file content.
* `scripts/antigravity-login.mjs` signs the CLI in **inside this same sandbox profile** (no bus, private HOME, only the dedicated directory) so the file store is used and the keyring is neither read nor written; `--check` runs the zero-inference `agy -p /usage` inside the sandbox. It prints only metadata and never reads the login file. `loginSetup` (used only by that script) skips only the existence check of the login file that the run creates.

**Security implications.** The dedicated login is readable by the sandboxed Antigravity agent and can be sent over the shared network (same class as codex `auth.json`). Use an identity whose exposure you accept; the quota monitor and capability checks still use the main (keyring) login, so the two logins should belong to the same Google account if the 5-hour/weekly pools must match. Nothing from the keyring is copied. A token refresh rewrites the file inside the mounted directory (a directory mount, so atomic replacement works; verified with a fake provider).

**Not verified without an approved real login:** that the real CLI stores and refreshes its token in the file above and works with the directory mounted this way.
