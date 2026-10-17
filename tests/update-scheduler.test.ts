import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkUpdates, runScheduledUpdate, type UpdateRunner } from '../src/updates/update-scheduler.js';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'orchestrator-scheduled-update-'));
  const source = join(directory, 'source'), stateDir = join(directory, 'state');
  await mkdir(source); await mkdir(stateDir);
  await writeFile(join(source, 'package.json'), JSON.stringify({ dependencies: { '@enderfga/claw-orchestrator': '7.12.0', cclimits: '1.7.2' } }));
  return { directory, source, stateDir };
}
function mockRunner(options: { newer?:boolean; failTest?:boolean; invalidQuota?:boolean; offline?:boolean } = {}) {
  const calls: {command:string;args:string[];cwd:string}[] = [];
  const runner: UpdateRunner = async (command, args, cwd, timeout) => {
    calls.push({ command, args, cwd }); assert.ok(timeout > 0 && timeout <= 300_000);
    if (command === 'npm' && args[0] === 'view') {
      if (options.offline) return { code: 1, stdout: 'PRIVATE' };
      const name = args[1].slice(0, -'@latest'.length);
      const version = name === 'cclimits' ? options.newer ? '1.7.3' : '1.7.2' : '7.12.0';
      return { code: 0, stdout: JSON.stringify({ name, version, license: 'MIT', dist: { tarball: `https://registry.npmjs.org/${name}/-/package.tgz` } }) };
    }
    if (['claude', 'codex', 'agy'].includes(command)) {
      assert.deepEqual(args, ['--version']); return { code: 0, stdout: 'CLI 1.2.3' };
    }
    if (command === 'npm' && args[0] === 'install') {
      const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
      for (const item of args.filter(arg => /@\d+\.\d+\.\d+$/.test(arg))) manifest.dependencies[item.slice(0, item.lastIndexOf('@'))] = item.slice(item.lastIndexOf('@') + 1);
      await writeFile(join(cwd, 'package.json'), JSON.stringify(manifest));
    }
    if (command === 'npm' && args[0] === 'test' && options.failTest) return { code: 1, stdout: 'PRIVATE-ERROR' };
    if (args.at(-1) === 'doctor') return { code: 0, stdout: JSON.stringify({ database: 'ok', providers: ['claude', 'codex', 'antigravity'].map(provider => ({ provider, available: true, models: [], efforts: [], fullAccess: true })) }) };
    if (command.endsWith('/cclimits')) return { code: 0, stdout: JSON.stringify(options.invalidQuota ? { unrecognized: true } : { claude: { five_hour: { remaining: 92 } } }) };
    return { code: 0, stdout: '' };
  };
  return { calls, runner };
}

test('weekly check inspects pinned direct dependencies and CLI versions without mutating globals', async () => {
  const f = await fixture(), m = mockRunner({ newer: true });
  try {
    const result = await checkUpdates(f.source, m.runner);
    assert.equal(result.dependencies.find(item => item.name === 'cclimits')?.latest, '1.7.3');
    assert.equal(result.dependencies.filter(item => item.newer).length, 1);
    assert.ok(result.cli.every(item => item.available && item.updateStatus === 'supported'));
    assert.equal(m.calls.some(call => call.args.includes('install')), false);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('scheduled update stages exact pins then validates tests doctor and fresh quota before activation', async () => {
  const f = await fixture(), m = mockRunner({ newer: true }); const receipts: unknown[] = [];
  try {
    const result = await runScheduledUpdate({ ...f, runner: m.runner,providerUpdater:async()=>({status:'verified',providers:[],health:[]}), store: { receipt: (_table, payload) => { receipts.push(payload); } } });
    assert.equal(result.status, 'activated'); assert.deepEqual(result.validation, { doctor: true, quotaSchema: true });
    assert.equal(JSON.parse(await readFile(join(f.source, 'package.json'), 'utf8')).dependencies.cclimits, '1.7.3');
    assert.ok(m.calls.find(call => call.args[0] === 'install')?.args.includes('--save-exact'));
    assert.ok(m.calls.find(call => call.args[0] === 'install')?.args.includes('--legacy-peer-deps'));
    assert.ok(m.calls.filter(call => call.args[0] === 'install' || call.args[0] === 'test').every(call => call.cwd !== f.source));
    await assert.rejects(access(join(f.source, '.update-validation')));
    assert.equal(receipts.length, 1);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('test failure rolls update back and does not record command output', async () => {
  const f = await fixture(), m = mockRunner({ newer: true, failTest: true });
  try {
    const result = await runScheduledUpdate({ ...f, runner: m.runner,providerUpdater:async()=>({status:'verified',providers:[],health:[]}) });
    assert.equal(result.status, 'rolled_back');
    assert.equal(JSON.parse(await readFile(join(f.source, 'package.json'), 'utf8')).dependencies.cclimits, '1.7.2');
    assert.equal((await readFile(join(f.stateDir, 'reports/latest-update.json'), 'utf8')).includes('PRIVATE'), false);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('unknown quota schema blocks activation instead of claiming compatibility', async () => {
  const f = await fixture(), m = mockRunner({ newer: true, invalidQuota: true });
  try {
    const result = await runScheduledUpdate({ ...f, runner: m.runner,providerUpdater:async()=>({status:'verified',providers:[],health:[]}) });
    assert.equal(result.status, 'rolled_back'); assert.equal(result.validation?.quotaSchema, false);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('up-to-date and offline checks never enter installation', async () => {
  const f = await fixture();
  try {
    for (const offline of [false, true]) {
      const m = mockRunner({ offline });
      const result = await runScheduledUpdate({ ...f, runner: m.runner,providerUpdater:async()=>({status:'verified',providers:[],health:[]}) });
      assert.equal(result.status, offline ? 'blocked' : 'up_to_date');
      assert.equal(m.calls.some(call => call.args[0] === 'install'), false);
    }
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});
