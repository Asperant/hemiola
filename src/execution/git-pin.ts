// Trusted Git is pinned to the repository that existed when the task STARTED.
// Why: Git discovers the repository from the working directory, and a repository's configuration can name programs Git itself runs (clean/smudge filter drivers are the one
// vector the -c overrides in git-safe.ts cannot switch off). A sandboxed or unsandboxed agent can create a NEW `.git` after the task began — in a project that had none, or inside a
// task directory below the repository root, where it shadows the real repository — and the orchestrator's own `git diff`/`status` would then run the agent's program OUTSIDE the
// sandbox, as the real user (reproduced with the real executor, see docs/safe-scope-patterns.md "F1"). So trusted Git never discovers a repository:
//   * the pin (repository top-level, git directory, common directory, control-file fingerprint) is recorded once, before any agent runs, and persisted in the task payload;
//   * every trusted command passes --git-dir/--work-tree from the pin, so a newer, nested or replaced `.git` is never consulted;
//   * a task that started without a repository never runs trusted Git in that directory (whatever exists there now was created during the task);
//   * the control files of the pinned repository (config, hooks, attributes) must still match the pin, otherwise trusted Git refuses to run.
// The pinned decision does not depend on the current state of the directory, so it has no check-then-use race against a live agent.
import {execFileSync,type ExecFileSyncOptions} from 'node:child_process';
import {existsSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,resolve} from 'node:path';
import {GIT_HARDENING,controlFingerprint,gitEnv} from './git-safe.js';

export type GitPin={none:true;at:number}|{none?:false;top:string;gitDir:string;commonDir:string;control:string;at:number};
export type GitUntrustedCode='no_repository_at_baseline'|'control_files_changed'|'pin_unusable';
/** Trusted Git was deliberately not run. Not a failure of the task: the caller reports it and carries on without Git-derived information. */
export class GitUntrusted extends Error{constructor(message:string,public readonly code:GitUntrustedCode){super(message);this.name='GitUntrusted';}}

const revParse=(cwd:string,flag:string)=>realpathSync(resolve(cwd,execFileSync('git',[...GIT_HARDENING,'rev-parse',flag],{cwd,env:gitEnv(),encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()));
/** Reads the repository of `cwd` ONCE (rev-parse executes nothing). `{none:true}` = no repository at all. */
export function capturePin(cwd:string):GitPin{
 try{
  const top=revParse(cwd,'--show-toplevel'),gitDir=revParse(cwd,'--git-dir'),commonDir=revParse(cwd,'--git-common-dir');
  return {top,gitDir,commonDir,control:controlFingerprint([...new Set([gitDir,commonDir])].sort()),at:Date.now()};
 }catch{return {none:true,at:Date.now()};}
}
export const isPinned=(p:GitPin|undefined):p is Extract<GitPin,{top:string}>=>!!p&&!p.none;
/** Arguments that bind a Git invocation to the pinned repository (no discovery). */
export const pinnedArgs=(p:Extract<GitPin,{top:string}>):string[]=>['--git-dir',p.gitDir,'--work-tree',p.top];
/** Throws GitUntrusted unless it is safe to run a trusted Git command for this pin. */
export function assertTrusted(pin:GitPin):asserts pin is Extract<GitPin,{top:string}>{
 if(!isPinned(pin))throw new GitUntrusted('no Git repository existed when the task started; Git is not run in this directory (a repository found there now was created while agents could write it)','no_repository_at_baseline');
 if(controlFingerprint([...new Set([pin.gitDir,pin.commonDir])].sort())!==pin.control)throw new GitUntrusted('the repository control files (.git/config, hooks, attributes) changed during the task; Git programs named there are never run by the orchestrator','control_files_changed');
}
/** Runs one trusted Git command bound to the pinned repository (hardened flags, sanitized environment, no external diff/textconv are the caller's `args`/options responsibility via git-safe.ts). */
export function trustedGit(pin:GitPin,cwd:string,args:string[],opts:ExecFileSyncOptions={}):string{
 assertTrusted(pin);
 return String(execFileSync('git',[...GIT_HARDENING,...pinnedArgs(pin),...args],{cwd,env:gitEnv(),encoding:'utf8',...opts}));
}

/**
 * A folder that HAS a `.git` entry (the folder itself or one above it) which Git cannot use is a broken repository: different from a folder that simply is not under Git (no `.git` anywhere), which stays a supported, commit-less project.
 * Returns where the unusable `.git` is, or null (usable repository, or no repository at all). Read-only; runs only `rev-parse`.
 */
export function brokenGitRepository(cwd:string):{gitPath:string}|null{
 if(!isPinned(capturePin(cwd))){
  const stop=new Set(['/',homedir()]);
  for(let dir=resolve(cwd);;dir=dirname(dir)){
   if(stop.has(dir))return null;
   const gitPath=resolve(dir,'.git');if(existsSync(gitPath))return {gitPath};
   if(dirname(dir)===dir)return null;
  }
 }
 return null;
}
export const brokenGitMessage=(gitPath:string)=>`Bu projedeki Git deposu bozuk görünüyor (${gitPath}). Görev başlatılmadı; dosyalara dokunulmadı. Proje klasöründe “git status” çalıştırıp hatayı görün: depoyu onarın (ör. bozuk .git klasörünü yedekleyip “git init” ile yeniden başlatın ya da depoyu yeniden klonlayın) veya projeyi Git kullanmayacaksanız .git klasörünü kaldırın; sonra görevi yeniden başlatın.`;
