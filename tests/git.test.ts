import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitManager } from '../src/execution/git-manager.js';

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
    const b = f.manager.snapshot(); assert.equal(f.manager.verifyBaseline(b), true);
    writeFileSync(join(f.cwd, 'task.txt'), 'task done');
    const commit = f.manager.commit(b, 'task'); assert.ok(commit);
    assert.equal(f.git('show', 'HEAD:user.txt'), 'original');
    assert.equal(f.git('show', ':user.txt'), 'staged user');
    assert.equal(readFileSync(join(f.cwd, 'user.txt'), 'utf8'), 'unstaged user');
    assert.equal(f.git('diff', '--name-only'), 'user.txt');
    assert.equal(f.git('diff', '--cached', '--name-only'), 'user.txt');
    assert.equal(f.git('show', 'HEAD:task.txt'), 'task done');
  } finally { f.cleanup(); }
});

test('Git rollback restores dirty baseline including untracked files and real index', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, 'user.txt'), 'staged'); f.git('add', 'user.txt');
    writeFileSync(join(f.cwd, 'user.txt'), 'user dirty'); writeFileSync(join(f.cwd, 'notes.txt'), 'user note');
    const b = JSON.parse(JSON.stringify(f.manager.snapshot()));
    writeFileSync(join(f.cwd, 'user.txt'), 'task overwrote'); writeFileSync(join(f.cwd, 'notes.txt'), 'task changed');
    writeFileSync(join(f.cwd, 'new.txt'), 'task new'); rmSync(join(f.cwd, 'task.txt'));
    f.manager.diff(); f.manager.rollback(b);
    assert.equal(f.manager.verifyBaseline(b), true);
    assert.equal(f.git('show', ':user.txt'), 'staged');
  } finally { f.cleanup(); }
});

test('Git refuses commit of dirty user paths and rollback after HEAD moves', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, 'user.txt'), 'user dirty'); const b = f.manager.snapshot();
    writeFileSync(join(f.cwd, 'user.txt'), 'task edit');
    assert.throws(() => f.manager.commit(b, 'unsafe'), /preexisting/);
    f.manager.diff(); f.git('commit', '--allow-empty', '-qm', 'external');
    assert.throws(() => f.manager.rollback(b), /HEAD\/index changed/);
    assert.equal(readFileSync(join(f.cwd, 'user.txt'), 'utf8'), 'task edit');
  } finally { f.cleanup(); }
});

test('Git rollback refuses changes after task checkpoint', () => {
  const f = fixture();
  try {
    const b = f.manager.snapshot(); writeFileSync(join(f.cwd, 'task.txt'), 'task edit'); f.manager.diff();
    writeFileSync(join(f.cwd, 'task.txt'), 'concurrent user edit');
    assert.throws(() => f.manager.rollback(b), /stale task checkpoint/);
    assert.equal(readFileSync(join(f.cwd, 'task.txt'), 'utf8'), 'concurrent user edit');
  } finally { f.cleanup(); }
});

test('Git snapshot refuses credential-like and oversized files', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, '.env'), 'SECRET=value'); assert.throws(() => f.manager.snapshot(), /Credential-like/);
    rmSync(join(f.cwd, '.env')); writeFileSync(join(f.cwd, 'huge.bin'), Buffer.alloc(10 * 1024 * 1024 + 1));
    assert.throws(() => f.manager.snapshot(), /size limit/);
  } finally { f.cleanup(); }
});
