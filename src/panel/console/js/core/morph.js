// Minimal keyed DOM morphing: update an existing tree in place so scroll position, focus, open <details>, selected rows, drawer and form input survive live refreshes.
// Rule for authors: render functions are pure and may be re-run at any time; behaviour is attached by delegation (data-act / data-href), never by per-element listeners
// (morphing keeps the OLD element, so a listener closure from a previous render would go stale).
const PRESERVE_ATTR=new Set(['data-flash','data-dirty']);
let ready=false;export const markReady=()=>{ready=true;};
const compatible=(a,b)=>a.nodeType===b.nodeType&&(a.nodeType!==1||(a.localName===b.localName&&a.namespaceURI===b.namespaceURI));
const keyOf=n=>n.nodeType===1?n.getAttribute('data-k'):null;
function flash(textNode){
  if(!ready)return;const host=textNode.parentElement&&textNode.parentElement.closest('[data-live]');if(!host||host.hasAttribute('data-flash'))return;
  host.setAttribute('data-flash','1');setTimeout(()=>host.removeAttribute('data-flash'),900);
}
function syncAttrs(a,b){
  const keep=(a.getAttribute('data-keep-attrs')||'').split(' ').filter(Boolean);
  // style is synchronised through the CSSOM: writing a style ATTRIBUTE would violate the page's CSP (style-src 'self')
  if(a.style&&b.style&&a.style.cssText!==b.style.cssText)a.style.cssText=b.style.cssText;
  for(const {name,value} of [...b.attributes]){if(name==='style'||keep.includes(name))continue;if(a.tagName==='DETAILS'&&name==='open')continue;if(a.getAttribute(name)!==value)a.setAttribute(name,value);}
  for(const {name} of [...a.attributes]){if(name==='style'||PRESERVE_ATTR.has(name)||keep.includes(name))continue;if(a.tagName==='DETAILS'&&name==='open')continue;if(!b.hasAttribute(name))a.removeAttribute(name);}
  const tag=a.tagName;
  // data-user-state: the element's value/checked state belongs to the user (a draft, a selection awaiting confirmation); a live refresh must never reset it while the element is not focused
  if((tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT')&&document.activeElement!==a&&!a.hasAttribute('data-user-state')){
    if(a.type==='checkbox'||a.type==='radio'){if(a.checked!==b.checked)a.checked=b.checked;}
    else if('value' in b&&a.value!==b.value)a.value=b.value;
  }
}
function morphNode(a,b){
  if(a.nodeType===3||a.nodeType===8){if(a.nodeValue!==b.nodeValue){a.nodeValue=b.nodeValue;if(a.nodeType===3)flash(a);}return;}
  syncAttrs(a,b);
  if(a.hasAttribute('data-tick')||a.hasAttribute('data-static'))return;// text owned by a ticker / a self-managed widget
  morphChildren(a,b);
}
export function morphChildren(oldP,newP){
  const oldKids=[...oldP.childNodes];const keyed=new Map();
  for(const k of oldKids){const key=keyOf(k);if(key!==null)keyed.set(key,k);}
  const used=new Set();let ref=oldP.firstChild;
  for(const nk of [...newP.childNodes]){
    let match=null;const key=keyOf(nk);
    if(key!==null){match=keyed.get(key)||null;if(match&&(used.has(match)||!compatible(match,nk)))match=null;}
    else{let c=ref;while(c&&(used.has(c)||keyOf(c)!==null))c=c.nextSibling;if(c&&compatible(c,nk))match=c;}
    if(match){used.add(match);if(match===ref)ref=ref.nextSibling;else oldP.insertBefore(match,ref);morphNode(match,nk);}
    else{oldP.insertBefore(nk,ref);used.add(nk);}
    while(ref&&used.has(ref))ref=ref.nextSibling;
  }
  for(const k of oldKids)if(!used.has(k)&&k.parentNode===oldP)k.remove();
}
/** Replace the content of `root` with `content` (a node or fragment) by patching. */
export function patch(root,content){
  const holder=root.cloneNode(false);holder.append(content);morphChildren(root,holder);
}
