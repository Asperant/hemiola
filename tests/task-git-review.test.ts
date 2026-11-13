import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../src/queue/task-store.js';
import {capturePin} from '../src/execution/git-pin.js';
import {GitManager} from '../src/execution/git-manager.js';
import {taskDiff,revertTaskCommit} from '../src/panel/task-git-review.js';

function fixture(t:any){
 const dir=mkdtempSync(join(tmpdir(),'repo-fixture-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const repo=join(dir,'repo');mkdirSync(repo);const run=(args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 run(['init','--quiet']);run(['config','user.name','Test User']);run(['config','user.email','test@example.invalid']);
 writeFileSync(join(repo,'README.md'),'base\n');run(['add','.']);run(['commit','--quiet','-m','base']);const pin=capturePin(repo);
 mkdirSync(join(repo,'src'));writeFileSync(join(repo,'src','change.ts'),'export const value = 2;\n');writeFileSync(join(repo,'.env'),'TOKEN=should-not-appear\n');mkdirSync(join(repo,'.github/workflows'),{recursive:true});writeFileSync(join(repo,'.github/workflows/ci.yml'),'secret workflow details\n');
 run(['add','.']);run(['commit','--quiet','-m','task changes']);const commit=run(['rev-parse','HEAD']);
 const store=new Store(join(dir,'state.sqlite3'));t.after(()=>store.close());const id=store.submit('task',repo);
 store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('COMPLETED',JSON.stringify({commit,gitPin:pin}),id);
 return {repo,dir,run,store,id,commit};
}

test('task diff is bounded to visible paths and safe revert creates a new commit',t=>{
 const f=fixture(t);const d=taskDiff(f.store,f.id);
 assert.equal(d.commit,f.commit);assert.equal(d.revertAvailable,true);assert.deepEqual(d.files,['src/change.ts']);
 assert.match(d.patch,/export const value = 2/);assert.doesNotMatch(d.patch,/TOKEN=|secret workflow/);assert.equal(d.omittedFiles,2);
 const result=revertTaskCommit(f.store,f.id,{expectCommit:f.commit,expectHead:d.head});
 assert.equal(result.status,'reverted');assert.notEqual(result.revertCommit,f.commit);assert.equal(existsSync(join(f.repo,'src/change.ts')),false);
 assert.equal(f.run(['status','--porcelain']), '');assert.ok(f.store.events(f.id).some((e:any)=>e.type==='task_git_reverted'));
 assert.throws(()=>revertTaskCommit(f.store,f.id,{expectCommit:f.commit,expectHead:result.revertCommit}),/güncel değil/);
});

test('blocked task diff shows only safe worktree paths and keeps user-dirty baseline files out',t=>{
 const f=fixture(t);writeFileSync(join(f.repo,'user.txt'),'user baseline\n');const manager=new GitManager(f.repo,join(f.dir,'backup'),capturePin(f.repo));const baseline=manager.snapshot();
 writeFileSync(join(f.repo,'src','change.ts'),'export const value = 3;\n');writeFileSync(join(f.repo,'new.ts'),'export const fresh = true;\n');
 writeFileSync(join(f.repo,'.env'),'TOKEN=private-current\n');
 const id=f.store.submit('blocked task',f.repo);f.store.patch(id,'BLOCKED',{gitPin:capturePin(f.repo),baseline});
 const d=taskDiff(f.store,id);
 assert.equal(d.commit,null);assert.equal(d.source,'working_tree');assert.equal(d.revertAvailable,false);
 assert.deepEqual(d.files.map((x:any)=>x.path).sort(),['new.ts','src/change.ts']);
 assert.match(d.patch,/export const value = 3/);assert.match(d.patch,/export const fresh = true/);
 assert.doesNotMatch(d.patch,/user baseline|private-current|\.env/);
 assert.equal(readFileSync(join(f.repo,'user.txt'),'utf8'),'user baseline\n');
});

test('dirty user files and stale heads refuse revert without changing user data',t=>{
 const f=fixture(t);writeFileSync(join(f.repo,'user.txt'),'keep me\n');const dirty=taskDiff(f.store,f.id);
 assert.equal(dirty.revertAvailable,false);assert.match(dirty.revertReason||'',/commit edilmemiş/);
 assert.match(dirty.revertReason||'',/\(user\.txt\)/,'the reason names the files that block it');assert.match(dirty.revertReason||'',/önce onları commit edin veya geri alın/,'and says what to do');
 assert.throws(()=>revertTaskCommit(f.store,f.id,{expectCommit:f.commit,expectHead:f.commit}),/commit edilmemiş/);
 assert.equal(readFileSync(join(f.repo,'user.txt'),'utf8'),'keep me\n');assert.equal(f.run(['rev-parse','HEAD']),f.commit);
});
