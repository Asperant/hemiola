import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface CommandResult { code: number; stdout: string }
export type CommandRunner = (command: string, args: string[], timeoutMs: number, options?: { cwd?: string }) => Promise<CommandResult>;
export const runCommand: CommandRunner = (command, args, timeoutMs, options) => new Promise((done) => {
  execFile(command, args, { cwd: options?.cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8', env: { ...process.env, npm_config_update_notifier: 'false' } }, (error, stdout) => {
    done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: stdout ?? '' });
  });
});

export async function inspectTool(command: string, args: string[] = ['--version']): Promise<{command:string;available:boolean;version:string|null}> {
  const result = await runCommand(command, args, 15_000);
  // Store only a version token, never arbitrary CLI output or credentials.
  return { command, available: result.code === 0, version: result.code === 0 ? result.stdout.match(/\b\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?\b/)?.[0] ?? null : null };
}

export interface PackageReceipt {
  name: string; version: string; source: string; license: string; engines: Record<string,string>;
  installed: boolean; reused: boolean; smoke: { command: string; args: string[]; exitCode: number };
  checkedAt: string;
}

export async function installNpmPackage(options: { name: string; version: string; prefix: string; smokeArgs: string[]; runner?: CommandRunner }): Promise<PackageReceipt> {
  const { name, version, smokeArgs } = options;
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('An npm package name and exact version are required');
  if (!smokeArgs.length || smokeArgs.some(arg => /[\r\n]/.test(arg))) throw new Error('Explicit smoke arguments are required');
  const prefix = resolve(options.prefix);
  const runner = options.runner ?? runCommand;
  const registry = 'https://registry.npmjs.org/';
  const metadata = await runner('npm', ['view', `${name}@${version}`, '--json', `--registry=${registry}`], 30_000);
  if (metadata.code !== 0) throw new Error('Official npm metadata lookup failed');
  const manifest = JSON.parse(metadata.stdout) as { name?:string; version?:string; license?:string; engines?:Record<string,string>; bin?:string|Record<string,string>; dist?:{tarball?:string} };
  if (manifest.name !== name || manifest.version !== version || typeof manifest.license !== 'string' || !manifest.license.trim()) throw new Error('Package version or license metadata is invalid');
  const tarball = new URL(manifest.dist?.tarball ?? '');
  if (tarball.protocol !== 'https:' || tarball.hostname !== 'registry.npmjs.org') throw new Error('Package source must be the official npm registry');
  const bin = typeof manifest.bin === 'string' ? name.split('/').at(-1)! : Object.keys(manifest.bin ?? {})[0];
  if (!bin || !/^[a-zA-Z0-9._-]+$/.test(bin) || bin === '.' || bin === '..') throw new Error('Package has no safe executable for smoke testing');
  let reused = false;
  try { reused = JSON.parse(await readFile(join(prefix, 'node_modules', name, 'package.json'), 'utf8')).version === version; } catch { /* Not installed. */ }
  await mkdir(prefix, { recursive: true, mode: 0o700 });
  const receiptsDir = join(prefix, 'receipts');
  await mkdir(receiptsDir, { recursive: true, mode: 0o700 });
  const saveReceipt = async (receipt: PackageReceipt) => writeFile(join(receiptsDir, `${name.replaceAll('/', '__')}@${version}.json`), JSON.stringify(receipt, null, 2), { mode: 0o600 });
  const safeArgs = smokeArgs.map(arg => ['--version', '-v', '--help', '-h'].includes(arg) ? arg : '<argument>');
  if (!reused) {
    const installation = await runner('npm', ['install', '--prefix', prefix, '--save-exact', '--ignore-scripts', '--engine-strict', '--no-audit', '--no-fund', `--registry=${registry}`, `${name}@${version}`], 180_000);
    if (installation.code !== 0) {
      await saveReceipt({ name, version, source: tarball.href, license: manifest.license, engines: manifest.engines ?? {}, installed: false, reused: false, smoke: { command: bin, args: safeArgs, exitCode: -1 }, checkedAt: new Date().toISOString() });
      throw new Error('Package installation failed (including engine compatibility checks); receipt recorded');
    }
  }
  const command = join(prefix, 'node_modules', '.bin', bin);
  const smoke = await runner(command, smokeArgs, 15_000);
  const receipt: PackageReceipt = { name, version, source: tarball.href, license: manifest.license, engines: manifest.engines ?? {}, installed: true, reused, smoke: { command, args: safeArgs, exitCode: smoke.code }, checkedAt: new Date().toISOString() };
  await saveReceipt(receipt);
  if (smoke.code !== 0) throw new Error('Package smoke test failed; receipt recorded');
  return receipt;
}
