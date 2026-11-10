import {lstatSync,realpathSync} from 'node:fs';
import {join,relative,sep} from 'node:path';
import type {Store} from '../queue/task-store.js';
import {capturePin,isPinned,trustedGit} from '../execution/git-pin.js';

const SENSITIVE=/(^|\/)(?:\.env(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx)|credentials?(?:\..*)?|secrets?(?:\..*)?)(?:$|\/)/i;
const validPath=(path:string)=>!!path&&!path.startsWith('/')&&!/[\\\u0000-\u001f\u007f]/.test(path)&&!path.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.'))&&!SENSITIVE.test(path);
export function trustedProjectFiles(store:Store,root:string,query=''){
 const workspace=store.workspaces().find(w=>w.root===root&&w.is_git);if(!workspace)return [];
 let canonical:string;try{canonical=realpathSync(root);}catch{return [];}if(canonical!==root)return [];
 const pin=capturePin(canonical);if(!isPinned(pin)||pin.top!==canonical)return [];
 let output='';try{output=trustedGit(pin,canonical,['ls-files','-z'],{encoding:'utf8',timeout:5000,maxBuffer:2*1024*1024,stdio:['ignore','pipe','ignore']});}catch{return [];}
 const needle=query.trim().toLowerCase();if(needle.length>120)return [];
 const found:string[]=[];
 for(const path of output.split('\0')){
  if(!validPath(path)||needle&&!path.toLowerCase().includes(needle))continue;
  try{const full=join(canonical,...path.split('/')),st=lstatSync(full);if(st.isSymbolicLink()||!st.isFile())continue;const real=realpathSync(full),rel=relative(canonical,real);if(!rel||rel.startsWith('..'+sep)||rel==='..'||rel.startsWith(sep))continue;found.push(path);if(found.length>=200)break;}catch{/* stale/deleted tracked paths are not suggested */}
 }
 return found;
}
