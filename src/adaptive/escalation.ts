import {classifyError} from '../router.js';
import {parseIncompatibility} from '../claw/model-compat.js';
/** Failure taxonomy and the proportional escalation policy: a failure is classified first; only classes that a stronger model can fix escalate, and one step at a time. */
export type FailureClass='quota'|'transient'|'timeout'|'auth'|'insufficient_model'|'tool'|'test_failure'|'code'|'scope'|'format'|'incompatible'|'unknown';
/** Classes that a stronger model does not address: they never raise tier or effort. */
export const NON_CAPABILITY:FailureClass[]=['quota','transient','timeout','auth','tool','scope','format','incompatible','unknown'];
export const isCapabilityEvidence=(c:FailureClass)=>!NON_CAPABILITY.includes(c);
export type Boost={effort:number;tier:number};
export const NO_BOOST:Boost={effort:0,tier:0};
const INSUFFICIENT=/context (length|window)|maximum context|prompt is too long|input is too long|token limit|max(imum)? (output )?tokens|output (was )?truncated|incomplete (response|answer)|did not (complete|finish)|unable to (complete|continue|finish)|exceeds? the (limit|maximum)|empty (response|output|result)/i;
const TOOL=/command not found|is not recognized|executable file not found|\bENOENT\b|permission denied|\bEACCES\b|ModuleNotFoundError|Cannot find module|not installed|No such file or directory.*(bin|usr|lib)|missing (dependency|tool)/i;
const TIMEOUT=/Timeout waiting for|Provider timeout/i;
/** Output that was produced but is not in the required shape (JSON/schema/graph validation): repaired locally or re-asked, never answered with a bigger model. */
const FORMAT=/Unexpected token|is not valid JSON|JSON\.parse|ZodError|invalid_type|Invalid (JSON|plan|response)|Plan has \d+ nodes|Duplicate node key|Missing dependency|Cyclic dependency|Unsafe (continuation )?scope|schema validation|expected (string|number|object|array), received/i;
const CODE=/SyntaxError|IndentationError|TypeError|ReferenceError|NameError|ImportError|error TS\d+|compil(ation|e) (failed|error)|cannot compile|undefined is not/i;
const TEST=/\bFAIL(ED)?\b|AssertionError|assertion|expected .{0,80}(received|but got|to equal)|\d+ (tests? )?failed|tests? failed|not ok \d+|Traceback \(most recent call last\)/i;
export function classifyFailure(input:{error?:string;checkOutput?:string;resultText?:string;scopeViolation?:boolean}):FailureClass{
 if(input.scopeViolation)return 'scope';
 const text=[input.error,input.checkOutput].filter(Boolean).join('\n');
 if(input.error&&parseIncompatibility(input.error))return 'incompatible';
 if(input.error&&TIMEOUT.test(input.error))return 'timeout';
 if(input.error&&FORMAT.test(input.error))return 'format';
 if(input.error){const k=classifyError(input.error);if(k==='quota')return 'quota';if(k==='auth')return 'auth';if(k==='transient')return 'transient';}
 if(input.resultText!==undefined&&!input.resultText.trim()&&!input.checkOutput)return 'insufficient_model';
 if(INSUFFICIENT.test(text))return 'insufficient_model';
 if(TOOL.test(text))return 'tool';
 if(CODE.test(text))return 'code';
 if(TEST.test(text))return 'test_failure';
 return 'unknown';
}
/**
 * Next attempt's capability boost. Never jumps straight to the strongest model: quota/transient/timeout/format/incompatible/tool/scope failures do not change the
 * model at all (a stronger model fixes none of them); code and test failures first retry unchanged with the failure output, then raise
 * effort, then (only after that) the tier; an explicit capacity failure raises effort first and the tier second.
 */
export function nextBoost(cls:FailureClass,attempt:number,prev:Boost=NO_BOOST):{boost:Boost;why:string}{
 const up=(b:Boost,why:string)=>b.effort<2?{boost:{effort:b.effort+1,tier:b.tier},why:why+' -> effort +1'}:b.tier<2?{boost:{effort:b.effort,tier:b.tier+1},why:why+' -> tier +1 (effort already raised)'}:{boost:b,why:why+' -> already at the maximum boost'};
 switch(cls){
  case 'insufficient_model':return up(prev,'model capacity was insufficient');
  case 'code':case 'test_failure':return attempt<=1?{boost:prev,why:`${cls}: first repair retries with the same model class and the failure output`}:attempt===2?up(prev,`${cls} persisted after one repair`):up({...prev,effort:Math.max(prev.effort,1)},`${cls} persisted after two repairs`);
  default:return {boost:prev,why:`${cls}: a stronger model does not address this class of failure`};
 }
}
