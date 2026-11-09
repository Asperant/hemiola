import {redact} from '../security.js';

/** Task execution receives the user's request only; model-authored action fields are display hints, never added instructions. */
export function composeTaskPrompt(userRequest:string,title:string){
 const request=redact(userRequest.trim()).slice(0,20_000);
 const label=redact(title.trim()).slice(0,80)||'Sohbetten gelen görev';
 return `Task title (display only): ${label}\n\nAuthoritative user request:\n${request}`.slice(0,20_000);
}
