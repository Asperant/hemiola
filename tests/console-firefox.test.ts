// Basic user flows in a REAL Firefox (Playwright's Firefox build) against the same real panel fixture the Chromium suite uses; the chat provider is a fake executor, so no provider CLI or network is involved.
// Requires playwright-core and a Playwright Firefox (FIREFOX_BIN, or ~/.cache/ms-playwright/firefox-*/firefox/firefox). If neither exists the tests are SKIPPED with an explicit reason — never silently passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {startFixture,loginUrl,type FixtureOpts} from './console-fixture-server.js';
import {ChatStore} from '../src/chat/store.js';

const PW=process.env.PLAYWRIGHT_CORE||join(homedir(),'.local/share/ai-orchestrator/tools/playwright/node_modules/playwright-core');
const cache=join(homedir(),'.cache/ms-playwright');
const FIREFOX=process.env.FIREFOX_BIN||(existsSync(cache)?readdirSync(cache).filter(n=>/^firefox-\d+$/.test(n)).sort().reverse().map(n=>join(cache,n,'firefox/firefox')).find(existsSync):undefined);
const available=existsSync(PW)&&!!FIREFOX;
const SKIP=available?false:'no playwright-core / Playwright Firefox found (set PLAYWRIGHT_CORE and FIREFOX_BIN)';
let browser:any;
test.before(async()=>{if(!available)return;const {firefox}=createRequire(import.meta.url)(PW);browser=await firefox.launch({headless:true,executablePath:FIREFOX});});
test.after(async()=>{if(browser)await browser.close();});

