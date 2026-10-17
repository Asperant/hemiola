import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {join} from 'node:path';
import {mkdirSync,readdirSync,readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {dataDir} from '../config.js';
import {subscriptionEnv,redact} from '../security.js';
export async function browse(url:string){
 const parsed=new URL(url);if(!['http:','https:'].includes(parsed.protocol))throw new Error('Browser requires HTTP(S) URL');
 const outputDir=join(dataDir,'browser',randomUUID());mkdirSync(outputDir,{recursive:true,mode:0o700});
 const transport=new StdioClientTransport({command:join(dataDir,'tools/playwright/node_modules/.bin/playwright-mcp'),args:['--headless','--isolated','--browser','chrome','--output-dir',outputDir],env:subscriptionEnv() as Record<string,string>,stderr:'ignore'});
 const client=new Client({name:'orchestrator-browser',version:'1.0.0'});try{await client.connect(transport);const result=await client.callTool({name:'browser_navigate',arguments:{url:parsed.href}},undefined, {timeout:45000});if(result.isError)throw new Error('Browser MCP navigation failed');const snapshots=readdirSync(outputDir).filter(n=>n.endsWith('.yml')).map(n=>readFileSync(join(outputDir,n),'utf8').slice(0,100000));return JSON.parse(redact(JSON.stringify({...result,snapshots})));}finally{await client.close();}
}
