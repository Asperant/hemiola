// Browser behaviour of the operations console, against a REAL panel (real server + SQLite) filled with fixture scenarios. Requires a Chrome/Chromium binary and playwright-core
// (found through PLAYWRIGHT_CORE / CHROME_BIN or the orchestrator's own tool install). If neither exists the tests are SKIPPED with an explicit message — never silently passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {startFixture,loginUrl,type FixtureOpts} from './console-fixture-server.js';
import {ev} from './console-fixtures.js';
import {ChatStore} from '../src/chat/store.js';
import {capturePin} from '../src/execution/git-pin.js';
import {confirmChatAction,recordAssistantAction} from '../src/chat/action-service.js';

const PW=process.env.PLAYWRIGHT_CORE||join(homedir(),'.local/share/ai-orchestrator/tools/playwright/node_modules/playwright-core');
const CHROME=process.env.CHROME_BIN||['/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser'].find(existsSync);
const available=existsSync(PW)&&!!CHROME;
let browser:any;
const SKIP=available?false:'no playwright-core / Chrome found (set PLAYWRIGHT_CORE and CHROME_BIN)';
test.before(async()=>{if(!available)return;const {chromium}=createRequire(import.meta.url)(PW);browser=await chromium.launch({headless:true,executablePath:CHROME,args:['--no-sandbox','--disable-gpu','--disable-background-networking','--disable-extensions','--disable-breakpad','--disable-crash-reporter','--disable-features=SpareRendererForSitePerProcess','--renderer-process-limit=1','--num-raster-threads=1']});});
test.after(async()=>{if(browser)await browser.close();});

type Page=any;
const freePort=()=>new Promise<number>(res=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=(s.address() as any).port;s.close(()=>res(p));});});
async function open(t:any,fx:FixtureOpts={},o:{w?:number;h?:number;scheme?:'light'|'dark';hash?:string;keepErrors?:boolean;touch?:boolean}={}){
 const f=await startFixture(fx);let fixtureClosing:Promise<void>|null=null;const closeFixture=()=>fixtureClosing??(fixtureClosing=f.close());t.after(()=>closeFixture());
 const ctx=await browser.newContext({viewport:{width:o.w??1440,height:o.h??900},colorScheme:o.scheme??'dark',...(o.touch?{hasTouch:true,isMobile:true}:{})});let closing:Promise<void>|null=null;const close=()=>closing??(closing=(async()=>{try{await ctx.close();}finally{await closeFixture();}})());t.after(()=>close());
 const page:Page=await ctx.newPage();const errors:string[]=[];
 page.on('pageerror',(e:any)=>errors.push('PAGEERROR '+e.message));// GET /api/tasks/:id/diff answers 409 by contract when a task has no pinned repository/commit (never started, withheld, non-git): that is an expected "diff unavailable" state, not a fault.
 const diffUnavailable=(u:string)=>/\/api\/tasks\/[0-9a-f-]{36}\/diff$/.test(new URL(u).pathname);
 page.on('console',(m:any)=>{if(m.type()==='error'&&!(/status of 409/.test(m.text())&&diffUnavailable(m.location().url||'http://x/')))errors.push('CONSOLE '+m.text());});page.on('requestfailed',(r:any)=>{if(!/\/api\/stream/.test(r.url()))errors.push('REQFAIL '+new URL(r.url()).pathname);});page.on('response',(r:any)=>{if(r.status()>=400&&!(r.status()===409&&diffUnavailable(r.url())))errors.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`);});
 await page.goto(loginUrl(f.base));
 try{await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});}
 catch(error){let pageState:any={};try{pageState=await page.evaluate(()=>({readyState:document.readyState,consoleReady:(window as any).__consoleReady===true,title:document.title,body:document.body.innerText.slice(0,500),scripts:[...document.scripts].map(s=>s.src?new URL(s.src).pathname:'inline')}));}catch{/* page may already be closed */}console.error(`# console readiness failed: ${JSON.stringify({message:error instanceof Error?error.message:String(error),path:new URL(page.url()).pathname,pageState,errors})}`);throw error;}
 if(o.hash)await go(page,f.base,o.hash);
 return {f,page,errors,ctx,close};
}
async function go(page:Page,base:string,hash:string){await page.evaluate((h:string)=>{location.hash=h;},hash);
 // Tests that wander away from a half-edited Settings page do not care about the edit: the unsaved-changes guard is exercised explicitly in its own test.
 await page.waitForTimeout(80);const guard=page.getByRole('button',{name:'Değişiklikleri at ve ayrıl'});if(await guard.isVisible().catch(()=>false))await guard.click();await settle(page);}
async function settle(page:Page){await page.waitForTimeout(150);await page.waitForFunction(()=>{const v=document.querySelector('#view');return !!v&&!v.querySelector('[aria-busy="true"]')&&v.children.length>0;},null,{timeout:15000});await page.waitForTimeout(250);}
const text=(page:Page,sel='#view')=>page.evaluate((s:string)=>document.querySelector(s)?.textContent||'',sel);
async function selectProject(page:Page,root:string){
 await page.locator('.project-picker-trigger').click();
 let index=await page.locator('.project-picker-option').evaluateAll((options:any[],value:string)=>options.findIndex(option=>option.dataset.projectRoot===value),root);
 if(index<0){await page.keyboard.press('Escape');await page.evaluate((value:string)=>{const key='console.chat.last.v1',saved=JSON.parse(localStorage.getItem(key)||'{}'),recent=Array.isArray(saved.recentProjects)?saved.recentProjects:[];saved.project=value;saved.recentProjects=[value,...recent.filter((item:string)=>item!==value)].slice(0,3);localStorage.setItem(key,JSON.stringify(saved));},root);await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await page.locator('.project-picker-trigger').click();index=await page.locator('.project-picker-option').evaluateAll((options:any[],value:string)=>options.findIndex(option=>option.dataset.projectRoot===value),root);}
 assert.ok(index>=0,`project is offered: ${root}`);await page.locator('.project-picker-option').nth(index).click();
}

test('safe smoke: local console fixture starts and renders the main landmark',{skip:SKIP},async t=>{
 const {page,errors}=await open(t,{empty:true});
 assert.equal(await page.evaluate(()=>document.documentElement.lang),'tr');
 assert.ok(await page.$('main#main'),'main landmark rendered');assert.deepEqual(errors,[]);
});

test('chat home and conversation: searchable route, safe Markdown text, composer controls and 390 px layout',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true},{w:390,h:844});
 assert.equal(await page.evaluate(()=>location.hash),'#/chat');assert.ok(await page.$('.chat-list'));assert.ok(await page.$('button[data-act="new-chat"]'));
 const chat=new ChatStore(f.store.db),conversation=chat.createConversation({title:'Safe preview'});const sent=chat.sendMessage(conversation.id,'Question',Date.now(),'44444444-4444-4444-8444-444444444444')!;
 f.store.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,created_at) VALUES(?,?,'assistant','text',?,'{}',?)").run(conversation.id,sent.turnId,'**Safe** <img src=x onerror=alert(1)> [bad](javascript:alert(1))',Date.now());
 await go(page,f.base,'#/chat/'+conversation.id);assert.match(await text(page),/Safe preview/);assert.ok(await page.$('.chat-input'));assert.ok(await page.$('button[data-act="send-chat"]'));
 assert.equal(await page.$eval('.chat-markdown img',()=>true).catch(()=>false),false,'hostile HTML stays text');assert.match(await text(page,'.chat-message.assistant .chat-markdown'),/onerror=alert/);
 const dims=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,layout:document.querySelector('.chat-layout')?.getBoundingClientRect().width}));assert.equal(dims.scroll,dims.width,'no horizontal page overflow at 390 px');assert.ok((dims.layout||0)<=dims.width);
 assert.equal(await page.isVisible('.bottom-nav'),false,'conversation uses the full phone viewport');assert.ok(await page.$('a.chat-back'));
 assert.deepEqual(errors,[],errors.join('\n'));
});

test('chat confirmation edits preserve drafts across polling and submit only the visible approved goal',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true});f.store.addWorkspace(f.cwd,true);
 const chat=new ChatStore(f.store.db),userRequest='Could you explain and then update the routing helper?';
 const createProposal=(title:string,goal:string)=>{
  const conversation=chat.createConversation({projectRoot:f.cwd,title:'Approval review'}),turn=chat.sendMessage(conversation.id,userRequest,Date.now())!;
  const result=recordAssistantAction(f.store,{conversationId:conversation.id,turnId:turn.turnId!,attempt:1,userRequest,action:{action:'start_task',title,goal,acceptance:['MODEL_ONLY_ACCEPTANCE'],paths:['MODEL_ONLY_PATH'],follows:null},sandboxReady:true,workerReady:true,now:Date.now()});
  assert.equal(result.status,'needs_confirmation');assert.ok('actionId'in result);
  const message=f.store.db.prepare('SELECT id FROM messages WHERE action_id=? ORDER BY id DESC LIMIT 1').get(result.actionId) as any;
  return {conversation,actionId:result.actionId,messageId:message.id};
 };
 const proposal=createProposal('Model proposed title','MODEL_GOAL_LINE_ONE\nMODEL_GOAL_LINE_TWO');
 await page.evaluate(()=>{const original=window.fetch;(window as any).__approvalRequests=[];window.fetch=((input:any,init:any)=>{if(String(input).includes('/api/chat/actions/')&&String(input).endsWith('/confirm'))(window as any).__approvalRequests.push(JSON.parse(init?.body||'{}'));return original.call(window,input,init);}) as any;});
 await go(page,f.base,'#/chat/'+proposal.conversation.id);
 const card=page.locator(`#message-${proposal.messageId}`),titleField=card.locator('[data-chat-approved-title]'),goalField=card.locator('[data-chat-approved-goal]');
 assert.match(await card.innerText(),/Onayınız|dikkat|Görevi başlatmamı/i,'plain-language decision card');assert.equal(await titleField.isVisible(),false,'technical fields are hidden until the person asks to edit');await card.locator('.chat-edit summary').click();
 assert.equal(await titleField.inputValue(),'Model proposed title');assert.equal(await goalField.inputValue(),'MODEL_GOAL_LINE_ONE\nMODEL_GOAL_LINE_TWO','the full multiline model proposal is shown');
 assert.equal(await titleField.getAttribute('maxlength'),'80');assert.equal(await goalField.getAttribute('maxlength'),'1500');
 const approvedTitle='T'.repeat(80),approvedGoal='Reviewed goal first line.\n'+ 'x'.repeat(1500-'Reviewed goal first line.\n'.length);
 await titleField.fill(approvedTitle);await goalField.fill(approvedGoal);await page.waitForTimeout(1800);
 assert.equal(await titleField.inputValue(),approvedTitle,'input draft survives the periodic repaint');assert.equal(await goalField.inputValue(),approvedGoal,'multiline draft survives the periodic repaint');
 await card.locator('button[data-op="confirm"]').click();await page.waitForFunction((id:number)=>!document.querySelector(`[data-id="${id}"][data-op="confirm"]`),proposal.actionId);
 const requestBodies=await page.evaluate(()=>(window as any).__approvalRequests);assert.deepEqual(requestBodies,[{expectStatus:'needs_confirmation',title:approvedTitle,goal:approvedGoal}]);
 const started=storeRow(f.store,proposal.actionId),task=f.store.get(started.task_id)!;assert.match(task.prompt,/Task title \(display only\): T{80}/);assert.ok(task.prompt.includes(approvedGoal));assert.doesNotMatch(task.prompt,/MODEL_GOAL_LINE_ONE|MODEL_ONLY_ACCEPTANCE|MODEL_ONLY_PATH/);

 f.store.db.prepare("UPDATE tasks SET status='COMPLETED' WHERE id=?").run(started.task_id);
 const blank=createProposal('Blank proposal title','BLANK_MODEL_GOAL');await go(page,f.base,'#/chat/'+blank.conversation.id);
 const blankCard=page.locator(`#message-${blank.messageId}`),blankGoal=blankCard.locator('[data-chat-approved-goal]');await blankCard.locator('.chat-edit summary').click();assert.equal(await blankGoal.inputValue(),'BLANK_MODEL_GOAL');
 await blankCard.locator('[data-chat-approved-title]').fill('Approved without supplemental goal');await blankGoal.fill('');
 await blankCard.locator('button[data-op="confirm"]').click();await page.waitForFunction((id:number)=>!document.querySelector(`[data-id="${id}"][data-op="confirm"]`),blank.actionId);
 const bodies=await page.evaluate(()=>(window as any).__approvalRequests);assert.deepEqual(bodies[1],{expectStatus:'needs_confirmation',title:'Approved without supplemental goal'},'blank goal is omitted from the request');
 const blankRow=storeRow(f.store,blank.actionId),blankPayload=JSON.parse(blankRow.payload),blankTask=f.store.get(blankRow.task_id)!;assert.equal(Object.hasOwn(blankPayload,'approvedGoal'),false);assert.doesNotMatch(blankTask.prompt,/BLANK_MODEL_GOAL/);
 const queuedProposal=createProposal('Queued proposal title','MODEL_QUEUED_GOAL'),active=f.store.submit('Active fixture task',f.cwd);f.store.db.prepare("UPDATE tasks SET status='RUNNING' WHERE id=?").run(active);
 // queueing is per conversation: the running task must have been started from THIS chat
 f.store.db.prepare("INSERT INTO chat_actions(conversation_id,turn_id,kind,status,payload,task_id,created_at) VALUES(?,NULL,'start_task','started','{}',?,?)").run(queuedProposal.conversation.id,active,Date.now());
 const queued=confirmChatAction(f.store,{actionId:queuedProposal.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,title:'Approved queued title',goal:'Edited approved goal\nsecond line',now:Date.now()});assert.equal(queued.status,'queued');
 await go(page,f.base,'#/chat/'+queuedProposal.conversation.id);const queuedCard=page.locator(`#message-${queuedProposal.messageId}`);await queuedCard.locator('.chat-approved-goal summary').click();assert.match(await queuedCard.locator('.chat-approved-goal').innerText(),/Edited approved goal\nsecond line/);assert.doesNotMatch(await queuedCard.locator('.chat-approved-goal').innerText(),/MODEL_QUEUED_GOAL/);
 const unscoped=chat.createConversation({title:'Project selection required'}),unscopedTurn=chat.sendMessage(unscoped.id,userRequest,Date.now())!;
 const blocked=recordAssistantAction(f.store,{conversationId:unscoped.id,turnId:unscopedTurn.turnId!,attempt:1,userRequest,action:{action:'start_task',title:'Unscoped proposal',goal:'UNSCOPED_GOAL',acceptance:[],paths:[],follows:null},sandboxReady:true,workerReady:true,now:Date.now()});
 assert.ok('actionId'in blocked);assert.equal(blocked.status,'needs_confirmation');assert.equal(blocked.reason,'project_required');const blockedMessage=f.store.db.prepare('SELECT id FROM messages WHERE action_id=?').get(blocked.actionId) as any;
 await go(page,f.base,'#/chat/'+unscoped.id);assert.equal(await page.$(`#message-${blockedMessage.id} [data-chat-approved-title]`),null,'project_required cards do not expose editable approval controls');
 assert.deepEqual(errors,[],errors.join('\n'));
});

function storeRow(store:any,id:number){return store.db.prepare('SELECT payload,task_id FROM chat_actions WHERE id=?').get(id) as any;}

test('chat: project/model context, first-message title, archive management and task detail drawer work on mobile',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{tasks:['completed']},{w:390,h:844});
 f.store.addWorkspace(f.cwd,true);f.store.syncModelCatalog([{provider:'codex',model:'gpt-6.1-sol',supported:true}]);f.store.setModelEnabled('codex','gpt-6.1-sol',true);
 const chat=new ChatStore(f.store.db),model={provider:'codex',model:'gpt-6.1-sol',effort:'high'},source=chat.createConversation({projectRoot:f.cwd,title:'Context source',modelPref:model});
 await go(page,f.base,'#/chat/'+source.id);await page.click('a.chat-back');await page.waitForFunction(()=>location.hash==='#/chat');await settle(page);
 assert.equal(await page.inputValue('[data-bind="new-project"]'),f.cwd,'the next chat starts in the project of the one just left');assert.match(await page.inputValue('[data-bind="new-model"]'),/gpt-6\.1-sol/,'and with its model');
 await page.fill('.chat-input','Explain a useful workflow');await page.click('button[data-act="send-chat"]');
 await page.waitForFunction((sourceId:string)=>location.hash.startsWith('#/chat/')&&decodeURIComponent(location.hash.split('/')[2])!==sourceId,source.id);const contextualId=decodeURIComponent(await page.evaluate(()=>location.hash.split('/')[2]));const contextual=chat.conversation(contextualId)!;
 assert.equal(contextual.project_root,f.cwd,'new conversation inherits the selected project');assert.deepEqual(JSON.parse(contextual.model_pref!),model,'new conversation inherits the selected model and effort');
 await page.waitForFunction(()=>document.querySelector('.chat-thread-head h1')?.textContent==='Explain a useful workflow');
 assert.equal(chat.conversation(contextualId)?.title,'Explain a useful workflow','first user message becomes the title');
 await page.locator('.chat-thread-head .chat-manage summary').click();await page.click('.chat-thread-head .chat-manage-menu [data-act="rename-chat"]');await page.fill('.modal input[type=text]','Renamed through the interface');await page.click('.modal footer .primary');await page.waitForFunction(()=>document.querySelector('.chat-thread-head h1')?.textContent==='Renamed through the interface');assert.equal(chat.conversation(contextualId)?.title,'Renamed through the interface');
 const manual=chat.createConversation({projectRoot:f.cwd,title:'Manual before message'});await go(page,f.base,'#/chat/'+manual.id);await page.fill('.chat-input','This first message must not replace my title');await page.click('button[data-act="send-chat"]');await page.waitForFunction(()=>document.querySelector('.chat-thread-head h1')?.textContent==='Manual before message');
 // the message must be stored before archiving: writing in an archived chat brings it back to the active list (one stated rule), so archiving first and sending second would undo the archive
 await page.waitForFunction(()=>document.querySelectorAll('.chat-message.user').length===1,null,{timeout:10000});assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM chat_turns WHERE conversation_id=?').get(manual.id) as any).n,1);
 await page.locator('.chat-thread-head .chat-manage summary').click();await page.click('.chat-thread-head .chat-manage-menu [data-act="archive-chat"]');await page.waitForFunction(()=>location.hash==='#/chat');await page.click('button[data-act="toggle-archived"]');await page.waitForFunction(()=>location.hash.includes('archived=1'));await page.waitForFunction(()=>/Manual before message/.test(document.querySelector('.chat-list')?.textContent||''),null,{timeout:10000,polling:200});assert.match(await text(page,'.chat-list'),/Manual before message/);
 await page.click('.chat-row');await settle(page);assert.equal((chat.conversation(manual.id) as any).archived,1);
 await page.locator('.chat-thread-head .chat-manage summary').click();await page.click('.chat-thread-head .chat-manage-menu [data-act="archive-chat"]');await page.waitForFunction((id:string)=>location.hash==='#/chat/'+id,manual.id);assert.equal((chat.conversation(manual.id) as any).archived,0,'unarchive updates the backend and keeps the person in the conversation');await go(page,f.base,'#/chat');
 await page.click('.chat-row:has-text("Manual before message")');await settle(page);await page.locator('.chat-thread-head .chat-manage summary').click();await page.click('.chat-thread-head .chat-manage-menu [data-act="delete-chat"]');assert.match(await text(page,'.modal'),/Geri alma/);await page.click('.modal footer .danger');await page.waitForFunction(()=>location.hash==='#/chat');assert.equal(chat.conversation(manual.id),undefined,'confirmed delete removes the conversation');
 const cardConversation=chat.createConversation({projectRoot:f.cwd,title:'Task card'});f.store.db.prepare("INSERT INTO messages(conversation_id,role,kind,content,meta,task_id,created_at) VALUES(?,'event','task_card','Task linked','{}',?,?)").run(cardConversation.id,f.seeded.ids.completed,Date.now());
 await go(page,f.base,'#/chat/'+cardConversation.id);await page.click('button[data-act="open-task-drawer"]');await page.waitForSelector('#drawer:not([hidden])');assert.match(await text(page,'#drawer-b'),/Add retry with backoff/);assert.equal(await page.$eval('#drawer',(e:any)=>getComputedStyle(e).position),'fixed');assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'task drawer fits the phone viewport');
 await page.click('#drawer button[data-act="close-drawer"]');await page.waitForSelector('#drawer[hidden]',{state:'attached'});await page.click('.chat-live-task a');await page.waitForFunction(()=>location.hash.includes('/tasks/'));await settle(page);assert.ok(await page.$('.task-grid'),'full task detail remains reachable from the chat card');
 assert.deepEqual(errors,[],errors.join('\n'));
});

test('chat attachments: client size cap gives a clear message; flagged secret-like content is excluded and explained',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true});const chat=new ChatStore(f.store.db),conversation=chat.createConversation({title:'Attachment safety'});await go(page,f.base,'#/chat/'+conversation.id);
 await page.locator('[data-chat-files]').setInputFiles({name:'too-large.txt',mimeType:'text/plain',buffer:Buffer.alloc(2_000_001,0x61)});await page.waitForFunction(()=>document.querySelector('[data-chat-upload-status]')?.textContent?.includes('boyutu sınırı'));
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM attachments').get() as any).n,0,'client limit prevents an unnecessary upload request');
 await page.locator('[data-chat-files]').setInputFiles({name:'credentials.txt',mimeType:'text/plain',buffer:Buffer.from('api_key=abcdefghijklmnopqrstuvwxyz012345')});await page.waitForFunction(()=>document.querySelector('[data-chat-upload-status]')?.textContent?.includes('gönderilmeyecek'));
 assert.match(await text(page,'.chat-attachment-list'),/olası gizli bilgi saptandı; içeriği gönderilmiyor/);await page.fill('.chat-input','Please summarize the attachment');await page.click('button[data-act="send-chat"]');await page.waitForSelector('.chat-message.user .chat-warning');assert.match(await text(page,'.chat-message.user .chat-warning'),/göreve gönderilmedi/);assert.match(await text(page,'.chat-attachment-note'),/tarama her sırrı bulmayı garanti etmez/);
 assert.deepEqual(errors,[],errors.join('\n'));
});

