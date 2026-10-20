import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertMockWorker,assertNoNetworkEgress,assertProvidersAreMocks,MOCK_MARKER,PROVIDER_BINARIES} from './hermetic-checks.js';

// The safety net for tests that start workers must itself be tested: each way a real provider (or the network) could be reached has to make the guard refuse.
const tmp=(t:any)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-hc-')));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const refuses=(f:()=>void,re=/REFUSING TO RUN/)=>assert.throws(f,re);
const fakeNet=(root:string,devIfaces:string[],routes:string[])=>{mkdirSync(root,{recursive:true});writeFileSync(join(root,'dev'),'Inter-|   Receive\n face |bytes\n'+devIfaces.map(i=>`  ${i}: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`).join('\n')+'\n');writeFileSync(join(root,'route'),'Iface\tDestination\tGateway\n'+routes.join('\n')+(routes.length?'\n':''));return root;};

test('H1 network gate: loopback-only without routes passes; any other interface, any route, or an unreadable table refuses',t=>{
 const d=tmp(t);
 assertNoNetworkEgress(fakeNet(join(d,'ok'),['lo'],[]));
 refuses(()=>assertNoNetworkEgress(fakeNet(join(d,'eth'),['lo','eth0'],[])),/other than loopback/);
 refuses(()=>assertNoNetworkEgress(fakeNet(join(d,'wl'),['wlp3s0'],[])),/other than loopback/);
 refuses(()=>assertNoNetworkEgress(fakeNet(join(d,'rt'),['lo'],['lo\t00000000\t0100007F'])),/route exists/);
 refuses(()=>assertNoNetworkEgress(join(d,'does-not-exist')),/cannot be verified/);
 refuses(()=>assertNoNetworkEgress(fakeNet(join(d,'none'),[],[])),/other than loopback/);
});

function world(t:any,over:{noMarker?:string[];extraBefore?:string;managed?:boolean}={}){
 const root=tmp(t);const mockBin=join(root,'mockbin');const managedBin=join(root,'data/provider-cli/bin');mkdirSync(mockBin);mkdirSync(join(root,'home'));
 for(const b of Object.values(PROVIDER_BINARIES)){const p=join(mockBin,b);writeFileSync(p,over.noMarker?.includes(b)?'#!/bin/sh\nexit 0\n':`#!/bin/sh\n# ${MOCK_MARKER}\nexit 97\n`);chmodSync(p,0o755);}
 if(over.managed){mkdirSync(managedBin,{recursive:true});}
 const env:NodeJS.ProcessEnv={HOME:join(root,'home'),PATH:[over.extraBefore??'',mockBin,'/usr/bin','/bin'].filter(Boolean).join(':')};
 return {root,mockBin,managedBin,env,commandFor:(p:keyof typeof PROVIDER_BINARIES)=>PROVIDER_BINARIES[p] as string};
}
const check=(w:ReturnType<typeof world>,env=w.env,commandFor=w.commandFor)=>assertProvidersAreMocks({env,mockBin:w.mockBin,managedBin:w.managedBin,commandFor,hermeticRoot:w.root});

test('H2 provider gate: passes only when every provider resolves to a marked mock; each way to reach a real CLI refuses',t=>{
 const w=world(t);check(w);
 // a "real" claude earlier on PATH
 const evil=join(w.root,'evil');mkdirSync(evil);writeFileSync(join(evil,'claude'),'#!/bin/sh\necho real\n');chmodSync(join(evil,'claude'),0o755);
 const w2=world(t,{extraBefore:evil});refuses(()=>check(w2),/not first on PATH/);
 // mock first, but the command is an absolute path to a production-looking CLI
 refuses(()=>check(w,w.env,p=>p==='codex'?join(evil,'claude'):PROVIDER_BINARIES[p]),/not a marked mock/);
 // a stub without the marker is not accepted as a mock
 refuses(()=>check(world(t,{noMarker:['agy']})),/antigravity|agy/);
 // the managed provider-cli directory exists / is on PATH
 refuses(()=>check(world(t,{managed:true})),/managed provider-cli directory/);
 const w3=world(t);refuses(()=>check(w3,{...w3.env,PATH:w3.env.PATH+':'+w3.managedBin}),/managed provider-cli directory/);
 // SDK overrides and provider state variables
 refuses(()=>check(w,{...w.env,CODEX_BIN:'/home/x/.local/bin/codex'}),/CODEX_BIN/);
 refuses(()=>check(w,{...w.env,AGY_BIN:'/usr/bin/true'}),/AGY_BIN/);
 refuses(()=>check(w,{...w.env,CODEX_HOME:'/home/x/.codex'}),/CODEX_HOME is set/);
 refuses(()=>check(w,{...w.env,CLAUDE_CONFIG_DIR:'/home/x/.claude'}),/CLAUDE_CONFIG_DIR is set/);
 refuses(()=>check(w,{...w.env,HOME:'/home/x'}),/HOME/);
 // a mock directory that is not first
 refuses(()=>check(w,{...w.env,PATH:'/usr/bin:'+w.mockBin}),/not first on PATH/);
});

