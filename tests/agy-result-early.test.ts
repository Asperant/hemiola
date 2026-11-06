import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAgySession,isFinalAgyResult} from '../src/claw/agy-session.js';

// The Antigravity CLI sometimes delivers its final `result` and then never exits; the SDK settles only on process close. These tests use a scripted fake CLI
// (no provider is contacted) to pin: early acceptance of a final SUCCESS result, no early acceptance of anything else, and exactly one outcome per turn.
const FAKE=`#!/usr/bin/env node
const {spawn}=require('node:child_process');const fs=require('node:fs');
const mode=process.env.FAKE_MODE;const emit=o=>process.stdout.write(JSON.stringify(o)+'\\n');
const result=(extra)=>emit({event:'result',result:{conversation_id:'conv-1',status:'SUCCESS',response:'THE PLAN\\n',usage:{input_tokens:100,output_tokens:7},...extra}});
emit({event:'init',conversation_id:'conv-1'});
fs.writeFileSync(process.env.FAKE_PID_FILE,String(process.pid));
const linger=()=>{if(process.env.FAKE_KID!=='0'){const kid=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});fs.appendFileSync(process.env.FAKE_PID_FILE,' '+kid.pid);}setInterval(()=>{},1000);};
if(mode==='linger'){result();linger();}
else if(mode==='normal'){result();setTimeout(()=>process.exit(0),Number(process.env.FAKE_EXIT_MS||30));}
else if(mode==='error-linger'){result({status:'ERROR',response:'partial',error:'model refused'});linger();}
else if(mode==='empty-linger'){result({response:''});linger();}
else if(mode==='orphan'){result();const kid=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});fs.appendFileSync(process.env.FAKE_PID_FILE,' '+kid.pid);kid.unref();setTimeout(()=>process.exit(0),20);}
else if(mode==='noresult-linger'){linger();}
else if(mode==='fail'){result({status:'ERROR',response:'',error:'invalid model'});setTimeout(()=>process.exit(1),20);}
else{process.exit(3);}
`;
function rig(t:any){
 const dir=mkdtempSync(join(tmpdir(),'agy-early-'));const bin=join(dir,'fake-agy');writeFileSync(bin,FAKE);chmodSync(bin,0o755);
 const pidFiles:string[]=[];
 const sessions:any[]=[];
 const make=async(mode:string,graceMs:number,extra:Record<string,string>={})=>{
  const pidFile=join(dir,'pids-'+pidFiles.length);pidFiles.push(pidFile);process.env.FAKE_MODE=mode;process.env.FAKE_PID_FILE=pidFile;delete process.env.FAKE_KID;for(const [k,v] of Object.entries(extra))process.env[k]=v;
  const s:any=createAgySession({name:'t',cwd:dir,engine:'agy',permissionMode:'bypassPermissions',dangerouslySkipPermissions:true,effort:'auto',model:'gemini-3.8-flash-low'} as any,bin,false,{resultGraceMs:graceMs});
  s.on('error',()=>{});sessions.push(s);await s.start();return s;
 };
 t.after(()=>{for(const s of sessions){try{s.stop();}catch{/* gone */}}for(const k of ['FAKE_MODE','FAKE_PID_FILE','FAKE_EXIT_MS','FAKE_KID'])delete process.env[k];
  for(const f of pidFiles)if(existsSync(f))for(const p of readFileSync(f,'utf8').split(' ').map(Number).filter(Boolean))try{process.kill(p,'SIGKILL');}catch{/* gone */}
  rmSync(dir,{recursive:true,force:true});});
 const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
 const pids=(i=pidFiles.length-1)=>readFileSync(pidFiles[i]!,'utf8').split(' ').map(Number).filter(Boolean);
 return {make,alive,pids};
}
const settle=(p:Promise<any>)=>p.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));

test('AE1 isFinalAgyResult accepts only a final, successful, non-empty result',()=>{
 const line=(r:any)=>JSON.stringify({event:'result',result:r});
 assert.equal(isFinalAgyResult(line({status:'SUCCESS',response:'x'})),true);assert.equal(isFinalAgyResult(line({response:'x'})),true,'no status = success, as in the SDK');
 for(const bad of [{status:'ERROR',response:'x'},{status:'SUCCESS',response:'x',error:'boom'},{status:'SUCCESS',response:'  \n'},{status:'SUCCESS'},{status:'SUCCESS',response:7}])assert.equal(isFinalAgyResult(line(bad)),false,JSON.stringify(bad));
 assert.equal(isFinalAgyResult(JSON.stringify({event:'step_update',step_update:{text_delta:'x'}})),false);assert.equal(isFinalAgyResult('plain text'),false);assert.equal(isFinalAgyResult('{broken'),false);assert.equal(isFinalAgyResult(''),false);
});

test('AE2 a lingering CLI no longer costs the deadline: the final result is accepted after the grace period and the process tree is removed',async t=>{
 const {make,alive,pids}=rig(t);const s=await make('linger',150);const t0=Date.now();
 const r=await settle(s.send('plan',{waitForComplete:true,timeout:20000}));const took=Date.now()-t0;
 assert.ok(r.ok,String((r as any).e));assert.equal(r.v.text,'THE PLAN');assert.equal(r.v.event.stop_reason,'end_turn');assert.ok(took<5000,'accepted long before the 20 s deadline ('+took+' ms)');
 const tr=s.turnTrace;assert.equal(tr.resultFinal,true);assert.equal(tr.resultStatus,'SUCCESS');assert.ok(tr.initMs!==undefined&&tr.resultMs!==undefined&&tr.graceFiredMs>=tr.resultMs+140,'grace fired about 150 ms after the result');assert.equal(tr.exitedBeforeGrace,false);assert.ok(tr.descendantsKilled>=1);
 const st=s.getStats();assert.equal(st.agyConversationId,'conv-1');assert.equal(st.tokensIn,100,'usage of the result event is accounted exactly once');assert.equal(st.tokensOut,7);
 await sleep(300);for(const p of pids())assert.equal(alive(p),false,'pid '+p+' (CLI or its child) is gone');
});

