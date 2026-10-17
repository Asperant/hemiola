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
export async function command(bin:string,args:string[],cwd?:string,timeout=15000) {
  try { const r=await exec(bin,args,{cwd,timeout,maxBuffer:4*1024*1024,env:subscriptionEnv()});return {ok:true,stdout:redact(r.stdout),stderr:redact(r.stderr)}; }
  catch(e:any){return {ok:false,stdout:redact(e.stdout||''),stderr:redact(e.stderr||e.message||'command failed')};}
}