test('every route renders without console errors, CSP violations or failed requests (light and dark)',{skip:SKIP},async t=>{
 for(const scheme of ['dark','light'] as const){
  const {f,page,errors,close}=await open(t,{tasks:['completed','parallel','budget','refused','withheld','cleanup','hostile'],sandboxProbe:true},{scheme});
  const ids=f.seeded.ids;
  const routes=['#/overview','#/tasks','#/tasks/'+ids.completed,'#/tasks/'+ids.completed+'/dag','#/tasks/'+ids.completed+'/runs','#/tasks/'+ids.completed+'/files','#/tasks/'+ids.completed+'/verification','#/tasks/'+ids.completed+'/security','#/tasks/'+ids.completed+'/usage','#/tasks/'+ids.completed+'/events','#/tasks/'+ids.completed+'/result',
  '#/tasks/'+ids.budget,'#/tasks/'+ids.refused+'/security','#/tasks/'+ids.withheld+'/files','#/tasks/'+ids.parallel+'/runs','#/runs','#/providers','#/providers/claude','#/providers/antigravity','#/system','#/security','#/events','#/events?category=security','#/projects','#/projects/'+encodeURIComponent(f.cwd),'#/projects/'+encodeURIComponent(f.cwd)+'/git','#/projects/'+encodeURIComponent(f.cwd)+'/memory','#/settings','#/settings/chat','#/settings/models','#/settings/scheduler','#/settings/providers','#/settings/quota','#/settings/safety','#/settings/tasks','#/settings/taskPolicy','#/settings/updates','#/settings/diagnostics','#/settings/about'];
  for(const h of routes){await go(page,f.base,h);const body=await text(page);assert.ok(body.trim().length>40,`${scheme} ${h}: empty page`);assert.ok(!/Bu bölüm yüklenemedi|Görünüm çizilemedi/.test(body),`${scheme} ${h}: error box on a healthy fixture`);assert.ok(!/\[object |undefined|NaN/.test(body),`${scheme} ${h}: leaked JS value in the page text`);}
  assert.deepEqual(errors,[],scheme+': '+errors.join('\n'));
  await close();
 }
});

test('keyboard: skip link, rows are focusable and open with Enter, j/k move, Ctrl+K palette finds a task by id and by text, Esc closes and restores focus, arrows switch tabs',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{tasks:['completed','budget','parallel']});
 assert.equal(await page.evaluate(()=>document.documentElement.lang),'tr');
 await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement?.className),'skip','skip link is the first focusable element on a fresh load (initial focus is not stolen)');
 await go(page,f.base,'#/tasks');await page.evaluate(()=>(document.activeElement as HTMLElement).blur());
 await page.keyboard.press('j');const first=await page.evaluate(()=>document.activeElement?.getAttribute('data-href'));assert.match(first||'',/^#\/tasks\//);
 await page.keyboard.press('j');const second=await page.evaluate(()=>document.activeElement?.getAttribute('data-href'));assert.notEqual(second,first);await page.keyboard.press('k');assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('data-href')),first);
 assert.ok(await page.evaluate(()=>[...document.querySelectorAll('#view tr[data-href]')].every(r=>r.getAttribute('tabindex')==='0'&&r.getAttribute('role')==='link')),'every clickable row is keyboard reachable');
 await page.keyboard.press('Enter');await settle(page);assert.match(await page.evaluate(()=>location.hash),/^#\/tasks\/[0-9a-f-]{36}$/);
 // tabs: arrow keys
 await page.focus('.tabs [role=tab][aria-selected=true]');await page.keyboard.press('ArrowRight');await settle(page);assert.match(await page.evaluate(()=>location.hash),/\/files$/);
 // palette
 const trigger=await page.$('button[data-act="palette"]');await trigger!.focus();await page.keyboard.press('Control+k');await page.waitForSelector('.palette');
 assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('role')),'combobox');
 await page.keyboard.type(f.seeded.ids.budget!.slice(0,8));await page.waitForSelector('.palette li.it[role=option]:has-text("Return exactly OK")');
 await page.keyboard.press('Escape');assert.equal(await page.$('.palette'),null);assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('data-act')),'palette','focus returns to where it was');
 await page.keyboard.press('Control+k');await page.keyboard.type('storage adapters');await page.waitForSelector('.palette li.it:has-text("Refactor the four storage adapters")');
 await page.keyboard.press('Enter');await settle(page);assert.equal(await page.evaluate(()=>location.hash),'#/tasks/'+f.seeded.ids.parallel);
});

test('live refresh PATCHES the page: drawer, tab, expanded sections, scroll, selected row and a focused input survive; unchanged nodes keep their identity',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{tasks:['completed','parallel','budget','large']},{hash:'#/tasks'});
 await page.focus('input[data-bind="q"]');await page.keyboard.type('/');await page.waitForTimeout(900);await settle(page);
 await page.evaluate(()=>{(document.querySelector('#view tr[data-href]') as any).__mark='kept';(window as any).__reqs=0;const o=window.fetch;window.fetch=((...a:any[])=>{if(String(a[0]).includes('/api/tasks?'))(window as any).__reqs++;return o.apply(window,a as any);}) as any;});
 // trigger an SSE `rev` by writing a new event row (the server polls every 1.5 s)
 f.store.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(f.seeded.ids.completed,'node_started',JSON.stringify({node:'zzz'}),Date.now());
 await page.waitForFunction(()=>(window as any).__reqs>=1,null,{timeout:8000});await page.waitForTimeout(400);
 assert.equal(await page.evaluate(()=>(document.querySelector('#view tr[data-href]') as any).__mark),'kept','row element was patched, not rebuilt');
 assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('data-bind')),'q','focused filter input keeps focus');assert.equal(await page.inputValue('input[data-bind="q"]'),'/');
 // task page: tab + drawer + open <details> + scroll
 const run=await page.evaluate(async()=>{const r=await (await fetch('/api/runs?status=running')).json();return r.items[0].callId as string;});
 await go(page,f.base,`#/tasks/${f.seeded.ids.parallel}/runs?drawer=run:${encodeURIComponent(run)}`);await page.waitForSelector('#drawer:not([hidden]) .db');
 await page.evaluate(()=>{const d=document.querySelector('#drawer details.fold') as HTMLDetailsElement;if(d)d.open=true;(document.querySelector('#view table tbody tr') as any).__mark='row';(window as any).__reqs=0;const o=window.fetch;window.fetch=((...a:any[])=>{if(String(a[0]).includes('/api/runs'))(window as any).__reqs++;return o.apply(window,a as any);}) as any;});
 f.store.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(f.seeded.ids.parallel,'node_started',JSON.stringify({node:'again'}),Date.now());
 await page.waitForFunction(()=>(window as any).__reqs>=1,null,{timeout:8000});await page.waitForTimeout(500);
 const st=await page.evaluate(()=>({hash:location.hash,drawer:!document.querySelector('#drawer')!.hasAttribute('hidden'),open:(document.querySelector('#drawer details.fold') as HTMLDetailsElement|null)?.open,mark:(document.querySelector('#view table tbody tr') as any)?.__mark,sel:document.querySelector('.tabs[aria-label="Teknik ayrıntılar"] [aria-selected=true]')?.textContent?.trim()}));
 assert.match(st.hash,/\/runs\?drawer=run/);assert.equal(st.drawer,true);assert.equal(st.open,true,'expanded section stays expanded');assert.equal(st.mark,'row');assert.match(st.sel||'',/Çalıştırmalar/);
 // scroll position on a tall page (60-row table) survives a refresh
 await go(page,f.base,`#/tasks/${f.seeded.ids.large}/dag?view=table`);await page.evaluate(()=>{window.scrollTo(0,500);(window as any).__reqs=0;const o=window.fetch;window.fetch=((...a:any[])=>{if(String(a[0]).includes('/live'))(window as any).__reqs++;return o.apply(window,a as any);}) as any;});
 const y0=await page.evaluate(()=>Math.round(scrollY));assert.ok(y0>=300,'page is tall enough to scroll ('+y0+')');
 f.store.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(f.seeded.ids.large,'node_started',JSON.stringify({node:'m41'}),Date.now());
 await page.waitForFunction(()=>(window as any).__reqs>=1,null,{timeout:8000});await page.waitForTimeout(500);assert.ok(Math.abs(await page.evaluate(()=>Math.round(scrollY))-y0)<=2,'scroll position kept');
});

test('partial failure stays local: a failing endpoint shows an error box in its own panel while the rest of the page keeps working',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','parallel']});
 await page.route('**/api/providers',(r:any)=>r.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:'boom'})}));
 await go(page,f.base,'#/overview');
 assert.ok(/Bu bölüm yüklenemedi: boom/.test(await text(page,'#lanes')),'the lane panel shows its own error');
 assert.ok(/Aktif çalıştırmalar/.test(await text(page)),'other panels still render');assert.ok((await text(page)).includes('Kuyruk'));assert.ok(await page.$('#view .strip'),'status strip still rendered');
 assert.ok(await page.$('[data-act="reload"]'),'the broken panel offers a retry');
 await page.unroute('**/api/providers');await page.click('[data-act="reload"]');await page.waitForFunction(()=>!document.querySelector('#view')!.textContent!.includes('Bu bölüm yüklenemedi'),null,{timeout:8000});
});

test('XSS: hostile prompt/result text is rendered as text everywhere (list, detail, result, palette); nothing executes',{skip:SKIP},async t=>{
 const {page,f,errors}=await open(t,{tasks:['hostile']});
 const id=f.seeded.ids.hostile!;
 for(const h of ['#/tasks','#/tasks/'+id,'#/tasks/'+id+'/result','#/events','#/search']){await go(page,f.base,h);}
 await go(page,f.base,'#/tasks/'+id);assert.ok((await text(page)).includes('<img src=x onerror='));assert.equal(await page.$('#view img'),null);assert.equal(await page.$('#view script'),null);
 await go(page,f.base,'#/tasks/'+id+'/result');assert.ok((await text(page)).includes('<script>window.__xss=3</script>'));
 await page.keyboard.press('Control+k');await page.keyboard.type('onerror');await page.waitForSelector('.palette li.it:has-text("onerror")');assert.equal(await page.$('.palette img'),null);await page.keyboard.press('Escape');
 assert.equal(await page.evaluate(()=>(window as any).__xss),undefined,'no hostile script ran');assert.deepEqual(errors,[]);
});

test('retry safety is rendered and enforced: budget exhaustion is closed with the way forward; unverified cleanup needs both acknowledgements AND the typed task id',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['budget','cleanup','refused']});
 await go(page,f.base,'#/tasks/'+f.seeded.ids.budget);
 const band=await text(page,'.band');assert.match(band,/Görev bütçesi tükendi/);assert.match(band,/Yeniden deneme kapalı/);assert.match(band,/Dosyalar açısından yeniden deneme güvenli: evet/);assert.match(band,/Şu an yeniden denenebilir: hayır/);
 const retry=await page.$('button[data-arg$=":retry"]');assert.equal(await retry!.isDisabled(),true);assert.match(await retry!.getAttribute('title')||'',/Bütçe bu yeniden denemeye yetmiyor/);
 await page.click('button[data-act="clone"]');await page.waitForSelector('.modal:has-text("Yeni görev")');assert.match(await page.inputValue('.modal textarea'),/Return exactly OK/);assert.ok(Number(await page.inputValue('.modal input[type=number][placeholder="sınırsız"]:near(:text("Çağrı bütçesi"))').catch(()=>'10'))>=0);await page.keyboard.press('Escape');
 // cleanup not verified
 await go(page,f.base,'#/tasks/'+f.seeded.ids.cleanup);
 const b2=await text(page,'.band');assert.match(b2,/Süreç kapanışı: DOĞRULANAMADI/);assert.match(b2,/Dosyalar uzlaştırılabilir: hayır/);assert.match(b2,/Kısmi \(yarım\) düğüm: 1/);
 let posts=0;page.on('request',(r:any)=>{if(r.method()==='POST'&&/\/retry$/.test(r.url()))posts++;});
 await page.click('button[data-arg$=":retry"]');await page.waitForSelector('.modal');
 const confirm=await page.$('.modal footer .btn.primary');assert.equal(await confirm!.isDisabled(),true);
 const boxes=await page.$$('.modal input[type=checkbox]');assert.equal(boxes.length,2);
 await boxes[0]!.check();await boxes[1]!.check();assert.equal(await confirm!.isDisabled(),true,'still disabled: the task id has not been typed');
 await page.fill('.modal input[type=text]','wrong');assert.equal(await confirm!.isDisabled(),true);
 await page.fill('.modal input[type=text]',f.seeded.ids.cleanup!.slice(0,8));assert.equal(await confirm!.isDisabled(),false);
 await page.keyboard.press('Escape');await page.waitForSelector('.modal',{state:'detached'});assert.equal(posts,0,'closing the dialog sends nothing');
 await page.click('button[data-arg$=":retry"]');await page.waitForSelector('.modal');for(const b of await page.$$('.modal input[type=checkbox]'))await b.check();await page.fill('.modal input[type=text]',f.seeded.ids.cleanup!.slice(0,8));
 await page.click('.modal footer .btn.primary');await page.waitForSelector('.modal',{state:'detached'});assert.equal(posts,1,'exactly one request (no double submit)');
 const st=(f.store.db.prepare('SELECT status FROM tasks WHERE id=?').get(f.seeded.ids.cleanup) as any).status;assert.equal(st,'READY');
 // security_refused: informative, not alarming-by-colour-only
 await go(page,f.base,'#/tasks/'+f.seeded.ids.refused);assert.match(await text(page,'.band'),/Güvenlik politikası çağrıyı reddetti/);assert.match(await text(page,'.band'),/hiç çalıştırılmadı/);
});

test('task list keeps routine protection evidence out of the primary columns while security failures remain visible',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','refused']},{hash:'#/tasks'});
 const headers=await page.$$eval('#view thead th',(xs:any[])=>xs.map(x=>x.textContent.trim()));
 assert.ok(headers.length>0);assert.ok(!headers.includes('Güvenlik'));
 assert.match(await text(page),/Güvenlik politikası çağrıyı reddetti/,'a real security refusal remains visible through its outcome');
 assert.ok(await page.$('.badge.bad, .badge.danger, .tone-bad'),'the refused task retains an alert state');
});

test('cancel of a running task is a structured dialog that requires one acknowledgement; a stale screen is refused by the server and explained',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['parallel']},{hash:'#/tasks'});
 const id=f.seeded.ids.parallel!;await go(page,f.base,'#/tasks/'+id);
 await page.click('button[data-arg$=":cancel"]');await page.waitForSelector('.modal');assert.match(await text(page,'.modal'),/SİLİNMEZ ve geri alınmaz/);assert.match(await text(page,'.modal'),/Geri alma/);
 const ok=await page.$('.modal footer .btn.danger');assert.equal(await ok!.isDisabled(),true);assert.equal(await page.locator('.modal input[type=text]').count(),0,'no task id to type');await page.check('.modal input[type=checkbox]');assert.equal(await ok!.isDisabled(),false);
 // the task changes under the operator's feet: the server must refuse and the dialog must say why
 f.store.db.prepare("UPDATE tasks SET status='PAUSED' WHERE id=?").run(id);await ok!.click();await page.waitForSelector('.modal .err-box:not([hidden])');assert.match(await text(page,'.modal .err-box'),/Görev durumu değişti/);
 assert.equal((f.store.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any).status,'PAUSED','nothing was cancelled');
 assert.equal(await page.$('.modal footer .btn.danger')!==null,true,'dialog stays open for the operator to decide');
});

test('phone (390×844): task pause/resume/cancel/retry controls and ordinary preferences work; task creation works and the scheduler remains gated',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['parallel','cleanup','budget']},{w:390,h:844});
 assert.equal(await page.isVisible('.bottom-nav'),true);assert.ok(await page.$eval('.rail',(e:any)=>e.getBoundingClientRect().right<=0),'the rail is off-canvas until the menu is opened');
 assert.deepEqual(await page.$$eval('.bottom-nav a',(a:any[])=>a.map(x=>x.textContent.trim().split(' ')[0])),['Sohbet','Görevler','Projeler','Ayarlar']);
 await go(page,f.base,'#/tasks');assert.equal(await page.isVisible('button[data-act="new-task"]'),true,'task creation is available on a phone');
 await go(page,f.base,'#/tasks/'+f.seeded.ids.parallel);assert.ok(await page.isVisible('button[data-arg$=":pause"]'));assert.ok(await page.isVisible('button[data-arg$=":cancel"]'));
 await go(page,f.base,'#/tasks/'+f.seeded.ids.cleanup);assert.ok(await page.isVisible('button[data-arg$=":retry"]'));assert.ok(await page.isVisible('button[data-arg$=":cancel"]'));assert.ok(await page.$('button[data-act="clone"]:visible'),'copy-as-new-task is available on a phone too');
 assert.ok((await text(page,'.band')).length>40,'status and reason are still readable');
 await go(page,f.base,'#/system');assert.match(await text(page),/yalnızca masaüstü/);assert.equal(await page.isDisabled('button[data-act="apply"]'),true);
 await go(page,f.base,'#/settings/chat');assert.ok(await page.isVisible('[data-chat-preferences] input[name="graceMs"]'));await page.fill('[data-chat-preferences] input[name="graceMs"]','7');await page.click('[data-chat-preferences] button[data-act="chat-preferences-save"]');await page.waitForSelector('.toast');await page.reload();await settle(page);assert.equal(await page.inputValue('[data-chat-preferences] input[name="graceMs"]'),'7','normal chat preferences save and survive reload on a phone');
 await page.keyboard.press('Control+k');await page.waitForSelector('.palette');await page.keyboard.type('storage');await page.waitForSelector('.palette li.it:has-text("Refactor")');assert.equal(await page.$('.palette li.it:has-text("Yeni görev")'),null);await page.keyboard.press('Escape');
 await page.click('button[data-act="menu"]');await page.waitForTimeout(400);assert.ok(await page.$eval('.rail',(e:any)=>e.getBoundingClientRect().left>=0),'menu opens the rail');
 await page.evaluate(()=>{location.hash='#/overview?drawer=attention:all';});await page.waitForSelector('#drawer:not([hidden])');
});

test('tablet (1024): collapsed rail, drawer overlays the content with a scrim, writes limited to task controls (no scheduler change)',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','parallel']},{w:1024,h:800,hash:'#/overview'});
 assert.equal((await page.$eval('.rail',(e:any)=>e.getBoundingClientRect().width)),56);assert.equal(await page.isVisible('.rail .label'),false);
 await go(page,f.base,'#/overview?drawer=provider:claude');await page.waitForSelector('#drawer:not([hidden])');assert.equal(await page.$eval('#drawer',(e:any)=>getComputedStyle(e).position),'fixed');assert.equal(await page.isVisible('.scrim'),true);
 await go(page,f.base,'#/system');assert.equal(await page.isDisabled('button[data-act="apply"]'),true);assert.match(await text(page),/≥1280 px/);
 await go(page,f.base,'#/tasks/'+f.seeded.ids.parallel);assert.ok(await page.$('button[data-arg$=":cancel"]'),'task controls remain on tablet');
});

test('no page-level horizontal overflow on key pages at 1920, 1440, 1024 and 390 px (long titles, paths and hashes included)',{skip:SKIP},async t=>{
 const sizes=[[1920,1080],[1440,900],[1024,768],[390,844]] as const;const overflows:string[]=[];
 for(const [w,h] of sizes){
  const {page,f,close}=await open(t,{tasks:['completed','parallel','budget','cleanup','large','hostile']},{w,h});
  const ids=f.seeded.ids;
  for(const hh of ['#/overview','#/tasks','#/tasks/'+ids.completed,'#/tasks/'+ids.completed+'/dag','#/tasks/'+ids.completed+'/runs','#/tasks/'+ids.cleanup,'#/tasks/'+ids.large+'/dag','#/runs','#/providers/codex','#/system','#/security','#/events','#/projects','#/settings/safety','#/settings/models','#/settings/providers','#/settings/quota','#/settings/tasks','#/settings/taskPolicy','#/settings/updates']){
   await go(page,f.base,hh);const info=await page.evaluate(()=>{const over=document.documentElement.scrollWidth-window.innerWidth;const culprits=over<=1?[]:[...document.querySelectorAll('#view *')].filter(e=>e.getBoundingClientRect().right>window.innerWidth+1).slice(0,4).map(e=>e.tagName.toLowerCase()+(e.className&&typeof e.className==='string'?'.'+e.className.split(' ')[0]:''));return {over,culprits};});overflows.push(...(info.over<=1?[]:[`${w}px ${hh}: page overflows by ${info.over}px (${info.culprits.join(', ')})`]));}
  await close();
 }
 assert.deepEqual(overflows,[],overflows.join('\n'));
});

test('DAG: 60 nodes render quickly and remain usable — keyboard, zoom, fit, table alternative, node drawer, writer/read-only never by colour alone',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['large']});
 const t0=Date.now();await go(page,f.base,`#/tasks/${f.seeded.ids.large}/dag`);await page.waitForSelector('.dag-node');const ms=Date.now()-t0;assert.ok(ms<4000,'rendered in '+ms+' ms');
 assert.equal(await page.$$eval('.dag-node',(n:any[])=>n.length),60);
 assert.ok(await page.$$eval('.dag-node.ro',(n:any[])=>n.length)>0&&await page.$$eval('.dag-node.wr',(n:any[])=>n.length)>0);
 assert.ok(await page.$$eval('.dag-node',(ns:any[])=>ns.every(n=>/(Salt okunur|Dosya değiştirir)/.test(n.getAttribute('aria-label')||''))),'every node names read-only vs writer in text, not only a colour');
 assert.ok(await page.$$eval('.dag-node.wr .bar',(bs:any[])=>bs.length>0&&bs.every(b=>Number(b.getAttribute('width'))>0))&&await page.$$eval('.dag-node.ro .bar',(bs:any[])=>bs.every(b=>Number(b.getAttribute('width'))===0)),'compact nodes mark writers with a shape (edge bar), not only a colour');
 assert.ok(await page.$$eval('.dag-node',(ns:any[])=>ns.every(n=>n.getAttribute('aria-label')&&n.getAttribute('tabindex')==='0')),'nodes are focusable and named');
 const w0=await page.$eval('.dag-svg',(s:any)=>Number(s.getAttribute('width')));await page.click('button[data-act="dag-zoom"][data-arg="in"]');const w1=await page.$eval('.dag-svg',(s:any)=>Number(s.getAttribute('width')));assert.ok(w1>w0);
 await page.click('button[data-act="dag-fit"]');const w2=await page.$eval('.dag-svg',(s:any)=>Number(s.getAttribute('width')));assert.ok(w2<=await page.$eval('.dag-box',(b:any)=>b.clientWidth));
 await page.click('button[data-act="dag-actual"]');assert.equal(await page.$eval('.dag-svg',(s:any)=>s.getAttribute('data-sc')),'1');
 assert.match(await text(page),/Bitiş tahmini güvenilir veri oluşana kadar gösterilmiyor/);assert.doesNotMatch(await text(page),/20 s × complexity|kritik yol/);
 // drawer from keyboard
 await page.focus('.dag-node >> nth=3');await page.keyboard.press('Enter');await page.waitForSelector('#drawer:not([hidden])');assert.match(await page.evaluate(()=>location.hash),/drawer=node%3Am/);
 const dtxt=await text(page,'#drawer');assert.match(dtxt,/Dosya kapsamları/);assert.match(dtxt,/Kabul ölçütleri/);assert.match(dtxt,/Bağımlılıklar/);assert.match(dtxt,/(Yazıcı|Salt okunur)/);
 // table alternative + dynamic marker
 await page.click('button[data-act="dagview"][data-arg="table"]');await settle(page);assert.equal(await page.$$eval('#dagbox table tbody tr',(r:any[])=>r.length),60);assert.match(await text(page),/dinamik/);
 await page.click('button[data-act="dagview"][data-arg="graph"]');await settle(page);
 // live refresh keeps the zoom the operator chose
 await page.click('button[data-act="dag-zoom"][data-arg="in"]');const z=await page.$eval('.dag-svg',(s:any)=>s.getAttribute('width'));
 f.store.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(f.seeded.ids.large,'node_started',JSON.stringify({node:'m41'}),Date.now());await page.waitForTimeout(3500);
 assert.equal(await page.$eval('.dag-svg',(s:any)=>s.getAttribute('width')),z,'zoom survives refresh');
});

