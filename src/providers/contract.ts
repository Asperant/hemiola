// Local, model-free validation that an installed provider CLI still offers what this orchestrator launches it with. Input is the text of `--help` (and `exec --help` for Codex);
// nothing here runs a model or reads credentials. "Definitely missing" fails; "could not be read" never does (an unreadable help text is not evidence of a broken CLI).
import type {Provider} from '../quota/cclimits-adapter.js';
export type ContractResult={ok:boolean|null;problems:string[]};
/** Claude Code before 2.1.259 had no `--permission-prompts none`: an undecided tool call waited for an answer nobody could give (SDK-documented hang). */
export const CLAUDE_MIN_VERSION:[number,number,number]=[2,1,259];
export const parseVersion=(s:string):[number,number,number]|null=>{const m=/(\d+)\.(\d+)\.(\d+)/.exec(s);return m?[+m[1]!,+m[2]!,+m[3]!]:null;};
const lt=(a:number[],b:number[])=>{for(let i=0;i<3;i++){if(a[i]!==b[i])return a[i]!<b[i]!;}return false;};
/** Flags the SDK/worker actually passes (see persistent-session.js, persistent-codex-session.js, persistent-agy-session.js and provider-worker.ts). */
export const REQUIRED_FLAGS:Record<Provider,{help:string[];exec?:string[]}>={
 claude:{help:['--print','--input-format','--output-format','--permission-mode','--permission-prompts','--dangerously-skip-permissions']},
 codex:{help:['--ask-for-approval'],exec:['--json','--sandbox','--skip-git-repo-check','--ignore-user-config','--model']},
 antigravity:{help:['--print','--output-format','--print-timeout','--dangerously-skip-permissions','--log-file']},
};
export function checkContract(provider:Provider,input:{version:string;help:string;execHelp?:string}):ContractResult{
 const req=REQUIRED_FLAGS[provider];const problems:string[]=[];
 const help=input.help||'',exec=input.execHelp||'';
 if(!help.trim())return {ok:null,problems:['the CLI help text could not be read (the command failed, timed out or printed nothing), so the non-interactive contract was not checked']};
 for(const f of req.help)if(!help.includes(f))problems.push(`--help does not list ${f}`);
 if(provider==='claude'&&help.includes('--permission-prompts')&&!/--permission-prompts[\s\S]{0,500}?"none"/.test(help))problems.push('--permission-prompts has no "none" mode (permission requests would wait for an answer nobody can give)');
 if(provider==='codex'){
  if(help.includes('--ask-for-approval')&&!/never/.test(help))problems.push('--ask-for-approval has no "never" policy');
  if(req.exec){if(!exec.trim())return {ok:problems.length?false:null,problems:problems.length?problems:['`codex exec --help` could not be read (the command failed, timed out or printed nothing), so the non-interactive contract was not fully checked']};for(const f of req.exec)if(!exec.includes(f))problems.push(`exec --help does not list ${f}`);}
 }
 if(provider==='claude'){const v=parseVersion(input.version);if(v&&lt(v,CLAUDE_MIN_VERSION))problems.push(`version ${v.join('.')} is older than ${CLAUDE_MIN_VERSION.join('.')}, the first release with --permission-prompts none`);}
 return {ok:problems.length===0,problems};
}
