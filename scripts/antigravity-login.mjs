#!/usr/bin/env node
// Interactive login of the DEDICATED Antigravity identity used by sandboxMode "enforce-agents" (docs/provider-sandbox.md, "Antigravity").
//
// Why this exists: the Antigravity CLI keeps its normal login in the desktop keyring (reached over the D-Bus session bus), which the sandbox never exposes. When no bus is reachable the CLI stores its
// login in a FILE under ~/.gemini instead. This helper runs the CLI inside the real agent sandbox profile - no D-Bus socket, a private tmpfs HOME, and ONLY the dedicated directory
// ~/.orchestrator-auth/antigravity/.gemini mounted at ~/.gemini - so the login lands in that directory and nowhere else. Your desktop keyring and your own ~/.gemini are neither read nor modified.
//
// usage:  node scripts/antigravity-login.mjs            interactive sign-in (run it in your own terminal; you complete the browser step and paste the code the CLI asks for)
//         node scripts/antigravity-login.mjs --check    zero-inference check of the existing dedicated login (no model call), inside the sandbox
// It never reads, prints or copies the login file: it prints only metadata (existence, size, mode, age). It makes no model call.
import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,chmodSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const check=process.argv.includes('--check');
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const {agentLaunch}=await import(join(root,'dist/src/sandbox/agent.js'));
const {ANTIGRAVITY_AUTH_SOURCE,ANTIGRAVITY_TOKEN_FILE,AUTH_ROOT_REL}=await import(join(root,'dist/src/sandbox/provider-policy.js'));
const {dataDir,loadConfig}=await import(join(root,'dist/src/config.js'));
const config=loadConfig();
const home=homedir();

// 1. the dedicated directory chain: real directories, mode 0700, created only if absent; anything unusual is refused (the sandbox profile re-checks every property on each call)
const parts=ANTIGRAVITY_AUTH_SOURCE.split('/');let cur=home;
for(const part of parts){
  cur=join(cur,part);
  let st=null;try{st=lstatSync(cur);}catch{/* absent */}
  if(!st){if(check){console.error(`missing: ~/${ANTIGRAVITY_AUTH_SOURCE} (run without --check first)`);process.exit(2);}mkdirSync(cur,{mode:0o700});chmodSync(cur,0o700);continue;}
  if(st.isSymbolicLink()||!st.isDirectory()){console.error(`refused: ${cur} is not a plain directory`);process.exit(2);}
}

// 2. a throw-away working directory inside the home (the sandbox needs a project directory; /tmp is private inside it)
const work=join(home,'orchestrator-scenarios','agy-login-workdir');
mkdirSync(work,{recursive:true,mode:0o700});

// 3. the real agent sandbox profile for antigravity, with the CLI as the command instead of the worker. `loginSetup` only skips the existence of the login file that this very run creates.
const settings={mode:'enforce-agents',dataDir,readOnlyPaths:[],bwrapPath:config.sandboxBwrapPath,acceptedProviders:config.acceptedProviderRisk};
const entry=join(root,'dist/src/claw/provider-worker.js');
const launch=agentLaunch({cwd:work,entry,provider:'antigravity',readOnly:false,loginSetup:true},settings,process.env);
const cut=launch.args.lastIndexOf('--');
const run=(cmd,stdio)=>spawnSync(launch.command,[...launch.args.slice(0,cut+1),...cmd],{env:{...launch.env,...(process.env.TERM?{TERM:process.env.TERM}:{})},stdio,encoding:'utf8',timeout:check?90_000:undefined});

if(!check){
  console.log('Starting the Antigravity CLI inside the sandbox profile (no desktop session bus, dedicated login directory).');
  console.log('Complete the sign-in it asks for (open the URL in your browser, paste the code back). Use a dedicated or test Google identity if you prefer; the sandboxed agent will be able to read this login.');
  console.log('When you are signed in, leave the CLI (Ctrl+D or /exit).\n');
  run(['agy'],'inherit');
}

// 4. metadata only
const tokenPath=join(home,ANTIGRAVITY_AUTH_SOURCE,ANTIGRAVITY_TOKEN_FILE);
if(!existsSync(tokenPath)){console.error(`\nNo login file was created at ~/${ANTIGRAVITY_AUTH_SOURCE}/${ANTIGRAVITY_TOKEN_FILE}. The CLI may store it elsewhere; report this instead of copying anything.`);process.exit(3);}
const st=lstatSync(tokenPath);
console.log(`\nlogin file: ~/${ANTIGRAVITY_AUTH_SOURCE}/${ANTIGRAVITY_TOKEN_FILE}  regular=${st.isFile()}  size=${st.size}  mode=${(st.mode&0o777).toString(8)}  modified=${st.mtime.toISOString()}  (contents not read)`);

// 5. zero-inference validation inside the sandbox (`/usage` is answered locally by the CLI: no model turn)
const r=run(['agy','-p','/usage','--output-format','json'],['ignore','pipe','pipe']);
let parsed=null;try{parsed=JSON.parse(r.stdout);}catch{/* not JSON */}
const ok=parsed?.status==='SUCCESS'&&parsed?.num_turns===0;
console.log(`sandboxed zero-inference check: ${ok?'SUCCESS (authenticated, 0 model turns)':`FAILED (exit ${r.status}${parsed?.error?`, ${parsed.error}`:''})`}`);
process.exit(ok?0:4);
void AUTH_ROOT_REL;
