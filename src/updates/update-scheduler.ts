import { execFile } from 'node:child_process';
import { readFile, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {withMaintenance} from './maintenance.js';
import {providerCommand} from '../providers/provider-command.js';
import {updateProviderClis} from './provider-updates.js';
import { stagedUpdate } from './update-manager.js';
import { parseQuota } from '../quota/cclimits-adapter.js';

export type UpdateRunner = (command: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<{code:number;stdout:string}>;
const execute: UpdateRunner = (command, args, cwd, timeoutMs, env) => new Promise(done => {
  execFile(['claude','codex','agy'].includes(command)?providerCommand(command==='agy'?'antigravity':command as 'claude'|'codex'):command, args, { cwd, timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, env: { ...process.env, ...env, npm_config_update_notifier: 'false' } }, (error, stdout) => done({ code: error ? 1 : 0, stdout: stdout ?? '' }));
});
const exact = /^\d+\.\d+\.\d+$/;
function newer(candidate: string, current: string) {
  if (!exact.test(candidate) || !exact.test(current)) return false;
  const a = candidate.split('.').map(Number), b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return false;
}
export interface DependencyUpdate { name:string; current:string; latest:string|null; newer:boolean; license:string|null; source:string|null; status:'checked'|'blocked' }
export interface UpdateCheck {
  checkedAt:number;
  dependencies: DependencyUpdate[];
  cli: {command:string;available:boolean;version:string|null;updateStatus:'supported'|'managed'|'blocked';reason:string}[];
}
/** Only official registry metadata is read. Provider CLI binaries are never changed by this routine. */
export async function checkUpdates(source: string, runner: UpdateRunner = execute): Promise<UpdateCheck> {
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const dependencies = await Promise.all(Object.entries(manifest.dependencies ?? {}).map(async ([name, current]): Promise<DependencyUpdate> => {
    const base: DependencyUpdate = { name, current: String(current), latest: null, newer: false, license: null, source: null, status: 'blocked' };
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || !exact.test(base.current)) return base;
    try {
      const result = await runner('npm', ['view', `${name}@latest`, '--json', '--registry=https://registry.npmjs.org/'], source, 30_000);
      if (result.code !== 0) return base;
      const metadata = JSON.parse(result.stdout);
      const url = new URL(metadata.dist?.tarball ?? '');
      if (metadata.name !== name || !exact.test(metadata.version) || typeof metadata.license !== 'string' || !metadata.license || url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org') return base;
      return { ...base, latest: metadata.version, newer: newer(metadata.version, base.current), license: metadata.license, source: url.href, status: 'checked' };
    } catch { return base; }
  }));
  const cli = await Promise.all(['claude', 'codex', 'agy'].map(async command => {
    const result = await runner(command, ['--version'], source, 15_000);
    return { command, available: result.code === 0, version: result.code === 0 ? result.stdout.match(/\b\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?\b/)?.[0] ?? null : null, updateStatus: 'supported' as const, reason: 'Official verified artifacts staged privately; authentication, capabilities, quota and suite gates precede atomic activation; global binaries preserved' };
  }));
  return { checkedAt: Date.now(), dependencies, cli };
}
export interface ScheduledUpdateResult { status:'activated'|'rolled_back'|'up_to_date'|'blocked'|'partial'; restartRequired?:boolean;cliUpdates?:any; backup?:string; error?:string; check:UpdateCheck; validation?:{doctor:boolean;quotaSchema:boolean} }

/** The service calls this on its configured weekly cadence, only while idle. */
export async function runScheduledUpdate(options: { source:string; stateDir:string; configPath?:string; store?:{receipt:(table:'updates',payload:unknown)=>void}; runner?:UpdateRunner;providerUpdater?:(validateSuite:()=>Promise<boolean>)=>Promise<any> }): Promise<ScheduledUpdateResult> {
  return withMaintenance(options.stateDir,async()=>{
  const source = resolve(options.source), stateDir = resolve(options.stateDir), runner = options.runner ?? execute;
  const check = await checkUpdates(source, runner);
  await mkdir(join(stateDir, 'reports'), { recursive: true, mode: 0o700 });
  const finish = async (result: ScheduledUpdateResult) => {
    await writeFile(join(stateDir, 'reports', 'latest-update.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
    options.store?.receipt('updates', result);
    return result;
  };
  if (check.dependencies.some(item => item.status === 'blocked')) return finish({ status: 'blocked', error: 'Some direct dependency versions, licenses or official metadata could not be verified', check });
  const suiteGate=async()=> (await runner('npm',['test'],source,300_000)).code===0;
  const cliUpdates=await (options.providerUpdater?options.providerUpdater(suiteGate):updateProviderClis(stateDir,options.store,suiteGate));
  const restartRequired=cliUpdates.providers?.some((item:any)=>item.status==='activated')||false;
  for(const cli of check.cli){const provider=cli.command==='agy'?'antigravity':cli.command;const result=cliUpdates.providers?.find((item:any)=>item.provider===provider);if(result){cli.updateStatus=['activated','up_to_date'].includes(result.status)?'managed':'blocked';cli.reason=result.error||'App-private verified release selected; global install preserved';}}
  const updates = check.dependencies.filter(item => item.newer);
  if (!updates.length) return finish({ status:cliUpdates.status==='verified'?'up_to_date':'partial', check,cliUpdates,restartRequired });
  let configPaths: string[] = [];
  if (options.configPath) { try { await access(options.configPath); configPaths = [options.configPath]; } catch { /* Default config does not need a separate backup. */ } }
  const validation = { doctor: false, quotaSchema: false };
  const requireSuccess = async (command:string, args:string[], cwd:string, timeout:number, env?:NodeJS.ProcessEnv) => {
    const result = await runner(command, args, cwd, timeout, env);
    if (result.code !== 0) throw new Error('Bounded update validation command failed');
    return result.stdout;
  };
  const outcome = await stagedUpdate({ source, stateDir, configPaths,
    stage: async directory => {
      await requireSuccess('npm', ['ci', '--legacy-peer-deps', '--engine-strict', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'], directory, 300_000);
      await requireSuccess('npm', ['install', '--save-exact', '--legacy-peer-deps', '--engine-strict', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/', ...updates.map(item => `${item.name}@${item.latest}`)], directory, 300_000);
      const staged = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
      for (const item of updates) if (staged.dependencies?.[item.name] !== item.latest) throw new Error('Updated dependency was not pinned to its exact verified version');
    },
    validate: async directory => {
      await requireSuccess('npm', ['run', 'typecheck'], directory, 120_000);
      await requireSuccess('npm', ['test'], directory, 300_000);
      const healthDir = join(directory, '.update-validation');
      try {
        const stdout = await requireSuccess(process.execPath, [join(directory, 'dist/src/cli.js'), 'doctor'], directory, 90_000, { ORCHESTRATOR_DATA_DIR: healthDir, ...(options.configPath ? { ORCHESTRATOR_CONFIG: options.configPath } : {}) });
        const doctor = JSON.parse(stdout);
        if (doctor.database !== 'ok' || !Array.isArray(doctor.providers)) throw new Error('Doctor schema changed');
        for (const cli of check.cli.filter(item => item.available)) {
          const provider = doctor.providers.find((item: {provider:string}) => item.provider === (cli.command === 'agy' ? 'antigravity' : cli.command));
          if (!provider?.available || !Array.isArray(provider.models) || !Array.isArray(provider.efforts) || typeof provider.fullAccess !== 'boolean') throw new Error('Available CLI capabilities regressed');
        }
        validation.doctor = true;
        const quotaOutput = await requireSuccess(join(directory, 'node_modules/.bin/cclimits'), ['--json', '--claude', '--codex', '--antigravity', '--no-cache-write', '--no-stale-fallback'], directory, 60_000);
        const raw = JSON.parse(quotaOutput), root = raw.data && raw.timestamp ? raw.data : raw;
        const allowed = ['five_hour', 'seven_day', 'opus', 'primary_window', 'secondary_window', 'buckets', 'quota_groups', 'models', 'error'];
        if (!root || typeof root !== 'object' || !['claude', 'codex', 'antigravity'].some(provider => root[provider] && typeof root[provider] === 'object' && Object.keys(root[provider]).some(key => allowed.includes(key)))) throw new Error('Quota schema cannot be verified');
        if (!parseQuota(raw).some(snapshot => snapshot.freshness === 'fresh')) throw new Error('No fresh quota evidence available to validate updated adapter');
        validation.quotaSchema = true;
      } finally { await rm(healthDir, { recursive: true, force: true }); }
    },
  });
  return finish({ ...outcome, check, validation,cliUpdates,restartRequired:restartRequired||outcome.status==='activated' });
 });
}
