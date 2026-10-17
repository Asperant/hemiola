import {mkdir,readdir,rename,rm,writeFile,readFile,access} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';

/** Call before accepting work. A live updater is never interrupted by recovery. */
export async function recoverInterruptedUpdate(stateDirectory: string): Promise<string[]> {
  const stateDir = resolve(stateDirectory), lock = join(stateDir, 'update.lock');
  let staleLock = false;
  try {
    const { pid } = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid update lock owner');
    let live = true;
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') live = false; }
    if (live) throw new Error('An update process is still active');
    staleLock = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A lock without an owner may be between creation and owner write. Require manual inspection.
    try { await access(lock); throw new Error('Update lock owner unavailable; inspect lock before recovery'); }
    catch (accessError) { if ((accessError as NodeJS.ErrnoException).code !== 'ENOENT') throw accessError; }
  }
  if (staleLock) await rm(lock, { recursive: true });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  try {
  const recovered: string[] = [];
  let backups: string[];
  try { backups = await readdir(join(stateDir, 'backups')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return recovered;
    throw error;
  }
  for (const id of backups.sort()) {
    const path = join(stateDir, 'backups', id, 'update.json');
    let record: { source:string; staging:string; previous:string; status:string; timestamp:string };
    try { record = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
    if (['activated', 'rolled_back'].includes(record.status)) continue;
    const { source, staging, previous } = record;
    if (dirname(previous) !== dirname(source) || dirname(staging) !== dirname(source) || !basename(previous).startsWith(`.${basename(source)}-previous-`) || !basename(staging).startsWith(`.${basename(source)}-staging-`)) throw new Error('Invalid update recovery paths');
    let previousExists = false;
    try { await access(previous); previousExists = true; } catch { /* Original has not moved yet. */ }
    if (previousExists) {
      let sourceExists = false;
      try { await access(source); sourceExists = true; } catch { /* Interrupted between renames. */ }
      if (sourceExists) await rename(source, `${staging}-interrupted`);
      await rename(previous, source);
    }
    record.status = 'rolled_back'; record.timestamp = new Date().toISOString();
    await writeFile(path, JSON.stringify(record, null, 2), { mode: 0o600 });
    recovered.push(source);
  }
  return recovered;
  } finally { await rm(lock, { recursive: true, force: true }); }
}
