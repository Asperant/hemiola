import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {execFileSync} from 'node:child_process';
const cases=[];
for(let i=0;i<2;i++){
 const cwd=mkdtempSync(join(tmpdir(),'orchestrator-e2e-'));
 execFileSync('git',['init','-q'],{cwd});execFileSync('git',['config','user.name','Orchestrator Test'],{cwd});execFileSync('git',['config','user.email','orchestrator@localhost'],{cwd});
 writeFileSync(join(cwd,'package.json'),JSON.stringify({name:'e2e-fixture',version:'1.0.0',scripts:{test:'node check.cjs'}}));
 writeFileSync(join(cwd,'check.cjs'),"const fs=require('node:fs');const assert=require('node:assert/strict');assert.equal(fs.readFileSync('cwd.txt','utf8').trim(),process.cwd());console.log('independent cwd check passed');\n");
 execFileSync('git',['add','.'],{cwd});execFileSync('git',['commit','-qm','fixture baseline'],{cwd});
 const prompt='Create only cwd.txt containing the absolute current working directory followed by a newline. Do not modify package.json or check.cjs. Run npm test. Final answer must be exactly E2E_OK with no markdown or explanation.';
 const receipt=JSON.parse(execFileSync('/home/user/.local/bin/orchestrator',[prompt,'--detach'],{cwd,encoding:'utf8'}));cases.push({cwd,id:receipt.id});
}
writeFileSync('reports/evidence/e2e-cases.json',JSON.stringify(cases,null,2));console.log(JSON.stringify(cases));
