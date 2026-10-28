import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scratchUsage,cleanupScratch} from '../src/coordinator.js';

const fixture=(t:any)=>{const root=mkdtempSync(join(tmpdir(),'orchestrator-scratch-symlink-'));t.after(()=>cleanupScratch(root));return root;};

test('scratch accepts safe internal tool symlinks without dereferencing or counting the target twice',t=>{
 const root=fixture(t);mkdirSync(join(root,'bin'));writeFileSync(join(root,'bin','tsc-real'),'tool');symlinkSync('tsc-real',join(root,'bin','tsc'));
 const usage=scratchUsage(root);assert.equal(usage.ok,true);assert.equal(usage.files,1);assert.equal(usage.bytes,4);
});

test('scratch accepts an internal relative symlink but rejects dangling and traversal links',t=>{
 const root=fixture(t);writeFileSync(join(root,'artifact'),'x');mkdirSync(join(root,'nested'));symlinkSync('../artifact',join(root,'nested','internal'));
 assert.equal(scratchUsage(root).ok,true);
 const outside=mkdtempSync(join(tmpdir(),'orchestrator-scratch-escape-'));t.after(()=>cleanupScratch(outside));writeFileSync(join(outside,'x'),'x');
 symlinkSync(join('..','..',outside.slice(tmpdir().length+1),'x'),join(root,'nested','escape'));assert.match(scratchUsage(root).reason??'',/leaves scratch/);
 symlinkSync('../missing',join(root,'dangling'));assert.match(scratchUsage(root).reason??'',/dangling/);
});

test('scratch rejects links to outside, credentials, project and .git targets fail closed',t=>{
 const root=fixture(t);const outside=mkdtempSync(join(tmpdir(),'orchestrator-scratch-outside-'));t.after(()=>cleanupScratch(outside));
 writeFileSync(join(outside,'secret'),'s');mkdirSync(join(outside,'.git'));writeFileSync(join(outside,'.git','config'),'x');
 symlinkSync(join(outside,'secret'),join(root,'escape'));assert.match(scratchUsage(root).reason??'',/leaves scratch/);
 const protectedRoot=fixture(t);mkdirSync(join(protectedRoot,'.git'));writeFileSync(join(protectedRoot,'.git','config'),'x');symlinkSync('.git/config',join(protectedRoot,'git-config'));
 assert.match(scratchUsage(protectedRoot).reason??'',/protected/);
});

test('scratch cleanup removes links themselves and never follows their targets',t=>{
 const root=fixture(t);const outside=mkdtempSync(join(tmpdir(),'orchestrator-scratch-cleanup-'));t.after(()=>cleanupScratch(outside));
 const target=join(outside,'keep.txt');writeFileSync(target,'keep');symlinkSync(target,join(root,'tool'));
 cleanupScratch(root);assert.equal(existsSync(target),true);assert.equal(readFileSync(target,'utf8'),'keep');
});

