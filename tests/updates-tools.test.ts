import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { stagedUpdate, recoverInterruptedUpdate } from '../src/updates/update-manager.js';
import { inspectTool, installNpmPackage, type CommandRunner } from '../src/tools/tool-registry.js';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'orchestrator-update-'));
  const source = join(dir, 'app'), stateDir = join(dir, 'state');
  await mkdir(source); await mkdir(stateDir);
  await writeFile(join(source, 'version'), 'old');
  return { dir, source, stateDir };
}

test('staging validation failure preserves original files and live SQLite WAL backup', async () => {
  const f = await fixture();
  const db = new Database(join(f.stateDir, 'queue.db'));
  try {
    db.pragma('journal_mode = WAL'); db.exec('CREATE TABLE tasks(id); INSERT INTO tasks VALUES(7)');
    const result = await stagedUpdate({ ...f, stage: async path => { await writeFile(join(path, 'version'), 'new'); }, validate: async () => { throw new Error('failure'); } });
    assert.equal(result.status, 'rolled_back');
    assert.equal(await readFile(join(f.source, 'version'), 'utf8'), 'old');
    const backup = new Database(join(result.backup, 'state', 'queue.db'), { readonly: true });
    try { assert.deepEqual(backup.prepare('SELECT * FROM tasks').all(), [{ id: 7 }]); } finally { backup.close(); }
    assert.deepEqual(db.prepare('SELECT * FROM tasks').all(), [{ id: 7 }]);
  } finally { db.close(); await rm(f.dir, { recursive: true, force: true }); }
});

test('successful staging activates source and keeps prior installation and repository', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.source, '.git')); await writeFile(join(f.source, '.git', 'HEAD'), 'main');
    const result = await stagedUpdate({ ...f, stage: async path => { await writeFile(join(path, 'version'), 'new'); }, validate: async path => { assert.equal(await readFile(join(path, 'version'), 'utf8'), 'new'); } });
    assert.equal(result.status, 'activated');
    assert.equal(await readFile(join(f.source, 'version'), 'utf8'), 'new');
    await access(join(f.source, '.git', 'HEAD'));
    const record = JSON.parse(await readFile(join(result.backup, 'update.json'), 'utf8'));
    assert.equal(await readFile(join(record.previous, 'version'), 'utf8'), 'old');
    await assert.rejects(access(join(result.backup, 'source', '.git')));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test('activation failure restores complete prior source', async () => {
  const f = await fixture();
  try {
    const result = await stagedUpdate({ ...f, stage: async path => { await writeFile(join(path, 'version'), 'new'); }, validate: async () => {}, activate: async () => { throw new Error('health failed'); } });
    assert.equal(result.status, 'rolled_back');
    assert.equal(await readFile(join(f.source, 'version'), 'utf8'), 'old');
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test('update refuses overlapping live state and concurrent lock', async () => {
  const f = await fixture();
  try {
    await assert.rejects(stagedUpdate({ ...f, stateDir: join(f.source, 'state'), stage: async () => {}, validate: async () => {} }), /separate/);
    await mkdir(join(f.stateDir, 'update.lock'));
    await assert.rejects(stagedUpdate({ ...f, stage: async () => {}, validate: async () => {} }), /EEXIST/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test('tool inspection reports real Node and missing executable', async () => {
  assert.equal((await inspectTool(process.execPath)).available, true);
  assert.equal((await inspectTool('orchestrator-tool-that-does-not-exist')).available, false);
});

test('package installer records official version/license/source/smoke without reinstall', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'orchestrator-tool-'));
  const calls: string[][] = [];
  const runner: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    return { code: 0, stdout: command === 'npm' ? JSON.stringify({ name: 'sample-tool', version: '1.2.3', license: 'MIT', engines: { node: '>=20' }, bin: { sample: 'cli.js' }, dist: { tarball: 'https://registry.npmjs.org/sample-tool/-/sample-tool-1.2.3.tgz' } }) : '1.2.3' };
  };
  try {
    await mkdir(join(prefix, 'node_modules', 'sample-tool'), { recursive: true });
    await writeFile(join(prefix, 'node_modules', 'sample-tool', 'package.json'), JSON.stringify({ version: '1.2.3' }));
    const receipt = await installNpmPackage({ name: 'sample-tool', version: '1.2.3', prefix, smokeArgs: ['--version'], runner });
    assert.equal(receipt.reused, true); assert.equal(receipt.license, 'MIT');
    assert.equal(calls.some(call => call.includes('install')), false);
    const saved = JSON.parse(await readFile(join(prefix, 'receipts', 'sample-tool@1.2.3.json'), 'utf8'));
    assert.equal(saved.smoke.exitCode, 0);
    await assert.rejects(installNpmPackage({ name: 'sample-tool', version: 'latest', prefix, smokeArgs: ['--version'], runner }), /exact/);
  } finally { await rm(prefix, { recursive: true, force: true }); }
});

test('package installer uses bounded argument-array install and records failed smoke without output or secrets', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'orchestrator-tool-'));
  let installed = false;
  const runner: CommandRunner = async (command, args, timeout) => {
    assert.ok(timeout > 0 && timeout <= 180_000);
    if (command === 'npm' && args[0] === 'view') return { code: 0, stdout: JSON.stringify({ name: 'sample-tool', version: '1.2.3', license: 'MIT', bin: { sample: 'cli.js' }, dist: { tarball: 'https://registry.npmjs.org/sample-tool/-/sample-tool-1.2.3.tgz' } }) };
    if (command === 'npm') {
      installed = true;
      assert.ok(args.includes('--ignore-scripts')); assert.ok(args.includes('--engine-strict'));
      return { code: 0, stdout: '' };
    }
    return { code: 3, stdout: 'SECRET-CLI-OUTPUT' };
  };
  try {
    await assert.rejects(installNpmPackage({ name: 'sample-tool', version: '1.2.3', prefix, smokeArgs: ['--token=PRIVATE'], runner }), /smoke test failed/);
    assert.equal(installed, true);
    const saved = await readFile(join(prefix, 'receipts', 'sample-tool@1.2.3.json'), 'utf8');
    assert.equal(JSON.parse(saved).smoke.exitCode, 3);
    assert.equal(saved.includes('SECRET'), false); assert.equal(saved.includes('PRIVATE'), false);
  } finally { await rm(prefix, { recursive: true, force: true }); }
});

