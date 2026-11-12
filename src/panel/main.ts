import {join,resolve} from 'node:path';
import {existsSync,readFileSync,writeFileSync,chmodSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {dataDir,initDirs,loadConfig,configPath} from '../config.js';
import {Store} from '../queue/task-store.js';
import {discover} from '../claw/capability-check.js';
import {sampleResources} from '../resources/resource-monitor.js';
import {createPanel} from './server.js';
import {PanelSingletonError} from './singleton-lock.js';

export const panelPort=()=>Number(process.env.ORCHESTRATOR_PANEL_PORT)||7878;
/** Local login secret for the panel (0600). Never logged; shown only by `orchestrator panel` to the local user. */
export function panelToken(dir=dataDir){
 const file=join(dir,'panel-token');
 if(existsSync(file)){const t=readFileSync(file,'utf8').trim();if(/^[0-9a-f]{64}$/.test(t))return t;}
 const t=randomBytes(32).toString('hex');writeFileSync(file,t+'\n',{mode:0o600});chmodSync(file,0o600);return t;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 initDirs();const config=loadConfig();const store=new Store(join(dataDir,'state.sqlite3'));
 try{
  const sourceDir=resolve(fileURLToPath(new URL('../../..',import.meta.url)));
  const panel=await createPanel({store,dataDir,sourceDir,port:panelPort(),rootUi:process.env.ORCHESTRATOR_PANEL_ROOT_UI==='legacy'?'legacy':'console',// cutover: `/` is the operations console; the previous panel stays at /legacy/ (set ORCHESTRATOR_PANEL_ROOT_UI=legacy to serve it at `/` again)
liveConfigPath:configPath,sessionFile:join(dataDir,'panel-sessions.json'),token:panelToken(),config,resources:sampleResources,capabilities:()=>Promise.all(config.providers.map(p=>discover(p,undefined,{contract:config.providerContract})))});
  await panel.listen();
  console.log(`Orchestrator panel listening on http://127.0.0.1:${panelPort()} (loopback only)`);
  const stop=async()=>{await panel.close();store.close();process.exit(0);};
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
 }catch(error){
  store.close();
  if(error instanceof PanelSingletonError){console.error(error.message);process.exitCode=error.exitCode;}
  else throw error;
 }
}
