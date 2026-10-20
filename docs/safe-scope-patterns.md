# Safe file-scope patterns — report

Branch `fix/safe-scope-patterns` (worktree `/home/user/ai-orchestrator-safe-scope-patterns`), based on `c7ae97c` (contains the staged-plan fix `fcb2338`).
Code commit: `8290761`. Not pushed. Not deployed (see *Deployment status*).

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
* **Symlinks.** The literal prefix is canonicalised exactly as before (through-link escapes, dangling and looping links stay `unsafe`). A wildcard never follows a link; the directories a pattern can reach are walked once (bounded to 20 000 entries, fail closed) and the scope is refused if a wildcard would traverse any symlink, or if the final match is a dangling/outside link. This runs before dispatch in adaptive mode (`assertSafeScopes`, also at every dispatch re-check) and, new for wildcard scopes only, in batch mode.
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

Full run: `npm test` = build (`tsc`) + 578 tests, 578 pass, 0 fail (553 existing + 25 new); typecheck and build clean.

## Deployment status

Not deployed. The repository documents no manual deployment/backup procedure for the running `ai-orchestrator.service`, and the chosen scope of this task was to
stop after a local commit with green tests. The change is on branch `fix/safe-scope-patterns` only, not pushed, and nothing was restarted, resumed or sent to a provider.

## Remaining limitations

* A literal scope whose file name really contains `*` or `?` is now a pattern (it still matches itself, and also similar names). Persisted tasks with such scopes are re-validated under the pattern rules and would be blocked with a diagnostic if the pattern is invalid.
* Containment (`within`) is sound but incomplete: obscure but valid narrower patterns (e.g. suffix globs) may be rejected from an envelope and must be listed in `continuationScopes`.
* Overlap is lexical: it cannot know whether a name is a file or a directory, so `src/**/__pycache__` and `src/pkg/mod.py` are (safely) treated as overlapping.
* The wildcard symlink walk is a point-in-time check (as for literal scopes); a link created by an agent inside its own scope during the run is not prevented. Writes through links remain outside the manifest, as before. No OS sandboxing was added.
* Matching has no character classes, braces or negation by design.
