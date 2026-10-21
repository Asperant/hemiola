import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { GIT_HARDENING, GIT_NO_EXEC_DIFF, controlFingerprint, gitEnv } from './git-safe.js';
import { assertTrusted, isPinned, pinnedArgs, GitUntrusted, type GitPin } from './git-pin.js';

/** Git commands that read or write objects/refs/the index without invoking clean/smudge filters, textconv or external programs. */
const NON_EXEC = new Set(['rev-parse', 'ls-files', 'update-ref', 'read-tree', 'write-tree', 'commit-tree', 'cat-file']);
type FileState = { hash: string; mode: number; kind: 'file' | 'symlink'; backup: string };
export interface Baseline {
  version: 1; root: string; head: string | null; index: string; dirtyPaths: string[];
  files: Record<string, FileState>; id: string;
  /** Digest of the repository control files (config, hooks, attributes) at the baseline; absent in baselines recorded before this check existed. */
  control?: string;
}

/** Requires an exclusive project lock. Never stages into the user's real index. */
export class GitManager {
  private observed?: { head: string | null; index: string; files: Record<string, FileState> };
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
  private assertControl(b: Baseline, what: string): void {
    if (this.controlChanged(b)) throw new Error(`Repository control files (.git/config, hooks, attributes) changed during the task; ${what} blocked`);
  }
  private head(): string | null { try { return this.git(['rev-parse', '--verify', 'HEAD']).trim(); } catch { return null; } }
  private index(): string {
    const path = resolve(this.cwd, this.git(['rev-parse', '--git-path', 'index']).trim());
    return existsSync(path) ? readFileSync(path).toString('base64') : '';
  }
  private safe(path: string): string {
    const full = resolve(this.cwd, path);
    const rel = relative(this.cwd, full);
    if (!rel || rel.startsWith('../') || isAbsolute(rel) || rel.split('/').includes('.git')) throw new Error('Unsafe repository path');
    // Parent symlinks could redirect writes outside the repository.
    let parent = dirname(full);
    while (parent !== this.cwd) {
      if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error('Symlink parent is unsupported');
      parent = dirname(parent);
    }
    return full;
  }
  private files(save: boolean): Record<string, FileState> {
    const paths = [...new Set(this.git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean))].sort();
    const result: Record<string, FileState> = Object.create(null);
    let total = 0;
    for (const path of paths) {
      if (/(^|\/)(\.env(?:\..*)?|credentials(?:\..*)?|auth\.json|[^/]+\.(?:pem|key|p12|pfx))$/i.test(path)) throw new Error(`Credential-like path cannot be snapshotted: ${path}`);
      const full = this.safe(path);
      let stat;
      try { stat = lstatSync(full); } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; throw err; }
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Unsupported file type: ${path}`);
      if (stat.size > 10 * 1024 * 1024 || (total += stat.size) > 100 * 1024 * 1024) throw new Error('Git baseline size limit exceeded');
      const content = stat.isSymbolicLink() ? Buffer.from(readlinkSync(full)) : readFileSync(full);
      const hash = createHash('sha256').update(content).digest('hex');
      const backup = resolve(this.backupDir, hash);
      if (save && !existsSync(backup)) writeFileSync(backup, content, { mode: 0o600, flag: 'wx' });
      if (save) chmodSync(backup, 0o600);
      result[path] = { hash, mode: stat.mode & 0o777, kind: stat.isSymbolicLink() ? 'symlink' : 'file', backup };
    }
    return result;
  }
  private equal(a: FileState | undefined, b: FileState | undefined): boolean { return a?.hash === b?.hash && a?.mode === b?.mode && a?.kind === b?.kind; }
  private changes(a: Record<string, FileState>, b: Record<string, FileState>): string[] { return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(p => !this.equal(a[p], b[p])); }
  snapshot(): Baseline {
    const head = this.head();
    const dirtyPaths = new Set<string>();
    for (const args of [['diff', '--name-only', '-z'], ['diff', '--cached', '--name-only', '-z'], ['ls-files', '--others', '--exclude-standard', '-z']]) {
      for (const path of this.git(args).split('\0').filter(Boolean)) dirtyPaths.add(path);
    }
    const b: Baseline = { version: 1, root: this.cwd, head, index: this.index(), dirtyPaths: [...dirtyPaths], files: this.files(true), id: randomUUID(), control: this.control() };
    this.observed = undefined;
    return b;
  }
  diff(): string {
    this.observed = { head: this.head(), index: this.index(), files: this.files(false) };
    try { return this.git(this.head() ? ['diff', ...GIT_NO_EXEC_DIFF, 'HEAD', '--'] : ['diff', ...GIT_NO_EXEC_DIFF, '--']).concat('\nUntracked:\n', this.git(['ls-files', '--others', '--exclude-standard'])); }
    catch (e) { if (e instanceof GitUntrusted) return `[diff withheld: ${e.message}]`; throw e; }
  }
  /** Paths (relative to the repository root) whose content, mode or kind differs from the baseline; read-only, used to decide whether an automatic commit is allowed. */
  changedPaths(b: Baseline): string[] { return this.changes(b.files, this.files(false)).sort(); }
  verifyBaseline(b: Baseline): boolean {
    return b.root === this.cwd && b.head === this.head() && b.index === this.index() && !this.controlChanged(b) && this.changes(b.files, this.files(false)).length === 0;
  }
  commit(b: Baseline, message: string): string | null {
    if (b.root !== this.cwd || b.head !== this.head() || b.index !== this.index()) throw new Error('Repository HEAD/index changed since baseline');
    this.assertControl(b, 'automatic commit');
    const now = this.files(false);
    const paths = this.changes(b.files, now);
    if (!paths.length) return null;
    if (paths.some(p => b.dirtyPaths.includes(p))) throw new Error('Task touched preexisting user changes; automatic commit blocked');
    const temporaryIndex = resolve(this.backupDir, `index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: temporaryIndex };
    try {
      this.git(b.head ? ['read-tree', b.head] : ['read-tree', '--empty'], env);
      // Explicit pathspec literal mode handles filenames containing Git pathspec syntax.
      for (const path of paths) this.git(['--literal-pathspecs', 'add', '-A', '--', path], env);
      const tree = this.git(['write-tree'], env).trim();
      const commit = this.git(['commit-tree', tree, ...(b.head ? ['-p', b.head] : []), '-m', message], env).trim();
      if (this.changes(now, this.files(false)).length || b.index !== this.index()) throw new Error('Concurrent repository modification detected');
      this.git(['update-ref', 'HEAD', commit, b.head ?? '0000000000000000000000000000000000000000']);
      // Only paths proven clean at baseline may be reconciled in the real index.
      for (const path of paths) this.git(['--literal-pathspecs', 'reset', '-q', commit, '--', path]);
      return commit;
    } finally { rmSync(temporaryIndex, { force: true }); }
  }
  rollback(b: Baseline): void {
    if (b.root !== this.cwd || b.head !== this.head() || b.index !== this.index()) throw new Error('Rollback refused: repository HEAD/index changed');
    this.assertControl(b, 'rollback');
    const observed = this.observed;
    const now = this.files(false);
    if (!observed || observed.head !== this.head() || observed.index !== this.index() || this.changes(observed.files, now).length) throw new Error('Rollback refused: missing or stale task checkpoint; call diff() after task execution');
    const changed = this.changes(b.files, now);
    // Validate every restoration before changing any working file.
    for (const path of changed) {
      this.safe(path);
      const original = b.files[path];
      if (!original) continue;
      const backup = resolve(original.backup);
      if (dirname(backup) !== this.backupDir) throw new Error('Invalid baseline backup path');
      if (createHash('sha256').update(readFileSync(backup)).digest('hex') !== original.hash) throw new Error('Corrupt baseline backup');
    }
    for (const path of changed) {
      const full = this.safe(path);
      const original = b.files[path];
      if (!original) { rmSync(full, { force: true }); continue; }
      const backup = resolve(original.backup);
      if (dirname(backup) !== this.backupDir) throw new Error('Invalid baseline backup path');
      const content = readFileSync(backup);
      if (createHash('sha256').update(content).digest('hex') !== original.hash) throw new Error('Corrupt baseline backup');
      mkdirSync(dirname(full), { recursive: true });
      rmSync(full, { force: true });
      if (original.kind === 'symlink') symlinkSync(content.toString(), full);
      else writeFileSync(full, content, { mode: original.mode });
    }
    this.observed = undefined;
  }
}