test('H3 worker gate: only stand-alone mock workers inside the temp area are ever started',t=>{
 const d=tmp(t);const ok=join(d,'mock.mjs');writeFileSync(ok,"process.once('message',()=>process.exit(0));");assertMockWorker(ok);
 const sdk=join(d,'sdk.mjs');writeFileSync(sdk,"import {PersistentClaudeSession} from '@enderfga/claw-orchestrator';");refuses(()=>assertMockWorker(sdk),/references the provider SDK/);
 const real=join(d,'provider-worker.js');writeFileSync(real,'x');refuses(()=>assertMockWorker(real),/real provider worker/);
 const viaLink=join(d,'innocent.mjs');symlinkSync(real,viaLink);refuses(()=>assertMockWorker(viaLink),/real provider worker/);
 refuses(()=>assertMockWorker('relative.mjs'),/not absolute/);
 refuses(()=>assertMockWorker(join(d,'missing.mjs')),/does not exist/);
 refuses(()=>assertMockWorker('/usr/bin/true'),/not inside the temp area/);
 const fromDist=new URL('../src/claw/provider-worker.js',import.meta.url).pathname;refuses(()=>assertMockWorker(fromDist),/not inside the temp area|real provider worker/);
});

import {assertRealWorkerWithMockCli} from './hermetic-checks.js';
import {fileURLToPath} from 'node:url';
test('H4 real-worker gate: only this repository\'s provider-worker.js, only with a marked, confined mock CLI and marked stubs',t=>{
 const root=tmp(t);const mockBin=join(root,'mockbin');mkdirSync(mockBin);
 for(const b of Object.values(PROVIDER_BINARIES)){const p=join(mockBin,b);writeFileSync(p,`#!/bin/sh\n# ${MOCK_MARKER}\nexit 97\n`);chmodSync(p,0o755);}
 const worker=fileURLToPath(new URL('../src/claw/provider-worker.js',import.meta.url));
 const cli=(body:string)=>{const p=join(root,'cli-'+Math.random().toString(36).slice(2)+'.cjs');writeFileSync(p,body);return p;};
 const GOOD=`// ${MOCK_MARKER}\nconst fs=require('fs'),cp=require('child_process');\ncp.spawn('sleep',['5'],{stdio:'ignore'});cp.spawn('sh',['-c','true']);const m=/a/.exec('a');\n`;
 const env=(script?:string):NodeJS.ProcessEnv=>script?{ORCHESTRATOR_MOCK_SCRIPT:script}:{};
 assertRealWorkerWithMockCli(worker,env(cli(GOOD)),mockBin);// accepted: a regex .exec() is not a process launch
 refuses(()=>assertRealWorkerWithMockCli(worker,env(),mockBin),/ORCHESTRATOR_MOCK_SCRIPT is not set/);
 refuses(()=>assertRealWorkerWithMockCli(join(root,'other-worker.js'),env(cli(GOOD)),mockBin),/does not exist/);
 const other=join(root,'worker.js');writeFileSync(other,'x');refuses(()=>assertRealWorkerWithMockCli(other,env(cli(GOOD)),mockBin),/not this repository's provider-worker/);
 refuses(()=>assertRealWorkerWithMockCli(worker,env(cli("const fs=require('fs');\n")),mockBin),/not marked as a mock/);
 refuses(()=>assertRealWorkerWithMockCli(worker,env(join(root,'missing.cjs')),mockBin),/does not exist/);
 for(const [why,extra,re] of [
  ['a real provider binary',`cp.spawn('claude',['-p','x']);`,/claude\(\?|spawn\(claude/],['execSync',`cp.execSync('curl https://x');`,/execSync/],['spawnSync',`cp.spawnSync('sh',['-c','x']);`,/spawnSync/],['fork',`cp.fork('x');`,/fork/],
  ['network module',`require('net');`,/requires "net"/],['http module',`require('https');`,/requires "https"/],['a second child_process reference',`const c2=require('child_process');`,/exactly once/],['an import',`import('x');`,/must not import/],
 ] as [string,string,RegExp][])refuses(()=>assertRealWorkerWithMockCli(worker,env(cli(GOOD+extra)),mockBin),re);
 // a stub that is not a marked mock
 writeFileSync(join(mockBin,'claude'),'#!/bin/sh\nexec /usr/bin/true\n');refuses(()=>assertRealWorkerWithMockCli(worker,env(cli(GOOD)),mockBin),/not a marked mock/);
});
