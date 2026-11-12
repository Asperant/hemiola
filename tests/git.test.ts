import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitManager } from '../src/execution/git-manager.js';
import { GIT_HARDENING } from '../src/execution/git-safe.js';
import { changedFiles } from '../src/panel/queries.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orchestrator-git-'));
  const cwd = join(root, 'repo'); mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  writeFileSync(join(cwd, 'user.txt'), 'original'); writeFileSync(join(cwd, 'task.txt'), 'original');
  git('add', '.'); git('commit', '-qm', 'initial');
  return { cwd, git, manager: new GitManager(cwd, join(root, 'backups')), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('Git commit isolates task changes and preserves staged and unstaged user contents', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, 'user.txt'), 'staged user'); f.git('add', 'user.txt');
    writeFileSync(join(f.cwd, 'user.txt'), 'unstaged user');
    writeFileSync(join(f.cwd, 'notes.txt'), 'user untracked');
    const b = f.manager.snapshot();
    assert.deepEqual(Object.keys(b.dirty).sort(), ['notes.txt', 'user.txt'], 'only the user\'s dirty paths are recorded, not the whole repository');
    assert.deepEqual(f.manager.changedPaths(b), [], 'nothing the task changed yet');
    writeFileSync(join(f.cwd, 'task.txt'), 'task done');
    assert.deepEqual(f.manager.changedPaths(b), ['task.txt']);
    const commit = f.manager.commit(b, 'task'); assert.ok(commit);
    assert.equal(f.git('show', 'HEAD:user.txt'), 'original');
    assert.equal(f.git('show', ':user.txt'), 'staged user');
    assert.equal(readFileSync(join(f.cwd, 'user.txt'), 'utf8'), 'unstaged user');
    assert.equal(f.git('diff', '--name-only').split('\n').sort().join(), 'user.txt');
    assert.equal(f.git('diff', '--cached', '--name-only'), 'user.txt');
    assert.equal(f.git('show', 'HEAD:task.txt'), 'task done');
  } finally { f.cleanup(); }
});

test('a clean tracked file is ordinary agent-editable source: editing it is not a user-data violation, creating/deleting task files is committed', () => {
  const f = fixture();
  try {
    const b = f.manager.snapshot(); assert.deepEqual(Object.keys(b.dirty), []);
    writeFileSync(join(f.cwd, 'task.txt'), 'edited by the task'); writeFileSync(join(f.cwd, 'new.txt'), 'created by the task'); rmSync(join(f.cwd, 'user.txt'));
    assert.deepEqual(f.manager.userDirtyChanged(b), []);
    assert.deepEqual(f.manager.changedPaths(b), ['new.txt', 'task.txt', 'user.txt']);
    assert.ok(f.manager.commit(b, 'task'));
    assert.equal(f.git('show', 'HEAD:new.txt'), 'created by the task'); assert.equal(f.git('ls-tree', '--name-only', 'HEAD').split('\n').includes('user.txt'), false);
  } finally { f.cleanup(); }
});

test('HARD PROTECTION of the user\'s start-dirty files: an overwrite or deletion is detected, a copy of the original is kept, an untouched dirty file is not reported', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, 'user.txt'), 'user dirty'); writeFileSync(join(f.cwd, 'notes.txt'), 'user note'); writeFileSync(join(f.cwd, 'keep.txt'), 'user keep');
    const b = f.manager.snapshot();
    assert.deepEqual(f.manager.userDirtyChanged(b), []);
    writeFileSync(join(f.cwd, 'user.txt'), 'task overwrote'); rmSync(join(f.cwd, 'notes.txt'));
    assert.deepEqual(f.manager.userDirtyChanged(b), ['notes.txt', 'user.txt']);
    assert.equal(readFileSync(f.manager.backupOf(b, 'user.txt')!, 'utf8'), 'user dirty', 'the original content is recoverable');
    assert.equal(readFileSync(f.manager.backupOf(b, 'notes.txt')!, 'utf8'), 'user note');
    assert.equal(f.manager.backupOf(b, 'task.txt'), null);
    assert.deepEqual(f.manager.changedPaths(b), ['user.txt'], 'a deleted untracked file is simply gone; the tracked one differs from HEAD');
    assert.throws(() => f.manager.commit(b, 'unsafe'), /uncommitted user changes/);
    assert.equal(readFileSync(join(f.cwd, 'user.txt'), 'utf8'), 'task overwrote', 'nothing is reset or restored automatically');
  } finally { f.cleanup(); }
});

