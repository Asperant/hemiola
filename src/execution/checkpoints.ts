import {readdirSync,lstatSync,readFileSync,readlinkSync,realpathSync} from 'node:fs';
import {join,relative} from 'node:path';
import {createHash} from 'node:crypto';
/** One-way hashes include permissions/symlinks; file contents never enter the checkpoint database. */
export function manifest(cwd:string){const files:Record<string,string>={};let size=0;let count=0;const walk=(dir:string)=>{for(const e of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){if(['node_modules','.git','.cache','.venv'].includes(e.name))continue;const p=join(dir,e.name),st=lstatSync(p),path=relative(cwd,p);const h=createHash('sha256').update(String(st.mode&0o777));if(e.isSymbolicLink()){files[path]=h.update(readlinkSync(p)).digest('hex');continue;}if(e.isDirectory())walk(p);else if(e.isFile()){size+=st.size;if(size>100*1024*1024||++count>10000)throw new Error('Project fingerprint size limit exceeded');files[path]=h.update(readFileSync(p)).digest('hex');}}};walk(realpathSync(cwd));return files;}
export function fingerprintOf(m:Record<string,string>){return createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(m).sort(([a],[b])=>a<b?-1:a>b?1:0)))).digest('hex');}
export function fingerprint(cwd:string){return fingerprintOf(manifest(cwd));}
