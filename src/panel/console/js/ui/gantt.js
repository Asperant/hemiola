// Run timeline for one task: one lane per plan/node/final; bars span start→end; hatched lead-in = time between call reservation and start; live bars end at "now".
import {s,h} from '../core/dom.js';
import {ganttLayout} from '../core/logic.js';
import {providerName,runStatus,roleName,protection} from '../core/i18n.js';
import {fmtDur,fmtClock} from '../core/format.js';

const LW=132,RH=24,PAD=8,AX=22;
const ticksFor=(span)=>{const steps=[1e3,2e3,5e3,1e4,3e4,6e4,12e4,3e5,6e5,18e5,36e5,72e5,216e5];const t=steps.find(x=>span/x<=8)||steps.at(-1);return t;};
export function ganttSvg(runs,now,{hrefFor=()=>null,width=860}={}){
  const g=ganttLayout(runs,now);
  if(g.empty)return {svg:null,layout:g};
  const span=Math.max(1,g.t1-g.t0);const W=width,plotW=W-LW-PAD*2;const H=AX+g.lanes.length*RH+PAD;
  const X=t=>LW+PAD+(t-g.t0)/span*plotW;
  const step=ticksFor(span);const ticks=[];for(let t=Math.ceil((g.t0-g.t0)/step)*step;t<=span;t+=step)ticks.push(t);
  const svg=s('svg',{class:'gantt-svg',viewBox:`0 0 ${W} ${H}`,width:'100%',role:'img','aria-label':`Çalıştırma zaman çizelgesi, ${g.lanes.length} şerit, en fazla ${g.peak} eşzamanlı`},
    ...ticks.map(t=>s('g',{'data-k':'tk'+t},s('line',{class:'gx',x1:X(g.t0+t),x2:X(g.t0+t),y1:AX-4,y2:H-PAD}),s('text',{class:'gt',x:X(g.t0+t)+3,y:12},'+'+fmtClock(t)))));
  g.lanes.forEach((lane,i)=>{const y=AX+i*RH;
    svg.append(s('g',{'data-k':'lane:'+lane.key},s('text',{class:'gl',x:LW-6,y:y+RH/2+4,'text-anchor':'end'},lane.key==='plan'||lane.key==='final'?roleName(lane.key):lane.key.slice(0,18)),s('line',{class:'gh',x1:LW,x2:W-PAD,y1:y+RH,y2:y+RH})));
    for(const p of lane.runs){const r=p.run;const st=runStatus(r.status);const x0=X(p.start),x1=Math.max(X(p.end),x0+3);const href=hrefFor(r);
      const label=`${roleName(r.role)}${r.role==='node'?' '+r.node:''} · ${providerName(r.provider)} ${r.model||''} · ${st.label} · ${fmtDur(r.live?now-p.start:r.durationMs)} · ${protection(r.protection.level).label}${r.attempt>1?` · deneme ${r.attempt}`:''}`;
      const lead=p.reservedAt!=null&&p.reservedAt<p.start?s('rect',{class:'gwait',x:X(p.reservedAt),y:y+7,width:Math.max(1,x0-X(p.reservedAt)),height:RH-14}):null;
      svg.append(s('g',{class:['gbar','st-'+st.tone,r.live&&'live'],'data-k':'r:'+r.callId,'data-href':href,tabindex:href?0:null,role:'link','aria-label':label},s('title',null,label),lead,
        s('rect',{class:'gb',x:x0,y:y+4,width:x1-x0,height:RH-8,rx:2}),
        x1-x0>46?s('text',{class:'gbt',x:x0+4,y:y+RH/2+4},(r.attempt>1?`#${r.attempt} `:'')+st.label):null,
        r.protection.level==='sandbox_proven'?s('text',{class:'gbs',x:Math.max(x0+2,x1-12),y:y+RH/2+4},'S'):null));}
  });
  return {svg,layout:g};
}
