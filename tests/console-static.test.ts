import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,readFileSync,readdirSync,statSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/queue/task-store.js';
import {createPanel} from '../src/panel/server.js';
import {schema} from '../config/schema.js';
import {startFixture} from './console-fixture-server.js';

const SOURCE=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const CONSOLE=join(SOURCE,'src/panel/console');
const files=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(join(dir,e.name)):[join(dir,e.name)]);

test('static serving: console assets are public, nested paths work, MIME is right, security headers are on every response',async t=>{
 const f=await startFixture({tasks:['completed'],rootUi:'legacy'});t.after(()=>f.close());
 for(const [p,type] of [['/next/','text/html'],['/next/index.html','text/html'],['/next/js/main.js','text/javascript'],['/next/js/core/dom.js','text/javascript'],['/next/css/tokens.css','text/css']] as const){
  const r=await fetch(f.base+p);assert.equal(r.status,200,p);assert.match(r.headers.get('content-type')||'',new RegExp(type),p);
  assert.match(r.headers.get('content-security-policy')||'',/default-src 'self'.*style-src 'self'.*script-src 'self'/);assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.equal(r.headers.get('cache-control'),'no-store');assert.equal(r.headers.get('x-frame-options'),'DENY');
 }
 const redirect=await fetch(f.base+'/next',{redirect:'manual'});assert.equal(redirect.status,302);assert.equal(redirect.headers.get('location'),'/next/');
 assert.equal((await fetch(f.base+'/api/session')).status,401,'the API still needs a session');
});

test('static serving: traversal, dotfiles, unknown extensions, directories and symlinks are refused',async t=>{
 const f=await startFixture({tasks:['completed'],rootUi:'legacy'});t.after(()=>f.close());
 const tmp=mkdtempSync(join(tmpdir(),'console-static-'));t.after(()=>rmSync(tmp,{recursive:true,force:true}));
 mkdirSync(join(tmp,'src/panel/console/js'),{recursive:true});mkdirSync(join(tmp,'src/panel/public'),{recursive:true});writeFileSync(join(tmp,'src/panel/console/index.html'),'<!doctype html>ok');writeFileSync(join(tmp,'src/panel/console/js/ok.js'),'export {}');
 writeFileSync(join(tmp,'secret.js'),'SECRET');writeFileSync(join(tmp,'src/panel/console/data.json'),'{}');writeFileSync(join(tmp,'src/panel/console/js/.hidden.js'),'x');
 symlinkSync(join(tmp,'secret.js'),join(tmp,'src/panel/console/js/evil.js'));symlinkSync(tmp,join(tmp,'src/panel/console/linkdir'));
 const store=new Store(join(tmp,'state','s.sqlite3'));const panel=await createPanel({store,dataDir:join(tmp,'state'),sourceDir:tmp,port:0,token:'b'.repeat(64),config:schema.parse({}),resources:()=>({cpuRatio:0,freeMemoryMb:1,totalMemoryMb:2}),capabilities:async()=>[]} as any);
 await panel.listen();t.after(async()=>{await panel.close();store.close();});const base=`http://127.0.0.1:${panel.address().port}`;
 assert.equal((await fetch(base+'/next/js/ok.js')).status,200);
 const raw=(path:string)=>new Promise<number>(res=>{import('node:http').then(({request})=>{const rq=request({host:'127.0.0.1',port:panel.address().port,path,method:'GET'},r=>{r.resume();res(r.statusCode||0);});rq.on('error',()=>res(0));rq.end();});});
 for(const p of ['/next/../secret.js','/next/%2e%2e/secret.js','/next/js/..%2f..%2f..%2fsecret.js','/next/js/%2e%2e/%2e%2e/secret.js','/next//etc/passwd','/next/js/evil.js','/next/linkdir/secret.js','/next/data.json','/next/js/.hidden.js','/next/js/','/next/js','/next/a/b/c/d/e/f/x.js','/next/js/ok.js%00.txt','/next/js\\..\\x.js'])assert.notEqual(await raw(p),200,p+' must not be served');
});

