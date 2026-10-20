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

Full run after the audit fix: `npm test` = build (`tsc`) + 589 tests, 589 pass, 0 fail (553 existing + 25 feature tests + 11 audit-fix tests); typecheck and build clean.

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
* The walk skips what the project manifest excludes: `.git`, `node_modules`, `.cache`, `.venv`, and directories holding `pyvenv.cfg` or a CACHEDIR.TAG with the official signature (`NAME_EXCLUDED` and a new `isMarkerDirectory` are exported from `execution/checkpoints.ts`; `manifest()` itself is untouched). Nothing in them is tracked, so a link there changes neither ownership detection nor authorization, and virtualenvs legitimately link to the system interpreter.
* **Bound (reviewed).** The old fixed 20 000 entries was neither principled nor practical: a legitimate large `src/pkg*` would fail closed. The limit is now `fingerprintMaxFiles` (default 250 000) for files/links and, separately, the same value for directories. This is not an arbitrary increase: the project fingerprint already BLOCKS any task whose tree exceeds that limit, so a subtree that exceeds it cannot be a supported project. Exceeding either counter, or failing to list any directory, **refuses the scope** with `symlink inspection incomplete: more than N … cannot be verified` / `directory X cannot be listed safely`. Measured: 200 000 files in 2 000 directories inspected in ~80 ms (the manifest scan that already runs per node took ~2.3 s on the same tree). Callers pass the configured limit (adaptive runner, batch pre-dispatch check).
* Authorization (`covers`), conflict detection (`overlap`), locking and continuation envelopes (`within`) are unchanged; literal scopes are unchanged.

**New regression tests (11, `tests/scope-patterns.test.ts`, mock executors only):** the exact reported case; nested escapes at depth 5 under `pkg*`, `*`, `pkgO?e`, `pkgOne/*/b/c`; `**` final-directory case; dangling / looping / absolute-missing links; in-project file and directory links accepted; manifest-exclusion pruning (`.venv`, `node_modules`, `.git`, `.cache`, `pyvenv.cfg`, signed vs unsigned `CACHEDIR.TAG`); bound overflow fails closed (files and directories) and a 21 000-file subtree is now inspectable; literal-scope and lock compatibility; adaptive and batch BLOCKED before any provider call with nothing written outside; legitimate wildcard directory with ordinary files and an in-project link still COMPLETES; ledger backstop for writes landing outside the claims.

**Remaining limitations (security).**

* **Point-in-time check (TOCTOU).** Links are inspected before dispatch and again at each dispatch re-check, but nothing prevents an agent from creating or retargeting a link inside its authorized area during its run, or between inspection and the first write. The ledger detects *tracked* changes afterwards (including writes landing on in-project targets), not writes that leave the project: files outside the project root are not in the manifest. This is not OS-level isolation and does not claim to be.
* In-project links are accepted by design; they are covered by after-the-fact violation detection, not prevention.
* Directories excluded from the manifest (venvs, caches, `node_modules`, `.git`) are not inspected; writes there are untracked regardless.
* `**` remains conservative: any link in a directory it walks refuses the scope.
* Literal directory scopes keep their historical behaviour (not inspected for inner links).
* The walk is synchronous; its cost is bounded by the fingerprint limit and measured well below the manifest scan.
