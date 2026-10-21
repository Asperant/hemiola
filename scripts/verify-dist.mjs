#!/usr/bin/env node
// Verifies a built release directory the way the deployment uses it, and prints a manifest whose hash covers CONTENT AND MODE of every file:
//  1. every package.json `bin` target exists, starts with the node shebang and is executable;
//  2. it runs through a symlink (the documented launcher path ~/.local/bin/orchestrator -> dist/src/cli.js) and answers --help;
//  3. the manifest hash (sorted "path mode sha256" lines) is printed so two builds can be compared byte AND permission exact.
// usage: node scripts/verify-dist.mjs <releaseRoot> [--manifest]      exit 1 on any failure
import {createHash} from 'node:crypto';
import {lstatSync,mkdtempSync,readdirSync,readFileSync,rmSync,symlinkSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {binTargets} from './ensure-bin-modes.mjs';

export function manifest(dist){
 const lines=[];
 const walk=(d)=>{for(const e of readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){const p=join(d,e.name);if(e.isDirectory())walk(p);else if(e.isFile()){const st=lstatSync(p);lines.push(`${relative(dist,p)} ${(st.mode&0o7777).toString(8)} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`);}}};
 walk(dist);return lines;
}
export const manifestHash=(lines)=>createHash('sha256').update(lines.join('\n')).digest('hex');
export function verifyRelease(root){
 const problems=[];const targets=binTargets(root);
 if(!targets.length)problems.push('package.json declares no bin');
 for(const t of targets){
  if(!existsSync(t.path)){problems.push(`${t.rel}: missing`);continue;}
  const st=lstatSync(t.path);
  if(!/^#!\/usr\/bin\/env node\s*$/.test(readFileSync(t.path,'utf8').split('\n',1)[0]))problems.push(`${t.rel}: no node shebang`);
  if((st.mode&0o100)===0)problems.push(`${t.rel}: not executable by the owner (mode ${(st.mode&0o777).toString(8)})`);
  if((st.mode&0o040)&&!(st.mode&0o010))problems.push(`${t.rel}: group-readable but not group-executable (mode ${(st.mode&0o777).toString(8)})`);
  const tmp=mkdtempSync(join(tmpdir(),'verify-dist-'));
  try{symlinkSync(t.path,join(tmp,t.name));const r=spawnSync(join(tmp,t.name),['--help'],{encoding:'utf8',timeout:30000,env:{...process.env,HOME:tmp}});
   if(r.status!==0)problems.push(`${t.name}: launcher symlink run failed (status ${r.status}${r.error?`, ${r.error.code}`:''})`);
   else if(!/orchestrator/.test(r.stdout))problems.push(`${t.name}: --help printed no usage`);}
  finally{rmSync(tmp,{recursive:true,force:true});}
 }
 return problems;
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(new URL(import.meta.url).pathname)){
 const root=resolve(process.argv[2]??'.');const problems=verifyRelease(root);
 if(problems.length){for(const p of problems)console.error('verify-dist: '+p);process.exit(1);}
 const lines=manifest(join(root,'dist'));console.log(`verify-dist: OK ${lines.length} files, manifest sha256 ${manifestHash(lines)}`);
 if(process.argv.includes('--manifest'))console.log(lines.join('\n'));
}
