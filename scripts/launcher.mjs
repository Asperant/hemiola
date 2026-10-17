// Installed outside the source directory so an interrupted activation can recover before loading the app.
import {recoverInterruptedUpdate} from './boot-recovery.mjs';
import {spawn} from 'node:child_process';
const [app,state]=process.argv.slice(2);
await recoverInterruptedUpdate(state);
const child=spawn(process.execPath,[app+'/dist/src/service.js'],{stdio:'inherit',env:process.env});
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
child.once('error',()=>process.exit(1));
child.once('exit',(code,signal)=>process.exit(code??(signal?1:0)));
