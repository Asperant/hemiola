#!/usr/bin/env node
import {join} from 'node:path';
import {existsSync,readFileSync,realpathSync} from 'node:fs';
import {dataDir,configPath,initDirs,loadConfig} from './config.js';
import {Store} from './queue/task-store.js';
import {discover} from './claw/capability-check.js';
import {command} from './security.js';
import {adminOperation} from './tools/admin.js';
import {browse} from './tools/browser.js';
import {inspectTool,installNpmPackage} from './tools/tool-registry.js';
import {runScheduledUpdate} from './updates/update-scheduler.js';
import {Memory} from './memory/memory.js';
import {fileURLToPath} from 'node:url';
import {sampleResources} from './resources/resource-monitor.js';
initDirs();const store=new Store(join(dataDir,'state.sqlite3'));const args=process.argv.slice(2);const cmd=args[0];
const print=(v:any)=>console.log(JSON.stringify(v,null,2));
try {
 if(cmd==='status'){let heartbeat:any=null;try{heartbeat=JSON.parse(readFileSync(join(dataDir,'heartbeat.json'),'utf8'));}catch{}print({service:heartbeat&&Date.now()-heartbeat.at<15000?'healthy':'unavailable',heartbeat,tasks:store.tasks().map(t=>({id:t.id,status:t.status,cwd:t.cwd}))});}
 else if(cmd==='ensure-tool'){if(!args[1])throw new Error('Usage: orchestrator ensure-tool <name>');const {ensureTool}=await import('./tools/tool-installer.js');print(await ensureTool(args[1],{ledger:store,toolsDir:join(dataDir,'tools')}));}
 else if(cmd==='panel'){const {panelToken,panelPort}=await import('./panel/main.js');print({url:`http://127.0.0.1:${panelPort()}/login?key=${panelToken()}`,note:'Yalnızca yerel bilgisayarda açın; bağlantı bir giriş anahtarı içerir, paylaşmayın.'});}
 else if(cmd==='browser'){if(!args[1])throw new Error('Usage: orchestrator browser <url>');print(await browse(args[1]));}
 else if(cmd==='admin'){if(!['doctor','install-build-deps'].includes(args[1])||args.length!==2)throw new Error('Usage: orchestrator admin doctor|install-build-deps');print(await adminOperation(args[1] as 'doctor'|'install-build-deps'));}
 else if(cmd==='tools')print(await Promise.all(['node','npm','python3','git','claude','codex','agy'].map(bin=>inspectTool(bin))));
 else if(cmd==='install-tool'){if(!args[1]||!args[2])throw new Error('Usage: orchestrator install-tool <npm-package> <exact-version>');print(await installNpmPackage({name:args[1],version:args[2],prefix:join(dataDir,'tools',args[1].replaceAll('/','__')),smokeArgs:['--help']}));}
 else if(cmd==='updates'){if(store.tasks().some(t=>['RUNNING','RECOVERING','READY'].includes(t.status)))throw new Error('Update requires idle service. Wait for active tasks.');print(await runScheduledUpdate({source:fileURLToPath(new URL('../..',import.meta.url)),stateDir:dataDir,configPath,store}));}
 else if(cmd==='memory-global'){if(args.length<3)throw new Error('Usage: orchestrator memory-global <topic> <verified-technical-note>');new Memory(store).saveGlobal(args[1],args.slice(2).join(' '),'manual',true);print({saved:true});}
 else if(cmd==='tasks')print(store.tasks().map(t=>({id:t.id,status:t.status,cwd:t.cwd,nextAt:t.next_at||null})));
 else if(cmd==='logs'){if(!args[1])throw new Error('Usage: orchestrator logs <id>');print(store.events(args[1]));}
 else if(cmd==='doctor'){const config=loadConfig();const [caps,systemd,sudo,linger,admin]=await Promise.all([Promise.all(config.providers.map(provider=>discover(provider))),command('systemctl',['--user','is-active','ai-orchestrator.service']),command('sudo',['-n','true']),command('loginctl',['show-user',process.env.USER||'user','-p','Linger']),adminOperation('doctor')]);print({database:store.db.pragma('integrity_check',{simple:true}),providers:caps,resources:sampleResources(),systemd:systemd.stdout.trim(),sudoNonInteractive:sudo.ok,adminBackend:admin,linger:linger.stdout.trim(),dataDir});}
 else if(cmd==='retry'){const t=store.get(args[1]);if(!t)throw new Error('Unknown task');if(!['BLOCKED','FAILED'].includes(t.status))throw new Error('Task is not blocked/failed');store.patch(t.id,'READY',{...JSON.parse(t.payload),reconciledByUserAt:Date.now()});print({id:t.id,status:'READY'});}
 else if(cmd==='--help'||!args.length)console.log('orchestrator "<prompt>" [--detach]\norchestrator status | tasks | logs <id> | doctor | retry <id>\norchestrator panel | orchestrator ensure-tool <name> | orchestrator tools | install-tool <name> <version> | browser <url> | updates | memory-global <topic> <note>\norchestrator admin doctor | admin install-build-deps');
 else{const detached=args.includes('--detach');const prompt=args.filter(a=>a!=='--detach').join(' ');const id=store.submit(prompt,realpathSync(process.cwd()));await command('systemctl',['--user','start','ai-orchestrator.service']);if(detached){print({id,status:'READY'});}else{let healthy=false;try{const hb=JSON.parse(readFileSync(join(dataDir,'heartbeat.json'),'utf8'));healthy=Date.now()-hb.at<15000;}catch{}if(!healthy){print({id,status:'QUEUED',message:'Service unavailable. Start: systemctl --user start ai-orchestrator.service'});process.exitCode=2;}else{while(true){const task=store.get(id)!;if(['COMPLETED','FAILED','BLOCKED','CANCELLED'].includes(task.status)){const payload=JSON.parse(task.payload);if(task.status==='COMPLETED')console.log(payload.result);else{print({id,status:task.status,error:payload.error});process.exitCode=1;}break;}await new Promise(r=>setTimeout(r,1000));}}}}
} catch(e:any){console.error(e.message);process.exitCode=1;}finally{store.close();}
