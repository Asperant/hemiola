import {readdirSync,lstatSync,readlinkSync,realpathSync,openSync,readSync,closeSync,fstatSync,constants} from 'node:fs';
import {join,relative} from 'node:path';
import {createHash} from 'node:crypto';
/**
 * Project manifest = the integrity fingerprint of a project tree. It is compared before/after planner, read-only agents, concurrent writers and the
 * final reporter (scope-violation / ownership detection), stored as a checkpoint hash and compared again after a crash. One-way hashes include the
 * permission bits and symlink targets; file contents never enter the checkpoint database.
 *
 * Resource model (this is what the limits protect):
 *  - memory: files are hashed by streaming through ONE reusable 1 MiB buffer, never loaded whole, so the largest file does not matter;
 *  - work: a scan reads every protected byte, so the number of files and bytes is bounded (FingerprintLimits). Going over a limit is an error that stops
 *    the task (BLOCKED) — it never produces a partial fingerprint, because a partial fingerprint would silently stop protecting files.
 *
 * Exclusions (each justified by how the fingerprint is used):
 *  - by name, anywhere: node_modules, .git, .cache, .venv — dependency trees, VCS metadata and caches that no agent task is expected to edit (unchanged rule);
 *  - by marker, anywhere below the root: a directory that CONTAINS `pyvenv.cfg` is a Python virtual environment (interpreter-managed, re-creatable, the
 *    same class as `.venv`), and one that contains a `CACHEDIR.TAG` starting with the official signature is a tool cache (mypy/ruff/pytest/uv…). The marker
 *    file itself stays in the manifest, so deleting/adding a marker changes the fingerprint: a directory can never silently drop out of protection, and
 *    turning a protected directory into an "excluded" one is itself a detected change.
 *  Everything else — including untracked and Git-ignored files such as dist/, wheelhouse/ or release evidence — stays protected.
 */
export type FingerprintLimits={maxBytes:number;maxFiles:number};
export const DEFAULT_FINGERPRINT_LIMITS:FingerprintLimits={maxBytes:2*1024**3,maxFiles:250_000};
export const NAME_EXCLUDED:ReadonlySet<string>=new Set(['node_modules','.git','.cache','.venv']);
const CACHE_TAG_SIGNATURE='Signature: 8a477f597d28d172789f06886806bc55';
const CHUNK=1024*1024;
export type Exclusion={path:string;kind:'name'|'virtualenv'|'cache-dir'};
export type ManifestReport={files:number;bytes:number;excluded:Exclusion[]};
/** Thrown when a fingerprint cannot be completed safely. The task ends BLOCKED with this message; nothing is guessed. */
export class FingerprintError extends Error{constructor(message:string,public readonly code:'limit'|'unreadable'){super(message);this.name='FingerprintError';}}
const mib=(n:number)=>(n/1048576).toFixed(1);

/** sha256(permission bits ‖ content) computed by streaming; identical digest to hashing the whole content at once. Returns bytes actually read. */
export function hashFileStreaming(path:string,mode:number,buf:Buffer=Buffer.allocUnsafe(CHUNK),maxBytes=Infinity):{hash:string;bytes:number}{
 const h=createHash('sha256').update(String(mode&0o777));let bytes=0;
 // O_NOFOLLOW: a file swapped for a symlink between the lstat and the open is refused, not followed.
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  if(!fstatSync(fd).isFile())throw Object.assign(new Error('not a regular file'),{code:'ENOTREG'});
  for(;;){const n=readSync(fd,buf,0,buf.length,null);if(n===0)break;bytes+=n;if(bytes>maxBytes)throw new FingerprintError('limit','limit');h.update(buf.subarray(0,n));}
 }finally{closeSync(fd);}
 return {hash:h.digest('hex'),bytes};
}
function cacheTag(path:string):boolean{
 try{const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const b=Buffer.alloc(CACHE_TAG_SIGNATURE.length);const n=readSync(fd,b,0,b.length,0);return n===b.length&&b.toString('latin1')===CACHE_TAG_SIGNATURE;}finally{closeSync(fd);}}catch{return false;}
}
/** Which marker (if any) makes `dir` (whose entries are `entries`) a manifest-excluded directory: a Python virtualenv (`pyvenv.cfg`) or a signed tool cache (`CACHEDIR.TAG`). Same rule and precedence as manifest(); the scope symlink inspection uses it so both agree on what is untracked. */
export function markerKind(dir:string,entries:readonly {name:string;isFile():boolean}[]):'virtualenv'|'cache-dir'|null{
 if(entries.some(e=>e.name==='pyvenv.cfg'&&e.isFile()))return 'virtualenv';
 return entries.some(e=>e.name==='CACHEDIR.TAG'&&e.isFile()&&cacheTag(join(dir,'CACHEDIR.TAG')))?'cache-dir':null;
}
export const isMarkerDirectory=(dir:string,entries:readonly {name:string;isFile():boolean}[])=>markerKind(dir,entries)!==null;
const last=new Map<string,ManifestReport>();
/** What the most recent manifest() of this root scanned and excluded (for task events). */
export const lastManifestReport=(cwd:string)=>last.get(cwd);

