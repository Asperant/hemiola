import {join,resolve} from 'node:path';
import {writeFileSync,unlinkSync,existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import pino from 'pino';
import {dataDir,configPath,initDirs,loadConfig} from './config.js';
import {Store} from './queue/task-store.js';
import {Coordinator} from './coordinator.js';
import {ChatRunner} from './chat/runner.js';
import {discover} from './claw/capability-check.js';
import {providerCommand} from './providers/provider-command.js';
import {readQuotas} from './quota/quota-monitor.js';
import {recoverInterruptedUpdate} from './updates/update-manager.js';
import {maintenanceActive,withMaintenance} from './updates/maintenance.js';
import {runScheduledUpdate} from './updates/update-scheduler.js';
import {redact} from './security.js';
import {createExecutor} from './claw/claw-client.js';
import {probeSandbox,probeContainment,probeAgentSandbox} from './sandbox/capability.js';
import type {ContainmentSettings} from './sandbox/contain.js';
import type {SandboxSettings} from './sandbox/launch.js';
import {effectiveConfigView,probeView,ProbeState} from './telemetry.js';
initDirs();const lock=join(dataDir,'service.pid');
try{writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'});}catch(error:any){
 if(error.code!=='EEXIST')throw error;
 const previous=readFileSync(lock,'utf8');const pid=Number(previous);
 if(!Number.isInteger(pid)||pid<=0)throw new Error('Invalid service owner; inspect service.pid');
 try{process.kill(pid,0);throw new Error('Service already running');}catch(e:any){if(e.code!=='ESRCH')throw e;}
 if(readFileSync(lock,'utf8')!==previous)throw new Error('Service owner changed during recovery');
 unlinkSync(lock);writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'});
}
const store=new Store(join(dataDir,'state.sqlite3'));const config=loadConfig();const probes=new ProbeState();
const logger=pino({redact:['token','password','secret','authorization']},pino.destination({dest:join(dataDir,'logs/service.jsonl'),mkdir:true,sync:false}));
await recoverInterruptedUpdate(dataDir);
let schedulerStatus:()=>unknown=()=>null;let activitySnapshot:()=>unknown=()=>null;let workerState:'recovering'|'running'|'stopping'='recovering';const workerStartedAt=Date.now();const beat=()=>{let scheduler:unknown=null;try{scheduler=schedulerStatus();}catch(e:any){scheduler={error:redact(String(e?.message||e)).slice(0,200)};}let activity:unknown=null;try{activity=activitySnapshot();}catch{/* telemetry only */}return JSON.stringify({pid:process.pid,at:Date.now(),integrity:store.db.pragma('quick_check',{simple:true}),scheduler,worker:{state:workerState,startedAt:workerStartedAt,pid:process.pid},activity,effective:effectiveConfigView(config),probes:probes.snapshot()});};
const heartbeat=()=>writeFileSync(join(dataDir,'heartbeat.json'),beat(),{mode:0o600});heartbeat();const heartbeatTimer=setInterval(heartbeat,2000);
const caps=await Promise.all(config.providers.map(provider=>discover(provider,undefined,{contract:config.providerContract})));const base=resolve(fileURLToPath(new URL('../..',import.meta.url)),'..');
const quotaBin=resolve(fileURLToPath(new URL('../../node_modules/.bin/cclimits',import.meta.url)));
const sandbox:SandboxSettings={mode:config.sandboxMode,dataDir,readOnlyPaths:config.sandboxReadOnlyPaths,bwrapPath:config.sandboxBwrapPath,acceptedProviders:config.acceptedProviderRisk};if(config.acceptedProviderRisk.length)logger.warn({event:'provider_risk_accepted',providers:config.acceptedProviderRisk,note:'the owner accepted the residual risk of unverified provider policies: the provider worker can read that provider\'s own login/session state and the network is shared; calls still run only inside the enforce-agents sandbox'});
if(sandbox.mode==='enforce-agents')void probeAgentSandbox({bwrapPath:sandbox.bwrapPath}).then(p=>{probes.sandbox=probeView(p);return p;}).then(p=>p.available?logger.info({event:'agent_sandbox_ready',bwrap:p.version,executable:p.executable,note:'every provider call is confined; real-provider compatibility is unverified'}):logger.error({event:'agent_sandbox_unavailable',reason:p.reason,note:'enforcement is requested: provider calls will fail closed (they are never run unconfined)'}));
else if(sandbox.mode!=='off')void probeSandbox({bwrapPath:sandbox.bwrapPath}).then(p=>{probes.sandbox=probeView(p);return p;}).then(p=>p.available?logger.info({event:'sandbox_ready',mode:sandbox.mode,bwrap:p.version,executable:p.executable}):logger.error({event:'sandbox_unavailable',mode:sandbox.mode,reason:p.reason,note:'enforcement is requested: read-only agents will fail closed, never run unsandboxed'}));
const containment:ContainmentSettings={mode:config.processContainment,bwrapPath:config.sandboxBwrapPath,stopGraceMs:config.processStopGraceMs};
if(containment.mode!=='off')void probeContainment({bwrapPath:containment.bwrapPath}).then(p=>{probes.containment=probeView(p);return p;}).then(p=>p.available?logger.info({event:'containment_ready',mode:containment.mode,executable:p.executable,note:'process containment only: no filesystem or network isolation'}):logger.error({event:'containment_unavailable',mode:containment.mode,reason:p.reason,note:containment.mode==='pidns-required'?'required: provider calls will fail closed':'best effort: workers run WITHOUT containment and their termination cannot be confirmed'}));
const coordinator=new Coordinator(store,config,caps,dataDir,sandbox.mode==='off'&&containment.mode==='off'?undefined:createExecutor(undefined,sandbox.mode==='off'?undefined:{...sandbox,stopGraceMs:config.processStopGraceMs},containment.mode==='off'?undefined:containment),(providers)=>readQuotas(quotaBin,providerCommand('antigravity'),providers));
 coordinator.recover();const chatRunner=new ChatRunner(store.db,coordinator,config.pollMs,dataDir);
 let chatRecoveryDone=false;while(!chatRecoveryDone){try{await withMaintenance(dataDir,async()=>{chatRunner.recover();});chatRecoveryDone=true;}catch(error){if(!await maintenanceActive(dataDir))throw error;await new Promise(resolve=>setTimeout(resolve,100));}}
 void chatRunner.start();schedulerStatus=()=>coordinator.schedulerStatus();activitySnapshot=()=>coordinator.activitySnapshot();workerState='running';heartbeat();let stopping=false;let lastBackup=0;let lastCapabilities=Date.now();let lastUpdateCheck=Date.now();try{lastUpdateCheck=Number(readFileSync(join(dataDir,'last-update-check'),'utf8'));}catch{writeFileSync(join(dataDir,'last-update-check'),String(lastUpdateCheck),{mode:0o600});}
// Zero-inference quota observations for the panel/router, independent of long-running task ticks.
try{const restored=coordinator.restoreQuota();if(Object.keys(restored).length)logger.info({event:'quota_restored',providers:restored});}catch(e:any){logger.error({quotaRestoreError:redact(String(e?.message||e))});}
const pollQuota=()=>coordinator.refreshQuota(true).catch((e:any)=>logger.error({quotaPollError:redact(String(e?.message||e))}));void pollQuota();const quotaTimer=setInterval(pollQuota,120000);
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>{stopping=true;workerState='stopping';coordinator.shutdown();void chatRunner.stop();try{heartbeat();}catch{/* shutting down */}});
logger.info({event:'service_started',pid:process.pid,providers:caps.map(c=>({provider:c.provider,available:c.available,health:c.health}))});
while(!stopping){try{heartbeat();if(Date.now()-lastBackup>86400000){await store.db.backup(join(dataDir,'state-backup.sqlite3'));lastBackup=Date.now();store.db.prepare('DELETE FROM quota_snapshots WHERE created_at<?').run(Date.now()-7*86400000);}if(!await maintenanceActive(dataDir))await coordinator.tick();if(config.autoUpdate&&Date.now()-lastUpdateCheck>config.updateIntervalMs&&!store.tasks().some(t=>['RUNNING','RECOVERING','READY'].includes(t.status))){lastUpdateCheck=Date.now();writeFileSync(join(dataDir,'last-update-check'),String(lastUpdateCheck),{mode:0o600});const result=await runScheduledUpdate({source:resolve(fileURLToPath(new URL('../..',import.meta.url))),stateDir:dataDir,configPath,store});if(result.status==='activated'||result.restartRequired)stopping=true;}if(Date.now()-lastCapabilities>300000){const fresh=await Promise.all(config.providers.map(provider=>discover(provider,undefined,{contract:config.providerContract})));caps.splice(0,caps.length,...fresh);lastCapabilities=Date.now();}}catch(e:any){logger.error({error:redact(e.message)});}await new Promise(r=>setTimeout(r,config.pollMs));}
workerState='stopping';try{heartbeat();}catch{/* last word */}await chatRunner.stop();clearInterval(heartbeatTimer);clearInterval(quotaTimer);store.close();try{unlinkSync(lock);}catch{}logger.info({event:'service_stopped'});logger.flush();
