// Pure Bubblewrap argument builder (sandbox phase 1: read-only workers). No I/O here: callers canonicalize paths (see launch.ts), this module only
// validates their shape and policy and emits a deterministic argv. Same profile => same argv, regardless of the order of the input lists.
import {posix} from 'node:path';

/** A sandbox request that cannot be honoured. Its text deliberately avoids router.classifyError keywords so the task ends BLOCKED, not retried as a transient provider fault. */
export class SandboxError extends Error{constructor(message:string,public readonly code:string){super(message);this.name='SandboxError';}}

export type SandboxProfile={
 /** discriminates the phase-1 read-only profile from the agent profile (agent.ts) */
 kind?:'readonly';
 /** Replaced by an empty tmpfs: nothing under it is visible unless re-added through `readOnly`/`writable`/`project`. */
 home:string;
 /** Canonical project root; always read-only in phase 1. */
 project:string;
 /** Working directory inside the sandbox; must be `project` or below it. */
 cwd:string;
 /** Absolute path of the node binary and of the worker entry that runs inside. */
 node:string;entry:string;
 /** System directories bound read-only (e.g. /usr, /etc). */
 system:string[];
 /** System symlinks to recreate (e.g. /bin -> usr/bin); `target` is relative or absolute exactly as on the host. */
 symlinks:{link:string;target:string}[];
 /** Reviewed read-only allow-list (node prefix, application code, provider binaries, operator extras). */
 readOnly:string[];
 /** Reviewed read-write allow-list. Never inside, around or equal to the project in phase 1. Not populated by the production configuration. */
 writable:string[];
 /** No bind may equal or contain one of these (descendants are allowed: they are explicit, reviewed re-exposures). */
 deny:string[];
 /** Explicit task workspace whose mounted subtree may be below a denied orchestrator data directory. */
 workspaceRoot?:string;
};

/** Private scratch tmpfs mounts, created before anything is bound beneath them. */
export const PRIVATE_TMPFS=['/tmp','/run','/var/tmp'] as const;
/** Mount points the sandbox owns; no bind may sit on, under (proc/dev) or above (any) them. */
export const RESERVED=['/','/proc','/dev',...PRIVATE_TMPFS] as const;

/** Variables the worker may see. Everything else (SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS, DISPLAY, *_TOKEN, ...) is dropped on the host side. */
const ENV_ALLOW=/^(?:PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TERM|USER|LOGNAME|PYTHONDONTWRITEBYTECODE|PYTEST_ADDOPTS|RUFF_NO_CACHE|MYPY_CACHE_DIR)$/;
export function sandboxEnv(base:NodeJS.ProcessEnv,home:string):NodeJS.ProcessEnv{
 const env:NodeJS.ProcessEnv={};
 for(const k of Object.keys(base).sort())if(ENV_ALLOW.test(k)&&typeof base[k]==='string')env[k]=base[k];
 // NODE_CHANNEL_FD (the IPC channel) is added by child_process.spawn itself and must keep reaching the worker: that is why this is a host-side allow-list and not bwrap --clearenv.
 env.HOME=home;env.TMPDIR='/tmp';return env;
}

export const fail=(code:string,message:string):never=>{throw new SandboxError(`Sandbox profile refused (${code}): ${message}`,code);};
export function shape(p:unknown,label:string):string{
 if(typeof p!=='string'||!p)return fail('path',`${label} is not a path`);
 if(!p.startsWith('/'))return fail('path',`${label} must be absolute: ${JSON.stringify(p)}`);
 if(/[\u0000-\u001f\u007f]/.test(p))return fail('path',`${label} contains control characters`);
 if(p.length>4096)return fail('path',`${label} is too long`);
 if(posix.normalize(p)!==p||(p.length>1&&p.endsWith('/')))return fail('path',`${label} is not normalized: ${JSON.stringify(p)}`);
 return p;
}
/** a equals b or lies inside b */
export const within=(a:string,b:string)=>a===b||(b==='/'?a.startsWith('/'):a.startsWith(b+'/'));
export const depth=(p:string)=>p==='/'?0:p.split('/').length-1;
export const uniq=(xs:string[])=>[...new Set(xs)].sort((a,b)=>depth(a)-depth(b)||(a<b?-1:a>b?1:0));

