import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { GIT_HARDENING, controlFingerprint, gitEnv } from './git-safe.js';
import { hashFileStreaming } from './checkpoints.js';
import { assertTrusted, isPinned, pinnedArgs, type GitPin } from './git-pin.js';

/** Git commands that read or write objects/refs/the index without invoking clean/smudge filters, textconv or external programs. */
const NON_EXEC = new Set(['rev-parse', 'ls-files', 'update-ref', 'read-tree', 'write-tree', 'commit-tree', 'cat-file']);
/** A copy of a user-dirty file is kept only up to these bounds; a larger one is still hash-protected, just not recoverable from the copy. */
const MAX_BACKUP_FILE = 10 * 1024 * 1024, MAX_BACKUP_TOTAL = 100 * 1024 * 1024;
/**
 * State of one path that was dirty (uncommitted work of the user) when the task started. `backup` = file holding the content at that moment (null: too large / not a regular file / absent).
 * Nothing else in the repository is snapshotted: a clean tracked file is ordinary agent-editable source.
 */
export type DirtyState = { hash: string; mode: number; kind: 'file' | 'symlink' | 'absent' | 'other'; backup: string | null };
export interface Baseline {
  version: 2; root: string; head: string | null;
  /** Paths dirty at the start (staged, unstaged or untracked-not-ignored) with the state they were in. */
  dirty: Record<string, DirtyState>; id: string;
  /** Digest of the repository control files (config, hooks, attributes) at the baseline. */
  control?: string;
}