test('package installer rejects nonofficial artifact source before executing install', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'orchestrator-tool-'));
  const runner: CommandRunner = async () => ({ code: 0, stdout: JSON.stringify({ name: 'sample-tool', version: '1.2.3', license: 'MIT', bin: 'cli.js', dist: { tarball: 'https://example.com/evil.tgz' } }) });
  try { await assert.rejects(installNpmPackage({ name: 'sample-tool', version: '1.2.3', prefix, smokeArgs: ['--version'], runner }), /official npm/); }
  finally { await rm(prefix, { recursive: true, force: true }); }
});


test('startup recovery restores source after interruption between activation renames', async () => {
  const f = await fixture();
  try {
    const previous = join(f.dir, '.app-previous-test'), staging = join(f.dir, '.app-staging-test');
    const backup = join(f.stateDir, 'backups', 'test');
    await mkdir(backup, { recursive: true });
    const { rename } = await import('node:fs/promises');
    await rename(f.source, previous);
    await writeFile(join(backup, 'update.json'), JSON.stringify({ source: f.source, previous, staging, status: 'source_moved' }));
    assert.deepEqual(await recoverInterruptedUpdate(f.stateDir), [f.source]);
    assert.equal(await readFile(join(f.source, 'version'), 'utf8'), 'old');
    assert.deepEqual(await recoverInterruptedUpdate(f.stateDir), []);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test('startup recovery refuses a live updater', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.stateDir, 'update.lock'));
    await writeFile(join(f.stateDir, 'update.lock', 'owner.json'), JSON.stringify({ pid: process.pid }));
    await assert.rejects(recoverInterruptedUpdate(f.stateDir), /still active/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
