import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {redact} from '../security.js';

export type ChatCitation={path:string;line:number};
const SENSITIVE=/(^|\/)(\.git|\.codex|\.ssh|\.aws|\.config|node_modules|\.env(?:\.|$)|secrets?|credentials?|passwords?|tokens?|keys?|certs?|private)(?:[._-][^/]+)?(\/|$)|(^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|private(?:[-_.].*)?)$/i;
const KEY_MATERIAL_EXT=/\.(?:pem|key|p12|pfx|p8|p7b|p7c|crt|cer|der|jks|keystore)$/i;

/** Extract only existing, ordinary project files; citations are hints and never project-file content. */
export function extractChatCitations(text:string,root:string):ChatCitation[]{
 let canonicalRoot:string;try{canonicalRoot=realpathSync(root);}catch{return [];}
 const candidates=new Map<string,number>();
 for(const match of text.matchAll(/(?:^|[\s`([{])((?:\.\/)?[^\s`\])}>,;]+?):([1-9]\d{0,7})(?=$|[\s`\])},;])/gm)){
  const raw=match[1]!.replace(/^\.\//,'');if(raw.length>500||isAbsolute(raw)||raw.split(/[\\/]/).some(x=>x==='..'||x.startsWith('.'))||SENSITIVE.test(raw)||KEY_MATERIAL_EXT.test(raw))continue;
  const path=resolve(canonicalRoot,raw);const rel=relative(canonicalRoot,path);if(!rel||rel==='..'||rel.startsWith(`..${sep}`))continue;
  try{const l=lstatSync(path);if(l.isSymbolicLink()||!l.isFile()||l.size>2_000_000)continue;const real=realpathSync(path),realRel=relative(canonicalRoot,real);if(realRel==='..'||realRel.startsWith(`..${sep}`)||realRel!==rel)continue;const line=Number(match[2]),lineCount=readFileSync(real,'utf8').split(/\r?\n/).length;if(line<=lineCount)candidates.set(rel,line);}catch{/* missing or inaccessible path */}
 }
 const output:ChatCitation[]=[];let budget=1200;
 for(const [path,line] of candidates){const safePath=redact(path).slice(0,180),citation={path:safePath,line},size=safePath.length+String(line).length+3;if(size>budget)break;output.push(citation);budget-=size;if(output.length>=30)break;}
 return output;
}
