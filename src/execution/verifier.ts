import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {command,cacheSuppressionEnv} from '../security.js';
export function projectChecks(cwd:string){const path=join(cwd,'package.json');if(existsSync(path)){const pkg=JSON.parse(readFileSync(path,'utf8'));return ['test','lint','typecheck'].filter(s=>pkg.scripts?.[s]).map(s=>({cmd:'npm',args:['run',s]}));}if(existsSync(join(cwd,'pyproject.toml'))||existsSync(join(cwd,'pytest.ini')))return [{cmd:'python3',args:['-m','pytest']}];return [];}
export async function verify(cwd:string,checks:{cmd:string;args:string[]}[]){const results=[];for(const c of checks){const r=await command(c.cmd,c.args,cwd,120000,cacheSuppressionEnv());results.push({...c,ok:r.ok,output:(r.stdout+r.stderr).slice(-12000)});}return {ok:results.every(r=>r.ok),validated:results.length>0,results};}
