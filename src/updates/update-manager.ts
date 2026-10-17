import { cp, mkdir, readdir, rename, rm, lstat, realpath, writeFile, readFile, access } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

export interface UpdateOptions {
  source: string;
  stateDir: string;
  stage: (directory: string) => Promise<void>;
  validate: (directory: string) => Promise<void>;
  /** Runs after replacement; throw to restore the previous complete installation. */
  activate?: (directory: string) => Promise<void>;
  configPaths?: string[];
}

const within = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);

async function backupState(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (['backups', 'update.lock'].includes(item.name) || /-(wal|shm|journal)$/.test(item.name)) continue;
    const from = join(source, item.name), to = join(target, item.name);
    if (item.isSymbolicLink()) continue; // Never follow state links into credentials or unrelated paths.
    if (item.isDirectory()) await backupState(from, to);
    else if (/\.(?:db|sqlite|sqlite3)$/.test(item.name)) {
      const database = new Database(from, { readonly: true, fileMustExist: true });
      try { await database.backup(to); } finally { database.close(); }
    } else await cp(from, to, { preserveTimestamps: true });
  }
}

/** Stage/validate may only modify their directory; runtime state remains live and is never blindly restored. */
export async function stagedUpdate(options: UpdateOptions): Promise<{status:'activated'|'rolled_back';backup:string;error?:string}> {
  const source = await realpath(resolve(options.source));
  if ((await lstat(resolve(options.source))).isSymbolicLink()) throw new Error('Source must be a real installation directory');
  await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
  const stateDir = await realpath(options.stateDir);
  if (within(source, stateDir) || within(stateDir, source)) throw new Error('Runtime state and source must be separate directory trees');
  const lock = join(stateDir, 'update.lock');
  await mkdir(lock); // Atomic, refuses concurrent updates. A stale lock requires explicit recovery.
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  const id = `${Date.now()}-${randomUUID()}`;
  const backup = join(stateDir, 'backups', id);
  const staging = join(dirname(source), `.${basename(source)}-staging-${id}`);
  const previous = join(dirname(source), `.${basename(source)}-previous-${id}`);
  let phase = 'backup', moved = false, replaced = false;
  const record = async (status: string) => writeFile(join(backup, 'update.json'), JSON.stringify({ source, staging, previous, status, timestamp: new Date().toISOString() }, null, 2), { mode: 0o600 });
  try {
    await mkdir(backup, { recursive: true, mode: 0o700 });
    await cp(source, join(backup, 'source'), { recursive: true, filter: path => !relative(source, path).split(sep).some(part => ['node_modules', '.git'].includes(part)) });
    await backupState(stateDir, join(backup, 'state'));
    for (const [index, path] of (options.configPaths ?? []).entries()) await cp(path, join(backup, 'config', String(index), basename(path)), { recursive: true });
    await record('backed_up');
    // Keep repository metadata so local history remains available in the active installation.
    await cp(source, staging, { recursive: true, filter: path => !relative(source, path).split(sep).includes('node_modules') });
    phase = 'staging';
    await options.stage(staging);
    phase = 'validation';
    await options.validate(staging);
    await record('validated');
    phase = 'activation';
    await rename(source, previous);
    moved = true;
    // Persisted previous path allows recovery if the process dies between the two renames.
    await record('source_moved');
    await rename(staging, source);
    replaced = true;
    await options.activate?.(source);
    await record('activated');
    // Retain the full prior installation, including dependencies, for operator rollback.
    return { status: 'activated', backup };
  } catch {
    if (moved) {
      if (replaced) await rename(source, staging);
      await rename(previous, source);
    }
    await rm(staging, { recursive: true, force: true });
    await record('rolled_back').catch(() => undefined);
    return { status: 'rolled_back', backup, error: `Update failed during ${phase}; previous source preserved` };
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}


export {recoverInterruptedUpdate} from './boot-recovery.js';
