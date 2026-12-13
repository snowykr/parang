/** Frontend-only dashboard asset; assembled into the single page script. */
export const dashboardClientCore = String.raw`
const $=id=>document.getElementById(id), state={busy:0,dialogJob:null,dismissJob:null,lastStatus:null,refreshPending:false,focusReturn:null,refreshSequence:0,refreshInFlight:0,cardSortDirection:'desc'};
state.showAllCards=false;
const message=$('message');
function say(node,text,error=false){node.textContent=text;node.classList.toggle('error',error)}
async function call(path,options={}){const response=await fetch(path,{credentials:'same-origin',...options});let body=null;try{body=await response.json()}catch{}if(!response.ok){const message=body&&typeof body.error==='string'?body.error:'Request failed ('+response.status+')';const error=new Error(body&&typeof body.diagnosticId==='string'?message+' [diagnostic '+body.diagnosticId+']':message);error.status=response.status;if(typeof body?.code==='string')error.code=body.code;throw error}return body}
function jsonOptions(body){return {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}}
function busyElement(target){return target&&target.matches('input,select,textarea,[contenteditable=true]')}
function enterBusy(event){if(busyElement(event.target))state.busy++}
function leaveBusy(event){if(busyElement(event.target))setTimeout(()=>{state.busy=Math.max(0,state.busy-1);if(state.busy===0&&state.refreshPending&&!$('stop-dialog').open&&!$('dismiss-dialog').open){state.refreshPending=false;void refresh()}},0)}
document.addEventListener('focusin',enterBusy);document.addEventListener('focusout',leaveBusy);`;