test('DAG: a live node duration ticks every second and stays attached to the node',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['parallel']});await go(page,f.base,`#/tasks/${f.seeded.ids.parallel}/dag`);await page.waitForSelector('.dag-node [data-tick="elapsed"]');
 const clock=page.locator('.dag-node [data-tick="elapsed"]').first();const node=clock.locator('xpath=ancestor::*[contains(@class,"dag-node")][1]');const route=node.locator('.m');const before=(await clock.textContent())||'';const providerLabel=(await route.textContent())||'';assert.ok(providerLabel.trim().length>0,'the node shows its provider/model');await page.waitForTimeout(1200);const after=(await clock.textContent())||'';assert.notEqual(after,before,'the local ticker advances while the task response stays the same');assert.equal(await route.textContent(),providerLabel,'live ticking preserves provider/model metadata');
});

test('Gantt: parallel live runs overlap and the live bars keep growing; protection is announced in text',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['parallel']});
 await go(page,f.base,`#/tasks/${f.seeded.ids.parallel}/runs`);await page.waitForSelector('.gbar.live');
 assert.equal(await page.$$eval('.gbar.live',(b:any[])=>b.length),4);assert.match(await text(page),/En çok eşzamanlı: 4/);
 const w0=await page.$$eval('.gbar.live .gb',(r:any[])=>r.map(x=>Number(x.getAttribute('width'))));await page.waitForTimeout(3600);
 const w1=await page.$$eval('.gbar.live .gb',(r:any[])=>r.map(x=>Number(x.getAttribute('width'))));assert.ok(w1.every((v:number,i:number)=>v>=w0[i]!)&&w1.some((v:number,i:number)=>v>w0[i]!),'live bars lengthen with time');
 assert.ok((await page.$$eval('.gbar',(b:any[])=>b.map(x=>x.getAttribute('aria-label')))).every((l:string)=>/Sandbox kanıtlı/.test(l)),'each bar names its protection');
});

test('UNKNOWN / STALE are never drawn as numbers: unknown quota is hatched + "bilinmiyor", never %0; stale data is labelled; unknown token usage says BİLİNMİYOR',{skip:SKIP},async t=>{
 const u=await open(t,{tasks:['completed'],quota:'unknown'},{hash:'#/overview'});
 const lanes=await text(u.page,'#lanes');assert.match(lanes,/bilinmiyor/);assert.ok(!/%0\b/.test(lanes)&&!/%\s?0\s/.test(lanes),'no zero percent');assert.ok(await u.page.$('#lanes .bar.unk'));
 await go(u.page,u.f.base,'#/providers/claude');assert.match(await text(u.page),/Kota verisi yok — bilinmiyor|Bilinmiyor/);
 await go(u.page,u.f.base,'#/tasks/'+u.f.seeded.ids.completed+'/usage');assert.match(await text(u.page),/BİLİNMİYOR/);
 await go(u.page,u.f.base,'#/runs');await u.page.click('#view tr[data-href] >> nth=0');await u.page.waitForSelector('#drawer:not([hidden])');assert.match(await text(u.page,'#drawer'),/BİLİNMİYOR/);
 await u.close();
 const s=await open(t,{tasks:['completed'],quota:'stale'},{hash:'#/overview'});assert.match(await text(s.page,'#lanes'),/eski/);assert.ok(await s.page.$('#lanes .bar.stale'));
 await go(s.page,s.f.base,'#/providers');assert.match(await text(s.page),/eski/);
 await s.close();
});

test('overview is a control room: heartbeat-derived live runs, provider lanes, queue, attention; worker offline / providers unavailable are stated, not hidden',{skip:SKIP},async t=>{
 const a=await open(t,{tasks:['parallel','budget','completed']},{hash:'#/overview'});
 assert.equal(await a.page.$$eval('#active-runs tbody tr',(r:any[])=>r.length),4);assert.match(await text(a.page,'.strip'),/Çalışan çağrı\s*4/);assert.equal(await a.page.$$eval('#lanes .lane',(r:any[])=>r.length),3);
 assert.match(await text(a.page,'#queue'),/Sırada/);assert.match(await text(a.page,'#attention'),/Görev bütçesi tükendi/);assert.ok(await a.page.$('#active-runs .badge'),'protection badge on each run');
 assert.match(await text(a.page,'#lanes'),/Eşzamanlılık\s*\d\/2/);assert.ok(!(await text(a.page,'.strip')).includes('64'),'the ready=64 probe is not shown anywhere');
 await a.close();
 const off=await open(t,{tasks:['parallel','completed'],worker:'offline'},{hash:'#/overview'});
 assert.match(await text(off.page),/Worker çalışmıyor — görevler ilerleyemez/);assert.match(await text(off.page,'.strip'),/çevrimdışı/);assert.match(await text(off.page,'#active-runs'),/Canlı çalıştırma yok|Worker çalışmıyor/);assert.match(await text(off.page,'.top'),/Servis çevrimdışı/);assert.equal(await off.page.$$eval('#active-runs tbody tr',(r:any[])=>r.length),0,'persisted RUNNING nodes are not shown as live runs');
 await off.close();
 const stale=await open(t,{tasks:['completed'],worker:'stale'},{hash:'#/overview'});assert.match(await text(stale.page,'.strip'),/nabız eski/);
 await stale.close();
 const un=await open(t,{tasks:['completed'],providerUnavailable:'codex'},{hash:'#/overview'});assert.match(await text(un.page,'#lanes'),/Kullanılamıyor/);
 await un.close();
 const calm=await open(t,{tasks:['completed']},{hash:'#/overview'});assert.match(await text(calm.page,'#attention'),/Müdahale gerektiren bir durum yok/);
 await calm.close();
 const emptyP=await open(t,{empty:true},{hash:'#/overview'});assert.match(await text(emptyP.page,'#active-runs'),/Şu an çalışan ajan yok/);assert.match(await text(emptyP.page,'#queue'),/Kuyruk boş/);
 await emptyP.close();
});

test('security page: posture, coverage and events are evidence-based and link to tasks and runs; protection badges carry text',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','refused','cleanup','withheld']},{hash:'#/security'});
 const body=await text(page);assert.match(body,/Ajan dosya koruması \(sandbox\)/);assert.match(body,/Tüm ajanlar/);assert.match(body,/Probe başarılı/);assert.match(body,/Süreç ağacı denetimi/);assert.match(body,/Doğrulama izolasyonu/);assert.match(body,/Korunan yollar/);assert.match(body,/Ağ izole değil/);
 assert.match(await text(page,'#coverage'),/Sandbox kanıtlı/);assert.ok(/× 6/.test(await text(page,'#coverage')));
 const links=await page.$$eval('#events tr[data-href]',(r:any[])=>r.map(x=>x.getAttribute('data-href')));assert.ok(links.length>=3&&links.every((l:string)=>l.includes('drawer=event')));
 assert.ok(await page.$$eval('#events a[href^="#/tasks/"]',(a:any[])=>a.length)>=3,'each event links to its task');
 await page.click('#events tr[data-href] >> nth=0');await page.waitForSelector('#drawer:not([hidden])');assert.match(await text(page,'#drawer'),/Ham JSON \(Gelişmiş\)/);
 assert.equal(await page.$eval('#drawer details.fold',(d:any)=>d.open),false,'raw JSON is folded by default');
 // protection badge text is always available to assistive tech
 assert.ok(await page.$$eval('.badge[aria-label*="Sandbox kanıtlı"]',(b:any[])=>b.length)>=1);
 // the page itself is read-only
 assert.equal(await page.$('#view input:not([data-bind]), #view textarea, #view select'),null);
 // an older worker that does not report probes: unknown, said plainly
 const old=await open(t,{tasks:['completed'],effective:false,sandboxProbe:false},{hash:'#/security'});assert.match(await text(old.page),/Worker etkin ayarlarını bildirmiyor/);assert.match(await text(old.page),/Probe sonucu bildirilmedi/);
});

test('events explorer: category chips and filters live in the URL, rows open an event drawer, raw JSON is Advanced, live follow is opt-in',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','refused']},{hash:'#/events'});
 const n0=await page.$$eval('#view tbody tr',(r:any[])=>r.length);assert.ok(n0>10);
 await page.click('button[data-act="cat"][data-arg="security"]');await settle(page);assert.match(await page.evaluate(()=>location.hash),/category=security/);
 assert.ok(await page.$$eval('#view tbody tr',(rows:any[])=>rows.length>0&&rows.every(r=>/Güvenlik/.test(r.children[2].textContent))));
 await page.selectOption('select[data-bind="severity"]','error');await settle(page);assert.ok(await page.$$eval('#view tbody tr',(rows:any[])=>rows.every(r=>/Hata/.test(r.children[1].textContent))));
 await page.click('#view tbody tr >> nth=0');await page.waitForSelector('#drawer:not([hidden])');assert.match(await text(page,'#drawer'),/Alanlar|Özet/);assert.equal(await page.$eval('#drawer details.fold',(d:any)=>d.open),false);
 await page.keyboard.press('Escape');await page.waitForSelector('#drawer',{state:'hidden'});assert.ok(!/drawer=/.test(await page.evaluate(()=>location.hash)));
 await page.click('button[data-act="clear"]');await settle(page);assert.equal(await page.$$eval('#view tbody tr',(r:any[])=>r.length),n0);
 // follow is opt-in: without it a new event does not move the list; with it the list refreshes
 await page.evaluate(()=>{(window as any).__ev=0;const o=window.fetch;window.fetch=((...a:any[])=>{if(String(a[0]).includes('/api/events?'))(window as any).__ev++;return o.apply(window,a as any);}) as any;});
 f.store.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(f.seeded.ids.completed,'node_started',JSON.stringify({node:'q1'}),Date.now());await page.waitForTimeout(3500);assert.equal(await page.evaluate(()=>(window as any).__ev),0,'no auto refresh while following is off');
 await page.click('button[data-act="follow"]');await settle(page);const before=await page.evaluate(()=>(window as any).__ev);
 f.store.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(f.seeded.ids.completed,'node_started',JSON.stringify({node:'q2'}),Date.now());await page.waitForFunction((b:number)=>(window as any).__ev>b,before,{timeout:8000});
});

test('runs: global table opens a lifecycle drawer at #/runs/<callId>; the drawer shows protection, usage, budget, routing and a folded raw view',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','parallel']},{hash:'#/runs'});
 assert.ok(await page.$$eval('#view tbody tr',(r:any[])=>r.length)>=10);assert.match(await text(page),/Çalışıyor/);
 await page.click('#view tbody tr[data-href] >> nth=0');await page.waitForSelector('#drawer:not([hidden])');
 assert.match(await page.evaluate(()=>location.hash),/^#\/runs\/.+/);const d=await text(page,'#drawer');for(const s of ['Koruma','Kullanım','Bütçe','Yaşam döngüsü','Çağrı kimliği'])assert.ok(d.includes(s),s);
 assert.equal(await page.$eval('#drawer details.fold:last-of-type',(x:any)=>x.open),false);
 await page.reload();await settle(page);await page.waitForSelector('#drawer:not([hidden])');assert.match(await text(page,'#drawer'),/Koruma/,'deep link restores the drawer after a reload');
 await page.selectOption('select[data-bind="provider"]','codex');await settle(page);assert.ok(await page.$$eval('#view tbody tr',(rows:any[])=>rows.length>0&&rows.every(r=>/Codex/.test(r.children[3].textContent))));
});

test('providers: list → detail as one entity; read-only note; estimate only with enough data and labelled Tahmini; no write controls',{skip:SKIP},async t=>{
 const {page,f,close}=await open(t,{tasks:['completed']},{hash:'#/providers'});
 assert.equal(await page.$$eval('#view tbody tr',(r:any[])=>r.length),3);await page.click('#view tr[data-href] >> nth=1');await settle(page);assert.match(await page.evaluate(()=>location.hash),/^#\/providers\/(claude|codex|antigravity)$/);
 const body=await text(page);for(const s of ['Durum ve politika','Kota','Kullanım (son 24 saat)','Modeller','Adaptif eşzamanlılık durumu','Rezervasyonlar','Son hatalar'])assert.ok(body.includes(s),s);
 assert.match(body,/salt okunurdur/);assert.match(body,/Eğilim için yeterli veri yok/);assert.ok(!/Tahmini tükenme/.test(body),'no estimate without data');assert.match(body,/Doğrulanmıyor/);
 assert.equal(await page.$('#view button[data-act="toggle"], #view input[type=checkbox]'),null,'no enable/disable control');
 const now=Date.now();for(let i=0;i<12;i++)f.store.db.prepare('INSERT INTO quota_snapshots(provider,payload,created_at) VALUES(?,?,?)').run('codex',JSON.stringify({provider:'codex',window:'five_hour',remaining:90-i*4,resetsAt:now+3*3600e3,fetchedAt:now-(12-i)*5*60_000-1000,freshness:'fresh',source:'observed'}),now-(12-i)*5*60_000-1000);
 f.store.db.prepare("DELETE FROM quota_snapshots WHERE provider='codex' AND json_extract(payload,'$.window')='five_hour' AND created_at>?").run(now-60_000);
 await go(page,f.base,'#/providers/codex');await page.waitForFunction(()=>document.querySelector('#view')!.textContent!.includes('Tahmini'),null,{timeout:8000});assert.match(await text(page),/tükenme/);
 await close();
 const dr=await open(t,{tasks:['completed']},{hash:'#/overview?drawer=provider:claude'});await dr.page.waitForSelector('#drawer:not([hidden])');assert.match(await text(dr.page,'#drawer'),/Tam ayrıntı/);
 await dr.close();
});

test('system: scheduler + resources + capacity + health in one page; the only write is the guarded scheduler change; guard reasons are shown; failure rolls back visibly',{skip:SKIP},async t=>{
 const busy=await open(t,{tasks:['parallel']},{hash:'#/system'});
 const b=await text(busy.page);for(const s of ['Sistem durumu','Zamanlayıcı','Kaynaklar','Sağlayıcı kapasitesi','Kuyruk nedenleri','Sınırlayan faktör','RAM'])assert.ok(b.includes(s),s);assert.ok(!b.includes('Aktif / başlatılıyor / hazır'),'no fake ready counter');
 assert.equal(await busy.page.isDisabled('button[data-act="apply"]'),true);assert.match(b,/çalışan görevler varken ayar değiştirilemez/);
 await busy.close();
 const idle=await open(t,{tasks:['completed']},{hash:'#/system'});const before=readFileSync(idle.f.cfgPath,'utf8');
 assert.equal(await idle.page.isDisabled('button[data-act="apply"]'),true,'nothing changed yet');
 await idle.page.click('button[data-act="set-mode"][data-arg="batch"]');assert.equal(await idle.page.isDisabled('button[data-act="apply"]'),false);
 await idle.page.click('button[data-act="apply"]');await idle.page.waitForSelector('.modal');const m=await text(idle.page,'.modal');for(const s of ['Ne olacak','Etki','Geri alma','Koruma'])assert.ok(m.includes(s),s);
 await idle.page.click('.modal footer .btn.primary');await idle.page.waitForSelector('.modal .err-box:not([hidden])');assert.match(await text(idle.page,'.modal .err-box'),/Ayar uygulanamadı|geri yüklendi/i);
 assert.equal(readFileSync(idle.f.cfgPath,'utf8'),before,'config file restored byte for byte after the failed apply');
 assert.equal(await idle.page.$('.modal footer .btn.primary')!==null,true);
 await idle.page.keyboard.press('Escape');
 // resources trend exists from the first load (server-side history)
 assert.ok(await idle.page.$$eval('svg.spark',(s:any[])=>s.length)>=2);
});

test('settings: editable safety, quota and provider controls use purpose-built forms; scheduler settings link to the guarded screen',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed']},{hash:'#/settings/safety'});
 const body=await text(page);assert.match(body,/Ajan dosya koruması/);assert.ok(!/Güvenli form henüz sunulmuyor|Yapılandırma dosyasından/.test(body));
 assert.equal(await page.$('#view textarea'),null,'structured forms do not render an unseeded raw editor');
 assert.equal(await page.$eval('[data-k="sandboxMode"] select.config-input',(e:any)=>e.value),'enforce-agents');
 assert.equal(await page.$$eval('[data-k="sandboxMode"] select.config-input option',(e:any[])=>e.map(x=>x.value).join(',')),'enforce-agents','the panel cannot weaken the current sandbox floor');
 assert.equal(await page.locator('[data-k="sandboxMode"] button[data-act="config-setting"]').count(),1);assert.equal(await page.isVisible('[data-k="sandboxMode"] button[data-act="config-setting"]'),false,'Kaydet is hidden until the value is edited');
 await go(page,f.base,'#/settings/scheduler');assert.match(await text(page,'[data-k="schedulerMode"]'),/Çalışma modunu yönet/);assert.match(await text(page,'[data-k="schedulerMode"]'),/Olay güdümlü/);assert.equal(await page.$('[data-k="schedulerMode"] select.config-input'),null,'scheduler change stays on the guarded system screen');
 await go(page,f.base,'#/settings/quota');assert.match(await text(page,'[data-k="quotaRequireWeekly"]'),/Haftalık kotayı doğrula/);assert.match(await text(page,'[data-k="quotaRequireWeekly"]'),/Haftalık kota verisi yoksa sağlayıcıyı kullanma/);assert.ok(await page.isVisible('[data-k="quotaRequireWeekly"] input.config-input'));assert.equal(await page.isVisible('[data-k="quotaRequireWeekly"] button[data-act="config-setting"]'),false);
 await page.click('[data-k="quotaRequireWeekly"] input.config-input');assert.ok(await page.isVisible('[data-k="quotaRequireWeekly"] button[data-act="config-setting"]'),'editing reveals Kaydet');assert.ok(await page.isVisible('[data-k="quotaRequireWeekly"] button[data-act="settings-revert"]'),'and Vazgeç');
 await page.click('[data-k="quotaRequireWeekly"] button[data-act="settings-revert"]');await page.waitForFunction(()=>!document.querySelector('[data-k="quotaRequireWeekly"] [data-act="config-setting"]:not([hidden])')||getComputedStyle(document.querySelector('[data-k="quotaRequireWeekly"] [data-act="config-setting"]')!).display==='none',null,{timeout:5000});assert.match(await text(page),/servis yeniden başlar/,'the restart notice is said once per group');
 await go(page,f.base,'#/settings/providers');assert.equal(await page.isVisible('[data-provider-policy] .provider-policy-enabled'),false,'config-level controls are folded away');await page.locator('.provider-card details.fold > summary').first().click();assert.ok(await page.isVisible('[data-provider-policy] .provider-policy-enabled'));assert.ok(await page.isVisible('[data-provider-policy] .provider-policy-limit'));assert.ok(await page.isVisible('[data-provider-access] input[type="checkbox"]'));
 // preferences
 await go(page,f.base,'#/settings');await page.click('button[data-act="theme"][data-arg="light"]');assert.equal(await page.evaluate(()=>document.documentElement.getAttribute('data-theme')),'light');
 await page.click('button[data-act="density"][data-arg="comfortable"]');assert.equal(await page.evaluate(()=>document.documentElement.getAttribute('data-density')),'comfortable');
 await page.reload();await settle(page);assert.equal(await page.evaluate(()=>document.documentElement.getAttribute('data-theme')),'light','theme persists');
 await go(page,f.base,'#/settings/diagnostics');assert.match(await text(page),/Worker etkin ayarı bildiriyor/);
 await go(page,f.base,'#/settings/about');assert.match(await text(page),/Operasyon Konsolu/);
});

test('model Settings show installed CLI catalog and persist a safe new-task toggle without restart',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed']},{hash:'#/settings/models'});
 const body=await text(page);assert.match(body,/hesabınızda erişilebilir olduğu anlamına gelmez/);assert.equal(await page.locator('[data-model-capability]').first().isVisible(),false,'capability/cost/tier editors are folded under Gelişmiş');assert.ok((await page.locator('.srow').count())<60,'the model page is no longer a wall of forms');assert.match(body,/sonnet/);assert.match(body,/gpt-6-luna/);assert.match(body,/Yeni görevlerde/);
 const grouped=page.locator('[data-model-group="gemini-3.8-flash"]');assert.equal(await grouped.count(),1,'Antigravity effort IDs appear as one human-facing model');assert.match(await grouped.innerText(),/3\/3 efor açık/);assert.equal(await grouped.locator('button[data-act="model-toggle"]').count(),3,'each exact effort remains independently configurable');
 const medium=grouped.locator('button[data-act="model-toggle"][aria-label*="orta"]');assert.equal(await medium.count(),1);const mediumArg=await medium.getAttribute('data-arg');assert.ok(decodeURIComponent(mediumArg!).endsWith('\ngemini-3.8-flash-medium'),'group action preserves exact internal model ID');
 const button=page.locator('button[data-act="model-toggle"]').first();const before=await button.getAttribute('data-enabled');assert.ok(before==='true'||before==='false');
 await button.click();await page.waitForFunction((prior:string)=>{const b=document.querySelector('button[data-act="model-toggle"]');return !!b&&b.getAttribute('data-enabled')!==prior;},before,{timeout:8000});
 await go(page,f.base,'#/settings');await go(page,f.base,'#/settings/models');
 const after=await page.locator('button[data-act="model-toggle"]').first().getAttribute('data-enabled');assert.notEqual(after,before,'the preference survives a new settings load');
 const effort=page.locator('select[aria-label$="çaba düzeyi"][aria-label*="gpt-6.1-sol"]');assert.equal(await effort.count(),1,'effort control is shown only for model-specific CLI metadata');
 await effort.selectOption('high');await page.waitForFunction(()=>document.querySelector<HTMLOptionElement>('select[aria-label$="çaba düzeyi"][aria-label*="gpt-6.1-sol"] option:checked')?.value==='high',{timeout:8000});
 await go(page,f.base,'#/settings');await go(page,f.base,'#/settings/models');assert.equal(await page.locator('select[aria-label$="çaba düzeyi"][aria-label*="gpt-6.1-sol"]').inputValue(),'high','saved preference survives reload');
});