test('root mapping: `/` serves the selected UI; the other stays at /next/ (preview) resp. /legacy/ (fallback); legacy assets are relative',async t=>{
 const a=await startFixture({tasks:[],empty:true,rootUi:'legacy'});t.after(()=>a.close());
 const legacyRoot=await (await fetch(a.base+'/')).text();assert.match(legacyRoot,/Orkestratör Paneli/);assert.match(legacyRoot,/href="style\.css"/);assert.match(legacyRoot,/src="app\.js"/);assert.doesNotMatch(legacyRoot,/(?:href|src)="\/(?:style|app)/);
 assert.match(await (await fetch(a.base+'/next/')).text(),/AI Orchestrator/);
 const b=await startFixture({tasks:[],empty:true,rootUi:'console'});t.after(()=>b.close());
 assert.match(await (await fetch(b.base+'/')).text(),/id="app"/);assert.match(await (await fetch(b.base+'/js/main.js')).text(),/Operations console controller/);
 const lr=await fetch(b.base+'/legacy/');assert.equal(lr.status,200);assert.match(await lr.text(),/Orkestratör Paneli/);
 assert.equal((await fetch(b.base+'/legacy/app.js')).status,200);assert.equal((await fetch(b.base+'/legacy/style.css')).status,200);
 assert.equal((await fetch(b.base+'/legacy',{redirect:'manual'})).status,302);
});

test('model Settings exposes routing balance, role-level soft preferences and automatic reset',()=>{
 const settings=readFileSync(join(CONSOLE,'js/views/settings.js'),'utf8');
 for(const text of ['Kalite/maliyet dengesi','Ekonomik','Dengeli','En iyi kalite','quality-balance-save','Model tercihleri','Planlama','Görev adımları','Son yanıt','role-model-save','Otomatik'])assert.ok(settings.includes(text),`missing Settings UI text: ${text}`);
 assert.ok(settings.includes('/api/role-models'));assert.ok(settings.includes('/api/routing-preferences'));assert.match(settings,/uygun başka bir model seçilir/);
});

test('chat is the first navigation route and its view/composer keep safe DOM rendering and mobile layout hooks',()=>{
 const shell=readFileSync(join(CONSOLE,'js/ui/shell.js'),'utf8'),main=readFileSync(join(CONSOLE,'js/main.js'),'utf8'),chat=readFileSync(join(CONSOLE,'js/views/chat.js'),'utf8'),composer=readFileSync(join(CONSOLE,'js/ui/composer.js'),'utf8'),css=readFileSync(join(CONSOLE,'css/views.css'),'utf8')+readFileSync(join(CONSOLE,'css/chat.css'),'utf8');
 assert.match(shell,/items:\[\['chat','Sohbet'/);assert.match(main,/if\(!location\.hash\)history\.replaceState\(null,'','#\/chat'\)/);assert.match(chat,/role:'log'/);assert.match(chat,/rel:'noopener noreferrer'/);assert.match(composer,/e\.key==='Enter'&&!e\.shiftKey/);assert.match(css,/\.chat-layout\.has-thread \.chat-list\{display:none\}/);assert.match(css,/min-width:0/);
});

test('XSS / CSP guarantees of the console sources: no HTML sinks, no eval, no inline style or script, no external origins',()=>{
 const all=files(CONSOLE);assert.ok(all.length>20);
 for(const p of all){const rel=p.slice(SOURCE.length+1);const src=readFileSync(p,'utf8');const ext=extname(p);
  assert.ok(['.js','.css','.html','.svg'].includes(ext),rel+' unexpected file type');
  if(ext==='.js'){
   assert.doesNotMatch(src,/\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write|\beval\s*\(|new Function\s*\(|setTimeout\s*\(\s*['"`]|setInterval\s*\(\s*['"`]/,rel+': HTML/eval sink');
   assert.doesNotMatch(src,/setAttribute\(\s*['"]style['"]/,rel+': a style ATTRIBUTE would violate the CSP (use the CSSOM)');
   assert.doesNotMatch(src,/\bimport\s*\(\s*['"]https?:/,rel);assert.doesNotMatch(src,/from\s+['"]https?:/,rel);assert.doesNotMatch(src,/\.srcdoc\b|\.contentWindow\b|window\.open\(/,rel);
  }
  const noNs=src.replace(/http:\/\/www\.w3\.org\/\d+\/[A-Za-z0-9]+/g,'');
  assert.doesNotMatch(noNs,/https?:\/\/(?!127\.0\.0\.1|localhost)/,rel+': external origin');
  if(ext==='.css')assert.doesNotMatch(src,/@import|url\(\s*['"]?https?:|gradient\(/,rel+': no remote CSS, no gradients');
  if(ext==='.html'){assert.doesNotMatch(src,/<style|\sstyle=|\son[a-z]+=|<script(?![^>]*\ssrc=)/i,rel+': inline style/script/handler');assert.doesNotMatch(src,/src="https?:|href="https?:/,rel);}
 }
 // the module graph is flat enough for the strict static server: every file name is [a-z0-9._-] and depth <= 4 below the console dir
 for(const p of all){const rel=p.slice(CONSOLE.length+1).split('/');assert.ok(rel.length<=4,p);assert.ok(rel.every(s=>/^[a-z0-9][a-z0-9._-]*$/i.test(s)),p);}
});

test('all console JavaScript modules parse before they are served',()=>{
 const modules=files(join(CONSOLE,'js')).filter(p=>extname(p)==='.js');assert.ok(modules.length>0);
 for(const file of modules){const result=spawnSync(process.execPath,['--check',file],{encoding:'utf8'});assert.equal(result.status,0,`${file}: ${result.stderr||result.stdout}`);}
});

test('the legacy panel is untouched except relative asset paths and the ready-probe fix (parity until cutover)',()=>{
 const html=readFileSync(join(SOURCE,'src/panel/public/index.html'),'utf8');assert.match(html,/Orkestratör Paneli/);assert.match(html,/data-r="scheduler"/);
 const js=readFileSync(join(SOURCE,'src/panel/public/app.js'),'utf8');assert.doesNotMatch(js,/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);assert.match(js,/counters\.ready\?\?'—'/);
});
