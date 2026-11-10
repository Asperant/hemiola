import {readFileSync} from 'node:fs';
import {getPriority} from 'node:os';
import {BROWSER_LIMITS} from './browser-preflight.mjs';

const fail=message=>{console.error(`Browser isolation check failed: ${message}`);process.exit(78);};
try{
 const row=readFileSync('/proc/self/cgroup','utf8').split('\n').find(line=>line.startsWith('0::'));
 if(!row)fail('no cgroup v2 membership');
 const path=`/sys/fs/cgroup${row.slice(3)}`;
 const limit=name=>Number(readFileSync(`${path}/${name}`,'utf8').trim());
 const status=readFileSync('/proc/self/status','utf8');
 const cpus=status.match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]?.trim();
 if(limit('memory.max')!==BROWSER_LIMITS.memoryMaxBytes)fail('memory cap missing');
 if(limit('memory.swap.max')!==BROWSER_LIMITS.memorySwapMaxBytes)fail('swap cap missing');
 if(limit('pids.max')!==BROWSER_LIMITS.tasksMax)fail('task cap missing');
 if(!/^\d+$/.test(cpus||''))fail(`single-CPU affinity missing (${cpus||'unknown'})`);
 if(getPriority()!==BROWSER_LIMITS.cpuNice)fail(`low CPU priority missing (expected nice ${BROWSER_LIMITS.cpuNice})`);
}catch(error){fail(error.message||String(error));}
