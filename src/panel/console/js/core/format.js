const pad=n=>String(n).padStart(2,'0');
export const fmtTime=t=>{if(t==null)return '—';const d=new Date(t);return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;};
export const fmtDateTime=t=>{if(t==null)return '—';const d=new Date(t);return `${pad(d.getDate())}.${pad(d.getMonth()+1)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;};
export const fmtDate=t=>{if(t==null)return '—';const d=new Date(t);return `${pad(d.getDate())}.${pad(d.getMonth()+1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;};
export function fmtDur(ms){if(ms==null||!Number.isFinite(ms))return '—';const s=Math.max(0,Math.floor(ms/1000));if(s<60)return `${s} sn`;const m=Math.floor(s/60);if(m<60)return `${m}:${pad(s%60)}`;const h=Math.floor(m/60);if(h<48)return `${h} sa ${pad(m%60)} dk`;return `${Math.floor(h/24)} gün ${h%24} sa`;}
export function fmtClock(ms){if(ms==null||!Number.isFinite(ms))return '—';const s=Math.max(0,Math.floor(ms/1000));const m=Math.floor(s/60);const h=Math.floor(m/60);return h?`${h}:${pad(m%60)}:${pad(s%60)}`:`${m}:${pad(s%60)}`;}
export function fmtAgo(t,now=Date.now()){if(t==null)return '—';const s=Math.max(0,Math.round((now-t)/1000));if(s<5)return 'şimdi';if(s<60)return `${s} sn önce`;if(s<3600)return `${Math.floor(s/60)} dk önce`;if(s<86400)return `${Math.floor(s/3600)} sa önce`;return `${Math.floor(s/86400)} gün önce`;}
export function fmtUntil(t,now=Date.now()){if(t==null)return '—';const s=Math.round((t-now)/1000);if(s<=0)return 'şimdi';const d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);if(d)return `${d} gün ${h} sa`;if(h)return `${h} sa ${m} dk`;if(m>=2)return `${m} dk`;return `${m}:${pad(s%60)}`;}
const nf=new Intl.NumberFormat('tr-TR');
export const fmtNum=n=>n==null||!Number.isFinite(n)?'—':nf.format(Math.round(n));
export const fmtCompact=n=>{if(n==null||!Number.isFinite(n))return '—';const a=Math.abs(n);if(a>=1e6)return (n/1e6).toFixed(a>=1e7?0:1).replace('.',',')+' Mn';if(a>=1e4)return (n/1e3).toFixed(0)+' B';return nf.format(Math.round(n));};
export const fmtPct=(n,d=0)=>n==null||!Number.isFinite(n)?'—':`%${(Math.round(n*10**d)/10**d).toString().replace('.',',')}`;
export const fmtMb=n=>n==null?'—':n>=1024?`${(n/1024).toFixed(1).replace('.',',')} GB`:`${Math.round(n)} MB`;
export const fmtBytes=n=>{if(n==null)return '—';if(n<1024)return `${n} B`;if(n<1048576)return `${(n/1024).toFixed(0)} KB`;return `${(n/1048576).toFixed(1).replace('.',',')} MB`;};
export const shortId=id=>id?String(id).slice(0,8):'—';
/** Chat-created tasks store their prompt as "Task title (display only): <title>\n\nAuthoritative|Original user request:\n<request>"; that scaffold is for the provider, never for the person reading the task. */
const SCAFFOLD_TITLE=/^\s*Task title \(display only\):[ \t]*([^\n]*)\n*/;const SCAFFOLD_HEADER=/^(?:Authoritative|Original) user request:\n/;
export const requestText=p=>{const s=String(p??'');const m=SCAFFOLD_TITLE.exec(s);return m?s.slice(m[0].length).replace(SCAFFOLD_HEADER,''):s;};
export const promptTitle=(p,n=140)=>{const m=SCAFFOLD_TITLE.exec(String(p??''));const l=m&&m[1].trim()?m[1].trim():firstLine(requestText(p),n);return l.length>n?l.slice(0,n-1)+'…':l;};
export const firstLine=(t,n=140)=>{const l=String(t??'').split('\n').find(x=>x.trim())||'';return l.length>n?l.slice(0,n-1)+'…':l;};
/** Shorten a long path from the middle so the project (last segments) stays visible. */
export function midTrunc(p,max=48){p=String(p??'');if(p.length<=max)return p;const keep=max-1;const tail=Math.ceil(keep*0.65);return p.slice(0,keep-tail)+'…'+p.slice(p.length-tail);}
export const baseName=p=>String(p??'').split('/').filter(Boolean).pop()||String(p??'');
export const callTail=id=>{const s=String(id??'');return s.length>14?'…'+s.slice(-12):s;};
export const clampPct=v=>Math.max(0,Math.min(100,v));

/** Antigravity carries the effort inside the model id (gemini-3.8-flash-low): shown as "gemini-3.8-flash · düşük" so every provider reads the same way. The id itself is never changed. */
const EFFORT_TR={low:'düşük',medium:'orta',high:'yüksek',xhigh:'çok yüksek',max:'en yüksek'};
export const modelLabel=(model,effort=null)=>{const m=/^(.+)-(low|medium|high|xhigh|max)$/.exec(String(model));const base=m&&!effort?m[1]:String(model);const e=effort||(m?m[2]:null);return e?`${base} · ${EFFORT_TR[e]||e}`:base;};

/** Which providers/models actually run a task's steps (from its nodes): "Claude · sonnet, Codex · gpt-5.6-terra"; null until a step has been assigned. */
export const executorsOf=(nodes,providerName)=>{const seen=new Set();for(const n of Array.isArray(nodes)?nodes:[]){if(n&&n.provider&&!(n.readOnly&&seen.size))seen.add(`${providerName(n.provider)}${n.model?' · '+n.model:''}`);}return seen.size?[...seen].join(', '):null;};

/** A byte limit as people read it: "3 KB", "1,5 MB", "2 MB". Rounding a small limit up to "1 MB" (as the attachment message once did) names a limit that is not the one being enforced. */
export const fmtByteLimit=n=>{const v=Number(n);if(!Number.isFinite(v)||v<=0)return '—';if(v>=1_000_000){const mb=v/1_000_000;return (Number.isInteger(mb)?String(mb):mb.toFixed(1).replace('.',','))+' MB';}return Math.max(1,Math.round(v/1000))+' KB';};
