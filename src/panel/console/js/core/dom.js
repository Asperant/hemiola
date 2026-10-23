// DOM construction helpers. Text is ALWAYS inserted as text nodes (no HTML-string sinks anywhere): server-supplied strings can never become markup.
const SVGNS='http://www.w3.org/2000/svg';
function apply(el,props){
  for(const [k,v] of Object.entries(props||{})){
    if(v==null||v===false)continue;
    if(k==='class'||k==='className')el.setAttribute('class',Array.isArray(v)?v.filter(Boolean).join(' '):String(v));
    else if(k==='style'&&typeof v==='object')Object.assign(el.style,v);// CSSOM: allowed under CSP (no style attribute is written)
    else if(k.startsWith('on')&&typeof v==='function')el.addEventListener(k.slice(2).toLowerCase(),v);
    else if(k==='value'||k==='checked'||k==='disabled'||k==='selected'){el[k]=v;if(k!=='value')el.toggleAttribute(k,!!v);if(k==='value')el.setAttribute('value',String(v));}
    else if(v===true)el.setAttribute(k,'');
    else el.setAttribute(k,String(v));
  }
}
function append(el,kids){
  for(const kid of kids.flat(Infinity)){
    if(kid==null||kid===false||kid===true)continue;
    el.append(kid.nodeType?kid:document.createTextNode(String(kid)));
  }
  return el;
}
export const h=(tag,props,...kids)=>{const el=document.createElement(tag);apply(el,props);return append(el,kids);};
export const s=(tag,props,...kids)=>{const el=document.createElementNS(SVGNS,tag);apply(el,props);return append(el,kids);};
export const frag=(...kids)=>append(document.createDocumentFragment(),kids);
export const $=(sel,root=document)=>root.querySelector(sel);
export const $$=(sel,root=document)=>[...root.querySelectorAll(sel)];
export const clear=(el)=>{while(el.firstChild)el.firstChild.remove();return el;};
