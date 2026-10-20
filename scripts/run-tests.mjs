// Test runner. Tests that start workers (*.isolated.test.js) run in a user+network namespace with no network egress; everything else runs normally.
// If the isolated namespace cannot be created the isolated tests FAIL (they are never run unisolated and never skipped silently).
import {readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
const src='tests',out='dist/tests';
const names=readdirSync(src).filter(f=>f.endsWith('.test.ts')).map(f=>f.replace(/\.ts$/,'.js')).sort();// from the sources, so stale compiled files are never run
const isolated=names.filter(f=>f.endsWith('.isolated.test.js')).map(f=>join(out,f));
const normal=names.filter(f=>!f.endsWith('.isolated.test.js')).map(f=>join(out,f));
let failed=false;
const a=spawnSync(process.execPath,['--test',...normal],{stdio:'inherit'});if(a.status!==0)failed=true;
if(isolated.length){
 console.log(`\n# isolated group (${isolated.length} files): user + network namespace, no egress`);
 const uid=process.getuid(),gid=process.getgid();
 const b=spawnSync('unshare',['--user',`--map-user=${uid}`,`--map-group=${gid}`,'--net',process.execPath,'--test',...isolated],{stdio:'inherit'});
 if(b.error){console.error('FAILED: cannot create the isolated namespace for the worker tests ('+b.error.message+'); they are not run unisolated');failed=true;}
 else if(b.status!==0)failed=true;
}
process.exit(failed?1:0);
