# Safe file-scope patterns — report

Branch `fix/safe-scope-patterns` (worktree `/home/user/ai-orchestrator-safe-scope-patterns`), based on `c7ae97c` (contains the staged-plan fix `fcb2338`).
Code commits: `8290761` (feature), then the audit-finding fix (see *Audit finding follow-up*). Not pushed. Not deployed (see *Deployment status*).

## Root cause

A real ExamplePkg plan used the scopes `.coverage*` and `src/examplepkg/**/__pycache__`. The orchestrator treated every scope as a **literal path prefix**
(`p === s || p.startsWith(s + '/')`) and did so in six independent copies:

| Consumer | Old behaviour |
|---|---|
| plan / continuation validation (`planner.ts`) | only `..`, `.`, empty segments and a leading `/` were rejected; `*` and `?` passed as literal characters |
| claims, ledger ownership (`adaptive/scopes.ts`) | `canonicalClaim` saw a missing literal component `.coverage*`; `covers` / `overlapsPath` were prefix checks |
| batch scope check (`coordinator.ts`) | third copy of the prefix check |
| batch scheduler / locks (`scheduler.ts`, `execution/file-locks.ts`) | fourth copy |
| expansion envelope (`adaptive/expansion.ts`) | fifth copy (`within`, duplicate detection) |
| plan-quality overlap findings | reused `overlapsPath` |

`__pycache__` has no `CACHEDIR.TAG`, so its files are in the project manifest (protected). A write to `.coverage` or `src/examplepkg/x/__pycache__/m.pyc` was
covered by no claim and became an `outside_all_claims` violation → `BLOCKED`.

## Supported pattern syntax

Implemented once, in `src/scope-pattern.ts`, and used by every consumer above.

| Form | Meaning |
|---|---|
| `path/to/x` | **literal** (no `*`/`?`): that path and its subtree. Unchanged. |
| `*` (alone) | the whole project, as before (not allowed in `continuationScopes`) |
| `*` | any run of characters inside **one** segment (never `/`) |
| `?` | exactly one character inside one segment |
| `**` | only as a **whole** segment: zero or more directories |

Semantics: a path is covered when a leading run of its segments matches the whole pattern, so a matched directory covers its subtree exactly like a literal
directory (`src/*` covers `src/a/deep/f.txt`). Wildcards never match a name starting with `.` unless the pattern segment itself starts with a literal `.`
(`src/*` does not grant `src/.env`; `.coverage*` works). Wildcards never match `.git`, `node_modules`, `.cache`, `.venv`.

Examples: `.coverage*`, `src/examplepkg/**/__pycache__`, `src/*.py`, `tests/test_?.py`, `docs/**/*.md`.

