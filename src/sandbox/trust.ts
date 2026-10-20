// The one place that decides which bwrap binary may be executed. The executor and the capability probe both go through it, so `doctor` and the launcher
// can never disagree. bwrap is NEVER looked up through PATH: the PATH of the service starts with user-writable directories (~/.local/bin), and a fake
// "bwrap" there would silently turn the sandbox into a no-op while reporting success.
import {closeSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {dirname,posix} from 'node:path';
import {SandboxError} from './bwrap.js';

export const DEFAULT_BWRAP='/usr/bin/bwrap';
export type TrustedExecutable={
 /** the pinned path that was requested */requested:string;
 /** canonical path that was verified AND is the one to spawn (never the pinned symlink, so it cannot be re-pointed between check and use) */realPath:string;
 /** uid owning the file and every ancestor directory */owner:number;mode:number;
};
export type TrustStat={uid:number;mode:number;size:number;isFile:boolean;isDirectory:boolean;isSymbolicLink:boolean};
export type TrustFs={lstat(p:string):TrustStat;realpath(p:string):string;head(p:string,n:number):Buffer;getuid():number};
export const nodeTrustFs:TrustFs={
 lstat:p=>{const s=lstatSync(p);return {uid:s.uid,mode:s.mode,size:s.size,isFile:s.isFile(),isDirectory:s.isDirectory(),isSymbolicLink:s.isSymbolicLink()};},
 realpath:p=>realpathSync(p),
 head:(p,n)=>{const fd=openSync(p,'r');try{const b=Buffer.alloc(n);const r=readSync(fd,b,0,n,0);return b.subarray(0,r);}finally{closeSync(fd);}},
 getuid:()=>process.getuid?.()??-1,
};

// Messages avoid numbers and router keywords on purpose: a numeric uid such as 502 would read as an HTTP 5xx to classifyError and be retried as transient.
const untrusted=(p:string,why:string):never=>{throw new SandboxError(`Sandbox unavailable: bwrap at ${p} is not trusted (${why}); the worker was not started and no unsandboxed fallback was attempted`,'untrusted-bwrap');};
const octal=(m:number)=>'0o'+(m&0o7777).toString(8);

/** `testing.owners` replaces the derived trusted-owner set. It exists for tests only and is never read from configuration. */
export function resolveTrustedBwrap(requested:string|undefined,opts:{fs?:TrustFs;owners?:number[]}={}):TrustedExecutable{
 const fs=opts.fs??nodeTrustFs;const req=requested??DEFAULT_BWRAP;
 if(typeof req!=='string'||!req.startsWith('/')||/[\u0000-\u001f\u007f]/.test(req)||posix.normalize(req)!==req||req.endsWith('/'))return untrusted(JSON.stringify(req),'the pinned path must be absolute and normalized');
 let real:string;
 try{real=fs.realpath(req);}
 catch(e:any){if(e?.code==='ENOENT'||e?.code==='ENOTDIR')throw new SandboxError(`Sandbox unavailable: bubblewrap is not installed at ${req}; the worker was not started and no unsandboxed fallback was attempted`,'missing-bwrap');return untrusted(req,'the path cannot be resolved');}
 // Trust anchor: whoever owns /usr (root on a normal host). Files owned by the current user are never trusted, so a binary this user (or an agent running as this user) can replace cannot qualify.
 let owners=opts.owners;
 if(!owners){
  let anchor:number;try{anchor=fs.lstat('/usr').uid;}catch{return untrusted(real,'the system owner cannot be determined');}
  if(anchor===fs.getuid()&&anchor!==0)return untrusted(real,'the system directories are owned by the current user, so ownership proves nothing here');
  owners=[anchor];
 }
 let st:TrustStat;try{st=fs.lstat(real);}catch{return untrusted(real,'the file cannot be inspected');}
 if(st.isSymbolicLink||!st.isFile)return untrusted(real,'not a regular file');
 if(!owners.includes(st.uid))return untrusted(real,'not owned by the system owner');
 if((st.mode&0o022)!==0)return untrusted(real,`writable by group or others, mode ${octal(st.mode)}`);
 if((st.mode&0o100)===0||st.size<=0)return untrusted(real,'not an executable file');
 let magic:Buffer;try{magic=fs.head(real,4);}catch{return untrusted(real,'the file cannot be read');}
 if(!(magic.length===4&&magic[0]===0x7f&&magic[1]===0x45&&magic[2]===0x4c&&magic[3]===0x46))return untrusted(real,'not a compiled executable (a script cannot stand in for bwrap)');
 // every directory above it must be unmodifiable by the current user too, otherwise the file could be swapped after this check
 for(let d=dirname(real);;d=dirname(d)){
  let ds:TrustStat;try{ds=fs.lstat(d);}catch{return untrusted(real,'a parent directory cannot be inspected');}
  if(!ds.isDirectory||!owners.includes(ds.uid))return untrusted(real,`parent directory ${d} is not a system-owned directory`);
  if((ds.mode&0o022)!==0)return untrusted(real,`parent directory ${d} is writable by group or others, mode ${octal(ds.mode)}`);
  if(d==='/'||dirname(d)===d)break;
 }
 return {requested:req,realPath:real,owner:st.uid,mode:st.mode&0o7777};
}
