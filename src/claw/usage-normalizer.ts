/**
 * Turns a Claw SDK session's stats into ONE explicit usage record. Nothing is guessed: a figure is a number only when the SDK source
 * proves what it means for that engine; everything else is null (unknown), never 0.
 *
 * Proven from the SDK source (node_modules/@enderfga/claw-orchestrator/dist/src):
 *  - claude  (persistent-session.js _applyTurnUsage): input_tokens EXCLUDES cache reads/writes; cachedTokens = cache_read_input_tokens;
 *            cacheCreationTokens = cache_creation_input_tokens (kept in the session's internal stats, not in getStats()).
 *  - codex   (persistent-codex-*.js): input INCLUDES cached reads (cached_input_tokens); output includes reasoning_output_tokens (summed by the SDK, not separable).
 *  - antigravity (persistent-agy-session.js): the `result` event carries input_tokens and cache_read_tokens as SEPARATE keys, so a positive cachedTokens is a provider-reported cache read that is NOT part of input.
 *            The SDK initialises cachedTokens to 0 and declares supportsCachedTokens:false, so 0 is ambiguous (absent vs really zero) and stays UNKNOWN.
 *  - stats.turns is an engine-specific turn counter, NOT a count of model requests; the real number of provider invocations is our own local_requests row.
 */
export type NormalizedUsage={
 source:'reported'|'estimated';
 input:number|null;output:number|null;
 cacheRead:number|null;cacheWrite:number|null;reasoning:number|null;
 /** engine turn counter (engine-defined meaning) */
 turns:number|null;
 /** true: `input` already contains cache reads; false: cache is additional to `input`; null: unknown */
 inputIncludesCache:boolean|null;
 outputIncludesReasoning:boolean|null;
 schema:2;
};
const num=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
type Engine='claude'|'codex'|'antigravity';
export function normalizeUsage(provider:string,stats:any,internalStats?:any):NormalizedUsage{
 const p=(provider==='claude'||provider==='codex'||provider==='antigravity'?provider:null) as Engine|null;
 const input=num(stats?.tokensIn),output=num(stats?.tokensOut);
 const estimated=!!stats?.tokensEstimated;
 // cache figures only count when the tokens themselves are provider-reported and the engine's cache semantics are proven
 const cached=num(stats?.cachedTokens);
 const agyCache=!estimated&&p==='antigravity'&&cached!==null&&cached>0;
 const cacheRead=!estimated&&(p==='claude'||p==='codex')?cached:agyCache?cached:null;
 const cacheWrite=!estimated&&p==='claude'?num(internalStats?.cacheCreationTokens):null;
 return {source:estimated?'estimated':'reported',input,output,cacheRead,cacheWrite,reasoning:null,turns:num(stats?.turns),
  inputIncludesCache:p==='claude'?false:p==='codex'?true:agyCache?false:null,outputIncludesReasoning:p==='codex'||p==='claude'?true:null,schema:2};
}