test('Settings separate basic and advanced choices; saved task defaults persist and remain editable',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed']},{hash:'#/settings/tasks'});
 assert.equal(await page.getAttribute('.tabs[aria-label="Ayar bölümleri"] [data-tab="tasks"]','aria-selected'),'true');assert.equal(await page.$$eval('.tabs[role=tablist]',(l:any[])=>l.length),1,'one row of settings tabs');
 assert.ok(await page.isVisible('#task-default-form input[name="maxActiveAgents"]'),await text(page));
 await page.fill('#task-default-form input[name="maxActiveAgents"]','2');await page.fill('#task-default-form input[name="calls"]','12');await page.fill('#task-default-form input[name="durationMinutes"]','90');await page.fill('#task-default-form input[name="tokens"]','40000');
 await page.uncheck('#task-default-form input[name="allowedProviders"][value="claude"]');await page.uncheck('#task-default-form input[name="allowedProviders"][value="antigravity"]');
 await page.click('#task-default-form button[data-act="save-task-defaults"]');await page.waitForFunction(()=>document.querySelector('.toast')?.textContent?.includes('kaydedildi'),null,{timeout:8000});
 const saved=f.store.taskDefaults() as any;assert.equal(saved.maxActiveAgents,2);assert.deepEqual(saved.allowedProviders,['codex']);assert.equal(saved.budget.calls,12);assert.equal(saved.budget.durationMs,5_400_000);assert.equal(saved.budget.tokens,40_000);
 await page.reload();await settle(page);assert.equal(await page.inputValue('#task-default-form input[name="calls"]'),'12','saved values reload from persistent settings');
 await go(page,f.base,'#/tasks');await page.click('button[data-act="new-task"]');await page.waitForSelector('.modal');await page.waitForFunction(()=>document.querySelector<HTMLInputElement>('.modal input[aria-label="En çok sağlayıcı çağrısı"]')?.value==='12',null,{timeout:8000});assert.equal(await page.inputValue('.modal input[aria-label="En çok çalışma süresi (dakika)"]'),'90');assert.equal(await page.isChecked('.modal input[aria-label="Claude"]'),false);assert.equal(await page.isChecked('.modal input[aria-label="Codex"]'),true);await page.keyboard.press('Escape');
 await go(page,f.base,'#/settings/tasks');await page.click('.tabs[aria-label="Ayar bölümleri"] [data-tab="advanced"]');await settle(page);assert.match(await text(page),/Çalışma kapasitesi/);assert.equal(await page.getAttribute('.tabs[aria-label="Ayar bölümleri"] [data-tab="scheduler"]','aria-selected'),'true');assert.ok(await page.$('.tabs[aria-label="Ayar bölümleri"] [data-tab="basic"]'),'a way back to the basic settings');
});

test('Settings treat a blank task provider-call cap as unlimited and persist/reload it as zero',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true,configOverrides:{taskMaxProviderCalls:5},mockConfigRestart:true},{hash:'#/settings/tasks'});const row=page.locator('[data-k="taskMaxProviderCalls"]');
 assert.equal(await row.locator('input.config-input').inputValue(),'5');assert.match(await row.textContent(),/Görev başına çağrı sınırı/);
 const save=async(value:string)=>{await row.locator('input.config-input').fill(value);await row.locator('button[data-act="config-setting"]').click();await page.waitForSelector('.modal');await page.locator('.modal footer .btn.primary').click();await page.waitForFunction(()=>document.querySelector('.toast')?.textContent?.includes('kaydedildi'),null,{timeout:8000});const expected=value===''?'0':value;await page.waitForFunction((v:string)=>document.querySelector<HTMLInputElement>('[data-k="taskMaxProviderCalls"] input.config-input')?.value===v,expected,{timeout:8000});};
 await save('');assert.equal(JSON.parse(readFileSync(f.cfgPath,'utf8')).taskMaxProviderCalls,0);assert.equal(JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8')).effective.taskMaxProviderCalls,0);
 await page.reload();await settle(page);assert.equal(await row.locator('input.config-input').inputValue(),'0','unlimited renders as zero after reload');
 await save('5');assert.equal(JSON.parse(readFileSync(f.cfgPath,'utf8')).taskMaxProviderCalls,5);assert.equal(JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8')).effective.taskMaxProviderCalls,5);
 await page.reload();await settle(page);assert.equal(await row.locator('input.config-input').inputValue(),'5','the previous bounded value can be restored through the UI');
});

test('provider Settings can safely disable routing while keeping CLI/account readiness distinct',{skip:SKIP},async t=>{
 const {page}=await open(t,{empty:true},{hash:'#/settings/providers'});const row=page.locator('#provider-use .srow[data-provider="codex"]'),toggle=row.locator('button[data-act="provider-toggle"]');assert.ok(await row.isVisible());assert.match(await row.textContent(),/CLI bulundu; hesap erişimi çağrı sırasında doğrulanır/);assert.equal(await toggle.getAttribute('aria-pressed'),'true');
 await toggle.click();await page.waitForFunction(()=>document.querySelector('#provider-use .srow[data-provider="codex"] button[data-act="provider-toggle"]')?.getAttribute('aria-pressed')==='false',{timeout:8000});assert.match(await row.textContent(),/Kapalı/);
});

test('projects: derived workspaces list and detail (tasks, git, memory, events, usage); "new task here" prefills the directory',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','budget']},{hash:'#/projects'});
 assert.match(await text(page),/project/);await page.click('#view tr[data-href] >> nth=0');await settle(page);assert.match(await page.evaluate(()=>location.hash),/^#\/projects\//);
 for(const tab of ['git','memory','events','usage']){await page.click(`.tabs a[data-tab="${tab}"]`);await settle(page);assert.ok((await text(page)).length>60,tab);}
 await page.click('button[data-act="new-here"]');await page.waitForSelector('.modal');assert.equal(await page.inputValue('.modal input[aria-label="Proje klasörünün mutlak yolu"]'),f.cwd);
});

test('projects: add a local repository, open its empty workspace and select it in a new task',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:[]},{hash:'#/projects'});await page.click('button[data-act="add-project"]');await page.waitForSelector('[role="dialog"]');
 await page.fill('input[aria-label="Proje klasörünün mutlak yolu"]',f.cwd);await page.click('button:has-text("Klasörü ekle")');await page.waitForFunction(()=>location.hash.includes('/projects/'),{timeout:8000});await settle(page);
 assert.match(await text(page),/Görev yok/);await page.click('button:has-text("Bu projede yeni görev")');await page.waitForSelector('[role="dialog"]');assert.equal(await page.locator('select[aria-label="Mevcut proje seç"]').inputValue(),f.cwd,'registered workspace is available in the task picker');await page.keyboard.press('Escape');
});

test('first use: guides users to add a project, then offers a task for a registered project without overstating provider access',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true},{hash:'#/overview'});
 await page.waitForSelector('#view a:has-text("Proje ekle")');
 assert.match(await text(page,'#view'),/Sağlayıcı kartları CLI durumunu gösterir; hesap erişimi ancak çağrı sırasında doğrulanabilir/);
 assert.equal(await page.$('#view button:has-text("Yeni görev başlat")'),null,'without a project the first action is to add one');
 await page.click('#view a:has-text("Proje ekle")');await page.waitForFunction(()=>location.hash==='#/projects');await settle(page);
 await page.click('button[data-act="add-project"]');await page.waitForSelector('[role="dialog"]');
 await page.fill('input[aria-label="Proje klasörünün mutlak yolu"]',f.cwd);await page.click('button:has-text("Klasörü ekle")');await page.waitForFunction(()=>location.hash.includes('/projects/'));await settle(page);
 await go(page,f.base,'#/overview');
 assert.match(await text(page,'#view'),/Projeniz hazır/);assert.ok(await page.$('#view button:has-text("Yeni görev başlat")'),'registered project changes the primary next step');
 await page.click('#view button:has-text("Yeni görev başlat")');await page.waitForSelector('.modal');
 assert.equal(await page.inputValue('.modal select[aria-label="Mevcut proje seç"]'),f.cwd,'new task picker includes the ready project');
 await page.keyboard.press('Escape');
 await go(page,f.base,'#/settings/providers');
 for(let i=0;i<3;i++){const enabled=page.locator('#provider-use [data-provider] button[aria-pressed="true"]').first();await enabled.click();const remaining=2-i;await page.waitForFunction((n:number)=>document.querySelectorAll('#provider-use [data-provider] button[aria-pressed="true"]').length===n,remaining,{timeout:8000});}
 await go(page,f.base,'#/overview');assert.match(await text(page,'#view'),/Tüm sağlayıcılar kapalı/);assert.ok(await page.$('#view a:has-text("Sağlayıcı ayarları")'),'configuration blocker links to its fix');
});

test('new task dialog: basic + advanced policy, validation, no double submit, creates the task through the existing API and opens it',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed']},{hash:'#/tasks'});
 await page.click('button[data-act="new-task"]');await page.waitForSelector('.modal');await page.waitForFunction(()=>/Ajan dosya koruması/.test(document.querySelector('.modal')?.textContent||''),null,{timeout:8000});
 await page.click('.modal footer .btn.primary');assert.match(await text(page,'.modal .err-box'),/en az 3 karakter/);
 await page.fill('.modal textarea','Add a changelog entry');await page.fill('.modal input[aria-label="Proje klasörünün mutlak yolu"]','relative/dir');await page.click('.modal footer .btn.primary');assert.match(await text(page,'.modal .err-box'),/mutlak/);
 await page.fill('.modal input[aria-label="Proje klasörünün mutlak yolu"]',f.cwd);await page.click('.modal summary');
 await page.fill('.modal input[placeholder="sınırsız"] >> nth=1','3');// call budget
 await page.click('.modal input[aria-label="Codex"]');
 let posts=0;page.on('request',(r:any)=>{if(r.method()==='POST'&&/\/api\/tasks$/.test(r.url()))posts++;});
 await page.click('.modal footer .btn.primary');await page.waitForSelector('.modal',{state:'detached'});await settle(page);assert.equal(posts,1);
 assert.match(await page.evaluate(()=>location.hash),/^#\/tasks\/[0-9a-f-]{36}$/);
 const row=f.store.db.prepare("SELECT payload,priority,status FROM tasks WHERE prompt LIKE 'Add a changelog%'").get() as any;const p=JSON.parse(row.payload).policy;assert.equal(row.status,'READY');assert.deepEqual(p.allowedProviders,['claude','antigravity']);assert.equal(p.budget.calls,3);
 const fx=await text(page);assert.match(fx,/Add a changelog entry/);
});

test('task controls: a temporary task can be paused, resumed and cancelled through the UI before a worker starts',{skip:SKIP},async t=>{
 const {page,f,errors}=await open(t,{tasks:['completed']},{hash:'#/tasks'});
 await page.click('button[data-act="new-task"]');await page.waitForSelector('.modal');await page.fill('.modal textarea','A disposable task for lifecycle controls');await page.fill('.modal input[aria-label="Proje klasörünün mutlak yolu"]',f.cwd);await page.click('.modal footer .btn.primary');await page.waitForSelector('.modal',{state:'detached'});await settle(page);
 const match=await page.evaluate(()=>location.hash.match(/^#\/tasks\/([0-9a-f-]{36})$/)?.[1]);assert.ok(match,'the created task opens in its detail view');const id=match!;assert.equal(f.store.get(id)?.status,'READY');
 await page.click(`button[data-act="task-action"][data-arg="${id}:pause"]`);await page.waitForFunction(()=>document.querySelector('.toast')?.textContent?.includes('Görev duraklatıldı'),null,{timeout:8000});assert.equal(f.store.get(id)?.status,'PAUSED','pause is applied to the queued task');
 await page.click(`button[data-act="task-action"][data-arg="${id}:resume"]`);await page.waitForFunction(()=>document.querySelector('.toast')?.textContent?.includes('Görev sıraya alındı'),null,{timeout:8000});assert.equal(f.store.get(id)?.status,'READY','resume returns it to the queue');
 await page.click(`button[data-act="task-action"][data-arg="${id}:cancel"]`);await page.waitForSelector('.modal');assert.match(await text(page,'.modal'),/kalıcı olarak İPTAL EDİLDİ/);await page.click('.modal footer .btn.danger');await page.waitForFunction(()=>document.querySelector('.toast')?.textContent?.includes('Görev iptal edildi'),null,{timeout:8000});assert.equal(f.store.get(id)?.status,'CANCELLED','confirmed cancel is terminal');
 assert.equal(f.seeded.calls.length,0,'the fixture has no provider executor; no real provider was called');assert.deepEqual(errors,[],errors.join('\n'));
});

test('palette task actions never act directly: they open the normal confirmation dialog',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['parallel','completed']},{hash:'#/overview'});
 let posts=0;page.on('request',(r:any)=>{if(r.method()==='POST')posts++;});
 await page.keyboard.press('Control+k');await page.keyboard.type('storage adapters');await page.waitForSelector('.palette li.it:has-text("İptal et:")');
 await page.click('.palette li.it:has-text("İptal et:")');await page.waitForSelector('.modal');assert.match(await text(page,'.modal'),/Görevi iptal et/);assert.equal(posts,0);
 await page.keyboard.press('Escape');assert.equal(posts,0);
});

test('worker/panel connection loss is shown and recovered; the persisted session survives a panel restart',{skip:SKIP},async t=>{
 const port=await freePort();const dir=(await import('node:fs')).mkdtempSync(join((await import('node:os')).tmpdir(),'console-reconnect-'));
 const f1=await startFixture({tasks:['completed'],port,dir,sessionFile:true});
 const ctx=await browser.newContext({viewport:{width:1440,height:900}});t.after(()=>ctx.close());const page:Page=await ctx.newPage();
 await page.goto(loginUrl(f1.base));await page.waitForFunction(()=>(window as any).__consoleReady===true);await go(page,f1.base,'#/overview');await page.waitForFunction(()=>/Servis (sağlıklı|meşgul)/.test(document.querySelector('.rail')!.textContent||''),null,{timeout:8000});assert.doesNotMatch(await text(page,'.top'),/Servis|Worker/,'a healthy service shows no badge');
 await f1.close();await page.waitForFunction(()=>/Bağlantı koptu/.test(document.querySelector('.top')!.textContent||''),null,{timeout:15000});
 const f2=await startFixture({tasks:[],empty:true,port,dir,sessionFile:true});t.after(async()=>{await f2.close();(await import('node:fs')).rmSync(dir,{recursive:true,force:true});});
 await page.waitForFunction(()=>!/Bağlantı koptu/.test(document.querySelector('.top')!.textContent||'')&&/Servis (sağlıklı|meşgul)/.test(document.querySelector('.rail')!.textContent||''),null,{timeout:20000});
 assert.equal(await page.$('pre.raw:has-text("orchestrator panel")'),null,'no login screen: the persisted session was accepted');
 assert.ok((await text(page)).length>50);
});

test('accessibility basics: landmarks, names, focus order, dialog semantics and focus trap, tab semantics, aria-current, live regions',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','cleanup']},{hash:'#/tasks'});
 assert.deepEqual(await page.evaluate(()=>({header:!!document.querySelector('header.top'),nav:[...document.querySelectorAll('nav[aria-label]')].length>=2,main:!!document.querySelector('main#main'),aside:!!document.querySelector('aside[aria-label]'),h1:document.querySelectorAll('#view h1').length===1,live:!!document.querySelector('[aria-live="polite"]')})),{header:true,nav:true,main:true,aside:true,h1:true,live:true});
 assert.equal(await page.$eval('.rail a[aria-current="page"]',(a:any)=>a.textContent.trim()),'Görevler');
 for(const h of ['#/overview','#/tasks/'+f.seeded.ids.completed,'#/tasks/'+f.seeded.ids.completed+'/runs','#/security','#/providers/claude','#/system','#/events','#/settings']){
  await go(page,f.base,h);
  const bad=await page.evaluate(()=>[...document.querySelectorAll('button,a[href],select,input:not([type=hidden]),textarea,[role=button],[role=link][tabindex]')].filter(e=>{const el=e as HTMLElement;if(el.offsetParent===null&&getComputedStyle(el).position!=='fixed')return false;const name=(el.getAttribute('aria-label')||el.textContent||el.getAttribute('title')||(el as any).placeholder||'').trim();const labelled=(el as any).labels&&(el as any).labels.length;return !name&&!labelled&&!el.closest('label');}).map(e=>(e as HTMLElement).outerHTML.slice(0,90)));
  assert.deepEqual(bad,[],h+': controls without an accessible name');
  assert.ok(await page.$$eval('svg',(s:any[])=>s.filter(x=>!x.closest('[role=img]')&&!x.classList.contains('dag-svg')&&!x.classList.contains('gantt-svg')).every(x=>x.getAttribute('aria-hidden')==='true'||x.getAttribute('role'))),h+': decorative icons are hidden from assistive tech');
 }
 await go(page,f.base,'#/tasks/'+f.seeded.ids.completed);assert.equal(await page.$eval('[role=tablist]',(l:any)=>l.getAttribute('aria-label')),'Görev sekmeleri');assert.equal(await page.$$eval('[role=tab][aria-selected="true"]',(t:any[])=>t.length),1);assert.equal(await page.$$eval('[role=tab][tabindex="0"]',(t:any[])=>t.length),1,'roving tabindex');
 assert.ok(await page.$('[role=tabpanel]'));
 // dialog semantics + focus trap + restore
 await go(page,f.base,'#/tasks/'+f.seeded.ids.cleanup);const btn=await page.$('button[data-arg$=":retry"]');await btn!.focus();await btn!.press('Enter');await page.waitForSelector('.modal');
 assert.equal(await page.$eval('.modal',(m:any)=>m.getAttribute('role')),'dialog');assert.equal(await page.$eval('.modal',(m:any)=>m.getAttribute('aria-modal')),'true');assert.ok(await page.$eval('.modal',(m:any)=>!!document.getElementById(m.getAttribute('aria-labelledby'))));
 assert.ok(await page.evaluate(()=>!!document.activeElement!.closest('.modal')),'focus moved into the dialog');
 for(let i=0;i<14;i++){await page.keyboard.press('Tab');assert.ok(await page.evaluate(()=>!!document.activeElement!.closest('.modal')),'Tab stays inside the dialog (press '+i+')');}
 await page.keyboard.press('Shift+Tab');assert.ok(await page.evaluate(()=>!!document.activeElement!.closest('.modal')));
 await page.keyboard.press('Escape');await page.waitForSelector('.modal',{state:'detached'});assert.ok(await page.evaluate(()=>document.activeElement?.getAttribute('data-arg')?.endsWith(':retry')),'focus returns to the control that opened the dialog');
 // reduced motion honoured; focus ring visible
 await page.emulateMedia({reducedMotion:'reduce'});
 assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('.skel')||document.body).animationName==='none'||!document.querySelector('.skel')),true);
 await page.keyboard.press('Tab');const ring=await page.evaluate(()=>{const e=document.activeElement as HTMLElement;const cs=getComputedStyle(e);return cs.outlineStyle!=='none'&&parseFloat(cs.outlineWidth)>=2;});assert.equal(ring,true,'focus ring is visible');
});

test('theme: light, dark and auto all apply semantic tokens; status is never colour alone (icon + text in every badge)',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed','budget','cleanup','refused','parallel']},{hash:'#/tasks',scheme:'light'});
 const surf=async()=>page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--surface').trim());
 const light=await surf();await page.click('button[data-act="theme"]');const next=await page.evaluate(()=>document.documentElement.getAttribute('data-theme'));assert.ok(['light','dark'].includes(next!));
 await page.click('button[data-act="theme"]');await page.click('button[data-act="theme"]');assert.equal(await page.evaluate(()=>document.documentElement.getAttribute('data-theme')),null,'back to auto');
 const dark=await open(t,{tasks:['completed']},{hash:'#/tasks',scheme:'dark'});assert.notEqual(await dark.page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--surface').trim()),light,'auto follows prefers-color-scheme');await dark.close();
 for(const h of ['#/tasks','#/overview','#/runs']){await go(page,f.base,h);assert.ok(await page.$$eval('.badge',(bs:any[])=>bs.every(b=>(b.textContent||'').trim().length>0||b.getAttribute('aria-label')||b.querySelector('.sr'))),h+': every badge has text');assert.ok(await page.$$eval('.badge:not(.plain):not(.mono)',(bs:any[])=>bs.every(b=>!!b.querySelector('svg')||b.classList.contains('plain'))),h+': every status badge has an icon');}
});

test('empty and degraded states say WHY: no tasks, no runs, no events; a missing task is a clear error',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true});
 await go(page,f.base,'#/tasks');assert.match(await text(page),/Henüz görev yok/);await go(page,f.base,'#/runs');assert.match(await text(page),/Çalıştırma yok/);await go(page,f.base,'#/events');assert.match(await text(page),/Olay yok/);await go(page,f.base,'#/projects');assert.match(await text(page),/Henüz proje eklenmemiş/);
 await go(page,f.base,'#/tasks/00000000-0000-0000-0000-000000000000');assert.match(await text(page),/Görev bulunamadı/);await go(page,f.base,'#/providers/claude');assert.match(await text(page),/Durum ve politika/);
});

test('attention centre: bell count, drawer list, local dismiss and restore',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['budget','refused','cleanup']},{hash:'#/overview'});
 const n0=Number(await page.$eval('button[data-act="attention"] .count',(c:any)=>c.textContent));assert.ok(n0>=3);
 await page.click('button[data-act="attention"]');await page.waitForSelector('#drawer:not([hidden])');assert.match(await text(page,'#drawer'),/Dikkat gerektirenler/);assert.ok(await page.$$eval('#drawer [data-k]',(x:any[])=>x.length)>=3);
 await page.click('#drawer button[data-act="dismiss"] >> nth=0');await page.waitForTimeout(300);assert.equal(Number(await page.$eval('button[data-act="attention"] .count',(c:any)=>c.textContent)),n0-1);
 await page.click('button[data-act="restore-dismissed"]');await page.waitForTimeout(300);assert.equal(Number(await page.$eval('button[data-act="attention"] .count',(c:any)=>c.textContent)),n0);
 await page.keyboard.press('Escape');await page.waitForSelector('#drawer',{state:'hidden'});
});

