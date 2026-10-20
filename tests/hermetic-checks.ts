// Pure safety checks shared by the hermetic guard and its own tests. Nothing here touches the environment: every input is a parameter.
import {accessSync,constants,existsSync,readFileSync,realpathSync} from 'node:fs';
import {basename,delimiter,isAbsolute,join,sep} from 'node:path';
import {tmpdir} from 'node:os';

export const MOCK_MARKER='ORCHESTRATOR-MOCK-PROVIDER';
export const PROVIDER_BINARIES={claude:'claude',codex:'codex',antigravity:'agy'} as const;
const refuse=(why:string):never=>{throw new Error('REFUSING TO RUN (test safety): '+why);};

/** The process may only see loopback and has no route: provider traffic cannot leave this machine. */
export function assertNoNetworkEgress(procNet='/proc/net'):void{
 let dev:string;try{dev=readFileSync(join(procNet,'dev'),'utf8');}catch{return refuse('the network interfaces cannot be read, so network isolation cannot be verified');}
 const ifaces=dev.split('\n').slice(2).map(l=>l.trim().split(':')[0]!).filter(Boolean);
 if(ifaces.length===0||ifaces.some(i=>i!=='lo'))return refuse(`network interfaces other than loopback are visible (${ifaces.join(', ')||'none readable'}); run these tests through "npm test" (scripts/run-tests.mjs), which runs them in a network-less namespace`);
 let route='';try{route=readFileSync(join(procNet,'route'),'utf8');}catch{/* no route table at all */}
 const routes=route.split('\n').slice(1).filter(l=>l.trim());
 if(routes.length)return refuse('a network route exists inside the test namespace');
}

/** Every provider command the orchestrator could run must resolve to a marked mock stub, never to a production CLI, and nothing may point at the managed provider-cli directory. */
export function assertProvidersAreMocks(o:{env:NodeJS.ProcessEnv;mockBin:string;managedBin:string;commandFor:(provider:keyof typeof PROVIDER_BINARIES)=>string;hermeticRoot:string}):void{
 const {env,mockBin}=o;
 const isMock=(p:string)=>{try{return p.startsWith(mockBin+sep)&&readFileSync(p,'utf8').includes(MOCK_MARKER);}catch{return false;}};
 const dirs=(env.PATH||'').split(delimiter).filter(Boolean);
 if(dirs.includes(o.managedBin)||existsSync(o.managedBin))refuse(`the managed provider-cli directory (${o.managedBin}) is reachable`);
 if(!(dirs[0]===mockBin))refuse('the mock provider directory is not first on PATH');
 for(const [provider,bin] of Object.entries(PROVIDER_BINARIES) as [keyof typeof PROVIDER_BINARIES,string][]){
  const cmd=o.commandFor(provider);
  const resolved=isAbsolute(cmd)?cmd:dirs.map(d=>join(d,cmd)).find(p=>{try{accessSync(p,constants.X_OK);return true;}catch{return false;}});
  if(!resolved||!isMock(resolved))refuse(`provider "${provider}" resolves to ${resolved??'nothing'}, which is not a marked mock stub`);
  const first=dirs.map(d=>join(d,bin)).find(p=>existsSync(p));
  if(first!==join(mockBin,bin))refuse(`"${bin}" would be found at ${first} before the mock`);
 }
 for(const k of ['CODEX_BIN','AGY_BIN','CLAUDE_BIN','ORCHESTRATOR_CODEX_BIN'])if(env[k]&&!isMock(env[k]!))refuse(`${k} points at ${env[k]}, which is not a mock`);
 for(const k of ['CODEX_HOME','CLAUDE_CONFIG_DIR','GEMINI_HOME'])if(env[k])refuse(`${k} is set (${env[k]}): provider state must not be reachable`);
 const home=env.HOME||'';if(!home.startsWith(o.hermeticRoot+sep))refuse(`HOME (${home}) is outside the hermetic test root`);
}

/** A worker started by a test must be a stand-alone mock file inside the temp area, never the real provider worker or anything importing the SDK. */
export function assertMockWorker(workerPath:string):void{
 if(!isAbsolute(workerPath))refuse(`the worker path ${workerPath} is not absolute`);
 let real:string;try{real=realpathSync(workerPath);}catch{return refuse(`the worker ${workerPath} does not exist`);}
 const tmp=realpathSync(tmpdir());
 if(!real.startsWith(tmp+sep))refuse(`the worker ${real} is not inside the temp area`);
 if(basename(real)==='provider-worker.js')refuse('the real provider worker must never be started by a test');
 const text=readFileSync(real,'utf8');
 if(/claw-orchestrator|provider-worker|providerCommand|spawnEngine/.test(text))refuse(`the worker ${real} references the provider SDK`);
}

/** The REAL provider worker (and through it the real SDK) may be started by a test only against a marked mock CLI: the worker must be this repository's own provider-worker.js,
 *  and the stubs for every provider must be marked mocks that will run nothing but the named, marked mock script. */
export function assertRealWorkerWithMockCli(workerPath:string,env:NodeJS.ProcessEnv,mockBin:string):void{
 const own=realpathSync(new URL('../src/claw/provider-worker.js',import.meta.url).pathname);
 let real:string;try{real=realpathSync(workerPath);}catch{return refuse(`the worker ${workerPath} does not exist`);}
 if(real!==own)return refuse(`${real} is not this repository's provider-worker.js`);
 const script=env.ORCHESTRATOR_MOCK_SCRIPT;
 if(!script)return refuse('ORCHESTRATOR_MOCK_SCRIPT is not set: the provider stubs would only trip the wire');
 let text:string;try{text=readFileSync(realpathSync(script),'utf8');}catch{return refuse(`the mock CLI ${script} does not exist`);}
 if(!text.includes(MOCK_MARKER))return refuse(`the mock CLI ${script} is not marked as a mock`);
 if(!realpathSync(script).startsWith(realpathSync(tmpdir())+sep))return refuse('the mock CLI is not inside the temp area');
 // The mock CLI may use only fs/child_process/readline, and child_process only to start the harmless helpers below: it can never launch a real provider or reach the network.
 for(const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g))if(!['fs','child_process','readline'].includes(m[1]!))return refuse(`the mock CLI requires "${m[1]}"`);
 if(/\bimport\b|\bimport\(/.test(text.replace(/\/\/.*$/gm,'')))return refuse('the mock CLI must not import modules');
 if((text.match(/child_process/g)||[]).length!==1)return refuse('the mock CLI must reference child_process exactly once (its require)');
 for(const c of text.matchAll(/\bcp\.(\w+)\(\s*(?:(['"])([^'"]*)\2)?/g)){if(c[1]!=='spawn'||!['sleep','sh','setsid'].includes(c[3]??''))return refuse(`the mock CLI starts ${c[1]}(${c[3]??'?'}), which is not an allowed helper`);}
 for(const b of Object.values(PROVIDER_BINARIES)){let t='';try{t=readFileSync(join(mockBin,b),'utf8');}catch{return refuse(`the stub for ${b} is missing`);}if(!t.includes(MOCK_MARKER))return refuse(`the stub for ${b} is not a marked mock`);}
}