export function manifest(cwd:string,limits:FingerprintLimits=DEFAULT_FINGERPRINT_LIMITS){
 const root=realpathSync(cwd);const files:Record<string,string>={};const excluded:Exclusion[]=[];const buf=Buffer.allocUnsafe(CHUNK);
 let bytes=0,count=0;const top=new Map<string,{files:number;bytes:number}>();
 const over=(what:string)=>{
  const heaviest=[...top].sort((a,b)=>b[1].bytes-a[1].bytes).slice(0,5).map(([k,v])=>`${k} (${v.files} files, ${mib(v.bytes)} MiB)`).join(', ')||'-';
  return new FingerprintError(`Project fingerprint size limit exceeded: ${what}. Scanned so far ${count} files / ${mib(bytes)} MiB; limits ${limits.maxFiles} files / ${mib(limits.maxBytes)} MiB. `+
   `Largest top-level entries so far: ${heaviest}. Virtualenvs (pyvenv.cfg) and tool caches (CACHEDIR.TAG) are already excluded; keep other bulky generated content out of the project directory or raise fingerprintMaxFiles/fingerprintMaxBytes deliberately.`,'limit');
 };
 const walk=(dir:string,isRoot:boolean)=>{
  const entries=readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name));
  if(!isRoot){
   const marker=entries.find(e=>e.name==='pyvenv.cfg'&&e.isFile())?'pyvenv.cfg':entries.find(e=>e.name==='CACHEDIR.TAG'&&e.isFile()&&cacheTag(join(dir,'CACHEDIR.TAG')))?'CACHEDIR.TAG':null;
   if(marker){
    const p=join(dir,marker);const st=lstatSync(p);const rel=relative(root,p);
    excluded.push({path:relative(root,dir),kind:marker==='pyvenv.cfg'?'virtualenv':'cache-dir'});
    files[rel]=hashFileStreaming(p,st.mode,buf,limits.maxBytes).hash;
    return;
   }
  }
  for(const e of entries){
   if(NAME_EXCLUDED.has(e.name)){excluded.push({path:relative(root,join(dir,e.name)),kind:'name'});continue;}
   const p=join(dir,e.name),st=lstatSync(p),rel=relative(root,p);
   if(e.isSymbolicLink()){if(++count>limits.maxFiles)throw over(`more than ${limits.maxFiles} files`);files[rel]=createHash('sha256').update(String(st.mode&0o777)).update(readlinkSync(p)).digest('hex');continue;}
   if(e.isDirectory()){walk(p,false);continue;}
   if(!e.isFile())continue;
   if(++count>limits.maxFiles)throw over(`more than ${limits.maxFiles} files`);
   if(bytes+st.size>limits.maxBytes)throw over(`more than ${mib(limits.maxBytes)} MiB`);
   const t=rel.split('/')[0]!;const s=top.get(t)??{files:0,bytes:0};s.files++;s.bytes+=st.size;top.set(t,s);
   try{const r=hashFileStreaming(p,st.mode,buf,limits.maxBytes-bytes);bytes+=r.bytes;files[rel]=r.hash;}
   catch(err:any){
    if(err instanceof FingerprintError)throw over(`more than ${mib(limits.maxBytes)} MiB`);
    throw new FingerprintError(`Project fingerprint failed: cannot read ${rel} (${err?.code||'error'}); the project cannot be protected without reading it`,'unreadable');
   }
  }
 };
 walk(root,true);last.set(cwd,{files:count,bytes,excluded});
 return files;
}
export function fingerprintOf(m:Record<string,string>){return createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(m).sort(([a],[b])=>a<b?-1:a>b?1:0)))).digest('hex');}
export function fingerprint(cwd:string,limits?:FingerprintLimits){return fingerprintOf(manifest(cwd,limits));}