/** Requires an exclusive project lock. Never stages into the user's real index. */
export class GitManager {
  private readonly cwd: string;
  private readonly backupDir: string;
  /** `pin`: the repository recorded when the task started. Every command is bound to it (no repository discovery), and programs-capable commands run only while the pin is usable. */
  constructor(cwd: string, backupDir: string, private readonly pin?: GitPin) {
    this.cwd = resolve(cwd);
    this.backupDir = resolve(backupDir);
    const backupRelative = relative(this.cwd, this.backupDir);
    if (!backupRelative || (!backupRelative.startsWith('../') && !isAbsolute(backupRelative))) throw new Error('Git backups must be outside the repository');
    mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
    chmodSync(this.backupDir, 0o700);
    if (this.git(['rev-parse', '--show-toplevel']).trim() !== this.cwd) throw new Error('GitManager requires repository root');
  }
  private git(args: string[], env: NodeJS.ProcessEnv = {}): string {
    // Commands that never execute repository-configured programs may always run; the others (diff, add, show, status, ...) only for a usable pin.
    if (this.pin && !NON_EXEC.has(args[0] ?? '')) assertTrusted(this.pin);
    return execFileSync('git', [...GIT_HARDENING, ...(isPinned(this.pin) ? pinnedArgs(this.pin) : []), ...args], { cwd: this.cwd, env: { ...gitEnv(), ...env }, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  /** The repository's git directory and the common directory that holds the shared config and hooks (they differ for linked worktrees). */
  private gitDirs(): string[] {
    const dirs = new Set<string>();
    for (const flag of ['--git-dir', '--git-common-dir']) { try { dirs.add(resolve(this.cwd, this.git(['rev-parse', flag]).trim())); } catch { /* unknown: fingerprinted as absent */ } }
    return [...dirs].sort();
  }
  private control(): string { return controlFingerprint(this.gitDirs()); }
  /** True when the config/hooks/attributes changed since the baseline. A baseline recorded before this check existed cannot be compared and is reported as unchanged. */
  controlChanged(b: Baseline): boolean { return b.control !== undefined && b.control !== this.control(); }
  private head(): string | null { try { return this.git(['rev-parse', '--verify', 'HEAD']).trim(); } catch { return null; } }
  private list(args: string[]): string[] { return this.git(args).split('\0').filter(Boolean); }
  /** Content/mode state of one working-tree path. Never throws: whatever cannot be read is recorded as such. */
  private stateOf(path: string, backup?: { dir: string; total: number }): DirtyState {
    const full = resolve(this.cwd, path);
    let st; try { st = lstatSync(full); } catch { return { hash: '', mode: 0, kind: 'absent', backup: null }; }
    try {
      if (st.isSymbolicLink()) return { hash: createHash('sha256').update(readlinkSync(full)).digest('hex'), mode: st.mode & 0o777, kind: 'symlink', backup: null };
      if (!st.isFile()) return { hash: '', mode: st.mode & 0o777, kind: 'other', backup: null };
      const hash = hashFileStreaming(full, st.mode).hash;
      let copy: string | null = null;
      if (backup && st.size <= MAX_BACKUP_FILE && backup.total + st.size <= MAX_BACKUP_TOTAL) {
        copy = resolve(backup.dir, createHash('sha256').update(path).digest('hex'));
        writeFileSync(copy, readFileSync(full), { mode: 0o600 }); chmodSync(copy, 0o600); backup.total += st.size;
      }
      return { hash, mode: st.mode & 0o777, kind: 'file', backup: copy };
    } catch { return { hash: '', mode: st.mode & 0o777, kind: 'other', backup: null }; }
  }
  private same(a: DirtyState, b: DirtyState): boolean { return a.kind === b.kind && a.hash === b.hash && a.mode === b.mode; }
  /**
   * Paths that differ from HEAD right now: staged, unstaged and untracked (not ignored). Uses `status`, which honours `--no-optional-locks`; the porcelain `diff` refreshes and REWRITES the
   * index file even then, so the orchestrator's own observation never uses it.
   */
  private dirtyNow(): string[] {
    const paths = new Set<string>();
    for (const e of this.list(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])) if (e.length >= 4 && e[2] === ' ') paths.add(e.slice(3));
    return [...paths].sort();
  }
  snapshot(): Baseline {
    const head = this.head();
    const backup = { dir: this.backupDir, total: 0 };
    const dirty: Record<string, DirtyState> = Object.create(null);
    // staged, unstaged and untracked-not-ignored all count as the user's own uncommitted work
    const paths = new Set<string>(this.dirtyNow());
    for (const p of [...paths].sort()) dirty[p] = this.stateOf(p, backup);
    return { version: 2, root: this.cwd, head, dirty, id: randomUUID(), control: this.control() };
  }
  /** Dirty-at-start paths whose content the task changed or removed (the user's uncommitted work was overwritten). Read-only. */
  userDirtyChanged(b: Baseline): string[] {
    return Object.keys(b.dirty).filter(p => !this.same(b.dirty[p]!, this.stateOf(p))).sort();
  }
  /** Paths (relative to the repository root) the task changed: everything that differs from HEAD, except the user's dirty-at-start paths that are still exactly as they were. Read-only. */
  changedPaths(b: Baseline): string[] {
    return this.dirtyNow().filter(p => !(b.dirty[p] && this.same(b.dirty[p]!, this.stateOf(p))));
  }
  /**
   * Paths whose index entry differs from HEAD's entry: staged, intent-to-add or unmerged from OUTSIDE the task (the provider sandbox cannot write `.git`). Committing them would overwrite that
   * staging in the real index. This is the semantic check; the index FILE changing byte-wise (stat refreshes by any Git reader) says nothing and is not looked at.
   */
  private stagedElsewhere(head: string | null, paths: string[]): string[] {
    const index = new Map<string, string>(), tree = new Map<string, string>();
    for (let i = 0; i < paths.length; i += 200) {
      const chunk = paths.slice(i, i + 200);
      for (const rec of this.list(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', ...chunk])) { const t = rec.indexOf('\t'); const [mode, sha, stage] = rec.slice(0, t).split(' '); index.set(rec.slice(t + 1), `${mode} ${sha} ${stage}`); }
      if (head) for (const rec of this.list(['--literal-pathspecs', 'ls-tree', '-z', head, '--', ...chunk])) { const t = rec.indexOf('\t'); const [mode, , sha] = rec.slice(0, t).split(' '); tree.set(rec.slice(t + 1), `${mode} ${sha} 0`); }
    }
    return paths.filter(p => index.get(p) !== tree.get(p));
  }
  /**
   * Commits only the task's paths with a temporary index; the user's real index and working tree are not touched. Throws (the caller turns that into `commit_withheld`) when a safe commit
   * is not possible: HEAD moved since the baseline, repository control files changed, the task changed a user-dirty path, the index state of a path to commit was changed from outside, or the
   * repository changed while committing.
   */
  commit(b: Baseline, message: string): string | null {
    if (b.root !== this.cwd || b.head !== this.head()) throw new Error('Repository HEAD changed since the task started');
    if (this.controlChanged(b)) throw new Error('Repository control files (.git/config, hooks, attributes) changed during the task');
    const touched = this.userDirtyChanged(b);
    if (touched.length) throw new Error(`the task changed ${touched.length} file(s) that had uncommitted user changes when it started`);
    const paths = this.changedPaths(b);
    if (!paths.length) return null;
    const staged = this.stagedElsewhere(b.head, paths);
    if (staged.length) throw new Error(`the index state of ${staged.length} path(s) the task would commit was changed from outside (${staged.slice(0, 3).join(', ')})`);
    const stamp = () => paths.map(p => p + '\0' + this.stateOf(p).hash).join('\n');
    const before = stamp();
    const temporaryIndex = resolve(this.backupDir, `index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: temporaryIndex };
    try {
      this.git(b.head ? ['read-tree', b.head] : ['read-tree', '--empty'], env);
      // Explicit pathspec literal mode handles filenames containing Git pathspec syntax.
      for (const path of paths) this.git(['--literal-pathspecs', 'add', '-A', '--', path], env);
      const tree = this.git(['write-tree'], env).trim();
      const commit = this.git(['commit-tree', tree, ...(b.head ? ['-p', b.head] : []), '-m', message], env).trim();
      if (stamp() !== before || b.head !== this.head()) throw new Error('Concurrent repository modification detected');
      this.git(['update-ref', 'HEAD', commit, b.head ?? '0000000000000000000000000000000000000000']);
      // Only paths proven clean at baseline may be reconciled in the real index.
      for (const path of paths) this.git(['--literal-pathspecs', 'reset', '-q', commit, '--', path]);
      return commit;
    } finally { rmSync(temporaryIndex, { force: true }); }
  }
  /**
   * Fingerprint of every path the task currently has changed, taken when a run stops (pause, failure, block, restart). The baseline is taken once, when the task starts, so a file the person edits by hand
   * while the task is stopped would otherwise look like the task's own work at the next run and end up in the task's commit.
   */
  idleState(b: Baseline): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    for (const p of this.changedPaths(b)) { const s = this.stateOf(p); out[p] = `${s.kind}:${s.mode}:${s.hash}`; }
    return out;
  }
  /**
   * Paths that changed (or appeared) since `idle` was recorded are the person's: nothing of the task runs while it is stopped. They join the baseline's dirty set in their CURRENT state, exactly like work that
   * was uncommitted when the task started: they stay out of the task's commit and are protected (a copy is kept; a task that later overwrites them is stopped). A path the task had changed AND the person then
   * edited is also adopted: the task's earlier part of that file is left uncommitted rather than risking the person's lines in the task's commit. Read-only apart from the content copies.
   */
  adoptUserEdits(b: Baseline, idle: Record<string, string>): { baseline: Baseline; adopted: string[] } {
    const adopted: string[] = [];
    const backup = { dir: this.backupDir, total: 0 };
    const dirty: Record<string, DirtyState> = Object.assign(Object.create(null), b.dirty);
    for (const p of this.changedPaths(b)) {
      const s = this.stateOf(p);
      if (idle[p] === `${s.kind}:${s.mode}:${s.hash}`) continue;
      dirty[p] = this.stateOf(p, backup); adopted.push(p);
    }
    return { baseline: adopted.length ? { ...b, dirty } : b, adopted: adopted.sort() };
  }
  /** The baseline after the user was told about `paths`: they count as dirty-at-start in their CURRENT state, so a retry is not stopped again for the same change. The copy of the original content is kept. */
  acknowledge(b: Baseline, paths: string[]): Baseline {
    const dirty: Record<string, DirtyState> = Object.assign(Object.create(null), b.dirty);
    for (const p of paths) dirty[p] = { ...this.stateOf(p), backup: b.dirty[p]?.backup ?? null };
    return { ...b, dirty };
  }
  /** Where the content copy of a user-dirty path lives (for the recovery hint of a hard stop), or null. */
  backupOf(b: Baseline, path: string): string | null { return b.dirty[path]?.backup ?? null; }
}
