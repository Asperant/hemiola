import {PersistentAgySession} from '@enderfga/claw-orchestrator';
/**
 * Antigravity argument policy. The SDK builds `--effort` on its own: for every model id WITHOUT a `-low|-medium|-high` suffix it adds `--effort high`
 * (its comment: some agy base slugs require one). Other base slugs — e.g. `claude-sonnet-4-6` — REJECT the flag ("--effort is not supported for model …"),
 * so the SDK default turns a valid model choice into a failed invocation that no routing decision can see.
 * The orchestrator decides explicitly whether a model takes an effort argument (selection.ts: capability vs CLI-argument compatibility), so here the
 * rule is: send `--effort` only when the orchestrator asked for one (`explicitEffort`); never let the SDK invent it.
 */
export function stripImplicitEffort(args:string[],explicitEffort:boolean):string[]{
 if(explicitEffort)return args;
 const out=[...args];const i=out.indexOf('--effort');if(i>=0)out.splice(i,2);
 return out;
}
/** Creates the SDK Antigravity session with the argument policy above. `_buildArgs` is private in the SDK typings but is the single place where spawn arguments are assembled; wrapping it keeps the SDK's model/alias/conversation logic. */
export function createAgySession(config:ConstructorParameters<typeof PersistentAgySession>[0],command:string,explicitEffort:boolean):PersistentAgySession{
 const session=new PersistentAgySession(config,command);const original=(session as any)._buildArgs.bind(session) as (m:string,t:number,e?:string)=>string[];
 (session as any)._buildArgs=(message:string,timeout:number,effort?:string)=>stripImplicitEffort(original(message,timeout,effort),explicitEffort||(effort!==undefined&&effort!=='auto'));
 return session;
}