// ---- Real-user acceptance flows (temporary fixture project with a REAL git repository; no provider, no live data) ----

test('diff and safe revert on the Files tab (desktop 1440): the real task commit is shown, the confirmed revert creates a new commit, and the control then disappears',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{tasks:['completed']},{w:1440,h:900});
 const run=(args:string[])=>execFileSync('git',args,{cwd:f.cwd,encoding:'utf8'}).trim();
 await go(page,f.base,`#/tasks/${f.seeded.ids.completed}/files`);
 const body=await text(page);assert.match(body,/src\/retry\.ts/);assert.match(await text(page,'.diff-view'),/export const retries = 3/);
 const revert=page.locator('button[data-act="revert-task"]');assert.equal(await revert.count(),1,'a revert control is offered for the clean, current task commit');
 await revert.click();await page.waitForSelector('.modal');const asked=await text(page,'.modal');assert.match(asked,/geri alan yeni bir commit/);assert.match(asked,/Hiçbir dosya silinmez/,'consequences are explained');assert.ok(await page.locator('.modal .btn.danger').count()>0,'dangerous action is visually distinct');await page.click('.modal [data-modal-close]:not(header button)');await page.waitForFunction(()=>!document.querySelector('.modal'));assert.equal(existsSync(join(f.cwd,'src/retry.ts')),true,'cancelling the dialog changes nothing');
 await revert.click();await page.waitForSelector('.modal');await page.click('.modal footer .danger');await page.waitForFunction(()=>document.querySelector('.toast')?.textContent?.includes('Geri alma commit'),null,{timeout:10000});
 assert.equal(existsSync(join(f.cwd,'src/retry.ts')),false,'the task change is gone from the working tree');assert.match(run(['log','-1','--format=%s']),/^Revert/);assert.equal(run(['status','--porcelain']),'','the repository stays clean');
 await page.waitForFunction(()=>!document.querySelector('button[data-act="revert-task"]'),null,{timeout:10000});
 assert.deepEqual(errors,[],errors.join('\n'));
});

test('guided recovery of a blocked task (desktop 1440): changed files come from real git, nothing is sent until the confirmation, and only the selected path is requested',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{empty:true},{w:1440,h:900});
 const run=(args:string[])=>execFileSync('git',args,{cwd:f.cwd,encoding:'utf8'}).trim();
 const pin=capturePin(f.cwd);writeFileSync(join(f.cwd,'repair.ts'),'work in progress\n');
 const id=f.store.submit('repair this',f.cwd);f.store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('BLOCKED',JSON.stringify({policy:{budget:{}},outcome:{code:'node_failed',retrySafe:true,cleanupVerified:true,reconcilable:null},gitPin:pin,baseline:{version:2,root:(pin as any).top,head:run(['rev-parse','HEAD']),dirty:{}}}),id);
 await go(page,f.base,'#/tasks/'+id);
 const box=page.locator('.task-recovery');assert.equal(await box.count(),1,'the recovery box is offered for a blocked task: '+(await text(page,'.band')).slice(0,200));
 await box.locator('summary').click();assert.match(await text(page,'.task-recovery'),/repair\.ts/);assert.match(await text(page,'.task-recovery .diff-view'),/work in progress/,'the real working-tree diff is shown before approval');
 const requests:any[]=[];page.on('request',(r:any)=>{if(/\/api\/tasks\/[0-9a-f-]{36}\/recovery$/.test(r.url())&&r.method()==='POST')requests.push(JSON.parse(r.postData()||'{}'));});
 await box.locator('button[data-arg="expand_repair_scope"]').click();await page.waitForFunction(()=>document.querySelector('.toast')?.textContent?.includes('Önce değişiklik listesinden'),null,{timeout:5000});assert.equal(requests.length,0,'no file selected: nothing is sent');
 await box.locator('.recovery-scope[value="repair.ts"]').check();await page.click('h1');await page.waitForTimeout(4500);assert.equal(await box.locator('.recovery-scope[value="repair.ts"]').isChecked(),true,'a selected file stays selected across live refreshes');
 await box.locator('button[data-arg="expand_repair_scope"]').click();await page.waitForSelector('.modal');assert.match(await text(page,'.modal'),/1 dosya/);assert.equal(await page.isDisabled('.modal footer .primary'),true,'the acknowledgement must be ticked first');await page.click('.modal [data-modal-close]:not(header button)');await page.waitForFunction(()=>!document.querySelector('.modal'));assert.equal(requests.length,0,'cancelled confirmation sends nothing');
 await box.locator('button[data-arg="expand_repair_scope"]').click();await page.waitForSelector('.modal');await page.check('.modal input[type=checkbox]');await page.click('.modal footer .primary');try{await page.waitForFunction(()=>/Kurtarma isteği kuyruğa alındı|Kurtarma başlatılamadı/.test(document.body.textContent||''),null,{timeout:10000});}catch(e){throw new Error('no recovery outcome shown; requests='+JSON.stringify(requests)+' toasts='+JSON.stringify(await page.$$eval('.toast',(n:any[])=>n.map(x=>x.textContent)))+' status='+f.store.get(id)!.status+' recovery box='+(await text(page,'.task-recovery')).slice(0,200));}
 assert.equal(requests.length,1);assert.deepEqual(requests[0].paths,['repair.ts']);assert.equal(requests[0].expectStatus,'BLOCKED');assert.equal(requests[0].action,'expand_repair_scope');
 assert.equal(f.store.get(id)!.status,'READY','the task is queued again');assert.deepEqual(JSON.parse(f.store.get(id)!.payload).recovery.repairScopes,['repair.ts']);
});

test('chat on desktop (1440): choose a project and model, send, attach a file, remove it, search the list',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true},{w:1440,h:900});
 f.store.addWorkspace(f.cwd,true);f.store.syncModelCatalog([{provider:'codex',model:'gpt-6.1-sol',supported:true}]);f.store.setModelEnabled('codex','gpt-6.1-sol',true);
 const chat=new ChatStore(f.store.db);await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await go(page,f.base,'#/chat');// projects and models are read when the console loads
 const project=page.locator('[data-bind="new-project"]');assert.equal(await project.count(),1,'project value remains available to the composer');await selectProject(page,f.cwd);assert.equal(await page.locator('[data-bind="new-model"]').count(),1,'the model picker is visible on the chat home, not hidden in a menu');
 await page.fill('.chat-input','Projeyi kısaca özetler misin?');await page.click('button[data-act="send-chat"]');await page.waitForFunction(()=>/^#\/chat\/[0-9a-f-]{36}/.test(location.hash));
 const id=decodeURIComponent(await page.evaluate(()=>location.hash.split('/')[2]));assert.equal(chat.conversation(id)?.project_root,f.cwd,'the chosen project is attached to the new chat');
 await settle(page);const model=page.locator('[data-bind="thread-model"]');assert.ok(await model.count()===1,'model selector is on the thread');
 const option=await model.locator('option').evaluateAll((os:any[])=>os.map(o=>o.value).find(v=>/gpt-6\.1-sol/.test(v)));assert.ok(option,'the enabled model is offered');await model.selectOption(option);
 await page.waitForFunction((cid:string)=>true,id);await page.waitForTimeout(600);assert.match(String(chat.conversation(id)?.model_pref||''),/gpt-6\.1-sol/,'model choice persists on the conversation');
 await page.locator('[data-chat-files]').setInputFiles({name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('hello attachment\n')});
 await page.waitForFunction(()=>document.querySelector('[data-chat-upload-status]')?.textContent?.includes('Dosyalar eklendi'),null,{timeout:10000});
 assert.match(await text(page,'.chat-attachment-list'),/notes\.txt/);assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM attachments WHERE conversation_id=?').get(id) as any).n,1);
 await page.click('.chat-attachment-chip button[data-act="remove-chat-attachment"]');await page.waitForFunction(()=>!document.querySelector('.chat-attachment-chip'),null,{timeout:10000});
 assert.equal(await page.locator('[data-chat-upload-status]').textContent(),'','removing the last file clears the stale success message');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM attachments WHERE conversation_id=? AND delete_pending=0').get(id) as any).n,0,'removing the chip deletes the upload');
 await page.locator('[data-chat-files]').setInputFiles({name:'keep.md',mimeType:'text/markdown',buffer:Buffer.from('# keep\n')});await page.waitForFunction(()=>document.querySelector('[data-chat-upload-status]')?.textContent?.includes('Dosyalar eklendi'),null,{timeout:10000});
 await page.fill('.chat-input','Please read the attached notes and explain them');await page.click('.chat-thread-head h1');await page.waitForTimeout(4500);
 assert.equal(await page.inputValue('.chat-input'),'Please read the attached notes and explain them','an unsent draft survives live refreshes while the textarea is not focused');
 await page.press('.chat-input','Enter');
 await page.waitForFunction(()=>[...document.querySelectorAll('.chat-message.user')].at(-1)?.textContent?.includes('Please read the attached notes'),null,{timeout:10000});
 assert.match(await page.locator('.chat-message.user').last().innerText(),/keep\.md/,'sent message shows its attachment');assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM chat_turns WHERE conversation_id=?").get(id) as any).n,2);
 assert.equal(await page.inputValue('.chat-input'),'','composer clears after sending');
 assert.equal(await page.locator('[data-chat-upload-status]').textContent(),'','sending the attachment clears the stale success message');
 await go(page,f.base,'#/chat?q=attached');assert.match(await text(page,'.chat-list'),/Please read/,'search finds the conversation by its first message');await go(page,f.base,'#/chat?q=zzzz-no-match');assert.doesNotMatch(await text(page,'.chat-list'),/Please read/);
 const dims=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:innerWidth}));assert.ok(dims.scroll<=dims.width,'no horizontal overflow on desktop chat');
 assert.deepEqual(errors,[],errors.join('\n'));
});

test('phone (390): chat model and attachment controls, diff/revert and recovery are reachable without horizontal scrolling',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{tasks:['completed']},{w:390,h:844});
 f.store.addWorkspace(f.cwd,true);f.store.syncModelCatalog([{provider:'codex',model:'gpt-6.1-sol',supported:true}]);f.store.setModelEnabled('codex','gpt-6.1-sol',true);
 const chat=new ChatStore(f.store.db),conv=chat.createConversation({projectRoot:f.cwd,title:'Phone flow'});
 await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});
 const fits=async(sel:string,what:string)=>{const box=await page.locator(sel).first().boundingBox();assert.ok(box,what+' is rendered');assert.ok(box!.x>=-1&&box!.x+box!.width<=391,`${what} fits the 390 px width (x=${box!.x}, w=${box!.width})`);};
 await go(page,f.base,'#/chat/'+conv.id);
 for(const [sel,what] of [['[data-bind="thread-model"]','model selector'],['.chat-input','message box'],['button[data-act="send-chat"]','send button'],['button[data-act="choose-chat-files"]','attach button'],['.chat-thread-head .chat-manage summary','manage menu']] as const)await fits(sel,what);
 const option=await page.locator('[data-bind="thread-model"] option').evaluateAll((os:any[])=>os.map(o=>o.value).find(v=>/gpt-6\.1-sol/.test(v)));await page.selectOption('[data-bind="thread-model"]',option);await page.waitForTimeout(600);
 assert.match(String(chat.conversation(conv.id)?.model_pref||''),/gpt-6\.1-sol/,'model choice persists from the phone layout');
 await page.locator('[data-chat-files]').setInputFiles({name:'phone.txt',mimeType:'text/plain',buffer:Buffer.from('hi\n')});await page.waitForFunction(()=>document.querySelector('[data-chat-upload-status]')?.textContent?.includes('Dosyalar eklendi'),null,{timeout:10000});await fits('.chat-attachment-chip','attachment chip');
 await page.fill('.chat-input','From the phone');await page.click('button[data-act="send-chat"]');await page.waitForFunction(()=>document.querySelector('.chat-message.user')?.textContent?.includes('From the phone'),null,{timeout:10000});
 // files tab: patch is scrollable inside its own box, the revert control is reachable
 await go(page,f.base,`#/tasks/${f.seeded.ids.completed}/files`);await fits('.diff-view','diff view');await fits('button[data-act="revert-task"]','revert button');
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no horizontal page overflow on the phone files tab');
 // recovery box
 const run=(args:string[])=>execFileSync('git',args,{cwd:f.cwd,encoding:'utf8'}).trim();const pin=capturePin(f.cwd);writeFileSync(join(f.cwd,'phone-repair.ts'),'wip\n');
 const id=f.store.submit('repair on phone',f.cwd);f.store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('BLOCKED',JSON.stringify({policy:{budget:{}},outcome:{code:'node_failed',retrySafe:true,cleanupVerified:true,reconcilable:null},gitPin:pin,baseline:{version:2,root:(pin as any).top,head:run(['rev-parse','HEAD']),dirty:{}}}),id);
 await go(page,f.base,'#/tasks/'+id);await page.locator('.task-recovery summary').click();await fits('.task-recovery .recovery-scope','recovery checkbox');await fits('.task-recovery button[data-arg="expand_repair_scope"]','recovery button');
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no horizontal page overflow on the phone recovery box');
 assert.deepEqual(errors,[],errors.join('\n'));
});

// ---- UI/UX round 1: audit findings F1–F10 (each one failed before the fix) ----
const chatFixtureSetup=(f:any)=>{f.store.addWorkspace(f.cwd,true);f.store.syncModelCatalog([{provider:'codex',model:'gpt-6.1-sol',supported:true},{provider:'claude',model:'sonnet',supported:true}]);f.store.setModelEnabled('codex','gpt-6.1-sol',true);f.store.setModelEnabled('claude','sonnet',true);return new ChatStore(f.store.db);};
test('F1 phone: the chat uses the whole 390 px width, also when the rail preference is "collapsed"',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true},{w:390,h:844});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Phone width'});
 chat.sendMessage(c.id,'Hello',Date.now(),'55555555-5555-4555-8555-555555555555');
 for(const rail of ['expanded','collapsed']){
  await page.evaluate((r:string)=>{localStorage.setItem('console.prefs.v1',JSON.stringify({theme:'auto',density:'compact',rail:r}));},rail);await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});
  for(const hash of ['#/chat','#/chat/'+c.id,'#/tasks','#/settings']){
   await go(page,f.base,hash);
   const m=await page.evaluate(()=>({main:document.querySelector('main#main')!.getBoundingClientRect().width,cols:getComputedStyle(document.querySelector('.app')!).gridTemplateColumns.split(' ').length,vw:innerWidth}));
   assert.ok(m.main>=m.vw-2,`${hash} (rail ${rail}): main is ${m.main}px of ${m.vw}px`);assert.equal(m.cols,1,`${hash}: single grid column on a phone`);
  }
 }
 assert.deepEqual(errors,[],errors.join('\n'));
});
test('F1 desktop and tablet: the rail keeps its labels on the chat route and collapses only by choice or below 1024 px',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{empty:true},{w:1440,h:900});const chat=chatFixtureSetup(f);chat.createConversation({projectRoot:f.cwd,title:'Rail'});
 await go(page,f.base,'#/chat');assert.equal(await page.getAttribute('.app','data-rail'),'expanded');assert.ok(await page.isVisible('.rail .nav .label'),'labels visible on the chat route');
 await page.setViewportSize({width:1100,height:800});await page.waitForTimeout(200);assert.ok(await page.isVisible('.rail .nav .label'),'labels still visible at 1100 px');
 await page.setViewportSize({width:900,height:800});await page.waitForTimeout(200);assert.equal(await page.isVisible('.rail .nav .label'),false,'icon rail at 900 px (with tooltips)');
 const w=await page.evaluate(()=>document.querySelector('main#main')!.getBoundingClientRect().width);assert.ok(w>600,'main keeps its width at 900 px, got '+w);
});
test('F2 upload errors stay readable across live refreshes and clear when the person types',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Upload feedback'});await go(page,f.base,'#/chat/'+c.id);
 await page.locator('[data-chat-files]').setInputFiles({name:'virus.exe',mimeType:'application/octet-stream',buffer:Buffer.from('MZ')});
 await page.waitForFunction(()=>/desteklenmiyor/.test(document.querySelector('[data-chat-upload-status]')?.textContent||''),null,{timeout:5000});
 await page.waitForTimeout(4000);assert.match(await text(page,'[data-chat-upload-status]'),/desteklenmiyor/,'the message survives several polling refreshes');
 await page.locator('[data-chat-files]').setInputFiles({name:'big.txt',mimeType:'text/plain',buffer:Buffer.alloc(3_000_000,'a')});await page.waitForTimeout(3500);assert.match(await text(page,'[data-chat-upload-status]'),/2 MB/,'size-limit message survives');
 await page.fill('.chat-input','x');assert.equal((await text(page,'[data-chat-upload-status]')).trim(),'','typing dismisses the error');
 assert.equal(errors.filter(e=>!/400/.test(e)).length,0,errors.join('\n'));
});
test('F3 the model picked on the new-chat screen survives live refreshes and is used by the new conversation',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{empty:true});const chat=chatFixtureSetup(f);chat.createConversation({title:'Existing'});await go(page,f.base,'#/chat');
 const value=await page.locator('[data-bind="new-model"] option').evaluateAll((os:any[])=>os.map(o=>o.value).find(v=>/gpt-6\.1-sol/.test(v)));await page.selectOption('[data-bind="new-model"]',value);
 await page.waitForTimeout(5200);assert.equal(await page.inputValue('[data-bind="new-model"]'),value,'selection kept after polling');
 await page.fill('.chat-input','Model testi');await page.click('button[data-act="send-chat"]');await page.waitForFunction(()=>/^#\/chat\/.+/.test(location.hash));
 const row=f.store.db.prepare('SELECT model_pref FROM conversations ORDER BY created_at DESC,rowid DESC LIMIT 1').get() as any;assert.match(String(row.model_pref),/gpt-6\.1-sol/);
});
test('F5/F6/F7 chat: menu closes after use, an empty send explains itself, drafts survive a reload',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Menu'});await go(page,f.base,'#/chat/'+c.id);
 await page.locator('.chat-thread-head .chat-manage summary').click();assert.equal(await page.$eval('.chat-thread-head details.chat-manage',(e:any)=>e.open),true);
 await page.locator('.chat-thread-head [data-act="rename-chat"]').click();await page.waitForSelector('.modal');assert.equal(await page.$eval('.chat-thread-head details.chat-manage',(e:any)=>e.open),false,'menu closed after choosing an action');
 await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.modal'));
 await page.locator('.chat-thread-head .chat-manage summary').click();await page.keyboard.press('Escape');assert.equal(await page.$eval('.chat-thread-head details.chat-manage',(e:any)=>e.open),false,'Esc closes the menu');
 await page.locator('.chat-thread-head .chat-manage summary').click();await page.mouse.click(700,500);assert.equal(await page.$eval('.chat-thread-head details.chat-manage',(e:any)=>e.open),false,'outside click closes the menu');
 await page.click('button[data-act="send-chat"]');assert.match(await text(page,'[data-chat-upload-status]'),/mesaj yazın/,'empty send is explained');assert.equal(chat.detail(c.id)!.messages.length,0);
 await page.fill('.chat-input','Yarım kalan taslak');await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await page.waitForSelector('.chat-input');
 assert.equal(await page.inputValue('.chat-input'),'Yarım kalan taslak','draft restored after reload');
 await page.click('button[data-act="send-chat"]');await page.waitForFunction(()=>document.querySelector('.chat-message.user'));assert.equal(await page.inputValue('.chat-input'),'');await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await page.waitForSelector('.chat-input');assert.equal(await page.inputValue('.chat-input'),'','sent draft is not restored');
});
test('F8 every page speaks Turkish: headings, breadcrumbs, status text',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{tasks:['completed']});
 for(const hash of ['#/overview','#/system','#/security','#/events','#/projects','#/runs','#/providers','#/tasks','#/settings']){
  await go(page,f.base,hash);const h1=await page.$$eval('#view h1',(e:any[])=>e.map(x=>x.textContent.trim()));assert.equal(h1.length>=1,true,hash+' has an h1');
  assert.ok(h1.every((x:string)=>!/^(System|Security|Events|Projects|Tasks|Overview)$/.test(x)),`${hash}: ${h1}`);
 }
 await go(page,f.base,'#/tasks/'+f.seeded.ids.completed);const crumbs=await text(page,'.crumbs');assert.doesNotMatch(crumbs,/Tasks|Projects/);assert.doesNotMatch(await text(page),/COMPLETED/,'no internal status codes in the task overview');
});
test('F4 settings validation errors are Turkish, name the field and never leak library text',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true});await go(page,f.base,'#/settings/tasks');
 const r=await page.evaluate(async()=>{const cur=await (await fetch('/api/task-defaults')).json();const csrf=(await (await fetch('/api/session')).json()).csrf;const res=await fetch('/api/task-defaults',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({revision:cur.revision,maxActiveAgents:-5,allowedProviders:['claude'],budget:{}})});return {status:res.status,body:await res.text()};});
 assert.ok(r.status>=400&&r.status<500,r.body);assert.doesNotMatch(r.body,/Too small|expected number|Invalid input|maxActiveAgents/);assert.match(r.body,/Eşzamanlı ajan üst sınırı: en az 1 olmalı/);
});
test('F10 phone: tabs wrap instead of being clipped and tap targets are at least 44 px',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{tasks:['completed']},{w:390,h:844});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Targets'});
 await go(page,f.base,'#/settings');const tabs=await page.$$eval('.tabs',(e:any[])=>e.map(x=>({sw:x.scrollWidth,cw:x.clientWidth})));assert.ok(tabs.every((x:any)=>x.sw<=x.cw+1),'no clipped tab rows: '+JSON.stringify(tabs));
 const small=async()=>page.evaluate(()=>[...document.querySelectorAll('#app button,#app a.btn,#app select,#app input:not([type=hidden]):not([type=file]):not([type=checkbox]):not([type=radio]),#app summary,.tabs a,.bottom-nav a')].filter((e:any)=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&!e.closest('[hidden]')&&Math.min(r.width,r.height)<43.5;}).map((e:any)=>(e.getAttribute('aria-label')||e.textContent||e.tagName).trim().slice(0,30)+':'+Math.round(e.getBoundingClientRect().height)));
 for(const hash of ['#/chat','#/chat/'+c.id,'#/tasks','#/settings','#/settings/chat','#/projects']){await go(page,f.base,hash);const s=await small();assert.deepEqual(s,[],`${hash}: ${s.join(', ')}`);}
});

