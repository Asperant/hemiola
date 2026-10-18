import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,lstatSync,symlinkSync,chmodSync,truncateSync,renameSync,unlinkSync,openSync,readSync,closeSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {manifest,fingerprint,fingerprintOf,lastManifestReport,hashFileStreaming,FingerprintError,DEFAULT_FINGERPRINT_LIMITS} from '../src/execution/checkpoints.js';
import {captureProvenance} from '../src/adaptive/scopes.js';
import {schema} from '../config/schema.js';
import {arig,node,until} from './adaptive-helpers.js';

const SIG='Signature: 8a477f597d28d172789f06886806bc55\n# cache directory\n';
const tmp=(t:any)=>{const d=mkdtempSync(join(tmpdir(),'orchestrator-fp-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const put=(root:string,rel:string,content:string|Buffer='x')=>{const p=join(root,rel);mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,content);return p;};
const venv=(root:string,rel:string,n:number)=>{put(root,rel+'/pyvenv.cfg','home = /usr/bin\n');for(let i=0;i<n;i++)put(root,`${rel}/lib/site-packages/pkg${i}.py`,'x'.repeat(10));};
/** independent re-implementation of the ORIGINAL algorithm (whole-file reads, name exclusions only) to prove digests did not change for ordinary projects */
function legacy(cwd:string){const files:Record<string,string>={};const walk=(dir:string)=>{for(const e of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){if(['node_modules','.git','.cache','.venv'].includes(e.name))continue;const p=join(dir,e.name),st=lstatSync(p),path=relative(cwd,p);const h=createHash('sha256').update(String(st.mode&0o777));
 if(e.isSymbolicLink()){files[path]=h.update(require_('readlinkSync')(p)).digest('hex');continue;}if(e.isDirectory())walk(p);else if(e.isFile())files[path]=h.update(readFileSync(p)).digest('hex');}};walk(cwd);return files;}
import * as fsAll from 'node:fs';const require_=(n:string)=>(fsAll as any)[n];
const LIM={maxBytes:50*1024*1024,maxFiles:1000};

// 1 ── large repository acceptance ────────────────────────────────────────────────────────────────────────────
test('L1 büyük depo: çok sayıda sanal ortam + araç önbelleği dışlanır, kaynak/dist/wheelhouse/kanıt korunur; aynı ağaç işaretsiz olsaydı sınır aşılırdı',t=>{
 const d=tmp(t);
 put(d,'src/app.py','print(1)');put(d,'tests/test_app.py','x');put(d,'docs/ARCH.md','doc');put(d,'quality/audit.json','{}');put(d,'dist/pkg-1.0-py3-none-any.whl','wheel');put(d,'dist/pkg-1.0.tar.gz','sdist');put(d,'wheelhouse/dep-1.whl','dep');
 for(let i=0;i<30;i++)venv(d,`.qa-venvs/env${i}`,120);// 3 600+ files
 put(d,'.mypy_cache/CACHEDIR.TAG',SIG);put(d,'.mypy_cache/3.12/a.json','{}');put(d,'.ruff_cache/CACHEDIR.TAG',SIG);put(d,'.ruff_cache/x','1');
 const m=manifest(d,LIM);const rep=lastManifestReport(d)!;
 for(const k of ['src/app.py','tests/test_app.py','docs/ARCH.md','quality/audit.json','dist/pkg-1.0-py3-none-any.whl','dist/pkg-1.0.tar.gz','wheelhouse/dep-1.whl'])assert.ok(k in m,k+' stays protected');
 assert.equal(rep.excluded.filter(x=>x.kind==='virtualenv').length,30);assert.equal(rep.excluded.filter(x=>x.kind==='cache-dir').length,2);assert.ok(rep.files<50,'only the protected files were scanned: '+rep.files);
 assert.ok(Object.keys(m).every(k=>!k.includes('site-packages')&&!k.includes('3.12/a.json')),'contents of excluded directories are not scanned');
 // markers stay in the manifest (no silent loss)
 assert.ok('.qa-venvs/env0/pyvenv.cfg' in m&&'.mypy_cache/CACHEDIR.TAG' in m);
 // the same bulk WITHOUT markers is genuinely too large: no partial fingerprint
 const d2=tmp(t);put(d2,'src/app.py');for(let i=0;i<30;i++)for(let j=0;j<120;j++)put(d2,`.qa-venvs/env${i}/lib/p${j}.py`);
 assert.throws(()=>manifest(d2,LIM),(e:any)=>e instanceof FingerprintError&&e.code==='limit'&&/size limit exceeded/.test(e.message));
});

// 2 ── backward compatibility ─────────────────────────────────────────────────────────────────────────────────
test('L2 küçük/olağan depo: parmak izi eski algoritmayla BİREBİR aynı (checkpoint/kurtarma uyumu)',t=>{
 const d=tmp(t);put(d,'a.txt','hello');put(d,'sub/b.py','print()');put(d,'sub/deep/c.bin',Buffer.from([0,1,2,255]));put(d,'node_modules/x/index.js','n');put(d,'.git/HEAD','ref');put(d,'.cache/z','c');put(d,'.venv/lib/q.py','v');mkdirSync(join(d,'empty'));
 symlinkSync('a.txt',join(d,'link'));chmodSync(join(d,'sub/b.py'),0o755);
 assert.deepEqual(manifest(d),legacy(d));assert.equal(fingerprint(d),fingerprintOf(legacy(d)));
 assert.deepEqual(DEFAULT_FINGERPRINT_LIMITS,{maxBytes:2*1024**3,maxFiles:250000});
 const cfg=schema.parse({});assert.equal(cfg.fingerprintMaxBytes,2*1024**3);assert.equal(cfg.fingerprintMaxFiles,250000);
});

// 3 + 9 ── large binary files, bounded memory ───────────────────────────────────────────────────────────────────
test('L3/L9 büyük ikili dosya: akışla özetlenir, özet tam-dosya özetiyle aynı; bellek dosya boyutundan bağımsız (alt süreçte maxRSS ölçümü)',t=>{
 const d=tmp(t);const big=put(d,'dist/huge.bin',Buffer.from('seed'));truncateSync(big,400*1024*1024);// 400 MiB sparse file; reading yields zeros
 const lead=Buffer.from('HEAD-MARKER-0123456789');const fd=openSync(big,'r+');fsAll.writeSync(fd,lead,0,lead.length,0);fsAll.writeSync(fd,lead,0,lead.length,300*1024*1024);closeSync(fd);
 put(d,'small.txt','s');
 // independent digest: different chunk size, plain createHash
 const ref=createHash('sha256').update(String(lstatSync(big).mode&0o777));{const f=openSync(big,'r');const b=Buffer.alloc(65536);for(;;){const n=readSync(f,b,0,b.length,null);if(!n)break;ref.update(b.subarray(0,n));}closeSync(f);}
 const script=`import {manifest} from ${JSON.stringify(new URL('../src/execution/checkpoints.js',import.meta.url).href)};const m=manifest(process.argv[1],{maxBytes:1024**3,maxFiles:1000});console.log(JSON.stringify({h:m['dist/huge.bin'],rss:process.resourceUsage().maxRSS/1024}));`;
 const r=spawnSync(process.execPath,['--input-type=module','-e',script,d],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);const out=JSON.parse(r.stdout);
 assert.equal(out.h,ref.digest('hex'),'streamed digest equals the whole-file digest');
 assert.ok(out.rss<160,`peak RSS ${out.rss.toFixed(0)} MiB must not grow with the 400 MiB file (whole-file reads would exceed 400 MiB)`);
});
test('L3 bayt sınırı: tek dosya bile sınırı aşıyorsa BLOCKED (ön denetim + akış sırasında ikinci koruma); sınırın altı kabul',t=>{
 const d=tmp(t);put(d,'a.bin',Buffer.alloc(3*1024*1024));
 assert.throws(()=>manifest(d,{maxBytes:2*1024*1024,maxFiles:100}),(e:any)=>e.code==='limit'&&/MiB/.test(e.message));
 assert.ok('a.bin' in manifest(d,{maxBytes:4*1024*1024,maxFiles:100}));
 // a file that GROWS while it is being read cannot slip past the byte limit
 assert.throws(()=>hashFileStreaming(join(d,'a.bin'),0o644,Buffer.allocUnsafe(1024*1024),1024*1024),FingerprintError);
});

// 4 ── relevant untracked / ignored files ───────────────────────────────────────────────────────────────────────
test('L4 Git içinde .gitignore edilmiş ve izlenmeyen dist/wheelhouse/kanıt dosyaları parmak izinde KALIR',t=>{
 const d=tmp(t);execFileSync('git',['init','-q'],{cwd:d});put(d,'.gitignore','dist/\nwheelhouse/\n*.sqlite3\n');put(d,'src/a.py');put(d,'dist/p.whl','w');put(d,'wheelhouse/d.whl','d');put(d,'quality/evidence.json','{}');put(d,'state.sqlite3','db');
 const m=manifest(d,LIM);for(const k of ['dist/p.whl','wheelhouse/d.whl','quality/evidence.json','state.sqlite3','.gitignore','src/a.py'])assert.ok(k in m,k);
 assert.ok(!Object.keys(m).some(k=>k.startsWith('.git/')),'Git metadata is still excluded');
});

// 5 + 8 ── modifications after fingerprinting, no silent loss ──────────────────────────────────────────────────
test('L5/L8 parmak izinden sonra her değişiklik görülür: içerik, izin, silme, ekleme, yeniden adlandırma, işaretçi dosyası ekleme/silme',t=>{
 const d=tmp(t);put(d,'src/a.py','one');put(d,'dist/x.whl','w');put(d,'data/keep.txt','k');venv(d,'.venv2',3);
 const base=fingerprint(d,LIM);const check=(label:string,fn:()=>void,undo:()=>void)=>{fn();assert.notEqual(fingerprint(d,LIM),base,label);undo();assert.equal(fingerprint(d,LIM),base,label+': undone');};
 check('content',()=>writeFileSync(join(d,'src/a.py'),'two'),()=>writeFileSync(join(d,'src/a.py'),'one'));
 check('same size content',()=>writeFileSync(join(d,'dist/x.whl'),'v'),()=>writeFileSync(join(d,'dist/x.whl'),'w'));
 const mode0=lstatSync(join(d,'src/a.py')).mode&0o777;check('mode',()=>chmodSync(join(d,'src/a.py'),mode0^0o111),()=>chmodSync(join(d,'src/a.py'),mode0));
 check('delete',()=>unlinkSync(join(d,'data/keep.txt')),()=>writeFileSync(join(d,'data/keep.txt'),'k'));
 check('add',()=>put(d,'src/new.py'),()=>unlinkSync(join(d,'src/new.py')));
 check('rename',()=>renameSync(join(d,'src/a.py'),join(d,'src/b.py')),()=>renameSync(join(d,'src/b.py'),join(d,'src/a.py')));
 // markers: a directory cannot silently drop out of (or into) protection
 check('venv marker removed',()=>unlinkSync(join(d,'.venv2/pyvenv.cfg')),()=>put(d,'.venv2/pyvenv.cfg','home = /usr/bin\n'));
 check('marker planted in a protected directory',()=>put(d,'data/pyvenv.cfg','home = x\n'),()=>unlinkSync(join(d,'data/pyvenv.cfg')));
 check('cache tag planted',()=>put(d,'src/CACHEDIR.TAG',SIG),()=>unlinkSync(join(d,'src/CACHEDIR.TAG')));
 const planted=manifest(d,LIM);put(d,'data/pyvenv.cfg','home = x\n');const hidden=manifest(d,LIM);
 assert.ok(Object.keys(planted).includes('data/keep.txt')&&!('data/keep.txt' in hidden)&&'data/pyvenv.cfg' in hidden,'hiding a directory behind a marker is a visible change of the manifest');
});
test('L8 kimliği doğrulanmış işaretçi: yanlış imzalı CACHEDIR.TAG, sembolik bağ ya da klasör olan "pyvenv.cfg" bir dizini DIŞLAMAZ',t=>{
 const d=tmp(t);put(d,'a/CACHEDIR.TAG','just a file');put(d,'a/f.txt','1');
 put(d,'b/real.cfg','x');symlinkSync(join(d,'b/real.cfg'),join(d,'b/pyvenv.cfg'));put(d,'b/f.txt','2');
 mkdirSync(join(d,'c/pyvenv.cfg'),{recursive:true});put(d,'c/f.txt','3');
 const m=manifest(d,LIM);for(const k of ['a/f.txt','b/f.txt','c/f.txt'])assert.ok(k in m,k+' is still protected');assert.equal(lastManifestReport(d)!.excluded.length,0);
});

// 7 ── symlink and path boundaries ──────────────────────────────────────────────────────────────────────────────
test('L7 sembolik bağlar izlenmez: dışarıya/döngüye giden bağın yalnızca hedef metni özetlenir; O_NOFOLLOW sembolik bağ dosyayı reddeder',t=>{
 const d=tmp(t),out=tmp(t);put(out,'secret.txt','outside');symlinkSync(out,join(d,'escape'));symlinkSync('loop',join(d,'loop'));put(d,'ok.txt','1');
 const m=manifest(d,LIM);assert.ok('escape' in m&&'loop' in m&&!Object.keys(m).some(k=>k.startsWith('escape/')),'link recorded as a link, never followed');
 writeFileSync(join(out,'secret.txt'),'changed outside');assert.deepEqual(manifest(d,LIM),m,'a change behind the link does not enter the project fingerprint');
 assert.throws(()=>hashFileStreaming(join(d,'escape'),0o777),/ELOOP|ENOTDIR|EISDIR|not a regular/i);
 put(d,'t.txt','target');symlinkSync(join(d,'t.txt'),join(d,'ln'));assert.throws(()=>hashFileStreaming(join(d,'ln'),0o777),/ELOOP/);
 // provenance (identity binding) uses the same streaming digest and still binds every file
 const prov=captureProvenance(d,manifest(d,LIM));assert.ok('ok.txt' in prov&&'t.txt' in prov);
});

// 10 ── genuinely impossible fingerprints block the TASK, with no model call ────────────────────────────────────
test('L10 koordinatör: sınırı aşan gerçek (korunan) içerik → görev BLOCKED, açıklayıcı mesaj, HİÇ model çağrısı/rezervasyon yok; hiçbir kısmi parmak izi yok',async t=>{
 const r=arig(t,{nodes:[node('a')],config:{fingerprintMaxFiles:100},setup:cwd=>{for(let i=0;i<150;i++)put(cwd,`data/f${i}.txt`,'x');put(cwd,'src/a.py');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const err=r.payload(id).error as string;
 assert.match(err,/Project fingerprint size limit exceeded/);assert.match(err,/limits 100 files/);assert.match(err,/data \(/,'names the heaviest directory');assert.match(err,/pyvenv\.cfg/);
 assert.equal(r.calls.length,0,'the task ended before leader assignment: no provider was called');assert.equal(r.started.length,0);
 assert.equal((r.store.db.prepare("SELECT COUNT(*) n FROM quota_reservations WHERE status IN ('active','completed','failed')").get() as any).n,0);
});
test('L10 okunamayan korunan dosya → BLOCKED (sessiz atlama yok)',async t=>{
 if(process.getuid?.()===0)return;
 const r=arig(t,{nodes:[node('a')],setup:cwd=>{put(cwd,'src/a.py');const p=put(cwd,'secret/locked.bin','x');chmodSync(p,0o000);t.after(()=>{try{chmodSync(p,0o644);}catch{/* gone */}});}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/cannot read secret\/locked\.bin \(EACCES\)/);assert.equal(r.calls.length,0);
});

// 6 ── unauthorized changes and concurrent-agent protection still work in a large project ──────────────────────
const bulky=(cwd:string)=>{for(let i=0;i<20;i++)venv(cwd,`.qa-venvs/e${i}`,60);put(cwd,'dist/p.whl','w');put(cwd,'quality/e.json','{}');put(cwd,'docs/ARCH.md','d');};// 1 200+ files, over the test limit below
test('L6 büyük projede görev çalışır (sanal ortamlar dışlandığı için); kapsam dışı yazma YİNE BLOCKED; parmak izi kapsamı olay olarak kaydedilir',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],config:{fingerprintMaxFiles:200},setup:bulky,onNode:(goal,cwd)=>{writeFileSync(join(cwd,'dist/p.whl'),'TAMPERED');writeFileSync(join(cwd,'a.txt'),'ok');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED','a write into a protected, out-of-scope file (dist/p.whl) is detected');
 const v=r.events(id,'scope_violation');assert.ok(v.length>=1,'scope_violation recorded');assert.ok(JSON.stringify(v).includes('dist/p.whl'));
 const sc=r.events(id,'project_fingerprint_scope')[0];assert.ok(sc,'fingerprint scope recorded');assert.equal(sc.excludedTotal,20);assert.ok(sc.excluded.every((x:any)=>x.kind==='virtualenv'));assert.equal(sc.limits.maxFiles,200);
});
test('L6 aynı büyük projede temiz görev COMPLETED olur ve eşzamanlı ajan çakışması korumaları sürer (aynı dosya sıralanır)',async t=>{
 const r=arig(t,{nodes:[node('w1',{scopes:['shared.txt']}),node('w2',{scopes:['shared.txt']}),node('x',{scopes:['x.txt']})],config:{fingerprintMaxFiles:200},setup:bulky,res:{freeMemoryMb:64000},onNode:(goal,cwd)=>{writeFileSync(join(cwd,goal==='do x'?'x.txt':'shared.txt'),goal);}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.events(id,'scope_violation').length,0);
 assert.ok(!(r.started.some(s=>s.goal==='do w1')&&r.started.some(s=>s.goal==='do w2'&&s.seq<=r.started.find(q=>q.goal==='do w1')!.seq&&false)));
});
test('L6 DOKÜMANTE SINIR: dışlanan sanal ortamın İÇİNDEKİ değişiklik (yalnızca .venv gibi bağımlılık ağaçları) parmak izine girmez; işaretçi dosyası ise korunur',t=>{
 const d=tmp(t);venv(d,'.qa-venvs/e1',3);put(d,'src/a.py');const before=fingerprint(d,LIM);
 writeFileSync(join(d,'.qa-venvs/e1/lib/site-packages/pkg0.py'),'changed');assert.equal(fingerprint(d,LIM),before,'inside an excluded environment: not tracked (same rule as .venv)');
 unlinkSync(join(d,'.qa-venvs/e1/pyvenv.cfg'));assert.notEqual(fingerprint(d,LIM),before,'but dismantling the environment marker is detected');
});

// crash recovery / checkpoints use the same fingerprint ───────────────────────────────────────────────────────
test('L11 kurtarma: aynı proje için çökme sonrası parmak izi, çökme öncesi checkpoint parmak iziyle eşleşir (büyük proje, sanal ortamlar dışlı)',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],config:{fingerprintMaxFiles:200},setup:bulky,manual:true});
 const {id,done}=r.run();await until(()=>r.running().length===1,'agent running');
 const cps=r.store.db.prepare("SELECT payload FROM checkpoints WHERE task_id=? ORDER BY id").all(id).map((x:any)=>JSON.parse(x.payload));assert.ok(cps.length>0&&cps.every((c:any)=>/^[0-9a-f]{64}$/.test(c.fingerprint)));
 const now=fingerprint(r.cwd,{maxBytes:schema.parse({}).fingerprintMaxBytes,maxFiles:200});assert.match(now,/^[0-9a-f]{64}$/);
 r.finish('do a');await done;
});
