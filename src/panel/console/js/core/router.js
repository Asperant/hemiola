// Hash router. Deep links carry the route, the id, the tab and (query) the open drawer and filters:
//   #/tasks/<id>/dag?drawer=node:build   #/runs/<callId>   #/providers/claude   #/events?category=security&severity=error
export const ROUTES=['chat','overview','tasks','runs','providers','system','security','events','projects','settings'];
export function parseHash(hash=location.hash){
  const raw=String(hash).replace(/^#\/?/,'');const q=raw.indexOf('?');const path=q<0?raw:raw.slice(0,q);const query=new URLSearchParams(q<0?'':raw.slice(q+1));
  const segs=path.split('/').filter(Boolean).map(s=>{try{return decodeURIComponent(s);}catch{return s;}});
  const route=ROUTES.includes(segs[0])?segs[0]:'chat';
  return {route,id:segs[1]??null,tab:segs[2]??null,query:Object.fromEntries(query),raw};
}
export function buildHash({route,id,tab,query}){
  let h='#/'+route;if(id!=null&&id!=='')h+='/'+encodeURIComponent(id);if(tab)h+='/'+encodeURIComponent(tab);
  const p=new URLSearchParams();for(const [k,v] of Object.entries(query||{}))if(v!==undefined&&v!==null&&v!=='')p.set(k,String(v));
  const s=p.toString();return s?h+'?'+s:h;
}
export const link=(spec)=>buildHash(typeof spec==='string'?parseHash(spec):spec);
export function navigate(spec,{replace=false}={}){const h=typeof spec==='string'?spec:buildHash(spec);if(replace)history.replaceState(null,'',h),window.dispatchEvent(new HashChangeEvent('hashchange'));else location.hash=h;}
/** Change query parameters of the current location (null/'' removes). */
export function setQuery(patch,{replace=true}={}){const r=parseHash();const query={...r.query};for(const [k,v] of Object.entries(patch)){if(v===null||v===''||v===undefined)delete query[k];else query[k]=v;}navigate({...r,query},{replace});}
export const drawerOf=(r)=>{const d=r.query.drawer;if(!d)return null;const i=d.indexOf(':');return i<0?null:{kind:d.slice(0,i),key:d.slice(i+1)};};