test('commit is refused (never forced) when HEAD moved or the repository control files changed; the working tree is left alone', () => {
  const f = fixture();
  try {
    const b = f.manager.snapshot(); writeFileSync(join(f.cwd, 'task.txt'), 'task edit');
    f.git('commit', '--allow-empty', '-qm', 'external');
    assert.throws(() => f.manager.commit(b, 'x'), /HEAD changed/);
    const b2 = f.manager.snapshot(); mkdirSync(join(f.cwd, '.git/hooks'), { recursive: true }); writeFileSync(join(f.cwd, '.git/hooks/post-commit'), '#!/bin/sh\n');
    assert.throws(() => f.manager.commit(b2, 'x'), /control files/);
    assert.equal(readFileSync(join(f.cwd, 'task.txt'), 'utf8'), 'task edit');
  } finally { f.cleanup(); }
});

test('snapshot never refuses a project: credential-like names, special files and large files are ordinary project content', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, '.env.example'), 'SECRET=value'); writeFileSync(join(f.cwd, 'credentials.ts'), 'export {}'); writeFileSync(join(f.cwd, 'huge.bin'), Buffer.alloc(10 * 1024 * 1024 + 1));
    const b = f.manager.snapshot();
    assert.deepEqual(Object.keys(b.dirty).sort(), ['.env.example', 'credentials.ts', 'huge.bin']);
    assert.equal(b.dirty['huge.bin']!.backup, null, 'too large to copy, still hash-protected');
    writeFileSync(join(f.cwd, 'huge.bin'), 'changed'); assert.deepEqual(f.manager.userDirtyChanged(b), ['huge.bin']);
    assert.equal(existsSync(b.dirty['.env.example']!.backup!), true);
  } finally { f.cleanup(); }
});

