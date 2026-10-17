import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const helper=fileURLToPath(new URL('../../scripts/orchestrator-admin.py',import.meta.url));
function run(args:string[],env:NodeJS.ProcessEnv=process.env){const result=spawnSync('/usr/bin/python3',['-I',helper,...args],{encoding:'utf8',timeout:5000,env});assert.equal(result.error,undefined);return {code:result.status,value:JSON.parse(result.stdout)};}
test('admin backend rejects arbitrary operations, extra args and package names',()=>{
 for(const args of [[],['shell'],['doctor','--help'],['install-build-deps','curl'],['install-build-deps;id']]){const r=run(args);assert.equal(r.code,64);assert.equal(r.value.status,'BLOCKED');}
});
test('admin doctor reports actual root authority without secrets',()=>{
 const r=run(['doctor'],{...process.env,PYTHONPATH:'/definitely/untrusted',PYTHONHOME:'/definitely/untrusted',API_KEY:'test-secret-must-not-appear'});
 assert.equal(r.code,process.geteuid?.()===0?0:77);assert.equal(r.value.root,process.geteuid?.()===0);assert.equal(JSON.stringify(r.value).includes('test-secret'),false);
});
test('admin dependency installation refuses nonroot before invoking package manager',{skip:process.geteuid?.()===0},()=>{
 const r=run(['install-build-deps']);assert.equal(r.code,77);assert.equal(r.value.status,'BLOCKED');
});
test('admin source restricts executable, environment, packages and interpreter',()=>{
 const source=readFileSync(helper,'utf8');assert.ok(source.startsWith('#!/usr/bin/python3 -I\n'));
 assert.match(source,/arguments = \["\/usr\/bin\/apt-get"/);assert.match(source,/env=ENVIRONMENT/);assert.match(source,/os\.O_NOFOLLOW/);assert.match(source,/process\.wait\(timeout=900\)/);
 assert.doesNotMatch(source,/shell=True|os\.system|os\.environ|eval\(/);
});

test('admin installer rejects user-owned files and symlinks while accepting safe root-owned metadata',()=>{
 const installer=fileURLToPath(new URL('../../scripts/install-admin.py',import.meta.url));
 const code="import importlib.util,pathlib,sys,tempfile,os; s=importlib.util.spec_from_file_location('installer',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);p=pathlib.Path(tempfile.mkdtemp())/'helper';p.write_text('x');p.chmod(0o755);assert not m.safe_regular(p,0o755) if os.geteuid()!=0 else m.safe_regular(p,0o755);assert m.safe_directory(pathlib.Path('/usr/local'));q=p.with_name('link');q.symlink_to('/usr/bin/id');assert not m.safe_regular(q,0o755);q.unlink();p.unlink();p.parent.rmdir();print('metadata guarded')";
 const r=spawnSync('/usr/bin/python3',['-I','-c',code,installer],{encoding:'utf8',timeout:5000});assert.equal(r.status,0);assert.match(r.stdout,/metadata guarded/);
});
