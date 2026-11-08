import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';

test('model registry preserves the existing catalog on migration and disables later discoveries by default',t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-model-registry-'));const store=new Store(join(dir,'state.sqlite3'));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 store.syncModelCatalog([{provider:'codex',model:'gpt-6-sol',supported:true},{provider:'antigravity',model:'claude-sonnet-4-6',supported:false}]);
 assert.equal(store.modelPreferences().find(m=>m.model==='gpt-6-sol')?.enabled,1,'pre-existing supported model remains available');
 assert.equal(store.modelPreferences().find(m=>m.model==='claude-sonnet-4-6')?.enabled,0,'catalog-only model is not enabled');
 assert.deepEqual(store.disabledModelKeys(),[],'unsupported entries are not routing candidates regardless of enablement state');
 assert.equal(store.setModelEnabled('antigravity','claude-sonnet-4-6',true),false,'unsupported adapter entry cannot be enabled');
 assert.equal(store.setModelEnabled('codex','gpt-6-sol',false),true);
 store.syncModelCatalog([{provider:'codex',model:'gpt-6-sol',supported:true},{provider:'codex',model:'gpt-6-new',supported:true}]);
 assert.equal(store.modelPreferences().find(m=>m.model==='gpt-6-sol')?.enabled,0,'refresh preserves the user setting');
 assert.equal(store.modelPreferences().find(m=>m.model==='gpt-6-new')?.enabled,0,'newly discovered models start disabled');
 assert.deepEqual(store.disabledModelKeys().sort(),['codex:gpt-6-new','codex:gpt-6-sol']);
});

test('an empty first CLI discovery still closes the baseline window for later discoveries',t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-model-empty-'));const store=new Store(join(dir,'state.sqlite3'));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 store.syncModelCatalog([]);store.syncModelCatalog([{provider:'codex',model:'gpt-new',supported:true}]);
 assert.deepEqual(store.disabledModelKeys(),['codex:gpt-new']);
});
