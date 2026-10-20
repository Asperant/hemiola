// MUST be the first import of every test file that starts a worker. ES modules evaluate imports in order, so this runs before any orchestrator module reads the environment.
// It (1) refuses to run unless the process has no network egress, (2) points HOME, PATH, the data directory and every provider override at a throw-away tree that
// contains only marked mock stubs, (3) verifies the result with the same functions the orchestrator uses, and (4) installs a tripwire that proves no stub ran.
// It never falls back: any failed check throws here, before a single worker can be spawned.
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir,userInfo} from 'node:os';
import {join} from 'node:path';
import {assertNoNetworkEgress,assertProvidersAreMocks,MOCK_MARKER,PROVIDER_BINARIES} from './hermetic-checks.js';

assertNoNetworkEgress();// first: nothing else is even prepared if the network cannot be shown to be unreachable

/** The real home directory of the user running the tests, captured before HOME is replaced (only ever listed, never read). */
export const REAL_HOME=realpathSync(userInfo().homedir);
const root=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-hermetic-')));
export const HERMETIC={root,mockBin:join(root,'mockbin'),tripwire:join(root,'PROVIDER-WAS-EXECUTED')};
process.on('exit',()=>{try{rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
mkdirSync(HERMETIC.mockBin,{recursive:true});mkdirSync(join(root,'home'));mkdirSync(join(root,'data'));mkdirSync(join(root,'xdg'));
for(const bin of Object.values(PROVIDER_BINARIES)){
 const p=join(HERMETIC.mockBin,bin);
 // A stub does nothing but trip the wire, UNLESS the test names a mock script that itself carries the marker: then it runs that script (a mock provider CLI) and nothing else.
 writeFileSync(p,`#!/bin/sh\n# ${MOCK_MARKER}\nif [ -n "$ORCHESTRATOR_MOCK_SCRIPT" ] && [ -f "$ORCHESTRATOR_MOCK_SCRIPT" ] && /usr/bin/grep -q ${MOCK_MARKER} "$ORCHESTRATOR_MOCK_SCRIPT"; then ORCHESTRATOR_MOCK_AS='${bin}' exec '${process.execPath}' "$ORCHESTRATOR_MOCK_SCRIPT" "$@"; fi\necho "$0 $*" >> '${HERMETIC.tripwire}'\nexit 97\n`);chmodSync(p,0o755);
}
const env=process.env;
for(const k of Object.keys(env))if(/^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|CODEX|CLAUDE|AGY|ANTIGRAVITY)_/i.test(k))delete env[k];
Object.assign(env,{
 HOME:join(root,'home'),XDG_CONFIG_HOME:join(root,'xdg'),XDG_DATA_HOME:join(root,'xdg'),XDG_CACHE_HOME:join(root,'xdg'),
 ORCHESTRATOR_DATA_DIR:join(root,'data'),ORCHESTRATOR_CONFIG:join(root,'config.json'),
 PATH:[HERMETIC.mockBin,'/usr/bin','/bin'].join(':'),
 ORCHESTRATOR_CODEX_BIN:join(HERMETIC.mockBin,'codex'),CODEX_BIN:join(HERMETIC.mockBin,'codex'),AGY_BIN:join(HERMETIC.mockBin,'agy'),CLAUDE_BIN:join(HERMETIC.mockBin,'claude'),
});
{// verify with the orchestrator's own resolution, now that the environment is final
 const {agentEnv}=await import('../src/security.js');
 const {providerCommand,managedBinDirectory}=await import('../src/providers/provider-command.js');
 assertProvidersAreMocks({env:agentEnv(),mockBin:HERMETIC.mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:root});
}
/** True if any provider stub was ever executed. Tests assert this stays false. */
export const providerWasExecuted=()=>existsSync(HERMETIC.tripwire)?readFileSync(HERMETIC.tripwire,'utf8'):'';