test('a repository without any commit works: dirty paths are recorded, the first automatic commit is a root commit of the task files only', () => {
  const root = mkdtempSync(join(tmpdir(), 'orchestrator-git-empty-'));
  const cwd = join(root, 'repo'); mkdirSync(cwd);
  try {
    execFileSync('git', ['init', '-q'], { cwd }); execFileSync('git', ['config', 'user.email', 't@e.invalid'], { cwd }); execFileSync('git', ['config', 'user.name', 'T'], { cwd });
    writeFileSync(join(cwd, 'mine.txt'), 'user work, never committed');
    const m = new GitManager(cwd, join(root, 'backups')); const b = m.snapshot();
    assert.deepEqual(Object.keys(b.dirty), ['mine.txt']); assert.equal(b.head, null);
    writeFileSync(join(cwd, 'task.txt'), 'task');
    assert.deepEqual(m.changedPaths(b), ['task.txt']);
    const commit = m.commit(b, 'first'); assert.ok(commit);
    assert.equal(execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd, encoding: 'utf8' }).trim(), 'task.txt');
    assert.equal(readFileSync(join(cwd, 'mine.txt'), 'utf8'), 'user work, never committed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const indexBytes = (cwd: string) => readFileSync(join(cwd, '.git/index')).toString('base64');
const touch = (path: string) => { const t = new Date(Date.now() + 5000); utimesSync(path, t, t); };

test('the index FILE changing byte-wise is not a reason to withhold: a read-only Git reader that refreshes stat data between the baseline and the commit does not matter', () => {
  const f = fixture();
  try {
    const b = f.manager.snapshot();
    writeFileSync(join(f.cwd, 'task.txt'), 'task done');
    touch(join(f.cwd, 'user.txt'));               // an untouched tracked file whose stat data is now stale
    const before = indexBytes(f.cwd);
    f.git('status', '--porcelain');               // an ordinary (non --no-optional-locks) reader, like the panel used to be: it rewrites the index
    assert.notEqual(indexBytes(f.cwd), before, 'the fixture really changed the index file');
    assert.ok(f.manager.commit(b, 'task'));
    assert.equal(f.git('show', 'HEAD:task.txt'), 'task done');
  } finally { f.cleanup(); }
});

test('trusted Git observation (status, as the panel uses it, and every GitManager read) leaves the index file untouched: --no-optional-locks', () => {
  const f = fixture();
  try {
    touch(join(f.cwd, 'user.txt'));
    const before = indexBytes(f.cwd);
    execFileSync('git', [...GIT_HARDENING, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: f.cwd });
    assert.equal(indexBytes(f.cwd), before);
    assert.deepEqual(f.manager.changedPaths(f.manager.snapshot()), []);
    assert.equal(indexBytes(f.cwd), before, 'GitManager reads do not rewrite it either');
  } finally { f.cleanup(); }
});

test('the panel file list (changedFiles) does not rewrite the index of a running task', () => {
  const f = fixture();
  try {
    touch(join(f.cwd, 'user.txt')); writeFileSync(join(f.cwd, 'new.txt'), 'n');
    const before = indexBytes(f.cwd);
    const view = changedFiles(f.cwd, null, 'RUNNING');
    assert.equal(view.available, true); assert.deepEqual(view.files.map(x => x.path), ['new.txt']);
    assert.equal(indexBytes(f.cwd), before);
  } finally { f.cleanup(); }
});

test('semantic guard: a path the task would commit whose index entry was changed from OUTSIDE (staged by someone else) withholds the commit; nothing is reset', () => {
  const f = fixture();
  try {
    const b = f.manager.snapshot();
    writeFileSync(join(f.cwd, 'task.txt'), 'task edit'); writeFileSync(join(f.cwd, 'new.txt'), 'new by task');
    f.git('add', 'task.txt');                    // someone stages the very file the task edited
    assert.throws(() => f.manager.commit(b, 'x'), /index state of 1 path\(s\).*task\.txt/);
    f.git('reset', '-q', 'task.txt'); f.git('add', 'new.txt');   // ... or a new file of the task
    assert.throws(() => f.manager.commit(b, 'x'), /index state of 1 path\(s\).*new\.txt/);
    assert.equal(readFileSync(join(f.cwd, 'task.txt'), 'utf8'), 'task edit'); assert.equal(f.git('log', '--format=%s', '-1'), 'initial');
    f.git('reset', '-q', 'new.txt');
    assert.ok(f.manager.commit(b, 'ok'), 'once the outside staging is gone the same task commits');
  } finally { f.cleanup(); }
});

test('the user\'s own staging from BEFORE the task survives the task commit (its paths are not the task\'s)', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, 'user.txt'), 'staged by the user BEFORE the task'); f.git('add', 'user.txt');
    const b = f.manager.snapshot();
    writeFileSync(join(f.cwd, 'task.txt'), 'task');
    assert.deepEqual(f.manager.changedPaths(b), ['task.txt']);
    assert.ok(f.manager.commit(b, 'task'));
    assert.equal(f.git('show', ':user.txt'), 'staged by the user BEFORE the task'); assert.equal(f.git('show', 'HEAD:user.txt'), 'original');
  } finally { f.cleanup(); }
});

