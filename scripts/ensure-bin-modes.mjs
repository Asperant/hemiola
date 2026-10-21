#!/usr/bin/env node
// Makes every `bin` target of package.json executable. `tsc` writes files with the creation mask (0664 under umask 002) and never sets an executable bit,
// while the `orchestrator` launcher is a symlink to dist/src/cli.js: a fresh build is not launchable until this ran. Only the missing x bits are added, for the
// classes that can already read the file (like `chmod +x`, no other permission is touched). Exit 1 if a target is missing or is not a node script.
import {chmodSync,existsSync,readFileSync,statSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export function binTargets(root){
 const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
 const bin=typeof pkg.bin==='string'?{[pkg.name]:pkg.bin}:(pkg.bin??{});
 return Object.entries(bin).map(([name,rel])=>({name,rel:String(rel),path:resolve(root,String(rel))}));
}
/** adds `x` where `r` is set; returns the new mode */
export const withExec=(mode)=>(mode&0o7777)|((mode&0o444)>>2);
export function ensureBinModes(root){
 const out=[];
 for(const t of binTargets(root)){
  if(!existsSync(t.path))throw new Error(`bin target ${t.rel} (${t.name}) does not exist; run the build first`);
  const first=readFileSync(t.path,'utf8').split('\n',1)[0];
  if(!/^#!\/usr\/bin\/env node\s*$/.test(first))throw new Error(`bin target ${t.rel} does not start with "#!/usr/bin/env node"`);
  const before=statSync(t.path).mode&0o7777,after=withExec(before);
  if(after!==before)chmodSync(t.path,after);
  out.push({name:t.name,path:t.path,before,after});
 }
 return out;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const root=resolve(process.argv[2]??join(dirname(fileURLToPath(import.meta.url)),'..'));
 try{for(const r of ensureBinModes(root))console.log(`bin ${r.name}: ${r.path} mode ${r.before.toString(8)} -> ${r.after.toString(8)}`);}
 catch(e){console.error('ensure-bin-modes: '+e.message);process.exit(1);}
}
