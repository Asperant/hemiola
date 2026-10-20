import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {managedBinDirectory} from './providers/provider-command.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
export function redact(value: string): string {
  return value.replace(/(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{15,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g, '[REDACTED]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|password|secret)\s*["']?\s*[:=]\s*["']?)([^\s,"'}]+)/gi, '$1[REDACTED]');
}
export function subscriptionEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BEARER|BASE_URL|GOOGLE_APPLICATION_CREDENTIALS|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY))$/.test(key)) delete env[key];
  delete env.CLAUDECODE;
  const managed=managedBinDirectory();if(existsSync(managed))env.PATH=managed+':'+(env.PATH||'/usr/bin:/bin');
  // Tools installed by the orchestrator's tool installer (symlinks into a private prefix) are visible to agents.
  const toolBin=join(process.env.ORCHESTRATOR_DATA_DIR||join(homedir(),'.local/share/ai-orchestrator'),'tools/bin');if(existsSync(toolBin))env.PATH=(env.PATH||'/usr/bin:/bin')+':'+toolBin;
  return env;
}
/** Variables that keep agent- and verification-run interpreters from writing build side effects into the project (Python writes __pycache__/*.pyc next to the sources). */
export const NO_BYTECODE_ENV: NodeJS.ProcessEnv = { PYTHONDONTWRITEBYTECODE: '1' };
/** Environment for provider (agent) processes: the subscription environment plus the no-bytecode setting. Provider CLIs and the commands they start inherit it.
 *  It is a mitigation, not a guarantee: an agent that removes the variable is still caught by the batch scope check. Only the process it is passed to is affected (process.env and the user's shell are never modified). */
/** Developer-tool caches that would otherwise appear in the project tree while agents run next to each other (pytest, ruff, mypy). Existing PYTEST_ADDOPTS are kept. */
export function toolCacheEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cur = base.PYTEST_ADDOPTS?.trim();
  return { PYTEST_ADDOPTS: cur && cur.includes('no:cacheprovider') ? cur : [cur, '-p no:cacheprovider'].filter(Boolean).join(' '), RUFF_NO_CACHE: 'true', MYPY_CACHE_DIR: '/dev/null' };
}
/** Everything that keeps agent- and verification-run tools from writing cache files into the project. */
export const cacheSuppressionEnv = (): NodeJS.ProcessEnv => ({ ...NO_BYTECODE_ENV, ...toolCacheEnv() });
export function agentEnv(): NodeJS.ProcessEnv { return { ...subscriptionEnv(), ...cacheSuppressionEnv() }; }
/** `raw`: skip redaction. Only for output that cannot hold secrets and must stay byte-exact (CLI --help text: redact() would turn `--ask-for-approval` into `--a[REDACTED]` because "sk-for-approval" looks like an API key). */
export async function command(bin:string,args:string[],cwd?:string,timeout=15000,extraEnv?:NodeJS.ProcessEnv,raw=false) {
  const red=(s:string)=>raw?s:redact(s);
  try { const r=await exec(bin,args,{cwd,timeout,maxBuffer:4*1024*1024,env:{...subscriptionEnv(),...(extraEnv||{})}});return {ok:true,stdout:red(r.stdout),stderr:red(r.stderr)}; }
  catch(e:any){return {ok:false,stdout:red(e.stdout||''),stderr:red(e.stderr||e.message||'command failed')};}
}
