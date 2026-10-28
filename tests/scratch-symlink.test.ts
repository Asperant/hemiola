import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scratchUsage,cleanupScratch} from '../src/coordinator.js';

const fixture=(t:any)=>{const root=mkdtempSync(join(tmpdir(),'orchestrator-scratch-symlink-'));t.after(()=>cleanupScratch(root));return root;};

// Scratch is disposable: its activity is OBSERVED (files, bytes) and can never fail a call.
test('scratch observation counts regular files only: internal tool symlinks are not followed or counted twice',t=>{
 const root=fixture(t);mkdirSync(join(root,'bin'));writeFileSync(join(root,'bin','tsc-real'),'tool');symlinkSync('tsc-real',join(root,'bin','tsc'));
 const usage=scratchUsage(root);assert.equal(usage.files,1);assert.equal(usage.bytes,4);assert.equal(usage.truncated,false);
});

test('scratch with dangling, traversal, outside, credential and .git links is simply observed: nothing throws, nothing is followed',t=>{
 const root=fixture(t);const outside=mkdtempSync(join(tmpdir(),'orchestrator-scratch-escape-'));t.after(()=>cleanupScratch(outside));
 writeFileSync(join(outside,'secret'),'s');mkdirSync(join(outside,'.git'));writeFileSync(join(outside,'.git','config'),'x');mkdirSync(join(root,'nested'));writeFileSync(join(root,'artifact'),'x');
 symlinkSync(join(outside,'secret'),join(root,'escape'));symlinkSync('../missing',join(root,'dangling'));symlinkSync(join(outside,'.git','config'),join(root,'git-config'));symlinkSync('../artifact',join(root,'nested','internal'));
 const usage=scratchUsage(root);assert.deepEqual({files:usage.files,bytes:usage.bytes},{files:1,bytes:1});
});

test('scratch sockets and a tree larger than the old size/file limits do not matter; the walk itself is bounded',async t=>{
 const root=fixture(t);const sock=join(root,'dev.sock');const server=createServer();await new Promise<void>(r=>server.listen(sock,r));t.after(()=>server.close());
 mkdirSync(join(root,'many'));for(let i=0;i<600;i++)writeFileSync(join(root,'many',`f${i}`),'x');
 const usage=scratchUsage(root);assert.equal(usage.files,600,'the socket is not a counted file, and 600 files (more than the former limit of 512) are only observed');assert.equal(usage.truncated,false);
 assert.deepEqual(scratchUsage(join(root,'does-not-exist')),{files:0,bytes:0,truncated:false},'an unreadable directory is not an error');
});

test('scratch cleanup removes links themselves and never follows their targets',t=>{
 const root=fixture(t);const outside=mkdtempSync(join(tmpdir(),'orchestrator-scratch-cleanup-'));t.after(()=>cleanupScratch(outside));
 const target=join(outside,'keep.txt');writeFileSync(target,'keep');symlinkSync(target,join(root,'tool'));
 cleanupScratch(root);assert.equal(existsSync(target),true);assert.equal(readFileSync(target,'utf8'),'keep');
});
