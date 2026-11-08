import {execFileSync} from 'node:child_process';
import type {Store} from '../queue/task-store.js';
import {gitEnv} from '../execution/git-safe.js';
import {isPinned,trustedGit,GitUntrusted,type GitPin} from '../execution/git-pin.js';
import {redact} from '../security.js';
import {ControlError} from './control.js';

const HASH=/^[0-9a-f]{40,64}$/;
const DIFF_LIMIT=240_000;
const git=(pin:Extract<GitPin,{top:string}>,cwd:string,args:string[],maxBuffer=512*1024)=>trustedGit(pin,cwd,args,{env:gitEnv(),encoding:'utf8',timeout:5000,maxBuffer,stdio:['ignore','pipe','ignore']});
const payloadOf=(raw:string)=>{try{return JSON.parse(raw)||{};}catch{return {};}};
function taskOf(store:Store,id:string){const task=store.get(id);if(!task)throw new ControlError('Görev bulunamadı.',404);return {task,payload:payloadOf(task.payload)};}
function pinOf(payload:any):Extract<GitPin,{top:string}>{const pin=payload.gitPin as GitPin|undefined;if(!pin||!isPinned(pin))throw new ControlError('Görev başında sabitlenmiş güvenilir bir Git deposu yok.',409);return pin;}
function safeReviewPath(path:string){
 const parts=path.split('/');if(!path||path.startsWith('/')||parts.some(p=>!p||p==='.'||p==='..'||p.startsWith('.')))return false;
 return !/(^|\/)(?:\.env(?:\.|$)|secrets?(?:\.|$)|credentials?(?:\.|$)|id_rsa|id_ed25519)(?:$|\/)/i.test(path)&&! /\.(?:pem|key|p12|pfx|keystore|kdbx)$/i.test(path);
}
function trustedError(e:any):never{if(e instanceof GitUntrusted)throw new ControlError('Git güvenlik kontrolü başarısız; değişiklik yapılmadı.',409,'git_untrusted');throw e;}

/** Bounded, read-only review of the task commit. Hidden and credential-like paths are omitted. */
export function taskDiff(store:Store,id:string){
 const {task,payload}=taskOf(store,id);const pin=pinOf(payload);const commit=payload.commit;
 if(typeof commit!=='string'||!HASH.test(commit))throw new ControlError('Bu görev için doğrulanabilir bir commit yok.',409);
 try{
  const resolved=git(pin,task.cwd,['rev-parse','--verify',`${commit}^{commit}`]).trim();if(resolved!==commit)throw new ControlError('Görev commit’i doğrulanamadı.',409);
  const raw=git(pin,task.cwd,['diff-tree','--root','--no-commit-id','--name-only','-r','-z','--no-renames',commit]);
  const all=raw.split('\0').filter(Boolean);const paths=all.filter(safeReviewPath).slice(0,100);const omitted=all.length-paths.length;
  const head=git(pin,task.cwd,['rev-parse','--verify','HEAD']).trim();
  let revertReason:string|null=null;
  if(task.status!=='COMPLETED')revertReason='Yalnızca tamamlanmış görev geri alınabilir.';
  else if(head!==commit)revertReason='Bu görev commit’i artık deponun en son commit’i değil.';
  else if(git(pin,task.cwd,['status','--porcelain=v1','-z','--untracked-files=all']))revertReason='Depoda commit edilmemiş değişiklikler var.';
  else if(git(pin,task.cwd,['rev-list','--parents','-n','1',head]).trim().split(/\s+/).length!==2)revertReason='Birleştirme commit’i otomatik geri alınamaz.';
  else if(store.tasks().some(other=>{if(other.id===id||!['RUNNING','RECOVERING'].includes(other.status))return false;const op=payloadOf(other.payload).gitPin as GitPin|undefined;return !!op&&isPinned(op)&&op.top===pin.top;}))revertReason='Bu depoda çalışan başka bir görev var.';
  if(!paths.length)return {commit,head,files:[],patch:'',omittedFiles:omitted,truncated:all.length>100,revertAvailable:!revertReason,revertReason};
  const output=git(pin,task.cwd,['show','--no-ext-diff','--no-textconv','--no-renames','--no-color','--format=','--unified=3',commit,'--',...paths],768*1024);
  const cleaned=redact(output);return {commit,head,files:paths.map(path=>redact(path).slice(0,300)),patch:cleaned.slice(0,DIFF_LIMIT),omittedFiles:omitted,revertAvailable:!revertReason,revertReason,truncated:all.length>100||cleaned.length>DIFF_LIMIT};
 }catch(e:any){if(e instanceof ControlError)throw e;trustedError(e);}
}

/** Revert only the exact, current, clean, single-parent task commit in its pinned repository. */
export function revertTaskCommit(store:Store,id:string,input:{expectCommit?:unknown;expectHead?:unknown}){
 const {task,payload}=taskOf(store,id);const pin=pinOf(payload);const commit=payload.commit;
 if(task.status!=='COMPLETED'||typeof commit!=='string'||!HASH.test(commit))throw new ControlError('Yalnızca commit’i bulunan tamamlanmış görev geri alınabilir.',409);
 if(input.expectCommit!==commit||input.expectHead!==commit)throw new ControlError('Ekrandaki commit bilgisi güncel değil; diff’i yenileyin.',409,'stale_head');
 for(const other of store.tasks()){
  if(other.id===id||!['RUNNING','RECOVERING'].includes(other.status))continue;
  const op=payloadOf(other.payload).gitPin as GitPin|undefined;if(op&&isPinned(op)&&op.top===pin.top)throw new ControlError('Bu depoda çalışan başka bir görev var; işlem güvenli biçimde ertelendi.',409,'active_project_task');
 }
 try{
  const head=git(pin,task.cwd,['rev-parse','--verify','HEAD']).trim();
  if(head!==commit||input.expectHead!==head)throw new ControlError('Depo HEAD’i görev commit’iyle aynı değil; güncel diff’i inceleyin.',409,'stale_head');
  const parents=git(pin,task.cwd,['rev-list','--parents','-n','1',head]).trim().split(/\s+/);if(parents.length!==2)throw new ControlError('Birleştirme commit’i otomatik geri alınamaz.',409);
  const dirty=git(pin,task.cwd,['status','--porcelain=v1','-z','--untracked-files=all']);if(dirty)throw new ControlError('Depoda commit edilmemiş kullanıcı değişiklikleri var; önce bunları koruyup durumu temizleyin.',409,'working_tree_dirty');
  const result=git(pin,task.cwd,['revert','--no-edit','--no-gpg-sign',head],768*1024);
  const revertCommit=git(pin,task.cwd,['rev-parse','--verify','HEAD']).trim();
  if(revertCommit===head||git(pin,task.cwd,['status','--porcelain=v1','-z','--untracked-files=all']))throw new Error('Geri alma commit’i tamamlanmadı veya çalışma ağacı temiz değil.');
  store.event(id,'task_git_reverted',{commit,head,revertCommit,source:'local-panel'});
  return {status:'reverted',commit,revertCommit,summary:redact(result).slice(0,1000)};
 }catch(e:any){if(e instanceof ControlError)throw e;if(e instanceof GitUntrusted)trustedError(e);throw new ControlError('Git geri alma tamamlanamadı. Dosyaları ve Git durumunu inceleyin; hiçbir otomatik sıfırlama yapılmadı.',500,'revert_failed');}
}
