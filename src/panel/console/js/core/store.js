// Tiny observable store for state that crosses views (live resources, SSE status, attention, preferences).
const listeners=new Set();
export const state={res:null,sse:'connecting',attention:{items:[],loaded:false},system:null,version:null,prefs:{theme:'auto',density:'compact',rail:'expanded'},clockSkew:0};
export const subscribe=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};
export function set(patch){Object.assign(state,patch);listeners.forEach(f=>{try{f(state);}catch(e){console.error(e);}});}
const KEY='console.prefs.v1';
export function loadPrefs(){try{const v=JSON.parse(localStorage.getItem(KEY)||'{}');for(const k of Object.keys(state.prefs))if(typeof v[k]==='string')state.prefs[k]=v[k];}catch{/* storage unavailable */}applyPrefs();}
export function savePrefs(patch){Object.assign(state.prefs,patch);try{localStorage.setItem(KEY,JSON.stringify(state.prefs));}catch{/* ignore */}applyPrefs();set({});}
function applyPrefs(){const r=document.documentElement;if(state.prefs.theme==='auto')r.removeAttribute('data-theme');else r.setAttribute('data-theme',state.prefs.theme);r.setAttribute('data-density',state.prefs.density);}
const DKEY='console.dismissed.v1';
export const dismissed=()=>{try{return new Set(JSON.parse(localStorage.getItem(DKEY)||'[]'));}catch{return new Set();}};
export function dismiss(ids){const s=dismissed();ids.forEach(i=>s.add(i));try{localStorage.setItem(DKEY,JSON.stringify([...s].slice(-300)));}catch{/* ignore */}set({});}
export function restoreDismissed(){try{localStorage.removeItem(DKEY);}catch{/* ignore */}set({});}
