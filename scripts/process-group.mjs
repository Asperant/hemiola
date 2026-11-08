import {spawn} from 'node:child_process';

const alive=(pid)=>{try{process.kill(-pid,0);return true;}catch(e){return e.code==='EPERM';}};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function stopGroup(pid,graceMs){
 try{process.kill(-pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}
 const end=Date.now()+graceMs;
 while(alive(pid)&&Date.now()<end)await delay(100);
 if(alive(pid)){try{process.kill(-pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}}
 const goneBy=Date.now()+5000;
 while(alive(pid)&&Date.now()<goneBy)await delay(100);
 return !alive(pid);
}

/** Run a child in its own process group and remove the complete group on timeout or interruption. */
export async function runProcessGroup(command,args,{timeoutMs=600_000,graceMs=2_000,stdio='inherit',env=process.env}={}){
 const child=spawn(command,args,{detached:true,stdio,env});
 const pid=child.pid;
 let timedOut=false,interrupted=null,stopping=null;
 const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
 if(!pid){await exit;throw new Error('Could not start isolated process group');}
 let stopFailure=null;
 const stop=()=>stopping??(stopping=stopGroup(pid,graceMs).catch(error=>{stopFailure=error;return false;}));
 const onInt=()=>{interrupted='SIGINT';void stop();};
 const onTerm=()=>{interrupted='SIGTERM';void stop();};
 process.once('SIGINT',onInt);process.once('SIGTERM',onTerm);
 const timer=setTimeout(()=>{timedOut=true;void stop();},timeoutMs);timer.unref();
 try{
  let result;
  try{result=await exit;}catch(error){
   const gone=await stop();
   if(!gone)throw new AggregateError([error,new Error(`Process group ${pid} survived spawn failure cleanup`)],'Could not start or clean up process group');
   throw error;
  }
  if(timedOut||interrupted)await stop();
  else if(alive(pid)){const gone=await stop();if(!gone)throw new Error(`Process group ${pid} survived normal exit`);}
  if(stopFailure)throw new Error(`Could not clean up process group ${pid}`,{cause:stopFailure});
  return {...result,timedOut,interrupted,groupGone:!alive(pid)};
 }finally{
  clearTimeout(timer);process.removeListener('SIGINT',onInt);process.removeListener('SIGTERM',onTerm);
 }
}
