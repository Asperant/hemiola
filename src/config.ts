import {homedir} from 'node:os';
import {join} from 'node:path';
import {mkdirSync,readFileSync,existsSync,chmodSync} from 'node:fs';
import {schema} from '../config/schema.js';
export const dataDir=process.env.ORCHESTRATOR_DATA_DIR||join(homedir(),'.local/share/ai-orchestrator');
export const configPath=process.env.ORCHESTRATOR_CONFIG||join(homedir(),'.config/ai-orchestrator/config.json');
export function loadConfig(){return schema.parse(existsSync(configPath)?JSON.parse(readFileSync(configPath,'utf8')):{});}
export function initDirs(){for(const dir of ['','logs','checkpoints','project-memory','global-memory','update-backups','reports']){mkdirSync(join(dataDir,dir),{recursive:true,mode:0o700});chmodSync(join(dataDir,dir),0o700);}}
