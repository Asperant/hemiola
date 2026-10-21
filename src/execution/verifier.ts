import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {command,cacheSuppressionEnv,redact} from '../security.js';
import {runIsolated,commandProblem,deriveVerifyProfile,VerifyRefused,type RefusalCode,type VerifySettings} from './verify-sandbox.js';
export function projectChecks(cwd:string){const path=join(cwd,'package.json');if(existsSync(path)){const pkg=JSON.parse(readFileSync(path,'utf8'));return ['test','lint','typecheck'].filter(s=>pkg.scripts?.[s]).map(s=>({cmd:'npm',args:['run',s]}));}if(existsSync(join(cwd,'pyproject.toml'))||existsSync(join(cwd,'pytest.ini')))return [{cmd:'python3',args:['-m','pytest']}];return [];}

export type Check={cmd:string;args:string[]};
export const checkKey=(c:Check)=>JSON.stringify([c.cmd,c.args]);
export type CheckResult=Check&{ok:boolean;output:string;exitCode?:number|null;timedOut?:boolean;durationMs?:number;isolation?:'bwrap';/** not run because an earlier check already failed (fail-fast retest) */skipped?:boolean};
export type VerifyOutcome={ok:boolean;validated:boolean;results:CheckResult[];/** nothing was run: the sandbox is unavailable or a command was refused (fail closed) */refused?:{code:RefusalCode;reason:string;checks:Check[]}};
export type VerifyOptions={
 /** `enforce`: every command runs inside the verification sandbox or does not run at all. Omitted/`off`: the legacy host execution. */isolation?:VerifySettings;
 /** checks that failed last time: they run first, and the run stops at the first failure (a bounded retest; a pass still runs everything) */failingFirst?:string[];
 timeoutMs?:number;
};

/**
 * Runs the checks. With isolation enforced the whole batch is pre-validated first: one refused command, or an unavailable sandbox, means NOTHING runs and
 * the outcome carries a structured `refused` (never a pass, never a failure that would trigger rollback of the work).
 */
export async function verify(cwd:string,checks:Check[],opts:VerifyOptions={}):Promise<VerifyOutcome>{
 const first=new Set(opts.failingFirst??[]);
 const ordered=first.size?[...checks.filter(c=>first.has(checkKey(c))),...checks.filter(c=>!first.has(checkKey(c)))]:checks;
 const iso=opts.isolation&&opts.isolation.mode==='enforce'?opts.isolation:null;
 if(iso&&ordered.length){
  // pre-flight: nothing is executed unless every command is acceptable and the sandbox can be built
  const bad:Check[]=[];let reason='';
  try{
   const profile=deriveVerifyProfile(cwd,iso);
   for(const c of ordered){const p=commandProblem(c.cmd,c.args,{project:profile.project,cwd:profile.cwd,homes:[profile.home],dataDir:profile.dataDir});if(p){bad.push(c);reason=reason||`Verification command refused: ${p}. No check was run.`;}}
  }catch(e:any){return {ok:false,validated:false,results:[],refused:{code:'verification_unavailable',reason:`Verification sandbox unavailable: ${String(e?.message??e).slice(0,300)}. No check was run (no host fallback).`,checks:[]}};}
  if(bad.length)return {ok:false,validated:false,results:[],refused:{code:'verification_unsafe',reason,checks:bad}};
 }
 const results:CheckResult[]=[];let stop=false;
 for(const c of ordered){
  if(stop){results.push({...c,ok:false,skipped:true,output:''});continue;}
  if(iso){
   try{
    const limit=opts.timeoutMs??iso.timeoutMs;
    const r=await runIsolated(c.cmd,c.args,cwd,{...iso,timeoutMs:limit});
    const out=redact((r.stdout+r.stderr).slice(-12000));
    results.push({...c,ok:r.ok,output:r.timedOut?`${out}\n[verification timeout: the check exceeded ${Math.round(limit/1000)} s and its whole process tree was terminated]`.slice(-12000):out,exitCode:r.exitCode,timedOut:r.timedOut,durationMs:r.durationMs,isolation:'bwrap'});
   }catch(e:any){
    if(e instanceof VerifyRefused)return {ok:false,validated:false,results:[],refused:{code:e.code,reason:e.message,checks:[c]}};// nothing about this batch is trustworthy any more
    throw e;
   }
  }else{
   const r=await command(c.cmd,c.args,cwd,opts.timeoutMs??120000,cacheSuppressionEnv());
   results.push({...c,ok:r.ok,output:(r.stdout+r.stderr).slice(-12000)});// legacy shape, byte for byte
  }
  if(!results[results.length-1]!.ok&&first.size)stop=true;
 }
 return {ok:results.every(r=>r.ok),validated:results.some(r=>!r.skipped),results};
}