// ---- UI/UX round 2: chat as the centre of the product ----
test('chat end to end with a FAKE provider: message → runner → reply → UI, a safe task starts with a progress card, a dangerous one is held and can be declined',{skip:SKIP},async t=>{
 const script:Array<(nonce:string)=>string>=[
  ()=>'Projede bir README dosyası var.\n\n- Kurulum notları\n- Lisans bilgisi',
  n=>`Tamam, başlatıyorum.\nORCHESTRATOR_CHAT ${n} {"action":"start_task","title":"Importları temizle","goal":"Kullanılmayan importları sil","acceptance":[],"paths":[],"follows":null}`,
  n=>`Hazır.\nORCHESTRATOR_CHAT ${n} {"action":"start_task","title":"Genel temizlik","goal":"Küçük bir düzenleme yap","acceptance":[],"paths":[],"follows":null}`,
 ];
 const prompts:string[]=[];
 const executor=async(input:any)=>{prompts.push(String(input.prompt));const next=script.shift();assert.ok(next,'the provider was called more often than scripted');const nonce=/ORCHESTRATOR_CHAT ([a-f0-9]{32})/.exec(String(input.prompt))?.[1]||'';return {text:next(nonce)};};
 const {f,page,errors}=await open(t,{empty:true,chatExecutor:executor as any});
 const chat=chatFixtureSetup(f);chat.savePreferences({autoStart:true,graceMs:0},0);
 await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await go(page,f.base,'#/chat');
 const send=async(textValue:string)=>{await page.fill('.chat-input',textValue);await page.click('button[data-act="send-chat"]');};
 await selectProject(page,f.cwd);await send('README dosyasında ne yazıyor?');
 await page.waitForFunction(()=>/^#\/chat\/.+/.test(location.hash));
 await page.waitForFunction(()=>/README dosyası var/.test(document.querySelector('.chat-message.assistant')?.textContent||''),null,{timeout:20000});
 assert.match(await page.locator('.chat-message.assistant li').first().innerText(),/Kurulum notları/,'Markdown list rendered from the reply');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,0,'a question creates no task');
 assert.equal(await page.locator('.chat-message.user').count(),1);
 // a clear, safe change starts a task and shows a progress card in the conversation
 await send('Kullanılmayan importları sil.');
 await page.waitForSelector('.chat-live-task',{timeout:20000});
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,1,'exactly one task');
 assert.match(await text(page,'.chat-live-task'),/Importları temizle/);assert.ok(await page.$('.chat-live-task [role="progressbar"], .chat-live-task .badge'),'status and progress are shown');
 // a destructive request is held even though the (fake) model proposed something harmless
 await send('Tüm dosyaları sil');
 await page.waitForSelector('.chat-approval.risky',{timeout:20000});
 assert.match(await text(page,'.chat-approval'),/birçok dosya veya klasör silinebilir/,'plain-language consequence');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,1,'no second task before the decision');
 assert.ok(await page.locator('.chat-approval .btn.danger').count()>0,'the confirm button is visually dangerous');
 await page.click('.chat-approval button[data-op="dismiss"]');await page.waitForFunction(()=>!document.querySelector('.chat-approval'),null,{timeout:10000});
 assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM chat_actions WHERE status='dismissed'").get() as any).n,1);
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,1,'declining creates nothing');
 assert.equal(script.length,0,'all three turns reached the fake provider');assert.ok(prompts.every(p=>!/PROVIDER_REAL/.test(p)));
 assert.deepEqual(errors.filter(e=>!/status of 409/.test(e)),[],errors.join('\n'));
});
test('chat welcome: attaching before the first message opens the conversation lazily and keeps the project locked',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{empty:true});const chat=chatFixtureSetup(f);await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await go(page,f.base,'#/chat');
 await selectProject(page,f.cwd);assert.equal(await page.locator('button[data-act="choose-chat-files"]').count(),1,'one attach button for files and images');assert.equal(await page.locator('[data-chat-images]').count(),0);
 await page.locator('[data-chat-files]').setInputFiles({name:'first.txt',mimeType:'text/plain',buffer:Buffer.from('ilk dosya\n')});
 await page.waitForSelector('.chat-attachment-chip',{timeout:10000});assert.equal(await page.$eval('[data-bind="new-project"]',(e:any)=>e.disabled),true,'project is locked once the conversation exists');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM attachments').get() as any).n,1);
 await page.fill('.chat-input','Ekteki dosyayı oku');await page.click('button[data-act="send-chat"]');await page.waitForFunction(()=>/^#\/chat\/.+/.test(location.hash));
 await page.waitForSelector('.chat-message.user .chat-attachment-chip',{timeout:10000});assert.match(await text(page,'.chat-message.user'),/first\.txt/);
 const row=f.store.db.prepare('SELECT project_root FROM conversations ORDER BY created_at DESC LIMIT 1').get() as any;assert.equal(row.project_root,f.cwd);assert.equal(chat.list().length,1,'no orphan conversation');
});
test('a registered project that is not among the recent chat projects can still be chosen: project page → "Bu projede sohbet" → new chat starts in it',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true});await go(page,f.base,'#/projects');
 await page.getByRole('button',{name:'Proje ekle'}).click();await page.getByLabel('Proje klasörünün mutlak yolu').fill(f.cwd);await page.getByRole('button',{name:'Klasörü ekle'}).click();
 await page.waitForFunction(()=>/^#\/projects\/.+/.test(location.hash),null,{timeout:10000});
 await page.evaluate(()=>localStorage.removeItem('console.chat.last.v1'));// as if the project had never been used in a chat
 await page.getByRole('button',{name:'Bu projede sohbet'}).click();await page.waitForFunction(()=>location.hash==='#/chat');
 await page.waitForSelector('.project-picker-current');
 const label=await page.textContent('.project-picker-current');assert.equal(label,f.cwd.split('/').pop(),'the chat opens with the project already selected');
 assert.equal(await page.inputValue('[data-bind="new-project"]'),f.cwd);assert.deepEqual(errors,[],errors.join('\n'));
});
test('a second tab refreshing a project-less chat does not overwrite the project chosen in the first tab',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const loose=chat.createConversation({title:'Projesiz arka sekme'});
 const other=await page.context().newPage();t.after(async()=>{await other.close().catch(()=>{});});
 await other.goto(f.base+'/#/chat/'+loose.id);await other.waitForSelector('.chat-thread',{timeout:15000});
 await go(page,f.base,'#/chat');await page.waitForSelector('.project-picker-current');
 await page.evaluate((root:string)=>localStorage.setItem('console.chat.last.v1',JSON.stringify({project:root,model:null,recentProjects:[root]})),f.cwd);
 // new activity in the background tab's conversation makes it refresh several times
 for(let i=0;i<3;i++){chat.sendMessage(loose.id,'arka plan '+i,Date.now()+i,('7777777'+i+'-7777-4777-8777-777777777777') as any);await other.waitForTimeout(600);}
 await other.waitForTimeout(1500);
 const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem('console.chat.last.v1')||'{}'));
 assert.equal(saved.project,f.cwd,'the project chosen in one tab survives live refreshes of another tab');assert.deepEqual(errors,[],errors.join('\n'));
});
test('project add dialog fills the native picker result and keeps the path editable',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true});const selected='/tmp/native-folder-picker-result';await go(page,f.base,'#/projects');
 await page.route('**/api/projects/pick-directory',(route:any)=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({root:selected})}));
 await page.getByRole('button',{name:'Proje ekle'}).click();await page.getByRole('button',{name:'Klasör seç'}).click();
 const path=page.getByLabel('Proje klasörünün mutlak yolu');await page.waitForFunction((expected:string)=>(document.querySelector('[aria-label="Proje klasörünün mutlak yolu"]') as HTMLInputElement|null)?.value===expected,selected);
 assert.equal(await path.inputValue(),selected);assert.equal(await path.isEnabled(),true,'the selected full path remains manually editable');await path.fill('/tmp/manual-folder-path');assert.equal(await path.inputValue(),'/tmp/manual-folder-path');
 await page.getByRole('button',{name:'Vazgeç'}).click();assert.deepEqual(errors,[],errors.join('\n'));
});
test('chat first screen: the message box leads; no technical lines, one primary action, model picker visible, details are opt-in',{skip:SKIP},async t=>{
 const {f,page,errors}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Sade ekran'});
 chat.sendMessage(c.id,'Merhaba',Date.now(),'66666666-6666-4666-8666-666666666666');
 await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await go(page,f.base,'#/chat');
 const box=await page.locator('.chat-input').boundingBox();assert.ok(box&&box.y<500,'the message box is on the first screen');
 assert.equal(await page.locator('.chat-hint').count(),0,'the composer does not show the Enter hint');assert.doesNotMatch(await text(page,'.chat-composer'),/Enter gönderir/);
 assert.doesNotMatch(await text(page),/token|Sandbox|Worker|DAG/i,'no technical wording on the first screen');
 assert.equal(await page.locator('#view .btn.primary').count(),2,'Yeni sohbet and Gönder are the only primary buttons');
 assert.ok(await page.isVisible('.rail .nav .label'),'navigation keeps its labels in the chat');
 await go(page,f.base,'#/chat/'+c.id);assert.ok(await page.isVisible('[data-bind="thread-model"]'),'the model picker is a visible control of the conversation');
 assert.doesNotMatch(await text(page,'.chat-thread'),/sağlayıcı raporu|çıkış belirteci/,'usage details are not printed under the messages');
 await page.locator('.chat-thread-head .chat-manage summary').click();await page.click('.chat-thread-head [data-act="chat-details"]');assert.match(await text(page,'.modal'),/Sohbet ayrıntıları/);assert.match(await text(page,'.modal'),/belirteç|Kullanım/);await page.keyboard.press('Escape');
 const fs=await page.evaluate(()=>parseFloat(getComputedStyle(document.querySelector('.chat-message .chat-markdown,.chat-message.user')||document.body).fontSize));assert.ok(fs>=15,'conversation text is at least 15 px, got '+fs);
 const w=await page.evaluate(()=>Math.round((document.querySelector('.chat-flow') as HTMLElement).getBoundingClientRect().width));assert.ok(w<=800,'reading column is limited to 800 px, got '+w);
 assert.deepEqual(errors,[],errors.join('\n'));
});

// ---- UI/UX round 3: navigation, tasks and settings ----
test('navigation: four everyday destinations plus one Sistem section that keeps every operator page reachable',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{tasks:['completed']},{hash:'#/chat'});
 assert.deepEqual(await page.$$eval('.rail a.nav',(a:any[])=>a.map(x=>x.textContent.trim())),['Sohbet','Görevler','Projeler','Ayarlar','Sistem']);
 assert.equal(await page.$('.rail .grp'),null,'no "Gelişmiş" heading in the menu');
 for(const [hash,label] of [['#/overview','Durum'],['#/runs','Çalıştırmalar'],['#/providers','Sağlayıcılar'],['#/system','Kaynaklar'],['#/security','Güvenlik'],['#/events','Olaylar']] as const){
  await go(page,f.base,hash);assert.equal(await page.$eval('.rail a[aria-current="page"]',(a:any)=>a.textContent.trim()),'Sistem',hash+' highlights Sistem');
  assert.equal(await page.$eval('.tabs[aria-label="Sistem bölümleri"] [aria-selected="true"]',(a:any)=>a.textContent.trim()),label);
 }
 await page.click('.tabs[aria-label="Sistem bölümleri"] [data-tab="security"]');await settle(page);assert.equal(await page.evaluate(()=>location.hash),'#/security','the tabs navigate between the operator pages');
 await page.keyboard.press('Control+k');await page.keyboard.type('Güvenlik');await page.waitForSelector('.palette li.it:has-text("Güvenlik")');await page.keyboard.press('Escape');
 await go(page,f.base,'#/chat');assert.equal(await page.$('header.top [data-act="new-task"]'),null,'no second "Yeni görev" in the chat');await go(page,f.base,'#/projects');assert.ok(await page.$('header.top [data-act="new-task"]'));
});
test('tasks: the list leads with status, result and progress; the task page has Genel · Dosyalar · Sonuç · Teknik with every evidence view under Teknik',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{tasks:['completed','parallel','budget','cleanup']},{hash:'#/tasks'});
 assert.deepEqual(await page.$$eval('table.t thead th',(h:any[])=>h.map(x=>x.textContent.trim())),['Durum','Görev','Proje','İlerleme','Güncelleme'],'five columns instead of eight');
 await page.fill('input[aria-label="Görev ara"]','storage adapters');await settle(page);assert.equal(await page.$$eval('#view tbody tr[data-href]',(rows:any[])=>rows.length),1,'task search narrows to the matching fixture');assert.ok((await page.getAttribute('#view tbody tr[data-href]','data-href'))?.includes(f.seeded.ids.parallel),'the matching task opens from its row');
 await page.fill('input[aria-label="Görev ara"]','');await settle(page);
 await page.click('button[data-act="sort"][data-arg="status"]');await settle(page);assert.match(await page.evaluate(()=>location.hash),/sort=status/);assert.equal(await page.getAttribute('th:has(button[data-arg="status"])','aria-sort'),'descending');
 await page.click('button[data-act="sort"][data-arg="status"]');await settle(page);assert.equal(await page.getAttribute('th:has(button[data-arg="status"])','aria-sort'),'ascending','the same sort control reverses direction');
 assert.equal(await page.isVisible('select[data-bind="provider"]'),false,'rarely used filters are folded');await page.click('details.more-filters summary');assert.ok(await page.isVisible('select[data-bind="provider"]'));
 await page.selectOption('select[data-bind="provider"]','codex');await page.waitForTimeout(800);assert.match(await page.evaluate(()=>location.hash),/provider=codex/);
 assert.equal(await page.locator('#view [data-act="new-task"]').count(),1,'one "Yeni görev" button on the page');
 await go(page,f.base,'#/tasks/'+f.seeded.ids.completed);
 assert.deepEqual(await page.$$eval('.tabs[aria-label="Görev sekmeleri"] a',(a:any[])=>a.map(x=>x.textContent.replace(/\s+/g,' ').trim().replace(/[0-9⚠✔✖ ]+$/,''))),['Genel','Dosyalar','Sonuç','Teknik']);
 assert.equal(await page.$('.tabs[aria-label="Teknik ayrıntılar"]'),null,'the technical sub-tabs only appear inside Teknik');
 await page.click('.tabs[aria-label="Görev sekmeleri"] [data-tab="dag"]');await settle(page);
 assert.deepEqual(await page.$$eval('.tabs[aria-label="Teknik ayrıntılar"] a',(a:any[])=>a.map(x=>x.textContent.replace(/\s+/g,' ').trim().replace(/[0-9⚠✔✖ ]+$/,''))),['Plan & DAG','Çalıştırmalar','Doğrulama','Güvenlik','Kullanım','Olaylar']);
 for(const tab of ['dag','runs','verification','security','usage','events']){await go(page,f.base,`#/tasks/${f.seeded.ids.completed}/${tab}`);assert.equal(await page.getAttribute('.tabs[aria-label="Görev sekmeleri"] [data-tab="dag"]','aria-selected'),'true',tab+' belongs to Teknik');assert.ok(await page.$('[role=tabpanel]'),tab+' renders');}
 await go(page,f.base,`#/tasks/${f.seeded.ids.completed}/files`);assert.match(await text(page,'.diff-view'),/retries/);
});
test('settings: providers need one switch; models need one list; expert controls stay reachable, folded; Kaydet appears after an edit; durations are seconds',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{empty:true},{hash:'#/settings/providers'});
 assert.equal(await page.$$eval('.provider-card [data-act="provider-toggle"]',(b:any[])=>b.length),3,'one switch per provider');
 assert.equal(await page.$$eval('#view .srow .save-btn',(b:any[])=>b.filter((x:any)=>x.offsetParent!==null).length),0,'no Kaydet button is visible before an edit');
 await page.locator('.provider-card details.fold > summary').first().click();assert.ok(await page.isVisible('[data-provider-policy] .provider-policy-limit'));assert.ok(await page.isVisible('[data-provider-access] input[type=checkbox]'),'the two config-level controls remain, with their own save');
 await page.fill('[data-provider-policy] .provider-policy-limit >> nth=0','3');assert.ok(await page.isVisible('[data-provider-policy] [data-act="provider-policy-save"] >> nth=0'));await page.click('[data-provider-policy] [data-act="settings-revert"] >> nth=0');await page.waitForTimeout(600);assert.equal(await page.inputValue('[data-provider-policy] .provider-policy-limit >> nth=0'),'','Vazgeç restores the saved value');
 await page.locator('#provider-advanced > summary, details.fold:has-text("sessizlik süreleri") > summary').first().click();
 assert.match(await text(page,'#view'),/Süre \(saniye\)/);const chatTimeout=page.locator('[data-k="chatTimeoutMs"] input.config-input');assert.equal(await chatTimeout.inputValue(),'240','240000 ms is shown as 240 seconds');assert.match(await text(page,'[data-k="chatTimeoutMs"]'),/saniye/);
 await go(page,f.base,'#/settings/models');
 assert.ok(await page.$('#quality-balance select[data-bind="quality-balance"]'));assert.equal(await page.locator('#quality-balance button').count(),0,'the routing balance saves on selection');
 const before=await page.inputValue('#quality-balance select');const next=before==='economy'?'quality':'economy';await page.selectOption('#quality-balance select',next);await page.waitForFunction(()=>/Kalite\/maliyet dengesi kaydedildi/.test(document.body.textContent||''),null,{timeout:8000});
 await go(page,f.base,'#/settings');await go(page,f.base,'#/settings/models');assert.equal(await page.inputValue('#quality-balance select'),next,'the routing balance persisted');
 await page.locator('#model-advanced > summary, details.fold:has-text("Gelişmiş: varsayılan modeller") > summary').first().click();assert.ok(await page.isVisible('[data-model-capability] >> nth=0'),'capability, cost and tier editors are available under Gelişmiş');assert.ok(await page.isVisible('[data-default-model] >> nth=0'));assert.ok(await page.isVisible('[data-role-model-form] >> nth=0'));
});
test('a healthy background service shows no badge; a stopped one says so in the top bar',{skip:SKIP},async t=>{
 const ok=await open(t,{empty:true});assert.doesNotMatch(await text(ok.page,'.top'),/Servis/);
 const off=await open(t,{empty:true,worker:'offline'});await go(off.page,off.f.base,'#/tasks');assert.match(await text(off.page,'.top'),/Servis çevrimdışı/);
});

// ---- UI/UX round 4: readable type, clear hierarchy ----
test('type scale: no visible text below 12 px on the main screens, body text is 14 px, page titles lead, dangerous actions look different',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{tasks:['completed','parallel','budget']});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Tipografi'});chat.sendMessage(c.id,'Merhaba',Date.now(),'77777777-7777-4777-8777-777777777777');
 for(const scheme of ['light','dark'] as const){
  await page.emulateMedia({colorScheme:scheme});
  for(const hash of ['#/chat','#/chat/'+c.id,'#/tasks','#/tasks/'+f.seeded.ids.completed,'#/projects','#/settings','#/settings/models','#/overview','#/security','#/events']){
   await go(page,f.base,hash);
   const tiny=await page.evaluate(()=>[...document.querySelectorAll('#app *')].filter((e:any)=>{const r=e.getBoundingClientRect();if(!r.width||!r.height||e.closest('svg'))return false;if(![...e.childNodes].some((n:any)=>n.nodeType===3&&n.textContent.trim().length>1))return false;return parseFloat(getComputedStyle(e).fontSize)<11.99;}).map((e:any)=>(e.textContent||'').trim().slice(0,30)+':'+getComputedStyle(e).fontSize));
   assert.deepEqual(tiny,[],`${scheme} ${hash}: text below 12 px`);
  }
 }
 await go(page,f.base,'#/tasks');assert.equal(await page.evaluate(()=>getComputedStyle(document.body).fontSize),'14px');
 const h1=await page.evaluate(()=>parseFloat(getComputedStyle(document.querySelector('#view h1')!).fontSize));assert.ok(h1>=22,'page title is clearly larger than body text, got '+h1);
 await go(page,f.base,'#/tasks/'+f.seeded.ids.parallel);await page.click('button[data-arg$=":cancel"]');await page.waitForSelector('.modal.danger');const danger=await page.evaluate(()=>({border:getComputedStyle(document.querySelector('.modal')!).borderTopColor,btn:getComputedStyle(document.querySelector('.modal footer .danger')!).backgroundColor}));
 assert.notEqual(danger.border,'rgb(0, 0, 0)');assert.notEqual(danger.btn,'rgba(0, 0, 0, 0)','the destructive confirm button is filled, not a plain outline');
});

test('a notification never covers the controls the person needs next: it sits in the bottom corner, not over the header actions or the send button',{skip:SKIP},async t=>{
 const {f,page}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Toast'});await go(page,f.base,'#/chat/'+c.id);
 await page.locator('.chat-thread-head .chat-manage summary').click();await page.click('.chat-thread-head [data-act="rename-chat"]');await page.fill('.modal input','Yeni ad');await page.click('.modal footer .primary');await page.waitForSelector('#toasts > *');
 const covered=await page.evaluate(()=>{const b=document.querySelector('button[data-act="send-chat"]')!.getBoundingClientRect();const el=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);return !el||!el.closest('button[data-act="send-chat"]');});assert.equal(covered,false,'the toast does not sit on top of the send button');
 await page.fill('.chat-input','Hemen gönder');await page.click('button[data-act="send-chat"]',{timeout:3000});await page.waitForFunction(()=>document.querySelector('.chat-message.user'));
 const bottom=await page.$eval('#toasts',(e:any)=>innerHeight-e.getBoundingClientRect().bottom);assert.ok(bottom<80,'toasts sit in the bottom corner, away from the page header actions; distance from bottom '+bottom);assert.equal(await page.$eval('#toasts',(e:any)=>getComputedStyle(e).pointerEvents),'none','a notification never intercepts a click (it is text only)');
});

