// HTTP layer: session cookie is HttpOnly (the browser sends it); the CSRF token is fetched once and attached to every POST.
let csrf='';
export class ApiError extends Error{constructor(message,status,code,data){super(message);this.status=status;this.code=code||null;this.data=data||null;}}
const authListeners=new Set();export const onAuthLost=fn=>authListeners.add(fn);
async function request(path,opts){
  let res;try{res=await fetch(path,opts);}catch(e){throw new ApiError('Panel sunucusuna ulaşılamadı.',0,'network');}
  if(res.status===401){authListeners.forEach(f=>f());throw new ApiError('Oturum gerekli.',401,'auth');}
  const data=await res.json().catch(()=>({}));
  if(!res.ok)throw new ApiError(data.error||('HTTP '+res.status),res.status,data.code,data);
  return data;
}
export const get=(path,opts)=>request(path,{signal:opts&&opts.signal});
export const post=(path,body={})=>request(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)});
export const upload=(path,file)=>request(path,{method:'POST',headers:{'Content-Type':file.type||'application/octet-stream','X-CSRF-Token':csrf},body:file});
export async function init(){csrf=(await get('/api/session')).csrf;}
export const qs=obj=>{const p=new URLSearchParams();for(const [k,v] of Object.entries(obj||{}))if(v!==undefined&&v!==null&&v!==''&&!(Array.isArray(v)&&!v.length))p.set(k,Array.isArray(v)?v.join(','):String(v));const s=p.toString();return s?'?'+s:'';};
/** Settle a request into a panel result so one failing endpoint never blanks the page. */
export const settle=async(promise)=>{try{return {ok:true,data:await promise};}catch(e){if(e&&e.code==='auth')throw e;return {ok:false,error:e&&e.message?e.message:String(e),status:e&&e.status};}};