export type Mount={path:string;mode:'ro'|'rw'};
/** Validates the profile and returns the bind mounts in the exact order they are applied (parents before children). */
export function planMounts(profile:SandboxProfile):Mount[]{
 const home=shape(profile.home,'home'),project=shape(profile.project,'project'),cwd=shape(profile.cwd,'cwd');shape(profile.node,'node');shape(profile.entry,'worker entry');
 const system=profile.system.map((p,i)=>shape(p,`system[${i}]`)),ro=profile.readOnly.map((p,i)=>shape(p,`readOnly[${i}]`)),rw=profile.writable.map((p,i)=>shape(p,`writable[${i}]`)),deny=profile.deny.map((p,i)=>shape(p,`deny[${i}]`));
 for(const l of profile.symlinks){shape(l.link,'symlink');if(typeof l.target!=='string'||!l.target||/[\u0000-\u001f\u007f]/.test(l.target))fail('path',`symlink target for ${l.link} is invalid`);}
 if(!within(cwd,project))fail('cwd',`the working directory ${cwd} is outside the project ${project}`);
 if(project==='/'||home==='/')fail('root','the project and home must not be the filesystem root');
 // Invariant behind "kernel-enforced read-only project": the project and everything above it is never writable, and nothing writable hides inside it.
 for(const w of rw){if(within(w,project)||within(project,w))fail('writable-project',`writable mount ${w} overlaps the project ${project} (writer sandboxing is not part of this phase)`);}
 const hidden=[home,...deny];
 const workspace=profile.workspaceRoot&&within(profile.project,profile.workspaceRoot)?profile.workspaceRoot:null;
 if(profile.workspaceRoot&&(!workspace||!deny.some(d=>within(profile.workspaceRoot!,d))))fail('workspace-root',`workspace root ${profile.workspaceRoot} is not a private child of the denied data directory`);
 const exposes=(path:string)=>{for(const h of hidden)if(within(h,path)&&!(workspace&&within(path,profile.project)))fail('exposes-hidden',`${path} would expose ${h}, which the sandbox hides`);};
 // Binds are applied after the private tmpfs mounts, so they may live under /tmp or /run; they must never replace or shadow a sandbox-owned mount.
 const collides=(path:string,shadowed:readonly string[])=>{for(const r of RESERVED){if(path===r||within(r,path)||((r==='/proc'||r==='/dev')&&within(path,r)))fail('reserved',`${path} collides with the sandbox-owned mount ${r}`);}for(const r of shadowed)if(within(path,r))fail('shadowed',`${path} would be hidden by the private ${r} mount`);};
 const binds:Mount[]=[{path:project,mode:'ro'},...ro.map(p=>({path:p,mode:'ro' as const})),...rw.map(p=>({path:p,mode:'rw' as const}))];
 for(const b of binds){collides(b.path,[]);exposes(b.path);}
 // System mounts come before the tmpfs mounts: anything inside /tmp, /run or /var/tmp would be shadowed, so those go through `readOnly` instead.
 for(const s of system){collides(s,PRIVATE_TMPFS);exposes(s);}
 const modes=new Map<string,'ro'|'rw'>();for(const b of binds){const m=modes.get(b.path);if(m&&m!==b.mode)fail('conflict',`${b.path} is requested both read-only and writable`);modes.set(b.path,b.mode);}
 // a writable mount may contain read-only overlays, but must not hide inside a read-only parent (that would silently reopen a read-only tree)
 for(const [p,m] of modes)if(m==='rw')for(const [q,n] of modes)if(n==='ro'&&p!==q&&within(p,q))fail('rw-in-ro',`writable ${p} lies inside read-only ${q}`);
 return [...modes.entries()].map(([path,mode])=>({path,mode})).sort((a,b)=>depth(a.path)-depth(b.path)||(a.path<b.path?-1:a.path>b.path?1:a.mode.localeCompare(b.mode)));
}

/** The bwrap argv (without the `bwrap` executable). Mount order, which matters because later mounts overlay earlier ones:
 *  1 namespaces/caps  2 system (read-only)  3 /proc, /dev  4 private tmpfs (/tmp /run /var/tmp)  5 tmpfs over HOME  6 project + allow-lists, shallow before deep  7 chdir + worker. */
export function buildBwrapArgs(profile:SandboxProfile):string[]{
 const mounts=planMounts(profile);const a:string[]=['--die-with-parent','--unshare-pid','--unshare-ipc','--unshare-uts','--unshare-cgroup-try','--cap-drop','ALL'];
 for(const s of uniq(profile.system))a.push('--ro-bind',s,s);
 for(const l of [...profile.symlinks].sort((x,y)=>x.link<y.link?-1:x.link>y.link?1:0))a.push('--symlink',l.target,l.link);
 a.push('--proc','/proc','--dev','/dev');
 for(const t of PRIVATE_TMPFS)a.push('--tmpfs',t);
 a.push('--tmpfs',profile.home);
 for(const m of mounts)a.push(m.mode==='ro'?'--ro-bind':'--bind',m.path,m.path);
 a.push('--chdir',profile.cwd,'--',profile.node,profile.entry);
 return a;
}
