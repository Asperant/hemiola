// Operator-supplied read-only mounts must never expose personal or provider state. This is a deny-list: it rejects a path that IS sensitive, lies INSIDE
// something sensitive, or CONTAINS something sensitive (the over-broad "mount the parent" exception). There is deliberately no way to opt out here: a
// provider-specific exception has to be introduced as its own separately reviewed policy, not by loosening this list.
import {within} from './bwrap.js';

/** Paths relative to a home directory. */
export const SENSITIVE_HOME_RELATIVE=[
 // remote access, signing, cloud, containers, clusters
 '.ssh','.gnupg','.pki','.aws','.azure','.oci','.kube','.docker','.terraform.d','.config/gcloud','.config/gh','.config/hub','.config/doctl','.config/rclone',
 // tokens in plain files
 '.netrc','.git-credentials','.gitconfig','.config/git','.npmrc','.pypirc','.pgpass','.my.cnf',
 // password stores, keyrings, browsers, mail
 '.password-store','.local/share/keyrings','.mozilla','.thunderbird','.config/google-chrome','.config/chromium','.config/BraveSoftware',
 // provider authentication, configuration, sessions
 '.claude','.claude.json','.codex','.gemini','.antigravity','.orchestrator-auth','.config/claude','.config/codex','.config/Antigravity','.local/share/claude','.local/share/codex','.local/share/Antigravity',
 // the orchestrator itself
 '.config/ai-orchestrator','.local/share/ai-orchestrator',
 // shell history
 '.bash_history','.zsh_history','.python_history','.psql_history','.mysql_history',
] as const;
/** Directory/file names that are sensitive wherever they appear (a copy of a home directory under /srv or /mnt is just as sensitive). */
export const SENSITIVE_NAMES=new Set(['.ssh','.gnupg','.pki','.aws','.azure','.oci','.kube','.docker','.netrc','.git-credentials','.npmrc','.pypirc','.pgpass','.password-store','.claude','.claude.json','.codex','.gemini','.antigravity','.orchestrator-auth','keyrings']);
/** System locations holding host secrets or runtime control sockets. */
export const SENSITIVE_SYSTEM=['/root','/boot','/sys','/proc','/dev','/run','/var/run','/etc/ssh','/etc/shadow','/etc/shadow-','/etc/gshadow','/etc/gshadow-','/etc/sudoers','/etc/sudoers.d','/etc/ssl/private','/var/lib/docker','/var/lib/lxd','/var/snap'] as const;

export type SensitiveContext={
 /** every home directory to protect (the configured one and the real one of the current user) */homes:string[];
 /** orchestrator state directory */dataDir:string;
};

/** Returns why `real` (a canonical absolute path) must not be mounted, or null. */
export function sensitiveProblem(real:string,ctx:SensitiveContext):string|null{
 const parts=real.split('/').filter(Boolean);
 const named=parts.find(p=>SENSITIVE_NAMES.has(p));
 if(named)return `the path contains "${named}", which holds credentials or provider state`;
 for(const home of new Set(ctx.homes)){
  if(!home)continue;
  if(within(home,real))return `it is, or contains, the home directory ${home}`;
  for(const rel of SENSITIVE_HOME_RELATIVE){const s=home+'/'+rel;if(within(real,s))return `it lies inside sensitive state ${s}`;if(within(s,real))return `it would contain sensitive state ${s}`;}
 }
 if(ctx.dataDir){if(within(real,ctx.dataDir))return 'it lies inside the orchestrator data directory';if(within(ctx.dataDir,real))return 'it would contain the orchestrator data directory';}
 for(const s of SENSITIVE_SYSTEM){if(within(real,s))return `it lies inside the protected system location ${s}`;if(within(s,real))return `it would contain the protected system location ${s}`;}
 return null;
}
