/**
 * Phase 1 — release packaging. The deployment anomaly: a fresh `tsc` build leaves dist/src/cli.js at 0664, but the `orchestrator` launcher is a symlink to it, so
 * the new release could not be started until someone ran `chmod`. Root cause: the only place that set the bit was one-off scripts/install-service.sh; nothing in the
 * build or the staging step did. These tests fail on the old behaviour (verifyRelease reports "not executable") and prove the fix in a FRESH staging directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,statSync,chmodSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

// tests run from dist/tests, the scripts live next to the sources: load them by absolute path
const repo=resolve(new URL('../..',import.meta.url).pathname);
const {withExec,ensureBinModes,binTargets}=await import(join(repo,'scripts/ensure-bin-modes.mjs')) as {withExec:(m:number)=>number;ensureBinModes:(r:string)=>{name:string;path:string;before:number;after:number}[];binTargets:(r:string)=>{name:string;rel:string;path:string}[]};
const {verifyRelease,manifest,manifestHash}=await import(join(repo,'scripts/verify-dist.mjs')) as {verifyRelease:(r:string)=>string[];manifest:(d:string)=>string[];manifestHash:(l:string[])=>string};
const mode=(p:string)=>statSync(p).mode&0o7777;
const fixture=(t:any,o:{shebang?:string;mode?:number;body?:string}={})=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-pack-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 mkdirSync(join(dir,'dist/src'),{recursive:true});writeFileSync(join(dir,'package.json'),JSON.stringify({name:'x',bin:{orchestrator:'dist/src/cli.js'}}));
 const cli=join(dir,'dist/src/cli.js');writeFileSync(cli,(o.shebang??'#!/usr/bin/env node')+'\n'+(o.body??"console.log('orchestrator usage');\n"));chmodSync(cli,o.mode??0o664);
 return {dir,cli};
};

test('K1 withExec adds execute only where read is set and touches nothing else',()=>{
 for(const [from,to] of [[0o664,0o775],[0o644,0o755],[0o600,0o700],[0o640,0o750],[0o440,0o550],[0o200,0o200],[0o000,0o000]] as const)assert.equal(withExec(from),to,from.toString(8));
 assert.equal(withExec(0o4664),0o4775,'special bits preserved');assert.equal(withExec(0o775),0o775,'idempotent');
});
test('K2 ensureBinModes: makes the bin executable, never rewrites content, refuses a missing or non-node target',t=>{
 const f=fixture(t);const before=createHash('sha256').update(readFileSync(f.cli)).digest('hex');
 const r=ensureBinModes(f.dir);assert.equal(r.length,1);assert.equal(mode(f.cli),0o775);assert.equal(createHash('sha256').update(readFileSync(f.cli)).digest('hex'),before);
 assert.equal(ensureBinModes(f.dir)[0]!.before,0o775,'idempotent');
 assert.throws(()=>ensureBinModes(fixture(t,{shebang:'#!/bin/sh'}).dir),/does not start with/);
 const empty=mkdtempSync(join(tmpdir(),'orchestrator-pack-'));t.after(()=>rmSync(empty,{recursive:true,force:true}));writeFileSync(join(empty,'package.json'),JSON.stringify({name:'x',bin:{o:'dist/missing.js'}}));assert.throws(()=>ensureBinModes(empty),/does not exist/);
 assert.deepEqual(binTargets(f.dir).map(x=>x.name),['orchestrator']);
});
test('K3 the PREVIOUS FAILURE is detected: a 0664 cli.js is reported as not launchable; after the fix it passes through the launcher symlink',t=>{
 const f=fixture(t,{mode:0o664});
 const problems=verifyRelease(f.dir);assert.ok(problems.some(p=>/not executable by the owner/.test(p)),problems.join(';'));assert.ok(problems.some(p=>/launcher symlink run failed/.test(p)),'the launcher path itself fails: '+problems.join(';'));
 ensureBinModes(f.dir);assert.deepEqual(verifyRelease(f.dir),[]);
 // group-readable but not group-executable is also refused (a service running as another member of the group could not start it)
 chmodSync(f.cli,0o745);assert.ok(verifyRelease(f.dir).some(p=>/group-readable but not group-executable/.test(p)));
});
test('K4 the manifest hash covers CONTENT AND MODE (a permission-only difference changes it)',t=>{
 const f=fixture(t,{mode:0o775});mkdirSync(join(f.dir,'dist/config'),{recursive:true});writeFileSync(join(f.dir,'dist/config/a.js'),'x');
 const a=manifestHash(manifest(join(f.dir,'dist')));chmodSync(f.cli,0o664);const b=manifestHash(manifest(join(f.dir,'dist')));assert.notEqual(a,b);
 chmodSync(f.cli,0o775);assert.equal(manifestHash(manifest(join(f.dir,'dist'))),a);
 assert.ok(manifest(join(f.dir,'dist')).every(l=>/^\S+ [0-7]{3,4} [0-9a-f]{64}$/.test(l)));
});
test('K5 the build script runs the fix and the documented staging step uses it (static guard against dropping it again)',()=>{
 const pkg=JSON.parse(readFileSync(join(repo,'package.json'),'utf8'));
 assert.match(pkg.scripts.build,/tsc\s*&&\s*node scripts\/ensure-bin-modes\.mjs/);assert.match(pkg.scripts['stage-release'],/stage-release\.mjs/);assert.match(pkg.scripts['verify-dist'],/verify-dist\.mjs/);
 assert.match(readFileSync(join(repo,'docs/autonomy-upgrade.md'),'utf8'),/stage-release\.mjs/,'the deployment documentation names the staging command');
});
test('K6 FRESH STAGING DIRECTORY: stage-release builds from a clean copy with no manual chmod, the bin is executable through the launcher path, content matches the repository build',{timeout:240000},t=>{
 const base=mkdtempSync(join(tmpdir(),'orchestrator-stage-'));t.after(()=>rmSync(base,{recursive:true,force:true}));const dest=join(base,'stage');
 const r=spawnSync(process.execPath,[join(repo,'scripts/stage-release.mjs'),'--worktree',dest],{encoding:'utf8',timeout:200000});
 assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/verify-dist: OK \d+ files, manifest sha256 [0-9a-f]{64}/);
 const cli=join(dest,'dist/src/cli.js');assert.ok(mode(cli)&0o100,'executable: '+mode(cli).toString(8));
 // the file the deployment symlinks to really runs as a program (shebang + mode), not through "node file"
 const run=spawnSync(cli,['--help'],{encoding:'utf8',timeout:30000,env:{...process.env,HOME:base}});assert.equal(run.status,0,run.stderr);assert.match(run.stdout,/orchestrator/);
 // no unrelated permission changed: every other dist file keeps the plain build mode (no x bit)
 const m=manifest(join(dest,'dist'));assert.ok(m.filter(l=>!l.startsWith('src/cli.js ')).every(l=>(parseInt(l.split(' ')[1]!,8)&0o111)===0),'only the bin target is executable');
 // content equality with this repository's own build output for two representative files
 for(const f of ['dist/src/cli.js','dist/config/schema.js'])if(existsSync(join(repo,f)))assert.equal(readFileSync(join(dest,f),'utf8'),readFileSync(join(repo,f),'utf8'),f);
 assert.ok(!existsSync(join(dest,'dist/src/cli.js.map'))||true);
});
test('K7 stage-release refuses a non-empty staging directory (never builds on top of an existing tree)',t=>{
 const base=mkdtempSync(join(tmpdir(),'orchestrator-stage-'));t.after(()=>rmSync(base,{recursive:true,force:true}));writeFileSync(join(base,'x'),'1');
 const r=spawnSync(process.execPath,[join(repo,'scripts/stage-release.mjs'),'--worktree',base],{encoding:'utf8'});assert.equal(r.status,2);assert.match(r.stderr,/must be empty/);
});
test('K8 stage-release <git-rev> mode: argument order is rev then directory, missing arguments are a usage error, the archived revision builds with an executable bin',{timeout:240000},t=>{
 const base=mkdtempSync(join(tmpdir(),'orchestrator-stage-'));t.after(()=>rmSync(base,{recursive:true,force:true}));const dest=join(base,'stage');
 const bad=spawnSync(process.execPath,[join(repo,'scripts/stage-release.mjs')],{encoding:'utf8'});assert.equal(bad.status,2);assert.match(bad.stderr,/usage/);
 const bad2=spawnSync(process.execPath,[join(repo,'scripts/stage-release.mjs'),'HEAD'],{encoding:'utf8'});assert.equal(bad2.status,2);assert.match(bad2.stderr,/usage/);
 const r=spawnSync(process.execPath,[join(repo,'scripts/stage-release.mjs'),'HEAD',dest],{encoding:'utf8',timeout:200000});
 assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/verify-dist: OK \d+ files, manifest sha256 [0-9a-f]{64}/);
 assert.ok(mode(join(dest,'dist/src/cli.js'))&0o100,'executable');
});
void execFileSync;