test('responsive acceptance: all console routes retain their main column at 1440, 820 and 390 px in light and dark themes',{skip:SKIP,timeout:240_000},async t=>{
 const {f,page,errors,close}=await open(t,{tasks:['completed','parallel','budget','refused','withheld','cleanup','large','hostile']},{w:820,h:900});
 const chat=new ChatStore(f.store.db),conversation=chat.createConversation({projectRoot:f.cwd,title:'Responsive acceptance'}),sent=chat.sendMessage(conversation.id,'Örnek kullanıcı mesajı',Date.now(),'88888888-8888-4888-8888-888888888888')!;
 f.store.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,created_at) VALUES(?,?,'assistant','text',?,'{}',?)").run(conversation.id,sent.turnId,'Örnek yanıt: görev planı ve sonucu burada görünür.',Date.now());
 const ids=f.seeded.ids,routes=[
  '#/overview','#/tasks','#/tasks/'+ids.completed,'#/tasks/'+ids.completed+'/dag','#/tasks/'+ids.completed+'/runs','#/tasks/'+ids.completed+'/files','#/tasks/'+ids.completed+'/verification','#/tasks/'+ids.completed+'/security','#/tasks/'+ids.completed+'/usage','#/tasks/'+ids.completed+'/events','#/tasks/'+ids.completed+'/result',
  '#/tasks/'+ids.budget,'#/tasks/'+ids.refused+'/security','#/tasks/'+ids.withheld+'/files','#/tasks/'+ids.parallel+'/runs','#/runs','#/providers','#/providers/claude','#/providers/codex','#/providers/antigravity','#/system','#/security','#/events','#/events?category=security','#/projects','#/projects/'+encodeURIComponent(f.cwd),'#/projects/'+encodeURIComponent(f.cwd)+'/git','#/projects/'+encodeURIComponent(f.cwd)+'/memory',
  '#/settings','#/settings/chat','#/settings/models','#/settings/scheduler','#/settings/providers','#/settings/quota','#/settings/safety','#/settings/tasks','#/settings/taskPolicy','#/settings/updates','#/settings/diagnostics','#/settings/about','#/chat','#/chat/'+conversation.id,
 ];
 const matrix:any[]=[];const evidence=join(process.cwd(),'reports/evidence/ui-acceptance-2026-11-11');mkdirSync(evidence,{recursive:true});
 const screenshot=async(width:number,scheme:'light'|'dark',route:string,name:string)=>{await page.setViewportSize({width,height:width===390?844:900});await page.emulateMedia({colorScheme:scheme});await go(page,f.base,route);await page.screenshot({path:join(evidence,name+'.png'),fullPage:true});};
 for(const width of [1440,820,390])for(const scheme of ['light','dark'] as const){
  await page.setViewportSize({width,height:width===390?844:900});await page.emulateMedia({colorScheme:scheme});
  for(const route of routes){
   await go(page,f.base,route);
   const m=await page.evaluate(()=>{const rect=(selector:string)=>{const e=document.querySelector(selector);if(!e)return null;const r=e.getBoundingClientRect();return {x:Math.round(r.x),width:Math.round(r.width),height:Math.round(r.height)}};return {viewport:innerWidth,scroll:document.documentElement.scrollWidth,main:rect('#main'),view:rect('#view'),chatFlow:rect('.chat-flow')};});
   assert.equal(m.scroll,width,`${width}px ${scheme} ${route}: page-level horizontal overflow (${m.scroll}px)`);assert.ok(m.main&&m.main.width>=Math.min(600,width-2),`${width}px ${scheme} ${route}: usable main column is missing or too narrow (${JSON.stringify(m.main)})`);assert.ok(m.view&&m.view.width>=m.main.width-48,`${width}px ${scheme} ${route}: content does not use the main column (${JSON.stringify(m)})`);
   matrix.push({width,scheme,route:route.replace(encodeURIComponent(f.cwd),'[temporary-project]'),...m});
   if(route==='#/chat'&&width===820)await page.screenshot({path:join(evidence,`chat-820-${scheme}.png`),fullPage:true});
   if(route==='#/settings/models'&&width===820&&scheme==='light')await page.screenshot({path:join(evidence,'settings-models-820-light.png'),fullPage:true});
   if(route==='#/events'&&width===820&&scheme==='dark')await page.screenshot({path:join(evidence,'events-820-dark.png'),fullPage:true});
  }
 }
 for(const width of [1440,390])for(const scheme of ['light','dark'] as const)await screenshot(width,scheme,'#/chat/'+conversation.id,`chat-${width}-${scheme}`);
 await screenshot(390,'light','#/events','events-390-light');await screenshot(390,'dark','#/settings/models','settings-models-390-dark');
 writeFileSync(join(evidence,'responsive-layout.json'),JSON.stringify({viewports:[1440,820,390],themes:['light','dark'],routes:matrix},null,2)+'\n');
 assert.deepEqual(errors,[],errors.join('\n'));assert.equal(matrix.length,routes.length*6);
 await close();
});

test('phone operator screens: every visible action target remains at least 44 px',{skip:SKIP},async t=>{
 const {f,page,errors,close}=await open(t,{tasks:['completed','parallel','budget','refused','withheld','cleanup']},{w:390,h:844});
 const ids=f.seeded.ids,conversation=new ChatStore(f.store.db).createConversation({projectRoot:f.cwd,title:'Phone actions'}),routes=['#/overview','#/tasks','#/tasks/'+ids.completed,'#/tasks/'+ids.completed+'/dag','#/tasks/'+ids.completed+'/runs','#/tasks/'+ids.completed+'/files','#/tasks/'+ids.completed+'/verification','#/tasks/'+ids.completed+'/security','#/tasks/'+ids.completed+'/usage','#/tasks/'+ids.completed+'/events','#/tasks/'+ids.completed+'/result','#/tasks/'+ids.budget,'#/tasks/'+ids.refused+'/security','#/tasks/'+ids.withheld+'/files','#/tasks/'+ids.parallel+'/runs','#/runs','#/providers','#/providers/claude','#/providers/codex','#/providers/antigravity','#/system','#/security','#/events','#/events?category=security','#/projects','#/projects/'+encodeURIComponent(f.cwd),'#/projects/'+encodeURIComponent(f.cwd)+'/git','#/projects/'+encodeURIComponent(f.cwd)+'/memory','#/settings','#/settings/chat','#/settings/models','#/settings/scheduler','#/settings/providers','#/settings/quota','#/settings/safety','#/settings/tasks','#/settings/taskPolicy','#/settings/updates','#/settings/diagnostics','#/settings/about','#/chat','#/chat/'+conversation.id];
 const undersized:any[]=[];
 for(const route of routes){
  await go(page,f.base,route);
  const small:any[]=await page.evaluate(()=>[...document.querySelectorAll<HTMLElement>('#app button,#app a[href],#app input:not([type="hidden"]):not([type="file"]),#app select,#app textarea,#app summary,#app [role="button"],#app tr[data-href][tabindex="0"]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&!e.closest('[hidden]');}).map(e=>{const target=e instanceof HTMLInputElement&&['checkbox','radio'].includes(e.type)?e.closest('label')||e:e,r=target.getBoundingClientRect();return {label:(e.getAttribute('aria-label')||e.getAttribute('title')||e.textContent||e.tagName).trim().replace(/\s+/g,' ').slice(0,45),width:Math.round(r.width),height:Math.round(r.height),tag:e.tagName.toLowerCase(),className:typeof e.className==='string'?e.className.split(' ')[0]:''};}).filter(e=>Math.min(e.width,e.height)<43.5));
  undersized.push(...small.map((x:any)=>({...x,route})));
 }
 writeFileSync(join(process.cwd(),'reports/evidence/ui-acceptance-2026-11-11','phone-action-targets.json'),JSON.stringify(undersized,null,2)+'\n');
 assert.deepEqual(undersized,[],JSON.stringify(undersized,null,2));assert.deepEqual(errors,[],errors.join('\n'));await close();
});

test('unsaved Settings edits are guarded, and a failed save keeps what was typed',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true},{hash:'#/settings/chat'});
 const grace=page.locator('input[type=number]').first();await grace.fill('9');
 await page.click('#rail a[href="#/tasks"]');await page.waitForSelector('.modal:has-text("Kaydedilmemiş değişiklikler")');
 await page.getByRole('button',{name:'Sayfada kal'}).click();assert.equal(await page.evaluate(()=>location.hash),'#/settings/chat');assert.equal(await grace.inputValue(),'9','staying keeps the edit');
 await page.getByRole('tab',{name:'Modeller'}).or(page.locator('a:has-text("Modeller")').first()).first().click();await page.waitForSelector('.modal:has-text("Kaydedilmemiş")');await page.getByRole('button',{name:'Sayfada kal'}).click();
 await page.route('**/api/chat/preferences',(r:any)=>r.request().method()==='POST'?r.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:'Sunucu hatası (deneme)'})}):r.continue());
 await page.getByRole('button',{name:'Tercihleri kaydet'}).click();await page.waitForFunction(()=>/Sunucu hatası/.test(document.getElementById('toasts')?.textContent||''));
 assert.equal(await grace.inputValue(),'9','a failed save never throws the edit away');await page.unroute('**/api/chat/preferences');
 await page.click('#rail a[href="#/tasks"]');await page.getByRole('button',{name:'Değişiklikleri at ve ayrıl'}).click();await page.waitForFunction(()=>location.hash==='#/tasks');
 await go(page,f.base,'#/settings/chat');assert.equal(await page.locator('input[type=number]').first().inputValue(),'5','discarded edits are gone, saved value shown');
 for(const tab of ['','/models','/providers','/tasks','/scheduler','/quota','/safety']){await go(page,f.base,'#/settings'+tab);assert.equal(await page.evaluate(async()=>(await import(/* @vite-ignore */ '/js/views/settings.js' as string)).default.dirty()),false,'a freshly rendered Settings page is never "dirty": '+(tab||'/'));}
});

test('task creation works on a phone: the button is there and the dialog fits the screen',{skip:SKIP},async t=>{
 const {page}=await open(t,{empty:true},{w:390,h:844,hash:'#/tasks'});
 await page.getByRole('button',{name:/Yeni görev/}).first().click();await page.waitForSelector('.modal textarea');
 const m=await page.evaluate(()=>({sw:document.documentElement.scrollWidth,iw:innerWidth,w:document.querySelector('.modal')!.getBoundingClientRect().width}));assert.ok(m.sw<=m.iw&&m.w<=m.iw,JSON.stringify(m));
 await page.locator('.modal summary').filter({hasText:'Gelişmiş'}).click();const cols=await page.$$eval('.modal .nt-grid3',(els:any[])=>els.map(e=>getComputedStyle(e).gridTemplateColumns.split(' ').length));assert.ok(cols.every((c:number)=>c===1),'budget fields stack on a phone: '+cols);
});

test('a reverted task stays COMPLETED and says its changes were reverted, with the revert commit',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['completed']});const id=f.seeded.ids.completed;
 ev(f.store,id,'task_git_reverted',{commit:'a'.repeat(40),head:'a'.repeat(40),revertCommit:'b'.repeat(40),source:'local-panel'},Date.now());
 await go(page,f.base,'#/tasks/'+id);const head=await text(page);assert.match(head,/Tamamlandı/);assert.match(head,/Değişiklikler geri alındı/);assert.match(head,/Sonradan geri alındı[^.]*bbbbbbbbbbbb/);
 await go(page,f.base,'#/tasks/'+id+'/files');assert.match(await text(page),/Geri alma commit’i[\s\S]*bbbbbbbbbbbb/);
 await go(page,f.base,'#/tasks');assert.match(await text(page),/geri alındı/);
});

test('cancelling a running task asks for one acknowledgement, not for the task id',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{tasks:['parallel']});const id=f.seeded.ids.parallel;
 await go(page,f.base,'#/tasks/'+id);await page.click(`button[data-arg="${id}:cancel"]`);await page.waitForSelector('.modal');
 assert.equal(await page.locator('.modal input[type=text]').count(),0,'no id to type');const confirm=page.locator('.modal footer .btn.danger');assert.equal(await confirm.isDisabled(),true);
 await page.check('.modal input[type=checkbox]');assert.equal(await confirm.isDisabled(),false);
});

test('chat history beyond 50 messages and conversations beyond 60 are reachable',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Uzun sohbet'});
 const ins=f.store.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,created_at) VALUES(?,NULL,?,'text',?,'{}',?)");
 for(let i=1;i<=70;i++)ins.run(c.id,i%2?'user':'assistant',`Mesaj ${i}`,Date.now()-(100-i)*1000);
 for(let i=1;i<=75;i++)chat.createConversation({title:`Ek sohbet ${i}`});
 f.store.db.prepare('UPDATE conversations SET updated_at=? + rowid*10').run(Date.now()-10_000);// the paging cursor is the update time: distinct times, as in real use
 await go(page,f.base,'#/chat/'+c.id);assert.equal(await page.locator('.chat-message').count(),50);
 await page.getByRole('button',{name:'Önceki mesajları göster'}).click();await page.waitForFunction(()=>document.querySelectorAll('.chat-message').length===70);assert.match(await page.locator('.chat-message').first().innerText(),/Mesaj 1\b/);assert.equal(await page.getByRole('button',{name:'Önceki mesajları göster'}).count(),0);
 assert.equal(await page.locator('.chat-conversations .chat-row').count(),60);await page.getByRole('button',{name:'Daha eski sohbetler'}).click();await page.waitForFunction(()=>document.querySelectorAll('.chat-conversations .chat-row').length===76);assert.equal(await page.getByRole('button',{name:'Daha eski sohbetler'}).count(),0);
});

test('switching the model right after a reply is saved (stale revision retried) before the next message is sent',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Model değişimi',modelPref:{provider:'claude',model:'sonnet',effort:null}} as any);
 await go(page,f.base,'#/chat/'+c.id);let posts=0;
 await page.route(new RegExp('/api/conversations/'+c.id+'$'),(r:any)=>{if(r.request().method()!=='POST')return r.continue();posts++;if(posts===1)return r.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'revision'})});return r.continue();});
 await page.selectOption('select.model-select',JSON.stringify({provider:'codex',model:'gpt-6.1-sol',effort:'low'}));
 await page.waitForFunction(()=>!(document.querySelector('select.model-select') as HTMLSelectElement).disabled,null,{timeout:10000});
 assert.equal(posts,2,'409 once, then saved with the current revision');assert.equal(JSON.parse((f.store.db.prepare('SELECT model_pref FROM conversations WHERE id=?').get(c.id) as any).model_pref).provider,'codex');
 assert.equal(JSON.parse(await page.$eval('select.model-select',(e:any)=>e.value)).provider,'codex','the picker keeps the new model');
});

test('a model choice the server did not save is never sent on the old model: it stays visible as unsaved, the send retries the save, and only then goes out',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Kaydedilmeyen model',modelPref:{provider:'claude',model:'sonnet',effort:null}} as any);
 const codex={provider:'codex',model:'gpt-6.1-sol',effort:'low'};
 await go(page,f.base,'#/chat/'+c.id);let reject=true;
 // every model save is rejected (a revision that keeps moving): the old model must not come back as if nothing happened
 await page.route(new RegExp('/api/conversations/'+c.id+'$'),(r:any)=>{if(r.request().method()!=='POST'||!reject)return r.continue();return r.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'revision',code:'conversation_conflict'})});});
 await page.selectOption('select.model-select',JSON.stringify(codex));
 await page.waitForFunction(()=>{const s=document.querySelector('select.model-select') as HTMLSelectElement;return !s.disabled&&s.dataset.unsaved==='1';},null,{timeout:10000});
 assert.equal(JSON.parse(await page.$eval('select.model-select',(e:any)=>e.value)).provider,'codex','the person\'s choice stays on screen, marked unsaved');
 await page.fill('.chat-input','Merhaba, bu mesaj eski modelle gitmemeli');await page.click('button[data-act="send-chat"]');
 await page.waitForFunction(()=>/eski modelle gönderilmesin/.test(document.body.innerText),null,{timeout:10000});
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM chat_turns WHERE conversation_id=?').get(c.id) as any).n,0,'nothing was sent while the selection was unsaved');
 assert.equal(await page.inputValue('.chat-input'),'Merhaba, bu mesaj eski modelle gitmemeli','the text is kept');
 // the server accepts saves again: sending retries the save first, then the turn is created on the chosen model
 reject=false;await page.click('button[data-act="send-chat"]');
 await page.waitForFunction(()=>document.querySelectorAll('.chat-message').length>=1,null,{timeout:10000});
 const saved=JSON.parse((f.store.db.prepare('SELECT model_pref FROM conversations WHERE id=?').get(c.id) as any).model_pref);assert.equal(saved.provider,'codex');
 const claimed=chat.claimNext('browser-test',Date.now()+60_000)!;assert.equal(claimed.model_pref.provider,'codex','the turn is claimed on the model the person chose');
});

test('picking a model right after a reply, with the revision moving on every attempt, still lands before the message',{skip:SKIP},async t=>{
 const {page,f}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Hareketli revizyon',modelPref:{provider:'claude',model:'sonnet',effort:null}} as any);
 await go(page,f.base,'#/chat/'+c.id);let posts=0;
 // the conversation is touched (reply, session write, summary) between reading the revision and saving it, twice in a row
 await page.route(new RegExp('/api/conversations/'+c.id+'$'),(r:any)=>{if(r.request().method()!=='POST')return r.continue();posts++;if(posts<=2){chat.setProviderSession(c.id,null,Date.now()+posts);return r.continue();}return r.continue();});
 await page.selectOption('select.model-select',JSON.stringify({provider:'codex',model:'gpt-6.1-sol',effort:'low'}));
 await page.fill('.chat-input','hemen gönder');await page.waitForTimeout(900);await page.click('button[data-act="send-chat"]');
 await page.waitForFunction(()=>document.querySelectorAll('.chat-message').length>=1,null,{timeout:15000});
 const claimed=chat.claimNext('browser-test',Date.now()+60_000)!;assert.equal(claimed.model_pref.provider,'codex');assert.ok(posts>=3,'the save was retried until it matched the moving revision');
});

