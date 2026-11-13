// Test runner. Tests that start workers (*.isolated.test.js) run in a user+network namespace with no network egress.
// If the isolated namespace cannot be created the isolated tests FAIL (they are never run unisolated and never skipped silently).
import {readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {withWorkspaceTestLock} from './test-lock.mjs';

const status=await withWorkspaceTestLock(async()=>{
 const build=spawnSync('npm',['run','build'],{stdio:'inherit'});
 if(build.error||build.status!==0)return build.status??1;
 const src='tests',out='dist/tests';
 const names=readdirSync(src).filter(f=>f.endsWith('.test.ts')).map(f=>f.replace(/\.ts$/,'.js')).sort();// from the sources, so stale compiled files are never run
 const isolated=names.filter(f=>f.endsWith('.isolated.test.js')).map(f=>join(out,f));
 const normal=names.filter(f=>!f.endsWith('.isolated.test.js')&&f!=='console-browser.test.js'&&f!=='console-firefox.test.js').map(f=>join(out,f));
 if(names.includes('console-browser.test.js'))console.log('# browser suites (Chromium, Firefox) are excluded here: they run under the cgroup guard via `npm run test:browser` (BROWSER_SUITE=console-firefox for Firefox)');
 const a=spawnSync(process.execPath,['--test','--test-concurrency=1',...normal],{stdio:'inherit'});
 if(a.error||a.status!==0)return a.status??1;
 if(isolated.length){
  console.log(`\n# isolated group (${isolated.length} files): user + network namespace, no egress`);
  const uid=process.getuid(),gid=process.getgid();
  const b=spawnSync('unshare',['--user',`--map-user=${uid}`,`--map-group=${gid}`,'--net',process.execPath,'--test','--test-concurrency=1',...isolated],{stdio:'inherit'});
  if(b.error){console.error('FAILED: cannot create the isolated namespace for the worker tests ('+b.error.message+'); they are not run unisolated');return 1;}
  if(b.status!==0)return b.status??1;
 }
 return 0;
});
process.exitCode=status;
