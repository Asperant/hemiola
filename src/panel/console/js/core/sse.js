// Server-sent events: `rev` = something changed in the database (refetch the active view), `res` = worker/resources heartbeat (every ~3 s).
import {set,state} from './store.js';
const handlers={rev:new Set(),res:new Set()};
export const on=(ev,fn)=>{handlers[ev].add(fn);return()=>handlers[ev].delete(fn);};
export function connect(){
  const es=new EventSource('/api/stream');
  es.addEventListener('open',()=>{set({sse:'open'});handlers.rev.forEach(f=>f({reconnected:true}));});
  es.addEventListener('rev',()=>handlers.rev.forEach(f=>f({})));
  es.addEventListener('res',e=>{let d;try{d=JSON.parse(e.data);}catch{return;}set({res:d,clockSkew:typeof d.now==='number'?d.now-Date.now():state.clockSkew});handlers.res.forEach(f=>f(d));});
  es.addEventListener('error',()=>set({sse:'lost'}));
  return es;
}
export const serverNow=()=>Date.now()+(state.clockSkew||0);