Rejected with an explicit diagnostic (`Unsafe scope "<scope>": <rule>`): a first segment without a literal character (`*`, `*/x`, `**/x`); a trailing `**`
(name the directory); consecutive `**`; `**` inside a segment (`a**b`); `[ ] { } \` combined with wildcards; leading `!`; absolute paths; `..`, `.`, empty
segments; a literal protected-name segment (`.git/*`); control characters; more than 256 characters, 16 segments, 4 wildcard segments or 2 `**`.

## Security analysis

* **No project-wide or escaping grant.** A literal first segment is required, `..`/absolute are rejected, and matching runs on manifest paths that are all inside the project root.
* **No silent broadening.** Literal scopes parse exactly as before. Wildcards skip dotfiles and protected names by default, `**` cannot be trailing, and every limit is explicit. Unparseable scopes authorize nothing (`canonicalClaim` returns an `unsafe` exclusive claim, batch authorization uses `null`).
* **Authorization and locking agree.** Ledger ownership, adaptive claims, the batch check, batch scheduling and locks all call the same `covers` / `overlap`. Overlap is decided on the product automaton of the two segment lists and is conservative: scopes are disjoint only when provably so (verified by a brute-force soundness test over a path universe). An unparseable scope is treated as overlapping everything.
* **Symlinks.** The literal prefix is canonicalised exactly as before (through-link escapes, dangling and looping links stay `unsafe`). A wildcard never follows a link. Before dispatch (adaptive `assertSafeScopes`, re-run at every dispatch re-check; batch mode for wildcard scopes only) `patternSymlinkProblem` walks what the pattern can reach and refuses the scope per the policy in *Audit finding follow-up* below.
* **Ownership checks unchanged.** `Ledger.settle` still derives ownership from the claims of running writers; two running writers whose patterns are not provably disjoint are serialised by the scheduler, and a file claimed by both is `ambiguous_owner`.
* **Envelopes.** An expansion or continuation pattern is accepted only if `within` proves it lies inside an envelope scope (a literal directory covers patterns beneath it; a pattern envelope covers only identical or provably narrower patterns). Unprovable = outside.
* **Bounded work.** Matching is linear/quadratic in bounded lengths with no regular expressions; overlap has at most 17×17 states.

## Files changed

* `src/scope-pattern.ts` (new): grammar, `parseScope`, `covers`, `overlap`, `within`, helpers.
* `src/adaptive/scopes.ts`: `Claim.scope`, pattern-aware `canonicalClaim(root, scope, prefix)`, `covers`, `claimsOverlap`, `overlapsPath`; new `patternSymlinkProblem`.
* `src/adaptive/runner.ts`: pass the task prefix as a literal, run the symlink check in `assertSafeScopes`.
* `src/adaptive/expansion.ts`: shared validation, overlap and sound envelope containment.
* `src/planner.ts`: shared validation with diagnostics; planner prompt documents the grammar.
* `src/coordinator.ts`: batch authorization via the shared matcher; wildcard pre-dispatch checks.
* `src/execution/file-locks.ts` (and `scheduler.ts` through it): shared overlap, stricter lock-scope validation.
* `tests/scope-patterns.test.ts` (new).

## Regression tests

`tests/scope-patterns.test.ts` (25 tests; mock executors only, no provider call): grammar acceptance and every rejection rule; literal compatibility; literal-only
prefix; matching table including both real ExamplePkg patterns, dotfile/protected/`*`-does-not-cross-`/` rules; adversarial-glob bound; exact overlap table
(symmetric) and brute-force soundness; containment table; ledger authorization vs claims; ambiguous vs disjoint owners; symlink escape / alias / traversal /
dangling / bound; plan, `continuationScopes` and expansion envelopes; batch scheduler and locks; adaptive end-to-end (matching writes accepted, outside
writes `BLOCKED`, overlapping serialised and disjoint parallel, unsafe persisted patterns and symlink traversal blocked before any call, envelope
enforcement); batch end-to-end (authorized, `BLOCKED`, symlink traversal blocked before any call).

Full run after the stale-claim fix: `npm test` = build (`tsc`) + 608 tests, 608 pass, 0 fail; typecheck and build clean (history: 553 existing, +25 feature, +11 first audit fix, +7 second, +6 third, +6 stale-claim fix).

## Deployment status

Not deployed. The repository documents no manual deployment/backup procedure for the running `ai-orchestrator.service`, and the chosen scope of this task was to
stop after a local commit with green tests. The change is on branch `fix/safe-scope-patterns` only, not pushed, and nothing was restarted, resumed or sent to a provider.

## Remaining limitations

* A literal scope whose file name really contains `*` or `?` is now a pattern (it still matches itself, and also similar names). Persisted tasks with such scopes are re-validated under the pattern rules and would be blocked with a diagnostic if the pattern is invalid.
* Containment (`within`) is sound but incomplete: obscure but valid narrower patterns (e.g. suffix globs) may be rejected from an envelope and must be listed in `continuationScopes`.
* Overlap is lexical: it cannot know whether a name is a file or a directory, so `src/**/__pycache__` and `src/pkg/mod.py` are (safely) treated as overlapping.
* Literal directory scopes are NOT inspected for links inside their subtree (`src` containing `src/link -> /etc`): unchanged historical behaviour, kept for compatibility; only wildcard scopes get the subtree inspection.
* Remaining TOCTOU / isolation limits: see *Audit finding follow-up*. No OS sandboxing was added.
* Matching has no character classes, braces or negation by design.

## Audit finding follow-up: symlinks inside a wildcard-matched subtree

**Finding (independently reproduced, then reproduced here before the fix).** Layout `src/pkgOne/inner-link -> /etc`, scope `src/pkg*`: `canonicalClaim` was safe,
`patternSymlinkProblem` returned `null`, and `covers('src/pkgOne/inner-link/x')` was `true`.

**Root cause.** `patternSymlinkProblem` descended into a directory only when more pattern segments followed it (`!last && isDirectory`) or while `**` was
consuming directories. A directory matched by the *final* segment was inspected as an entry only, although `covers()` is subtree-closed and authorizes
everything beneath it. The inspection did not reach the authorized area.

**Fix (inside `patternSymlinkProblem`; grammar, `covers`, `overlap`, `within` are unchanged).**

* Every real directory matched by the final segment is walked as an authorized subtree (state `SUBTREE`), never following links.
* Policy for a link in that subtree, or that is the final match: **refused** when dangling, unresolvable, looping or resolving outside the project root (diagnostic names the link: `directory authorized by this pattern contains symlink <path> that leaves the project`). A link whose target stays **inside** the project is **accepted**: a write through it lands on the target path, which the ledger either owns (another claim) or reports as `outside_all_claims` (tested). Unchanged rule: a link a wildcard would **traverse** (before the last segment, or under any directory `**` walks) still refuses the scope, in-project or not.
* *(superseded by the next section: excluded areas are no longer simply skipped.)*
* **Bound (reviewed).** The old fixed 20 000 entries was neither principled nor practical: a legitimate large `src/pkg*` would fail closed. The limit is now `fingerprintMaxFiles` (default 250 000) for files/links and, separately, the same value for directories. This is not an arbitrary increase: the project fingerprint already BLOCKS any task whose tree exceeds that limit, so a subtree that exceeds it cannot be a supported project. Exceeding either counter, or failing to list any directory, **refuses the scope** with `symlink inspection incomplete: more than N … cannot be verified` / `directory X cannot be listed safely`. Measured: 200 000 files in 2 000 directories inspected in ~80 ms (the manifest scan that already runs per node took ~2.3 s on the same tree). Callers pass the configured limit (adaptive runner, batch pre-dispatch check).
* Authorization (`covers`), conflict detection (`overlap`), locking and continuation envelopes (`within`) are unchanged; literal scopes are unchanged.

**New regression tests (11, `tests/scope-patterns.test.ts`, mock executors only):** the exact reported case; nested escapes at depth 5 under `pkg*`, `*`, `pkgO?e`, `pkgOne/*/b/c`; `**` final-directory case; dangling / looping / absolute-missing links; in-project file and directory links accepted; manifest-exclusion pruning (`.venv`, `node_modules`, `.git`, `.cache`, `pyvenv.cfg`, signed vs unsigned `CACHEDIR.TAG`); bound overflow fails closed (files and directories) and a 21 000-file subtree is now inspectable; literal-scope and lock compatibility; adaptive and batch BLOCKED before any provider call with nothing written outside; legitimate wildcard directory with ordinary files and an in-project link still COMPLETES; ledger backstop for writes landing outside the claims.

**Remaining limitations (security).**

* **Point-in-time check (TOCTOU).** Links are inspected before dispatch and again at each dispatch re-check, but nothing prevents an agent from creating or retargeting a link inside its authorized area during its run, or between inspection and the first write. The ledger detects *tracked* changes afterwards (including writes landing on in-project targets), not writes that leave the project: files outside the project root are not in the manifest. This is not OS-level isolation and does not claim to be.
* In-project links are accepted by design; they are covered by after-the-fact violation detection, not prevention.
* See *Excluded areas* below for what is and is not inspected there.
* `**` remains conservative: any link in a directory it walks refuses the scope.
* Literal directory scopes keep their historical behaviour (not inspected for inner links).
* The walk is synchronous; its cost is bounded by the fingerprint limit and measured well below the manifest scan.

## Excluded areas: accessibility vs authorization vs manifest coverage (second audit finding)

Three different things, kept apart:

| | Meaning | Enforced by |
|---|---|---|
| **Accessibility** | the agent process can read/write the path on disk | nothing in this project: there is no OS sandbox; any directory, excluded or not, inside or outside the project, is writable by a full-access agent |
| **Manifest coverage** | the path is fingerprinted, so changes are attributed and violations detected | `manifest()` (excludes `.git`, `node_modules`, `.cache`, `.venv`, `pyvenv.cfg` and signed `CACHEDIR.TAG` directories) |
| **Authorization** | a scope says the node may write here | `covers()` / ledger / claims |

**Cases (reproduced on `899d0b1`, then fixed):**

1. `src/pkg*` with `src/pkgOne/to-venv -> ../../.venv/lib`: the link stayed inside the project, so it was accepted on the argument that the ledger would flag a write landing on an unauthorized target. That holds only for tracked targets. A write into `.venv` is invisible to the manifest, so neither authorization nor the backstop could ever apply.
2. `src/pkg*` with `src/pkgOne/.cache/escape -> <outside>`: excluded directories were skipped entirely, on the (wrong) argument that nothing in them is tracked. `covers()` still authorized the path and the agent was told it could write there, so a write through the link left the project undetected.

**Resolution.**

* **Authorization never reaches excluded names.** For wildcard scopes, `covers()` no longer extends subtree closure into `.git`, `node_modules`, `.cache` or `.venv` (`src/pkg*` does not cover `src/pkgOne/.venv/x`). No ledger result changes (such paths never appear in the manifest); the semantics are now explicit, tested, and consistent between `covers()`, the symlink check and the ledger. `overlap` and `within` stay conservative, so locking does not get weaker. A wildcard scope whose canonical literal prefix resolves into an excluded area is `unsafe` (`canonicalClaim`, name rule) or refused (`patternSymlinkProblem`, name and marker rules).
* **Case 1.** A link in the authorized subtree (or the final match) whose target resolves into an excluded area (by name, or beneath a `pyvenv.cfg` / signed `CACHEDIR.TAG` directory) is refused: `symlink <p> that resolves into <area>; that area is untracked, so writes through the link could never be authorized or detected`. Links between tracked, authorized project paths are unchanged and still allowed (the ledger owns or flags their target writes).
* **Case 2.** Excluded areas inside the authorized subtree (`.git`, `.cache`, signed-cache directories, and an excluded name that is itself a link) are walked for links that leave the project or dangle, with their own file/directory budget (same `fingerprintMaxFiles` limit, counted separately; overflow refuses the scope). In-project links inside them are not an issue (they cannot become authorized targets).
* **Exempt, by decision:** virtualenvs (`.venv` and any `pyvenv.cfg` directory) and `node_modules`. Nothing inside them is inspected.
* Literal scopes are unchanged (including a literal alias into an excluded area and literal subtree closure over excluded names): changing them would break compatibility and no new critical issue requires it. Listed as a limitation.

**Residual risks (explicit).**

* **Exempt directories are not protected.** A virtualenv routinely contains links out of the project (the interpreter), and `node_modules` can contain links out (`npm link`, pnpm stores). An escaping link inside either is not detected before dispatch, and a write through it is untracked. This is accepted so that ordinary Python and Node projects are not blocked; closing it needs OS-level isolation.
* **Manifest exclusion is not isolation.** Excluded and exempt directories remain writable; the project only declines to authorize them and cannot see changes in them. An agent can modify `.venv`, `node_modules`, `.cache` or `.git` content directly, with no link involved.
* **TOCTOU** (unchanged): the checks are point-in-time; a link created or retargeted by an agent during its run, or after the dispatch re-check, is neither prevented nor, when it leaves the project or enters an excluded area, detected.
* Marker-based exclusion (`pyvenv.cfg`, `CACHEDIR.TAG`) is decided by the files present at check time; an agent could add a marker later (the manifest then records the marker file as a change in a tracked path, which is a violation unless authorized).
* Literal directory scopes keep their historical behaviour.

**Tests added (8, `tests/scope-patterns.test.ts`; 7 fail on `899d0b1`, the exempt-directory test documents unchanged behaviour):** case 1 for every excluded kind (`.venv`, `node_modules`, `.cache`, `.git`, a `pyvenv.cfg` directory, a signed cache directory) plus the final-match form and the tracked-link control; case 2 for `.cache`, `.git` and a signed cache with escaping and dangling links, and an excluded name that is itself a link out; exempt `.venv` / `pyvenv.cfg` / `node_modules` contents (including a cache nested in `node_modules`); `covers()` vs ledger vs real `manifest()` agreement, literal scopes unchanged; literal-prefix alias into an excluded area (pattern refused, literal alias unchanged, non-existent prefix allowed); separate budget for excluded areas; adaptive (both cases) and batch BLOCKED before any provider call, with an ordinary tracked link still completing.

Full run: `npm test` = build + 596 tests, 596 pass, 0 fail; typecheck and build clean. Inspection of 200 000 files / 2 000 directories still takes ~80 ms.

## Marker-excluded directories: claim-level exclusion (third audit finding)

**Finding (reproduced on `b00550b`).** `src/pkg*` with `src/pkgOne/build-env/{pyvenv.cfg,lib/example.py}` (and the same with a signed `CACHEDIR.TAG`): `canonicalClaim`
safe, `patternSymlinkProblem` `null`, `covers(.../example.py)` `true`, but `manifest()` excludes the file, so modifying it produced neither an accepted change nor a
violation. An unsigned `CACHEDIR.TAG` directory is tracked and behaved correctly (control).

**Root cause.** `covers()` is purely lexical. Protected *names* (`.venv`, `node_modules`, `.git`, `.cache`) can be excluded lexically (previous fix), but a marker
exclusion depends on filesystem state (a `pyvenv.cfg` or a signed `CACHEDIR.TAG` being present), which a path string cannot reveal. Authorization and manifest
coverage therefore disagreed for those directories.

**Correction (decision recorded: do not refuse such scopes; exclude from the claim and make it visible).**

* The pre-dispatch walk (`patternSymlinkProblem`, new optional collector argument) records every marker-excluded directory it meets in the claim's authorized area, in every walk mode. Return value and checks are unchanged; more than 1 000 such directories fails closed.
* A wildcard `Claim` carries them (`untracked`); claim-level `covers()` returns `false` for paths beneath them. **The marker file itself (`pyvenv.cfg`, `CACHEDIR.TAG` directly in that directory) stays tracked and covered.**
* **Each wildcard scope keeps its own list.** Overlapping scopes of the same node cannot re-authorize an excluded area: every pattern that reaches the directory records it, and a pattern whose literal part is already inside it is refused (`scope resolves into <dir> (virtualenv|cache-dir)`). Another node's independent claim does not make the content owned. Literal scopes are unchanged: a literal scope that explicitly names the directory covers it lexically, as before.
* **Removing a marker fails closed.** The directory's content then enters the manifest as added files; the claim does not cover them, so they are `outside_all_claims` violations and the task is BLOCKED. The marker-file deletion itself is a tracked, covered change.
* **Adaptive and batch behave the same.** Adaptive: the runner caches the per-scope lists at `assertSafeScopes` (start, every dispatch re-check, expansion) and attaches them in `claimsOf`. Batch: the pre-dispatch check returns the per-scope lists and the batch scope check applies them. Both emit a bounded `scope_untracked_areas` event (`node`, up to 20 `dirs`, `total`, an explanatory note).
* Unchanged: grammar, literal scopes, symlink checks, overlap/locks (conservative), scheduler, ordinary scopes.

**What this does and does not do.** Claim exclusion is bookkeeping so that authorization does not claim what the manifest cannot track. It does **not** physically prevent writes: without OS-level isolation an agent can still write inside a marker-excluded directory, and such a change is neither prevented nor detected (it was invisible before, too). A marker added after the check, a marker removed during the run (detected as above only when the content then becomes tracked), and links created or retargeted at runtime remain TOCTOU limitations.

**Tests added (6, `tests/scope-patterns.test.ts`; 5 fail on `b00550b`, the control test documents unchanged behaviour):** both marker kinds collected, content uncovered, marker file covered, ledger accepts the marker file and flags exposed content; marker removal exposes content as violations; unsigned `CACHEDIR.TAG` control and literal-scope compatibility; every walk mode (`**`, subtree, nested, once per directory, none for names already excluded); adaptive end to end (untracked write completes, event emitted, marker removal BLOCKED); batch end to end (same); several overlapping claims, second node, refused literal-prefix scope, explicit literal scope, BLOCKED when all three claims are active.

## Stale settlement claims (final security review, finding A)

**Finding.** The adaptive pool captures `Active.claims` (via `claimsOf`) when it starts a node. The pre-dispatch inspection in `runNode` runs right after and may know
marker-excluded directories the captured claims lack, but `runner.settle` fed the captured entries to `Ledger.settle`.

**Reachable in actual adaptive execution (reproduced, not only with the Ledger).** Node B (scope `src/pkg*`) depends on node A. A creates a virtualenv inside B's scope
after the task-start inspection (which recorded nothing for B). The pool starts B (claims captured without the directory), B removes the venv's marker file, the
content becomes tracked, and the stale claim lexically covered it: the task ended `COMPLETED` with the exposed file accepted. With the fix it is `BLOCKED` with that
file reported as a violation. Preconditions: an earlier node (or outside actor) creates a marker directory inside a later node's wildcard scope, and the later node
deletes the marker; batch mode is not affected (it collects immediately before its check).

**Correction (settlement only).**

* `settlementClaims(captured, scopes, latest)` (`src/adaptive/scopes.ts`) builds **copies** for settlement. The per-scope marker lists are the **union** of the list captured at start and the latest dispatch-time list. Authorization can therefore only narrow relative to either previously validated claim: a marker created in between is honoured; a marker that vanished in between does not widen authorization (writes inside the now-tracked directory are violations for that run).
* **Locking is untouched.** The pool's `Active` entries (conflict detection, starvation guard) keep the originally captured claims; `path`, `exclusive` and the compiled `scope` are never modified, so overlap decisions are identical (tested).
* **Fail closed on unexpected mapping.** If the claims do not line up one-to-one with the node's scope strings (count, or the compiled scope's original string), or the running node is unknown, every settlement claim becomes an unsafe, exclusive claim with an explicit note: nothing is authorized, all changes are violations. There is no fallback to broader claims. A node without scope strings (read-only whole-project read claim) keeps its claim; literal, whole-project and already-unsafe claims are returned unchanged.
* `runner.settle` uses the merged copies for `Ledger.settle`; `checkFailedEffects` already used freshly computed claims. Claims are not persisted in checkpoints (only the ledger snapshot is), so checkpoint/recovery behaviour is unchanged; a resumed task rebuilds the lists at startup.

**Tests added (6):** actual-execution reproduction (venv created by an earlier node, marker removed by the next: BLOCKED, fails on `2583d47`); control (same flow, marker untouched: COMPLETED); marker removal between inspections (the exposed directory stays excluded: BLOCKED, ordinary work COMPLETED); union/immutability unit test; fail-closed mapping test (count, scope string, order, unknown node, extra claim); exhaustive no-widening property over captured x latest lists (merged decision equals the intersection of both, locking/overlap identical). Mutation checks: using the stale claims, using only the latest list, or a broad fallback each make at least one of these tests fail.

**Remaining limitations.** Unchanged and documented above: no OS sandbox (claim exclusion is bookkeeping, writes into marker-excluded or exempt directories are neither prevented nor detected), point-in-time inspection (a marker created or removed *during* a node's run after dispatch is not re-inspected; created markers make the content untracked anyway, and a removal exposes content that the dispatch-time list keeps excluded), exempt virtualenv and `node_modules` directories, literal-scope differences.


## Protected paths — security hardening (supersedes the "literal protected names are accepted" behaviour)

`CONFIRMED_DEFECT` (fixed): protected names (`.git`, `node_modules`, `.cache`, `.venv`) were barred from wildcard *patterns* but accepted as *literal* scopes, `*` and any directory scope covered paths beneath them, and a symlink alias to a protected directory was judged only for patterns. A plan could therefore authorize an agent to write `.git`.

Policy (one implementation, `scope-pattern.ts`; plan validation, continuation scopes, expansions, claims, batch authorization and the ledger all use it):

| Rule | Detail |
|---|---|
| Tier 1 — **no write authority** | a write scope may not contain **`.git` or `node_modules`** as *any* path component, literal or pattern, any letter case (`.git`, `.git/hooks`, `pkg/node_modules/x`, `.GIT`). Rejected with `a write scope may not contain the protected path component '<name>'`. `.git/`, `.git/**`, `node_modules/**` stay rejected (canonicalization never rewrites them). |
| Tier 2 — tool scratch | `.cache` and `.venv` remain nameable as **literal** scopes (a real production plan uses `.cache/uv`, `.cache/pip`); wildcards still never reach any protected name. **Compatibility decision, not a security boundary**: the manifest does not track these areas and, with `sandboxMode: off`, nothing can prevent or detect writes there. |
| Implicit coverage | `covers()` never extends a scope — `*`, a directory, a pattern — into a path beneath a protected name that the scope did not itself name. |
| Symlink aliases | a write claim whose literal prefix resolves (through links) into `.git`/`node_modules` is `unsafe`; links leaving the project stay unsafe; a safe in-project alias resolves to its canonical target as before. Patterns: unchanged (every excluded name). |
| Read-only nodes | a read-only node's scope is a scheduling claim and grants no write: the tier-1 rule does not apply (`access:'read'`); traversal/absolute/empty-segment rules still do. |
| Control characters | rejected in literal scopes too. |
| Case / separators | the supported platform is Linux: names are compared case-insensitively *for protection only* (a case-folding mount could alias `.GIT`); only `/` separates (a backslash is an ordinary file-name character: `.git\config` is one segment and never aliases `.git`). |

Trusted Git versus agent authority: `GitManager` and the orchestrator's other Git calls are not agents and keep working, with these protections:
1. `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.pager=cat -c core.sshCommand=false`, no external diff/textconv and a sanitized environment (`git-safe.ts`). **These do NOT switch off clean/smudge filter drivers** (`filter.<name>.clean`), which `git diff`, `git add` and sometimes `git status` execute for files that carry a matching attribute. An earlier revision of this document claimed that repository configuration written by an agent could never make the orchestrator run a program; that was wrong (finding F1 below).
2. **Pin (git-pin.ts, F1 fix).** Trusted Git never discovers a repository. The repository top-level, git directory, common directory and a SHA-256 fingerprint of `.git/config`, `config.worktree`, `info/attributes` and `hooks/*` are recorded in `payload.gitPin` before any agent runs; every trusted command passes `--git-dir/--work-tree` from the pin; a task that started **without** a repository never runs trusted Git in that directory; and if the pinned repository's control files changed, trusted Git refuses (`GitUntrusted`: `control_files_changed`). Refusals are `git_untrusted` events (handoff) or an honest "not run" note (panel); `GitManager.diff()` returns `[diff withheld: …]`, `commit()`/`rollback()` refuse and the automatic commit is withheld. Tasks created before the pin existed get a pin captured at first use (previous behaviour, best effort).

**F1 (release review of 98d6eb0), REPRODUCED:** with `sandboxMode: enforce-agents` a sandboxed agent creates a *new* `.git` in a task directory that had no repository, or below the repository root (the new `.git` shadows the read-only outer one), sets a clean filter plus an attribute for an existing file (in `.git/info/attributes`, so the manifest sees nothing) and touches the file; the orchestrator's own failover-handoff `git diff --stat` then ran the agent's program **on the host as the real user**. With the task directory equal to the repository root the shape does not exist (`.git` is a read-only overlay and `git init` fails). With `sandboxMode: off` there is no boundary to cross (the agent already runs as the user), but the same pin also stops the program from being run by the orchestrator.

**Prevention versus detection.** Plans/claims are *prevented* before dispatch. Writes to `.git` during a run are invisible to the ledger (excluded from the manifest): with `sandboxMode: off` they are **detected** (control-file fingerprint → commit withheld; the planted program is never executed) but not prevented; with `sandboxMode: enforce-agents` they are **prevented by the kernel** (`.git` is a read-only overlay; see `provider-sandbox.md`).

Migration: a stored or newly planned writer scope containing `.git`/`node_modules` is refused (`plan_invalid` with the precise diagnostic after the bounded repair, or `Unsafe file scope … reconciliation required` for an already persisted node). Nothing is reinterpreted as a broader scope.
