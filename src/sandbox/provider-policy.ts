// Reviewed, provider-specific filesystem needs of the agent sandbox (sandboxMode "enforce-agents"). This table is the ONLY way provider authentication/session state is
// ever exposed inside a sandbox: sensitive.ts has no override, and operator-supplied paths can never name these locations. Every entry is relative to the home
// directory, names ONE file or directory (never the home, never a parent such as ~/.config or ~/.local), and says why it is needed.
//
// STATUS: every entry is UNVERIFIED against the real CLIs. It is derived from the layout the installed CLIs are known to use (see docs/provider-sandbox.md) and from
// the agent sandbox design in docs/provider-sandbox.md; confirming it needs a small number of approved real provider calls (docs/provider-sandbox.md, "Controlled compatibility test").
// Credentials are mounted read-write because the CLIs refresh tokens and write session state; that makes them READABLE by the agent (and the network is shared):
// a filesystem sandbox cannot change that. See KNOWN LIMITATIONS in the documentation.
export type StateSpec={
 /** path relative to the home directory */rel:string;kind:'dir'|'file';mode:'rw'|'ro';
 /** a missing required entry refuses the launch (credential compatibility failure) instead of starting a provider that cannot authenticate */required:boolean;
 /** sub-paths (relative to `rel`) that are re-bound read-only on top, e.g. the provider's own program files, so that an agent cannot plant code that a later run executes */roOverlays?:string[];
 /** DEDICATED STATE: a host directory (relative to the home directory) that is bind-mounted AT `rel` inside the sandbox. The directory at `rel` on the host (the user's own provider state, which for
  *  Antigravity holds nothing usable because its login lives in the desktop keyring) is never exposed. Every component must be a real directory owned by the current user; every component
  *  except the last must not be accessible to group/other (0700); the last must not be writable by group/other. Symlinks and `..` are refused. */
 source?:string;
 /** files (relative to the source directory) that must exist as regular files before a call starts, so that a missing login fails fast and closed instead of the CLI waiting on an interactive sign-in */requiredFiles?:string[];
 why:string;
};
/** Antigravity's dedicated login location (host side, relative to the home directory) and the CLI's file credential store inside it (observed as the path the CLI looks up when no keyring is reachable). */
/** Root (relative to the home directory) of all dedicated provider login directories. Hidden from every sandbox; only a reviewed `source` below it is ever bound, and only into its own provider's sandbox. */
export const AUTH_ROOT_REL='.orchestrator-auth';
export const ANTIGRAVITY_AUTH_SOURCE=`${AUTH_ROOT_REL}/antigravity/.gemini`;
export const ANTIGRAVITY_TOKEN_FILE='antigravity-cli/antigravity-oauth-token';
export type ProviderPolicy={status:'unverified'|'blocked'|'verified';state:StateSpec[];notes:string[]};
export const PROVIDER_POLICY:Readonly<Record<string,ProviderPolicy>>={
 claude:{status:'unverified',state:[
  {rel:'.claude',kind:'dir',mode:'rw',required:true,why:'login credentials, settings and session transcripts of the Claude CLI'},
  {rel:'.claude.json',kind:'file',mode:'rw',required:false,why:'account and onboarding state; a single-file bind cannot be replaced by an atomic rename (EBUSY), which the CLI may do: UNVERIFIED'},
 ],notes:['the session directory also holds transcripts of EVERY project the user ran Claude in: readable by the agent']},
 codex:{status:'unverified',state:[
  {rel:'.codex',kind:'dir',mode:'rw',required:true,roOverlays:['packages'],why:'login (auth.json), configuration and session state of the Codex CLI; the standalone program under packages/ is re-bound read-only'},
 ],notes:['auth.json is readable by the agent']},
 antigravity:{status:'unverified',state:[
  {rel:'.gemini',kind:'dir',mode:'rw',required:true,source:ANTIGRAVITY_AUTH_SOURCE,requiredFiles:[ANTIGRAVITY_TOKEN_FILE],why:'login (file credential store, used when no desktop keyring is reachable), configuration and conversations of the Antigravity CLI. The CLI\'s login normally lives in the desktop keyring, which the sandbox never exposes; a DEDICATED login stored in this directory (scripts/antigravity-login.mjs) is mounted instead. The user\'s own ~/.gemini is not mounted.'},
 ],notes:['a separate, dedicated login: it is not the desktop keyring login, and nothing from the keyring is copied','the token file is readable by the agent (same exposure class as codex auth.json); the network is shared','~/.config/Antigravity (the desktop application) is deliberately not mounted: the CLI was not observed to use it']},
};
export const policyFor=(provider:string):ProviderPolicy|undefined=>Object.hasOwn(PROVIDER_POLICY,provider)?PROVIDER_POLICY[provider]:undefined;