test('AE3 a CLI that exits by itself within the grace period is not interrupted',async t=>{
 const {make}=rig(t);const s=await make('normal',2000,{FAKE_EXIT_MS:'30'});const t0=Date.now();
 const r=await settle(s.send('plan',{waitForComplete:true,timeout:20000}));
 assert.ok(r.ok&&r.v.text==='THE PLAN');assert.ok(Date.now()-t0<1500,'resolved by the normal exit, not by the grace timer');assert.equal(s.turnTrace.graceFiredMs,undefined);assert.equal(s.turnTrace.resultFinal,true);assert.ok(s.turnTrace.closeMs!==undefined&&s.turnTrace.exitMs!==undefined);assert.equal(s.getStats().tokensOut,7);
});

test('AE4 result and process exit at the same moment give exactly one outcome and one accounting (20 races around the grace boundary)',async t=>{
 const {make}=rig(t);
 for(let i=0;i<20;i++){
  const s=await make('normal',40,{FAKE_EXIT_MS:String(30+i)});let results=0;s.on('result',()=>results++);
  const r=await settle(s.send('plan',{waitForComplete:true,timeout:20000}));
  assert.ok(r.ok,'race '+i+': '+String((r as any).e));assert.equal(r.v.text,'THE PLAN');await sleep(120);// let a late real close arrive
  assert.equal(results,1,'race '+i+': one result event');assert.equal(s.getStats().tokensIn,100,'race '+i+': usage counted once');assert.equal(s.getStats().tokensOut,7);
 }
});

test('AE5 a second close after the turn has settled (kill following the early accept) changes nothing',async t=>{
 const {make}=rig(t);const s=await make('linger',50);let results=0;s.on('result',()=>results++);
 const turn=s.send('plan',{waitForComplete:true,timeout:20000});await sleep(10);const proc=s.currentProc;
 const r=await settle(turn);assert.ok(r.ok);
 const before=JSON.stringify(s.getStats());proc.emit('close',137,'SIGKILL');proc.emit('close',0,null);await sleep(50);
 assert.equal(JSON.stringify(s.getStats()),before);assert.equal(results,1);
});

test('AE6 failures are never turned into successes: an error result keeps the SDK verdict, with or without a lingering process',async t=>{
 const {make}=rig(t);
 const a=await make('fail',100);const ra=await settle(a.send('plan',{waitForComplete:true,timeout:20000}));
 assert.ok(!ra.ok);assert.match(String((ra as any).e.message),/invalid model/);
 const b=await make('error-linger',100);const t0=Date.now();const rb=await settle(b.send('plan',{waitForComplete:true,timeout:1500}));
 assert.ok(!rb.ok);assert.match(String((rb as any).e.message),/Timeout waiting for Antigravity response/,'an error result is not accepted early; the deadline applies as before');assert.ok(Date.now()-t0>=1400);
 const c=await make('empty-linger',100);const rc=await settle(c.send('plan',{waitForComplete:true,timeout:1500}));
 assert.ok(!rc.ok,'an empty response is not a final answer');
});

test('AE7 the deadline still applies when no final result ever arrives, and the tree is killed',async t=>{
 const {make,alive,pids}=rig(t);const s=await make('noresult-linger',100);const t0=Date.now();
 const r=await settle(s.send('plan',{waitForComplete:true,timeout:1500}));
 assert.ok(!r.ok);assert.match(String((r as any).e.message),/Timeout waiting for Antigravity response/);assert.ok(Date.now()-t0>=1400&&Date.now()-t0<6000);assert.equal(s.turnTrace.resultMs,undefined,'trace: no result ever arrived');assert.ok(s.turnTrace.initMs!==undefined&&s.turnTrace.closeMs===undefined);
 await sleep(300);assert.equal(alive(pids()[0]!),false,'the CLI itself is killed by the SDK deadline path, as before');
});

test('AE8 stop() while a turn is pending still fails the turn and is not mistaken for an accepted result',async t=>{
 const {make}=rig(t);const s=await make('noresult-linger',100,{FAKE_KID:'0'});
 const t0=Date.now();const turn=settle(s.send('plan',{waitForComplete:true,timeout:20000}));await sleep(200);s.stop();
 const r=await turn;assert.ok(!r.ok,'a stopped turn is a failure');assert.ok(Date.now()-t0<5000,'it fails at once, not at the deadline');
});

test('AE9 the CLI exited but a descendant keeps the pipe open (close never comes): the final result is still accepted after the grace period',async t=>{
 const {make}=rig(t);const s=await make('orphan',150);const t0=Date.now();
 const r=await settle(s.send('plan',{waitForComplete:true,timeout:20000}));
 assert.ok(r.ok,String((r as any).e));assert.equal(r.v.text,'THE PLAN');assert.ok(Date.now()-t0<5000);
 const tr=s.turnTrace;assert.equal(tr.exitedBeforeGrace,true,'trace tells this case apart: the CLI process was already gone');assert.ok(tr.exitMs!==undefined&&tr.graceFiredMs!==undefined);assert.equal(s.getStats().tokensOut,7);
});
