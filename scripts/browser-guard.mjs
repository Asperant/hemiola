import {readFileSync} from 'node:fs';

const fail=message=>{console.error(`Browser isolation check failed: ${message}`);process.exit(78);};
try{
 const row=readFileSync('/proc/self/cgroup','utf8').split('\n').find(line=>line.startsWith('0::'));
 if(!row)fail('no cgroup v2 membership');
 const path=`/sys/fs/cgroup${row.slice(3)}`;
 const limit=name=>Number(readFileSync(`${path}/${name}`,'utf8').trim());
 const status=readFileSync('/proc/self/status','utf8');
 const cpus=status.match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]?.trim();
 if(limit('memory.max')!==2*1024**3)fail('memory cap missing');
 if(limit('memory.swap.max')!==512*1024**2)fail('swap cap missing');
 if(limit('pids.max')!==128)fail('process cap missing');
 if(!/^\d+$/.test(cpus||''))fail(`single-CPU affinity missing (${cpus||'unknown'})`);
}catch(error){fail(error.message||String(error));}