async function open(t:any,fx:FixtureOpts={},viewport={width:1280,height:900}){
 const f=await startFixture(fx);t.after(()=>f.close());
 const ctx=await browser.newContext({viewport});t.after(()=>ctx.close());
 const page=await ctx.newPage();const errors:string[]=[];
 page.on('pageerror',(e:any)=>errors.push('PAGEERROR '+e.message));
 page.on('console',(m:any)=>{if(m.type()==='error')errors.push('CONSOLE '+m.text());});
 page.on('response',(r:any)=>{if(r.status()>=500)errors.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`);});
 await page.goto(loginUrl(f.base));await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:20000});
 return {f,page,errors};
}
const go=async(page:any,hash:string)=>{await page.evaluate((h:string)=>{location.hash=h;},hash);await page.waitForTimeout(250);await page.waitForFunction(()=>{const v=document.querySelector('#view');return !!v&&!v.querySelector('[aria-busy="true"]')&&v.children.length>0;},null,{timeout:15000});};

test('Firefox: new chat, model choice, attachment add/remove, send and a (fake) provider reply',{skip:SKIP,timeout:120_000},async t=>{
 const {f,page,errors}=await open(t,{empty:true,chatExecutor:async()=>({text:'Merhaba, ben deneme yanıtıyım.'})});
 await go(page,'#/chat');await page.waitForSelector('.chat-input');
 const options=await page.$$eval('select.model-select option',(os:any[])=>os.map(o=>o.value));assert.ok(options.length>1,'models are offered');
 const codex=options.find((v:string)=>/gpt-6\.1-sol/.test(v));assert.ok(codex);await page.selectOption('select.model-select',codex);
 await page.locator('[data-chat-files]').setInputFiles({name:'not.txt',mimeType:'text/plain',buffer:Buffer.from('merhaba\n')});
 await page.waitForFunction(()=>document.querySelectorAll('.chat-attachment-chip').length===1,null,{timeout:10000});
 await page.click('.chat-attachment-chip button[data-act="remove-chat-attachment"]');await page.waitForFunction(()=>!document.querySelector('.chat-attachment-chip'),null,{timeout:10000});
 assert.equal(await page.locator('[data-chat-upload-status]').textContent(),'');
 await page.fill('.chat-input','Merhaba Firefox');await page.click('button[data-act="send-chat"]');
 await page.waitForFunction(()=>/^#\/chat\/[0-9a-f-]{36}/.test(location.hash),null,{timeout:10000});
 await page.waitForFunction(()=>/deneme yanıtıyım/.test(document.body.innerText),null,{timeout:30000,polling:300});
 const id=decodeURIComponent(await page.evaluate(()=>location.hash.split('/')[2]));
 assert.match(String(new ChatStore(f.store.db).conversation(id)?.model_pref),/gpt-6\.1-sol/,'the chosen model is the saved one');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM chat_turns WHERE conversation_id=?').get(id) as any).n,1);
 assert.deepEqual(errors,[],errors.join('\n'));
});

test('Firefox: add a project (and the same one again), create a task from the dialog, pause and resume it, open settings',{skip:SKIP,timeout:120_000},async t=>{
 const {f,page,errors}=await open(t,{empty:true});
 await go(page,'#/projects');await page.getByRole('button',{name:/Proje ekle/}).first().click();await page.waitForSelector('.modal input');
 const addPath=async()=>{await page.fill('.modal input[type=text]',f.cwd);await page.locator('.modal footer .btn.primary').click();};
 await addPath();await page.waitForFunction(()=>/Proje eklendi/.test(document.body.innerText),null,{timeout:10000,polling:200});
 await go(page,'#/projects');await page.getByRole('button',{name:/Proje ekle/}).first().click();await page.waitForSelector('.modal input');await addPath();
 await page.waitForFunction(()=>/Bu proje zaten kayıtlı/.test(document.body.innerText),null,{timeout:10000,polling:200});
 assert.equal(f.store.workspaces().filter(w=>w.root===f.cwd).length,1);
 await go(page,'#/tasks');await page.getByRole('button',{name:/Yeni görev/}).first().click();await page.waitForSelector('.modal textarea');
 await page.fill('.modal textarea','Firefox ile görev oluştur');await page.fill('.modal input[aria-label="Proje klasörünün mutlak yolu"]',f.cwd);await page.locator('.modal footer .btn.primary').click();
 await page.waitForFunction(()=>/^#\/tasks\/[0-9a-f-]{36}/.test(location.hash),null,{timeout:10000});
 const id=await page.evaluate(()=>location.hash.split('/')[2]!.split('?')[0]);
 const until=async(status:string)=>{for(let i=0;i<60&&f.store.get(id)!.status!==status;i++)await page.waitForTimeout(250);assert.equal(f.store.get(id)!.status,status);};
 await page.getByRole('button',{name:'Duraklat'}).click();if(await page.locator('.modal').count())await page.locator('.modal footer .btn.primary').click();
 await until('PAUSED');await page.getByRole('button',{name:'Devam ettir'}).click();if(await page.locator('.modal').count())await page.locator('.modal footer .btn.primary').click();await until('READY');
 await go(page,'#/settings');assert.ok(await page.$('#view'));await go(page,'#/settings/quota');assert.match(await page.innerText('#view'),/kota/i);
 assert.deepEqual(errors,[],errors.join('\n'));
});

test('Firefox: with more than 60 chats the older ones are reachable ("Daha eski sohbetler") and the list/thread have no horizontal overflow',{skip:SKIP,timeout:120_000},async t=>{
 const {f,page,errors}=await open(t,{empty:true});const chat=new ChatStore(f.store.db);
 const base=Date.now()-1_000_000;for(let i=1;i<=75;i++)chat.createConversation({title:`Eski sohbet ${String(i).padStart(2,'0')}`},base+i*10);
 await go(page,'#/chat');await page.waitForSelector('.chat-conversations .chat-row');
 assert.equal(await page.locator('.chat-conversations .chat-row').count(),60);
 await page.getByRole('button',{name:'Daha eski sohbetler'}).click();await page.waitForFunction(()=>document.querySelectorAll('.chat-conversations .chat-row').length===75,null,{timeout:10000});
 assert.equal(await page.getByRole('button',{name:'Daha eski sohbetler'}).count(),0);assert.match(await page.innerText('.chat-conversations'),/Eski sohbet 01/);
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 assert.deepEqual(errors,[],errors.join('\n'));
});