test('chat project picker, conversation row actions and responsive layout work with dense fixture data',{skip:SKIP,timeout:120_000},async t=>{
 const {f,page,errors}=await open(t,{tasks:['completed']},{w:1440,h:900,scheme:'light'});const chat=chatFixtureSetup(f);
 const roots=[f.cwd];for(let i=1;i<=24;i++){const root=join(f.dir,`sample-project-${String(i).padStart(2,'0')}`);mkdirSync(root,{recursive:true});f.store.addWorkspace(root,true);roots.push(root);}
 const base=Date.now()-100_000;
 for(let i=1;i<=78;i++)chat.createConversation({title:`Long review conversation ${String(i).padStart(2,'0')} — investigating the interaction between the scheduler, provider capabilities and task recovery`},base+i);
 const current=chat.createConversation({title:'Current conversation with a deliberately long heading that must not collide with row controls'},Date.now());
 const renameTarget=chat.createConversation({title:'Rename target with a long title which should truncate before the menu'},Date.now()+1);
 const archiveTarget=chat.createConversation({title:'Archive target'},Date.now()+2);
 const deleteTarget=chat.createConversation({title:'Delete target'},Date.now()+3);
 const untouched=chat.createConversation({title:'Untouched conversation'},Date.now()+4);
 const sent=chat.sendMessage(current.id,'Can you explain how this recovery path behaves when a worker restarts?',Date.now()-30_000,'99999999-9999-4999-8999-999999999999')!;
 f.store.db.prepare("UPDATE chat_turns SET status='DONE' WHERE id=?").run(sent.turnId);
 f.store.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,created_at) VALUES(?,?,'assistant','text',?,'{}',?)").run(current.id,sent.turnId,'The recovery path records an interrupted turn and keeps the conversation history.\n\n1. The service restores the panel state.\n2. The chat turn remains visible and can be retried with the selected model.\n3. Existing task files and project data stay in place.',Date.now()-20_000);
 f.store.db.prepare("INSERT INTO messages(conversation_id,role,kind,content,meta,task_id,created_at) VALUES(?,'event','task_card','Synthetic completed task','{}',?,?)").run(current.id,f.seeded.ids.completed,Date.now()-10_000);
 const screenshotDir=process.env.CHAT_UI_SCREENSHOT_DIR;if(screenshotDir)mkdirSync(screenshotDir,{recursive:true});
 await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});
 if(process.env.CHAT_UI_CAPTURE_BASELINE==='1'&&screenshotDir){
  await go(page,f.base,'#/chat');await page.screenshot({path:join(screenshotDir,'chat-before-desktop-welcome.png')});
  await go(page,f.base,'#/chat/'+current.id);await page.screenshot({path:join(screenshotDir,'chat-before-desktop-thread.png')});
  await page.setViewportSize({width:820,height:900});await page.screenshot({path:join(screenshotDir,'chat-before-tablet-thread.png')});
  await page.setViewportSize({width:390,height:844});await go(page,f.base,'#/chat');await page.screenshot({path:join(screenshotDir,'chat-before-mobile-welcome.png')});
  return;
 }
 await go(page,f.base,'#/chat');assert.equal(await page.locator('.chat-row').count(),60,'the first conversation page is bounded at 60 rows');
 await page.evaluate((values:string[])=>localStorage.setItem('console.chat.last.v1',JSON.stringify({project:values.at(-1),recentProjects:[...values].reverse()})),roots.slice(-3));await page.reload();await page.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await go(page,f.base,'#/chat');
 await page.locator('.project-picker-trigger').click();
 const projectMenu=page.locator('.project-picker-menu');assert.ok(await projectMenu.isVisible());assert.equal(await page.locator('.project-picker-option').count(),4,'the menu has projesiz sohbet and only the three recent projects');assert.equal(await page.locator('[data-bind="project-filter"]').count(),0,'the compact menu has no search input');
 assert.equal(await page.locator('.project-picker-option[data-project-root=""]').count(),1);assert.equal(await page.locator('.project-picker-label').innerText(),'Son kullanılanlar');for(const root of roots.slice(-3))assert.equal(await page.locator(`.project-picker-option[data-project-root="${root}"]`).count(),1);
 assert.equal(await page.locator('[data-act="add-chat-project"]').innerText(),'+ Proje ekle');assert.equal(await page.locator('[data-act="view-all-projects"]').innerText(),'Tüm projeleri görüntüle');assert.equal(await page.locator('.project-picker-option[aria-checked="true"]').getAttribute('data-project-root'),roots.at(-1));
 const desktopMenuBounds=await projectMenu.evaluate((el:any)=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height,vw:innerWidth,vh:innerHeight};});assert.ok(desktopMenuBounds.left>=0&&desktopMenuBounds.right<=desktopMenuBounds.vw&&desktopMenuBounds.height<=360,JSON.stringify(desktopMenuBounds));
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'chat-after-desktop-project-picker.png')});
 await page.locator(`.project-picker-option[data-project-root="${roots.at(-2)}"]`).click();await page.waitForFunction((root:string)=>JSON.parse(localStorage.getItem('console.chat.last.v1')||'{}').project===root,roots.at(-2));
 assert.equal(await page.inputValue('[data-bind="new-project"]'),roots.at(-2));assert.match(await page.locator('.project-picker-trigger').innerText(),/sample-project-23/);
 await page.locator('.project-picker-trigger').click();assert.equal(await page.locator('.project-picker-option[aria-checked="true"]').getAttribute('data-project-root'),roots.at(-2));await page.locator('.project-picker-option[data-project-root=""]').click();assert.match(await page.locator('.project-picker-trigger').innerText(),/Projesiz sohbet/);assert.equal(await page.inputValue('[data-bind="new-project"]'),'','the unscoped option updates the conversation context');
 await page.locator('.project-picker-trigger').click();await page.locator('[data-act="view-all-projects"]').click();await page.waitForFunction(()=>location.hash==='#/projects'&&document.querySelector('#view h1')?.textContent==='Projeler',null,{timeout:10000,polling:100});assert.equal(await page.locator('#view h1').innerText(),'Projeler','all project management stays on the existing Projects screen');
 await go(page,f.base,'#/chat');const addedRoot=join(f.dir,'picker-added-project');mkdirSync(addedRoot,{recursive:true});await page.locator('.project-picker-trigger').click();await page.locator('[data-act="add-chat-project"]').click();await page.getByLabel('Proje klasörünün mutlak yolu').fill(addedRoot);await page.getByRole('button',{name:'Klasörü ekle'}).click();
 await page.waitForFunction((root:string)=>(document.querySelector('[data-bind="new-project"]') as HTMLSelectElement|null)?.value===root,addedRoot,{timeout:10000});assert.equal(await page.inputValue('[data-bind="new-project"]'),addedRoot,'adding a project selects it as the next chat context');assert.match(await page.locator('.project-picker-trigger').innerText(),/picker-added-project/);
 await page.fill('.chat-input','Verify the added project context');await page.click('button[data-act="send-chat"]');await page.waitForFunction(()=>/^#\/chat\/[0-9a-f-]{36}/.test(location.hash));const addedConversationId=decodeURIComponent(await page.evaluate(()=>location.hash.split('/')[2]));assert.equal(chat.conversation(addedConversationId)?.project_root,addedRoot,'the created chat keeps the newly added project');
 await go(page,f.base,'#/chat');
 await page.setViewportSize({width:820,height:900});await page.locator('.project-picker-trigger').click();
 const tabletBounds=await page.locator('.project-picker-menu').evaluate((el:any)=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height,vw:innerWidth,vh:innerHeight};});
 assert.ok(tabletBounds.left>=0&&tabletBounds.right<=tabletBounds.vw&&tabletBounds.height<=360,JSON.stringify(tabletBounds));
 assert.equal(await page.locator('.project-picker-option').count(),4,'tablet still shows only three recent projects');assert.equal(await page.locator('[data-bind="project-filter"]').count(),0);
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'chat-after-tablet-project-picker.png')});
 await page.keyboard.press('Escape');assert.equal(await page.locator('.project-picker-menu').isVisible(),false);assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('project-picker-trigger')),true,'closing the picker returns keyboard focus to its trigger');

 await go(page,f.base,'#/chat/'+current.id);assert.equal(await page.locator('.chat-row').count(),60);
 const rowTrigger=page.locator(`.chat-row-menu[data-chat-id="${renameTarget.id}"] summary`);await page.mouse.move((await rowTrigger.boundingBox())!.x,(await rowTrigger.boundingBox())!.y);assert.equal(await rowTrigger.evaluate((el:any)=>getComputedStyle(el.parentElement).opacity),'1','hover reveals row actions');
 const titleBounds=await page.locator(`.chat-row-menu[data-chat-id="${renameTarget.id}"]`).evaluate((menu:any)=>{const row=menu.parentElement.getBoundingClientRect(),title=menu.parentElement.querySelector('.chat-row b').getBoundingClientRect(),button=menu.querySelector('summary').getBoundingClientRect();return {rowRight:row.right,titleRight:title.right,buttonLeft:button.left};});assert.ok(titleBounds.titleRight<=titleBounds.buttonLeft,JSON.stringify(titleBounds));
 const routeBefore=await page.evaluate(()=>location.hash);await rowTrigger.click();assert.equal(await page.evaluate(()=>location.hash),routeBefore,'opening the menu does not open its conversation');
 assert.equal(await page.$eval(`.chat-row-menu[data-chat-id="${renameTarget.id}"]`,(el:any)=>el.open),true);
 await page.locator(`.chat-row-menu[data-chat-id="${renameTarget.id}"] [data-act="rename-chat"]`).click();await page.fill('.modal input[type="text"]','Renamed from the conversation list');await page.click('.modal footer .primary');
 await page.waitForFunction((id:string)=>document.querySelector(`.chat-row-menu[data-chat-id="${id}"]`)?.closest('.chat-row-wrap')?.querySelector('.chat-row b')?.textContent==='Renamed from the conversation list',renameTarget.id);
 assert.equal(chat.conversation(renameTarget.id)?.title,'Renamed from the conversation list');assert.equal(await page.evaluate(()=>location.hash),routeBefore,'renaming a different conversation leaves the selected one open');
 const archiveMenu=page.locator(`.chat-row-menu[data-chat-id="${archiveTarget.id}"]`),archiveTrigger=archiveMenu.locator('summary');await archiveMenu.locator('xpath=..').hover();await archiveTrigger.click();await page.locator(`.chat-row-menu[data-chat-id="${archiveTarget.id}"] [data-act="archive-chat"]`).click();await page.waitForFunction(()=>document.querySelector('#toasts')?.textContent?.includes('Sohbet arşivlendi.'));
 assert.equal((chat.conversation(archiveTarget.id) as any).archived,1);assert.equal((chat.conversation(untouched.id) as any).archived,0);assert.equal(await page.evaluate(()=>location.hash),routeBefore,'archiving a different conversation leaves the selected one open');
 const deleteMenu=page.locator(`.chat-row-menu[data-chat-id="${deleteTarget.id}"]`),deleteTrigger=deleteMenu.locator('summary');await deleteMenu.locator('xpath=..').hover();await deleteTrigger.click();await page.locator(`.chat-row-menu[data-chat-id="${deleteTarget.id}"] [data-act="delete-chat"]`).click();assert.match(await text(page,'.modal'),/Delete target/);await page.click('.modal footer .danger');await page.waitForFunction(()=>document.querySelector('#toasts')?.textContent?.includes('Sohbet silindi.'));
 assert.equal(chat.conversation(deleteTarget.id),undefined);assert.ok(chat.conversation(untouched.id));assert.equal(await page.evaluate(()=>location.hash),routeBefore,'deleting a different conversation leaves the selected one open');
 const keyboardTrigger=page.locator(`.chat-row-menu[data-chat-id="${untouched.id}"] summary`);await keyboardTrigger.focus();assert.equal(await keyboardTrigger.evaluate((el:any)=>document.activeElement===el),true,'row menu is keyboard reachable');await page.keyboard.press('Enter');assert.equal(await page.$eval(`.chat-row-menu[data-chat-id="${untouched.id}"]`,(el:any)=>el.open),true);await page.keyboard.press('Escape');assert.equal(await page.$eval(`.chat-row-menu[data-chat-id="${untouched.id}"]`,(el:any)=>el.open),false,'Escape closes the keyboard-opened menu');assert.equal(await keyboardTrigger.evaluate((el:any)=>document.activeElement===el),true,'focus remains on the row menu trigger after Escape');
 if(screenshotDir){await go(page,f.base,'#/chat/'+current.id);await page.waitForFunction(()=>{const host=document.querySelector('#toasts');return !host||host.childElementCount===0;},null,{timeout:8000});await page.mouse.move(0,0);await page.evaluate(()=>{if(document.activeElement instanceof HTMLElement)document.activeElement.blur();});await page.setViewportSize({width:1440,height:900});await page.screenshot({path:join(screenshotDir,'chat-after-desktop-thread.png')});await page.setViewportSize({width:820,height:900});await page.screenshot({path:join(screenshotDir,'chat-after-tablet-thread.png')});}
 const threadOverflow=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,flow:document.querySelector('.chat-flow')?.getBoundingClientRect().width}));assert.equal(threadOverflow.scroll,threadOverflow.width);assert.ok((threadOverflow.flow||0)<=800);

 const touchContext=await browser.newContext({viewport:{width:390,height:844},colorScheme:'light',hasTouch:true,isMobile:true});t.after(()=>touchContext.close());const touchPage=await touchContext.newPage();const touchErrors:string[]=[];touchPage.on('pageerror',(e:any)=>touchErrors.push(e.message));
 await touchPage.goto(loginUrl(f.base));await touchPage.waitForFunction(()=>(window as any).__consoleReady===true,null,{timeout:15000});await go(touchPage,f.base,'#/chat');
 assert.equal(await touchPage.evaluate(()=>matchMedia('(hover:none)').matches),true,'touch layout is exercised without hover');
 const touchTrigger=touchPage.locator('.chat-row-menu summary').first();assert.equal(await touchTrigger.evaluate((el:any)=>getComputedStyle(el.parentElement).opacity),'1','row menu remains visible without hover');await touchTrigger.click();assert.equal(await touchTrigger.evaluate((el:any)=>el.parentElement.open),true);
 await touchPage.locator('.project-picker-trigger').click();const mobileBounds=await touchPage.locator('.project-picker-menu').evaluate((el:any)=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,vw:innerWidth,vh:innerHeight,height:r.height};});assert.ok(mobileBounds.left>=0&&mobileBounds.right<=mobileBounds.vw&&mobileBounds.top>=0&&mobileBounds.bottom<=mobileBounds.vh,JSON.stringify(mobileBounds));
 if(screenshotDir)await touchPage.screenshot({path:join(screenshotDir,'chat-after-mobile-project-picker.png')});
 assert.equal(await touchPage.locator('.project-picker-option').count(),1,'a first-use mobile menu contains projesiz sohbet without a long project list');assert.equal(await touchPage.locator('[data-bind="project-filter"]').count(),0);assert.equal(await touchPage.locator('[data-act="add-chat-project"]').count(),1);assert.equal(await touchPage.locator('[data-act="view-all-projects"]').count(),1);
 const mobileOverflow=await touchPage.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));assert.equal(mobileOverflow.scroll,mobileOverflow.width,'the project menu does not cause horizontal overflow on mobile');assert.deepEqual(touchErrors,[],touchErrors.join('\\n'));assert.deepEqual(errors,[],errors.join('\\n'));
});

test('"Yeni görev olarak kopyala" keeps the provider restriction and the other options the person chose; a Codex-only task does not re-enable Claude and Antigravity',{skip:SKIP,timeout:120_000},async t=>{
 const {page,f}=await open(t,{empty:true});
 const original=f.store.submit('Codex ile yapılacak küçük iş',f.cwd,3,{allowedProviders:['codex'],maxActiveAgents:2,budget:{calls:8,durationMs:1_800_000}});
 f.store.patch(original,'CANCELLED',{...JSON.parse(f.store.get(original)!.payload),error:'iptal',commit:'deadbeef'});
 await go(page,f.base,'#/tasks/'+original);
 await page.getByRole('button',{name:'Yeni görev olarak kopyala'}).click();
 await page.waitForSelector('.modal textarea');
 await page.waitForTimeout(800);// the task defaults arrive after the dialog opens and must not undo the copied restriction
 assert.equal(await page.inputValue('.modal textarea'),'Codex ile yapılacak küçük iş');
 const checked=await page.$$eval('.modal details.fold input[type=checkbox]',(els:any[])=>els.map(e=>[e.getAttribute('aria-label'),e.checked]));
 assert.deepEqual(checked.filter((x:any)=>x[1]).map((x:any)=>x[0]),['Codex'],'only Codex is selected: '+JSON.stringify(checked));
 assert.equal(await page.$eval('.modal details.fold',(e:any)=>e.open),true,'the copied options are visible');
 assert.equal(await page.inputValue('.modal input[aria-label="Eşzamanlı ajan üst sınırı"]'),'2');
 await page.click('.modal .btn.primary');
 await page.waitForFunction(()=>/^#\/tasks\/[0-9a-f-]{36}/.test(location.hash),null,{timeout:10000});
 const copy=(f.store.db.prepare("SELECT id,status,payload FROM tasks WHERE id<>? ORDER BY created_at DESC LIMIT 1").get(original) as any);
 const payload=JSON.parse(copy.payload);
 assert.deepEqual(payload.policy.allowedProviders,['codex'],'the new task is restricted to Codex');assert.equal(payload.policy.maxActiveAgents,2);
 assert.equal(copy.status,'READY','the copy starts fresh');assert.equal(payload.commit,undefined);assert.equal(payload.error,undefined);
});

test('reloading the page while a reply is being produced keeps the "Yanıtlıyor" state and the stop button, never starts the request again, shows the reply when it arrives and leaves no endless indicator',{skip:SKIP,timeout:120_000},async t=>{
 const {page,f}=await open(t,{empty:true});const chat=chatFixtureSetup(f);const c=chat.createConversation({projectRoot:f.cwd,title:'Yenileme sırasında yanıt'});
 const turn=chat.sendMessage(c.id,'Uzun bir soru',Date.now()-60_000,'77777777-7777-4777-8777-777777777777')!;
 const claimed=chat.claimNext('worker-1',Date.now())!;assert.equal(claimed.id,turn.turnId);// the worker is "producing" the reply
 await go(page,f.base,'#/chat/'+c.id);
 await page.waitForSelector('.chat-typing');
 await page.reload();await page.waitForSelector('.chat-message');
 assert.ok(await page.$('.chat-typing'),'after the reload the thread still says a reply is being produced');
 assert.match(await page.innerText('.chat-typing'),/Yanıtlıyor/);
 assert.ok(await page.$('button[data-act="cancel-chat"]'),'the existing stop action is reachable after the reload');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM chat_turns WHERE conversation_id=?').get(c.id) as any).n,1,'the reload did not start the request a second time');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id=? AND role=\'user\'').get(c.id) as any).n,1);
 // the reply arrives while the page is open: it is shown, the indicator goes away, the stop button goes away
 chat.finishTurn(turn.turnId!,{status:'DONE',content:'İşte yanıt.',provider:'claude',model:'sonnet',meta:{provider:'claude',model:'sonnet'}});
 await page.waitForFunction(()=>/İşte yanıt\./.test(document.body.innerText)&&!document.querySelector('.chat-typing'),null,{timeout:15000});
 assert.equal(await page.$('button[data-act="cancel-chat"]'),null);
 // a reload after the reply must not bring an indicator back
 await page.reload();await page.waitForSelector('.chat-message');assert.equal(await page.$('.chat-typing'),null);assert.match(await page.innerText('.chat-thread'),/İşte yanıt\./);
});

test('the attachment status line always describes the files that are attached now (several files, an old error, a new chat that already exists because of an upload)',{skip:SKIP,timeout:120_000},async t=>{
 const {page,f}=await open(t,{empty:true});const chat=chatFixtureSetup(f);
 await go(page,f.base,'#/chat');await page.waitForSelector('[data-chat-files]',{state:'attached'});
 const status=()=>page.locator('[data-chat-upload-status]').textContent();
 await page.locator('[data-chat-files]').setInputFiles([{name:'a.txt',mimeType:'text/plain',buffer:Buffer.from('a\n')},{name:'b.txt',mimeType:'text/plain',buffer:Buffer.from('b\n')}]);
 await page.waitForFunction(()=>document.querySelectorAll('.chat-attachment-chip').length===2&&/Dosyalar eklendi/.test(document.querySelector('[data-chat-upload-status]')?.textContent||''),null,{timeout:10000});
 // removing ONE of two: the success message of the upload no longer describes the state
 await page.click('.chat-attachment-chip button[data-act="remove-chat-attachment"]');await page.waitForFunction(()=>document.querySelectorAll('.chat-attachment-chip').length===1,null,{timeout:10000});
 assert.equal(await status(),'','the stale "Dosyalar eklendi." is gone while one file is still attached');
 // an error from a refused file does not outlive the removal of a file either
 await page.locator('[data-chat-files]').setInputFiles({name:'empty.txt',mimeType:'text/plain',buffer:Buffer.alloc(0)});
 await page.waitForFunction(()=>(document.querySelector('[data-chat-upload-status]') as HTMLElement|null)?.dataset.error==='1',null,{timeout:10000});assert.match(await status()||'',/boş/i);
 await page.click('.chat-attachment-chip button[data-act="remove-chat-attachment"]');await page.waitForFunction(()=>!document.querySelector('.chat-attachment-chip'),null,{timeout:10000});
 assert.equal(await status(),'');assert.equal(await page.locator('[data-chat-upload-status]').getAttribute('data-error'),null);
 // add again, send: a conversation was created by the upload; the message goes into it exactly once and the line is clear afterwards
 await page.locator('[data-chat-files]').setInputFiles({name:'c.txt',mimeType:'text/plain',buffer:Buffer.from('c\n')});await page.waitForFunction(()=>document.querySelectorAll('.chat-attachment-chip').length===1&&/Dosyalar eklendi/.test(document.querySelector('[data-chat-upload-status]')?.textContent||''),null,{timeout:10000});
 await page.fill('.chat-input','Ekli dosyayı oku');await page.click('button[data-act="send-chat"]');
 await page.waitForFunction(()=>/^#\/chat\/[0-9a-f-]{36}/.test(location.hash),null,{timeout:10000});await page.waitForSelector('.chat-message.user');
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM conversations').get() as any).n,1,'one conversation, not one per upload');
 assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM chat_turns").get() as any).n,1);
 assert.match(await page.locator('.chat-message.user').last().innerText(),/c\.txt/);assert.equal(await status(),'');
});

test('an archived chat says so, offers "Arşivden çıkar" up front, and writing in it brings it back to the active list (one stated rule)',{skip:SKIP,timeout:120_000},async t=>{
 const {page,f}=await open(t,{empty:true});const chat=chatFixtureSetup(f);
 const c=chat.createConversation({title:'Arşivdeki sohbet',projectRoot:f.cwd});chat.updateConversation(c.id,{archived:true},Date.now());
 await go(page,f.base,'#/chat/'+c.id+'?archived=1');await page.waitForSelector('.chat-archived-banner');
 assert.match(await page.innerText('.chat-archived-banner'),/Bu sohbet arşivde\. Mesaj gönderirseniz sohbet arşivden çıkar\./);
 // 1) the banner's button brings it back without writing and stays in the conversation
 await page.click('.chat-archived-banner button');await page.waitForFunction((id:string)=>location.hash==='#/chat/'+id,c.id,{timeout:10000});
 assert.equal(chat.conversation(c.id)!.archived,0);await page.waitForFunction(()=>!document.querySelector('.chat-archived-banner')&&!!document.querySelector('.chat-input'),null,{timeout:10000,polling:200});
 // 2) archive again, write: it leaves the archive and says so
 chat.updateConversation(c.id,{archived:true},Date.now()+10);await go(page,f.base,'#/chat/'+c.id+'?archived=1');await page.waitForSelector('.chat-archived-banner');
 await page.fill('.chat-input','Yeniden merhaba');await page.click('button[data-act="send-chat"]');
 await page.waitForFunction(()=>/arşivden çıkarıldı/.test(document.body.innerText),null,{timeout:10000,polling:200});
 assert.equal(chat.conversation(c.id)!.archived,0);
 await page.waitForFunction(()=>!document.querySelector('.chat-archived-banner'),null,{timeout:10000});
});

test('tablet (820 px, touch): the left navigation items are at least 44×44 px and a tap on each one opens its page; desktop and phone navigation are unchanged',{skip:SKIP,timeout:120_000},async t=>{
 const {page,f}=await open(t,{empty:true},{w:820,h:1100,touch:true});
 await go(page,f.base,'#/chat');await page.waitForSelector('.rail a.nav');
 const boxes=await page.$$eval('.rail a.nav',(els:any[])=>els.map(e=>{const r=e.getBoundingClientRect();return {label:e.getAttribute('aria-label')||e.textContent.trim()||e.getAttribute('href'),w:r.width,h:r.height,href:e.getAttribute('href')};}).filter(b=>b.w>0));
 assert.ok(boxes.length>=5,'the rail has its items at tablet width');
 for(const b of boxes)assert.ok(b.w>=44&&b.h>=44,`${b.label} is ${b.w}×${b.h}`);
 assert.deepEqual(await page.evaluate(()=>({overflow:document.documentElement.scrollWidth>innerWidth})),{overflow:false});
 // a real tap on three different items
 for(const href of boxes.map((b:any)=>b.href).filter((h:string)=>/#\/(projects|tasks|settings)/.test(h)).slice(0,3)){await page.tap(`.rail a.nav[href="${href}"]`);await page.waitForFunction((h:string)=>location.hash.startsWith(h.replace(/^.*#/,'#')),href,{timeout:10000});}
});

test('confirming a capacity or quota setting shows the old and the new value in the form\'s unit, and cancelling changes nothing',{skip:SKIP,timeout:120_000},async t=>{
 const {page,f}=await open(t,{empty:true,mockConfigRestart:true},{hash:'#/settings/scheduler'});
 const ask=async(selector:string,value:string)=>{const row=page.locator(selector);await row.locator('input.config-input').fill(value);await row.locator('button[data-act="config-setting"]').click();await page.waitForSelector('.modal');return await page.locator('.modal').innerText();};
 let dialog=await ask('[data-k="minFreeMemoryMb"]','3072');
 assert.match(dialog,/2048 MB → 3072 MB/,'the memory reserve change is spelled out: '+dialog);
 await page.locator('.modal footer .btn:not(.primary)').first().click();await page.waitForFunction(()=>!document.querySelector('.modal'),null,{timeout:5000});
 assert.equal(JSON.parse(readFileSync(f.cfgPath,'utf8')).minFreeMemoryMb??2048,2048,'cancelling saved nothing');
 await go(page,f.base,'#/settings/quota');
 dialog=await ask('[data-k="quotaStopPercent"]','10');
 assert.match(dialog,/5 % → 10 %/,'the quota threshold change is spelled out: '+dialog);
 assert.doesNotMatch(dialog,/quotaStopPercent/,'no config key names');
 await page.locator('.modal footer .btn:not(.primary)').first().click();
});

test('first run: a project added moments ago (never used in a chat) is offered in the chat project picker when there are only a few projects',{skip:SKIP,timeout:120_000},async t=>{
 const {page,f}=await open(t,{empty:true});
 const names=['alfa','beta'];for(const n of names){const root=join(f.dir,'proj-'+n);mkdirSync(root,{recursive:true});f.store.addWorkspace(root,false);}
 await go(page,f.base,'#/chat');await page.waitForSelector('.project-picker-trigger');await page.locator('.project-picker-trigger').click();
 const roots=await page.$$eval('.project-picker-option',(os:any[])=>os.map(o=>o.dataset.projectRoot));
 assert.ok(roots.some((r:string)=>r.endsWith('proj-alfa'))&&roots.some((r:string)=>r.endsWith('proj-beta')),'both projects are selectable without a detour: '+roots.join(','));
 assert.equal(await page.locator('.project-picker-label').innerText(),'Projeler');
 await page.locator('.project-picker-option',{hasText:'proj-beta'}).click();
 await page.waitForFunction((root:string)=>JSON.parse(localStorage.getItem('console.chat.last.v1')||'{}').project===root,join(f.dir,'proj-beta'),{timeout:5000});
});
