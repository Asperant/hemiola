// Can this host run the sandbox, and does it really enforce read-only? A positive answer needs an actual write attempt that the kernel refuses.
// The probe runs the SAME trusted bwrap binary the launcher uses (trust.ts), never one found through PATH.
import {execFile} from 'node:child_process';
import {existsSync,mkdtempSync,readlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SandboxError} from './bwrap.js';
import {resolveTrustedBwrap,DEFAULT_BWRAP,type TrustFs} from './trust.js';

export type SandboxProbe={
 available:boolean;
 /** the pinned path that was checked */bwrap:string;
 /** verified canonical path of the binary the launcher will execute; null when none qualified */executable:string|null;
 version:string|null;
 /** a write into a read-only bind was refused by the kernel inside the sandbox (EROFS) and left no file on the host */
 readOnlyEnforced:boolean;
 reason:string|null;
};
const TOKEN='read-only-enforced';
const run=(cmd:string,args:string[],timeout:number)=>new Promise<{code:number|string|null;stdout:string;stderr:string}>(res=>execFile(cmd,args,{timeout,encoding:'utf8',maxBuffer:64*1024},(e:any,stdout,stderr)=>res({code:e?(e.code??e.signal??'error'):0,stdout:String(stdout),stderr:String(stderr)})));

export async function probeSandbox(opts:{bwrapPath?:string;timeoutMs?:number;testing?:{trustedOwners?:number[];trustFs?:TrustFs}}={}):Promise<SandboxProbe>{
 const timeout=opts.timeoutMs??10000;const requested=opts.bwrapPath??DEFAULT_BWRAP;
 const base={available:false,bwrap:requested,executable:null as string|null,version:null as string|null,readOnlyEnforced:false};
 let exe;try{exe=resolveTrustedBwrap(opts.bwrapPath,{owners:opts.testing?.trustedOwners,fs:opts.testing?.trustFs});}catch(e:any){if(e instanceof SandboxError)return {...base,reason:e.message};throw e;}
 const bwrap=exe.realPath;const b={...base,executable:bwrap};
 const v=await run(bwrap,['--version'],timeout);
 if(v.code!==0)return {...b,reason:`bwrap --version failed (${v.code}): ${v.stderr.trim().slice(0,200)}`};
 if(!/^bubblewrap \d/.test(v.stdout.trim()))return {...b,reason:'the trusted executable does not identify itself as bubblewrap'};
 const version=v.stdout.trim();
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-sandbox-probe-'));
 try{
  const probeFile=join(dir,'must-not-exist');
  // The probe program runs inside bwrap with the temp dir bound read-only. It must positively report EROFS: a wrapper that exits 0 without running it proves nothing.
  const code=`try{require('fs').writeFileSync(${JSON.stringify(probeFile)},'x');process.exit(3)}catch(e){if(e.code==='EROFS'){console.log(${JSON.stringify(TOKEN)});process.exit(0)}process.exit(4)}`;
  const r=await run(bwrap,['--die-with-parent','--unshare-pid','--ro-bind','/','/','--dev','/dev','--proc','/proc','--ro-bind',dir,dir,'--',process.execPath,'-e',code],timeout);
  const leaked=existsSync(probeFile);
  if(r.code===0&&r.stdout.trim()===TOKEN&&!leaked)return {...b,available:true,version,readOnlyEnforced:true,reason:null};
  const why=r.code===0?'the probe did not report a refused write (bwrap did not run it)':r.code===3||leaked?'a write into a read-only bind succeeded; the sandbox does not enforce read-only here':r.code===4?'the probe could not write for a reason other than EROFS':`bwrap could not start the probe (${r.code}): ${r.stderr.trim().slice(0,300)}`;
  return {...b,version,reason:why};
 }finally{rmSync(dir,{recursive:true,force:true});}
}

export type ContainmentProbe={available:boolean;bwrap:string;executable:string|null;reason:string|null};
/** Can the PID-only containment profile run on this host? Runs the real profile once with a harmless program that must find itself in a child pid namespace. */
export async function probeContainment(opts:{bwrapPath?:string;timeoutMs?:number;testing?:{trustedOwners?:number[];trustFs?:TrustFs}}={}):Promise<ContainmentProbe>{
 const timeout=opts.timeoutMs??10000;const requested=opts.bwrapPath??DEFAULT_BWRAP;const base={available:false,bwrap:requested,executable:null as string|null};
 let exe;try{exe=resolveTrustedBwrap(opts.bwrapPath,{owners:opts.testing?.trustedOwners,fs:opts.testing?.trustFs});}catch(e:any){if(e instanceof SandboxError)return {...base,reason:e.message};throw e;}
 // seen from inside a child pid namespace NSpid has a single level; the proof is that the namespace identity differs from the host's (passed in as an argument)
 const code=`const f=require('fs');process.exit(f.readlinkSync('/proc/self/ns/pid')!==process.argv[1]?0:3)`;
 const r=await run(exe.realPath,['--die-with-parent','--unshare-pid','--bind','/','/','--dev-bind','/dev','/dev','--proc','/proc','--',process.execPath,'-e',code,readlinkSync('/proc/self/ns/pid')],timeout);
 if(r.code===0)return {...base,executable:exe.realPath,available:true,reason:null};
 return {...base,executable:exe.realPath,reason:r.code===3?'the probe program did not end up in a child pid namespace':`bwrap could not start the containment probe (${r.code}): ${r.stderr.trim().slice(0,300)}`};
}
