// Can this host run the sandbox, and does it really enforce read-only? A positive answer needs an actual write attempt that the kernel refuses.
import {execFile} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export type SandboxProbe={
 available:boolean;
 bwrap:string;version:string|null;
 /** a write into a read-only bind was refused by the kernel inside the sandbox (EROFS) and left no file on the host */
 readOnlyEnforced:boolean;
 reason:string|null;
};
const TOKEN='read-only-enforced';
const run=(cmd:string,args:string[],timeout:number)=>new Promise<{code:number|string|null;stdout:string;stderr:string}>(res=>execFile(cmd,args,{timeout,encoding:'utf8',maxBuffer:64*1024},(e:any,stdout,stderr)=>res({code:e?(e.code??e.signal??'error'):0,stdout:String(stdout),stderr:String(stderr)})));

export async function probeSandbox(opts:{bwrap?:string;timeoutMs?:number}={}):Promise<SandboxProbe>{
 const bwrap=opts.bwrap??'bwrap',timeout=opts.timeoutMs??10000;const base={available:false,bwrap,version:null as string|null,readOnlyEnforced:false};
 const v=await run(bwrap,['--version'],timeout);
 if(v.code==='ENOENT')return {...base,reason:'bubblewrap is not installed'};
 if(v.code!==0)return {...base,reason:`bwrap --version failed (${v.code}): ${v.stderr.trim().slice(0,200)}`};
 const version=v.stdout.trim()||null;
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-sandbox-probe-'));
 try{
  const probeFile=join(dir,'must-not-exist');
  // The probe program runs inside bwrap with the temp dir bound read-only. It must positively report EROFS: a wrapper that exits 0 without running it proves nothing.
  const code=`try{require('fs').writeFileSync(${JSON.stringify(probeFile)},'x');process.exit(3)}catch(e){if(e.code==='EROFS'){console.log(${JSON.stringify(TOKEN)});process.exit(0)}process.exit(4)}`;
  const r=await run(bwrap,['--die-with-parent','--unshare-pid','--ro-bind','/','/','--dev','/dev','--proc','/proc','--ro-bind',dir,dir,'--',process.execPath,'-e',code],timeout);
  const leaked=existsSync(probeFile);
  if(r.code===0&&r.stdout.trim()===TOKEN&&!leaked)return {...base,available:true,version,readOnlyEnforced:true,reason:null};
  const why=r.code===0?'the probe did not report a refused write (bwrap did not run it)':r.code===3||leaked?'a write into a read-only bind succeeded; the sandbox does not enforce read-only here':r.code===4?'the probe could not write for a reason other than EROFS':`bwrap could not start the probe (${r.code}): ${r.stderr.trim().slice(0,300)}`;
  return {...base,version,reason:why};
 }finally{rmSync(dir,{recursive:true,force:true});}
}