test('a file the person edits by hand while the task is stopped (retry, pause/resume) never enters the task commit; the task\'s own partial work still does', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, 'package.json'), '{"name":"app"}'); f.git('add', 'package.json'); f.git('commit', '-qm', 'package');
    const manager = new GitManager(f.cwd, join(f.cwd, '..', 'backups'));
    const baseline = manager.snapshot();                         // task start: the tree is clean
    // run 1: the task writes part of its work, then stops (FAILED / PAUSED / BLOCKED)
    writeFileSync(join(f.cwd, 'task.txt'), 'task, first part'); writeFileSync(join(f.cwd, 'new-module.js'), 'export const a = 1;');
    const idle = manager.idleState(baseline);
    assert.deepEqual(Object.keys(idle).sort(), ['new-module.js', 'task.txt']);
    // while it is stopped the person edits package.json by hand and adds a note of their own
    writeFileSync(join(f.cwd, 'package.json'), '{"name":"app","scripts":{"test":"mine"}}'); writeFileSync(join(f.cwd, 'my-notes.md'), 'user note');
    assert.deepEqual(manager.changedPaths(baseline).sort(), ['my-notes.md', 'new-module.js', 'package.json', 'task.txt'], 'before the fix every one of these looked like the task\'s');
    // run 2 starts: the hand edits are fenced off, the task's leftovers are not
    const adoption = manager.adoptUserEdits(baseline, idle);
    assert.deepEqual(adoption.adopted, ['my-notes.md', 'package.json']);
    assert.deepEqual(manager.changedPaths(adoption.baseline).sort(), ['new-module.js', 'task.txt']);
    assert.ok(manager.backupOf(adoption.baseline, 'package.json'), 'a copy of the person\'s version is kept');
    // run 2 finishes the work and commits
    writeFileSync(join(f.cwd, 'task.txt'), 'task, finished'); writeFileSync(join(f.cwd, 'second.js'), 'export const b = 2;');
    const commit = manager.commit(adoption.baseline, 'orchestrator: retry');
    assert.ok(commit);
    const files = f.git('show', '--name-only', '--format=', commit!).split('\n').sort();
    assert.deepEqual(files, ['new-module.js', 'second.js', 'task.txt'], 'the task commit holds only the task\'s files');
    assert.equal(readFileSync(join(f.cwd, 'package.json'), 'utf8'), '{"name":"app","scripts":{"test":"mine"}}', 'the person\'s edit is still in the working tree, byte for byte');
    assert.match(f.git('status', '--porcelain'), /package\.json/);
    assert.match(f.git('status', '--porcelain'), /my-notes\.md/);
    // reverting the task commit (the product's safe revert) leaves the person's work alone
    f.git('revert', '--no-edit', commit!);
    assert.equal(readFileSync(join(f.cwd, 'package.json'), 'utf8'), '{"name":"app","scripts":{"test":"mine"}}');
    assert.equal(readFileSync(join(f.cwd, 'task.txt'), 'utf8'), 'original');
  } finally { f.cleanup(); }
});

test('adopting hand edits: unchanged leftovers stay the task\'s, a leftover the person edited further is fenced off, a task that overwrites an adopted path is stopped', () => {
  const f = fixture();
  try {
    const manager = new GitManager(f.cwd, join(f.cwd, '..', 'backups'));
    const baseline = manager.snapshot();
    writeFileSync(join(f.cwd, 'task.txt'), 'task v1'); writeFileSync(join(f.cwd, 'partial.js'), 'task partial');
    const idle = manager.idleState(baseline);
    // nothing touched: nothing is adopted and the same baseline object comes back
    const none = manager.adoptUserEdits(baseline, idle);
    assert.deepEqual(none.adopted, []); assert.equal(none.baseline, baseline);
    // the person edits a file the task had already changed
    writeFileSync(join(f.cwd, 'partial.js'), 'task partial + user lines');
    const edited = manager.adoptUserEdits(baseline, idle);
    assert.deepEqual(edited.adopted, ['partial.js']);
    assert.deepEqual(manager.changedPaths(edited.baseline), ['task.txt'], 'the safe side: the mixed file is not committed');
    // a later task write to an adopted path is a hard stop, exactly like a file that was dirty at the start
    writeFileSync(join(f.cwd, 'partial.js'), 'task overwrote it');
    assert.throws(() => manager.commit(edited.baseline, 'x'), /uncommitted user changes/);
    // a path the person deleted is theirs too
    const f2 = manager.idleState(baseline);
    rmSync(join(f.cwd, 'task.txt'));
    assert.deepEqual(manager.adoptUserEdits(baseline, f2).adopted.includes('task.txt'), true);
  } finally { f.cleanup(); }
});

test('hand edits made before the task, in a repository with staged work, are unaffected by the stopped-task rule', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, 'user.txt'), 'staged by the person'); f.git('add', 'user.txt');
    const manager = new GitManager(f.cwd, join(f.cwd, '..', 'backups'));
    const baseline = manager.snapshot();
    writeFileSync(join(f.cwd, 'task.txt'), 'task');
    const idle = manager.idleState(baseline);
    assert.deepEqual(Object.keys(idle), ['task.txt'], 'the start-dirty file is not part of the task\'s state');
    assert.deepEqual(manager.adoptUserEdits(baseline, idle).adopted, []);
    const commit = manager.commit(baseline, 'orchestrator');
    assert.deepEqual(f.git('show', '--name-only', '--format=', commit!).split('\n'), ['task.txt']);
    assert.match(f.git('status', '--porcelain'), /^M\s+user\.txt/m, 'the person\'s staging is intact');
  } finally { f.cleanup(); }
});
