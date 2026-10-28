import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTaskWorkspace,baselineManifest,workspaceManifest,mergeTaskWorkspace,updateTaskWorkspace,discardTaskWorkspace,isWorkspaceTemporary} from '../src/execution/task-workspace.js';
import {manifest} from '../src/execution/checkpoints.js';
import {harness} from './hardening-helpers.js';

function fixture(){const root=mkdtempSync(join(tmpdir(),'task-workspace-'));const canonical=join(root,'repo');const data=join(root,'state');mkdirSync(canonical);writeFileSync(join(canonical,'README.md'),'before\n');writeFileSync(join(canonical,'source.ts'),'const x=1;\n');return {root,canonical,data};}

test('task workspace isolates writes and merges only after verification',t=>{
 const f=fixture();t.after(()=>rmSync(f.root,{recursive:true,force:true}));
 const w=createTaskWorkspace({dataDir:f.data,taskId:'t1',canonicalRoot:f.canonical,canonicalCwd:f.canonical,baselineFingerprint:'baseline',baselineManifest:manifest(f.canonical)});
 writeFileSync(join(w.project,'source.ts'),'const x=2;\n');mkdirSync(join(w.project,'.build'));writeFileSync(join(w.project,'.build','foo.js'),'temporary');
 assert.equal(readFileSync(join(f.canonical,'source.ts'),'utf8'),'const x=1;\n');
 const m=mergeTaskWorkspace(updateTaskWorkspace(w,'verified'),{baseline:baselineManifest(w),current:manifest(f.canonical),workspace:workspaceManifest(w),allowed:p=>p==='source.ts',temporary:p=>isWorkspaceTemporary(p)});
 assert.deepEqual(m.changed,['source.ts']);assert.deepEqual(m.ignored,['.build/foo.js']);assert.equal(readFileSync(join(f.canonical,'source.ts'),'utf8'),'const x=2;\n');
});

test('failed task discards private workspace and leaves canonical unchanged',t=>{
 const f=fixture();t.after(()=>rmSync(f.root,{recursive:true,force:true}));
 const w=createTaskWorkspace({dataDir:f.data,taskId:'t2',canonicalRoot:f.canonical,canonicalCwd:f.canonical,baselineFingerprint:'baseline',baselineManifest:manifest(f.canonical)});
 writeFileSync(join(w.project,'source.ts'),'partial\n');discardTaskWorkspace(w,'timeout');
 assert.equal(readFileSync(join(f.canonical,'source.ts'),'utf8'),'const x=1;\n');assert.equal(existsSync(w.root),false);
});

test('canonical drift blocks the merge before any write',t=>{
 const f=fixture();t.after(()=>rmSync(f.root,{recursive:true,force:true}));
 const w=createTaskWorkspace({dataDir:f.data,taskId:'t3',canonicalRoot:f.canonical,canonicalCwd:f.canonical,baselineFingerprint:'baseline',baselineManifest:manifest(f.canonical)});
 writeFileSync(join(w.project,'source.ts'),'task\n');writeFileSync(join(f.canonical,'source.ts'),'human\n');
 assert.throws(()=>mergeTaskWorkspace(updateTaskWorkspace(w,'verified'),{baseline:baselineManifest(w),current:manifest(f.canonical),workspace:workspaceManifest(w),allowed:p=>p==='source.ts'}),/Canonical project changed/);
 assert.equal(readFileSync(join(f.canonical,'source.ts'),'utf8'),'human\n');
});

test('coordinator executes the writer in the task workspace and merges only after checks',async t=>{
 const h=harness(t,{nodes:[{key:'a',goal:'Update source',scopes:['input.txt'],readOnly:false}],nodeText:(_p)=>'done'});
 const id=h.store.submit('Update the source',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');
 assert.ok(h.store.events(id).some((e:any)=>e.type==='workspace_created'));
 assert.ok(h.store.events(id).some((e:any)=>e.type==='workspace_merged'));
 assert.equal(existsSync(join(h.data,'task-workspaces',id)),false);
});
