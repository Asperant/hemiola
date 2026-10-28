// Trusted-operation hardening for Git commands the orchestrator runs inside a project. The project (and, with sandboxMode off, its `.git`) is writable by agents, and a
// repository's own configuration can name programs that Git itself executes (core.fsmonitor, core.hooksPath hooks, external diff drivers, textconv, filters). The
// orchestrator is not an agent and must never run an agent-authored program: these flags override the repository configuration for the trusted commands, whatever the
// repository says (-c has the highest precedence). They do not change what the commands compute.
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';

/** Prefix for every trusted `git` invocation: no filesystem monitor program, no hooks, no pager. `--no-optional-locks`: observation commands (`status`, `diff`, ...) never rewrite the index just to refresh stat data. */
export const GIT_HARDENING:readonly string[]=['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-c','core.pager=cat','-c','core.sshCommand=false'];
/** Extra flags for `git diff`/`git show`: never launch an external diff program or a textconv filter. */
export const GIT_NO_EXEC_DIFF:readonly string[]=['--no-ext-diff','--no-textconv'];
/** Environment for trusted Git commands: no external diff, no askpass/editor programs from the ambient environment. */
export const gitEnv=(env:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv=>{const e={...env};for(const k of ['GIT_EXTERNAL_DIFF','GIT_SSH_COMMAND','GIT_SSH','GIT_ASKPASS','GIT_EDITOR','GIT_PAGER'])delete e[k];e.GIT_TERMINAL_PROMPT='0';return e;};

/** The repository files through which Git runs programs. They are fingerprinted at the task baseline and again before any trusted commit/rollback. */
const CONTROL_FILES=['config','config.worktree','info/attributes'];
/**
 * Digest of the Git control files an agent could use to make a LATER trusted Git command execute its code (config, hook scripts, attributes). Content, mode and kind of every
 * entry under hooks/ are included. Missing files are part of the digest (creating a hook or a config is a change). Pure read; never follows symlinks out of `gitDirs`.
 */
export function controlFingerprint(gitDirs:string[]):string{
 const h=createHash('sha256');
 for(const dir of gitDirs){
  h.update('dir\0'+dir+'\0');
  for(const f of CONTROL_FILES)feed(h,join(dir,f),f);
  let names:string[]=[];try{names=readdirSync(join(dir,'hooks')).sort();}catch{/* no hooks directory */}
  for(const n of names)feed(h,join(dir,'hooks',n),'hooks/'+n);
 }
 return h.digest('hex');
}
function feed(h:ReturnType<typeof createHash>,path:string,label:string){
 let st;try{st=lstatSync(path);}catch{h.update(label+'\0absent\0');return;}
 if(st.isFile()){let buf:Buffer;try{buf=readFileSync(path);}catch{h.update(label+'\0unreadable\0');return;}h.update(label+'\0file\0'+(st.mode&0o7777)+'\0').update(createHash('sha256').update(buf).digest('hex'));}
 else h.update(label+'\0'+(st.isSymbolicLink()?'symlink':st.isDirectory()?'dir':'special')+'\0');
}
