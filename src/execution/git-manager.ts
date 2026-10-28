import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { GIT_HARDENING, GIT_NO_EXEC_DIFF, controlFingerprint, gitEnv } from './git-safe.js';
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
  version: 2; root: string; head: string | null; index: string;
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
  private index(): string {
    const path = resolve(this.cwd, this.git(['rev-parse', '--git-path', 'index']).trim());
    try { return readFileSync(path).toString('base64'); } catch { return ''; }
  }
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
  /** Paths that differ from HEAD right now: staged, unstaged and untracked (not ignored). */
  private dirtyNow(head: string | null): string[] {
    const paths = new Set<string>();
    for (const args of [head ? ['diff', ...GIT_NO_EXEC_DIFF, '--name-only', '-z', 'HEAD', '--'] : ['ls-files', '-z', '--cached'], ['ls-files', '--others', '--exclude-standard', '-z']]) for (const p of this.list(args)) paths.add(p);
    return [...paths].sort();
  }
  snapshot(): Baseline {
    const head = this.head();
    const backup = { dir: this.backupDir, total: 0 };
    const dirty: Record<string, DirtyState> = Object.create(null);
    // staged-vs-HEAD and unstaged-vs-index both count as the user's own uncommitted work
    const paths = new Set<string>(this.dirtyNow(head));
    for (const args of [['diff', ...GIT_NO_EXEC_DIFF, '--name-only', '-z'], ...(head ? [['diff', ...GIT_NO_EXEC_DIFF, '--cached', '--name-only', '-z']] : [])]) for (const p of this.list(args)) paths.add(p);
    for (const p of [...paths].sort()) dirty[p] = this.stateOf(p, backup);
    return { version: 2, root: this.cwd, head, index: this.index(), dirty, id: randomUUID(), control: this.control() };
  }
  /** Dirty-at-start paths whose content the task changed or removed (the user's uncommitted work was overwritten). Read-only. */
  userDirtyChanged(b: Baseline): string[] {
    return Object.keys(b.dirty).filter(p => !this.same(b.dirty[p]!, this.stateOf(p))).sort();
  }
  /** Paths (relative to the repository root) the task changed: everything that differs from HEAD, except the user's dirty-at-start paths that are still exactly as they were. Read-only. */
  changedPaths(b: Baseline): string[] {
    return this.dirtyNow(this.head()).filter(p => !(b.dirty[p] && this.same(b.dirty[p]!, this.stateOf(p))));
  }
  /**
   * Commits only the task's paths with a temporary index; the user's real index and working tree are not touched. Throws (the caller turns that into `commit_withheld`) when a safe commit
   * is not possible: HEAD/index moved since the baseline, repository control files changed, the task changed a user-dirty path, or the repository changed while committing.
   */
  commit(b: Baseline, message: string): string | null {
    if (b.root !== this.cwd || b.head !== this.head() || b.index !== this.index()) throw new Error('Repository HEAD/index changed since the task started');
    if (this.controlChanged(b)) throw new Error('Repository control files (.git/config, hooks, attributes) changed during the task');
    const touched = this.userDirtyChanged(b);
    if (touched.length) throw new Error(`the task changed ${touched.length} file(s) that had uncommitted user changes when it started`);
    const paths = this.changedPaths(b);
    if (!paths.length) return null;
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
      if (stamp() !== before || b.index !== this.index()) throw new Error('Concurrent repository modification detected');
      this.git(['update-ref', 'HEAD', commit, b.head ?? '0000000000000000000000000000000000000000']);
      // Only paths proven clean at baseline may be reconciled in the real index.
      for (const path of paths) this.git(['--literal-pathspecs', 'reset', '-q', commit, '--', path]);
      return commit;
    } finally { rmSync(temporaryIndex, { force: true }); }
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
