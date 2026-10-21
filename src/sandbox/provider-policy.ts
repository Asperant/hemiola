// Reviewed, provider-specific filesystem needs of the agent sandbox (sandboxMode "enforce-agents"). This table is the ONLY way provider authentication/session state is
// ever exposed inside a sandbox: sensitive.ts has no override, and operator-supplied paths can never name these locations. Every entry is relative to the home
// directory, names ONE file or directory (never the home, never a parent such as ~/.config or ~/.local), and says why it is needed.
//
// STATUS: every entry is UNVERIFIED against the real CLIs. It is derived from the layout the installed CLIs are known to use (see docs/provider-sandbox.md) and from
// docs/sandbox-phase1.md section 8; confirming it needs a small number of approved real provider calls (docs/provider-sandbox.md, "Controlled compatibility test").
// Credentials are mounted read-write because the CLIs refresh tokens and write session state; that makes them READABLE by the agent (and the network is shared):
// a filesystem sandbox cannot change that. See KNOWN LIMITATIONS in the documentation.
export type StateSpec={
 /** path relative to the home directory */rel:string;kind:'dir'|'file';mode:'rw'|'ro';
 /** a missing required entry refuses the launch (credential compatibility failure) instead of starting a provider that cannot authenticate */required:boolean;
 /** sub-paths (relative to `rel`) that are re-bound read-only on top, e.g. the provider's own program files, so that an agent cannot plant code that a later run executes */roOverlays?:string[];
 why:string;
};
export type ProviderPolicy={status:'unverified';state:StateSpec[];notes:string[]};
export const PROVIDER_POLICY:Readonly<Record<string,ProviderPolicy>>={
 claude:{status:'unverified',state:[
  {rel:'.claude',kind:'dir',mode:'rw',required:true,why:'login credentials, settings and session transcripts of the Claude CLI'},
  {rel:'.claude.json',kind:'file',mode:'rw',required:false,why:'account and onboarding state; a single-file bind cannot be replaced by an atomic rename (EBUSY), which the CLI may do: UNVERIFIED'},
 ],notes:['the session directory also holds transcripts of EVERY project the user ran Claude in: readable by the agent']},
 codex:{status:'unverified',state:[
  {rel:'.codex',kind:'dir',mode:'rw',required:true,roOverlays:['packages'],why:'login (auth.json), configuration and session state of the Codex CLI; the standalone program under packages/ is re-bound read-only'},
 ],notes:['auth.json is readable by the agent']},
 antigravity:{status:'unverified',state:[
  {rel:'.config/Antigravity',kind:'dir',mode:'rw',required:false,why:'Antigravity application state (location assumed, UNVERIFIED)'},
  {rel:'.gemini',kind:'dir',mode:'rw',required:false,why:'Gemini/Antigravity login and conversations (location assumed, UNVERIFIED)'},
 ],notes:['the authentication layout of agy is the least certain of the three; a missing directory is not a refusal because it cannot be known which one holds the login']},
};
export const policyFor=(provider:string):ProviderPolicy|undefined=>Object.hasOwn(PROVIDER_POLICY,provider)?PROVIDER_POLICY[provider]:undefined;
