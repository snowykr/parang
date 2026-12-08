import { redactLogFields } from "../observability/logger.js";
import type {
  ComputeEnvironment,
  ComputeEnvironmentInput,
  ComputeEnvironmentPatch,
  SSHConnection,
} from "../storage/compute-environments.js";

export type DashboardComputeEnvironment = Omit<ComputeEnvironment, "pinnedHostKey" | "hostKeyCandidate"> & {
  readonly pinnedHostKey: { readonly fingerprint: string } | null;
  readonly hostKeyCandidate: { readonly fingerprint: string } | null;
};
export interface DashboardComputeEnvironmentList {
  readonly environments: readonly DashboardComputeEnvironment[];
  readonly admissionHold: { readonly held: boolean; readonly reasons: readonly string[] };
}
export type ComputeEnvironmentConnectionPatch = { readonly host?: string } & {
  readonly [K in Exclude<keyof SSHConnection, "host">]?: SSHConnection[K] | null;
};
export type ComputeEnvironmentMutation =
  | { readonly action: "add"; readonly input: ComputeEnvironmentInput }
  | {
      readonly action: "update";
      readonly id: string;
      readonly expectedRevision: number;
      readonly patch: Omit<ComputeEnvironmentPatch, "connection"> & {
        readonly connection?: ComputeEnvironmentConnectionPatch;
      };
    }
  | { readonly action: "remove" | "test" | "retry"; readonly id: string; readonly expectedRevision: number }
  | {
      readonly action: "confirm-local";
      readonly id: "local";
      readonly expectedRevision: number;
      readonly laneLimit: number;
      readonly priority?: number;
      readonly resumeAdmission?: boolean;
    }
  | {
      readonly action: "approve-host-key";
      readonly id: string;
      readonly expectedRevision: number;
      readonly fingerprint: string;
    };

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key)) || required.some((key) => !Object.hasOwn(value, key)))
    throw new Error("Invalid environment fields");
}
function text(value: unknown, maximum: number): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value))
    throw new Error("Invalid environment text");
}
function integer(value: unknown, minimum: number, maximum: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new Error("Invalid environment integer");
}
function connection(value: unknown, partial = false): void {
  const v = object(value);
  keys(
    v,
    [
      "host",
      "user",
      "port",
      "executionMode",
      "wslDistribution",
      "entrypoint",
      "runtimePath",
      "workspaceRoot",
      "cacheRoot",
    ],
    partial ? [] : ["host"],
  );
  if (!Object.keys(v).length) throw new Error("An SSH connection edit is required");
  for (const key of ["host", "user"]) {
    if (!Object.hasOwn(v, key) && (partial || key === "user")) continue;
    const part = v[key];
    if (partial && key !== "host" && part === null) continue;
    text(part, 255);
    if (part.startsWith("-") || /\s/.test(part) || !/^[\p{L}\p{N}_.:@%+[\]-]+$/u.test(part))
      throw new Error("Invalid SSH endpoint");
  }
  if (Object.hasOwn(v, "port") && !(partial && v.port === null)) integer(v.port, 1, 65535);
  if (
    Object.hasOwn(v, "executionMode") &&
    !(partial && v.executionMode === null) &&
    !["auto", "native", "wsl"].includes(String(v.executionMode))
  )
    throw new Error("Invalid execution mode");
  for (const key of ["wslDistribution", "entrypoint", "runtimePath", "workspaceRoot", "cacheRoot"]) {
    if (!Object.hasOwn(v, key)) continue;
    const part = v[key];
    if (partial && part === null) continue;
    text(part, 4096);
    if (
      part.startsWith("-") ||
      (key !== "wslDistribution" &&
        (part === "/" || part.split("/").includes("..") || (key !== "entrypoint" && !part.startsWith("/"))))
    )
      throw new Error("Unsafe runtime path");
    if (key === "entrypoint" && !part.startsWith("/") && !/^[A-Za-z0-9_.-]+$/.test(part))
      throw new Error("Unsafe entrypoint");
  }
}
function patch(value: unknown, adding: boolean): void {
  const v = object(value);
  keys(v, ["label", "enabled", "laneLimit", "priority", "connection"], adding ? ["label", "connection"] : []);
  if (!Object.keys(v).length) throw new Error("An environment edit is required");
  if (Object.hasOwn(v, "label")) text(v.label, 200);
  if (Object.hasOwn(v, "enabled") && typeof v.enabled !== "boolean") throw new Error("Invalid enabled flag");
  if (Object.hasOwn(v, "laneLimit")) integer(v.laneLimit, 0, 32);
  if (Object.hasOwn(v, "priority")) integer(v.priority, -100, 100);
  if (Object.hasOwn(v, "connection")) connection(v.connection, !adding);
}
/** Strict parser shared by the browser API and machine controls. No client key material is accepted. */
export function parseComputeEnvironmentMutation(value: unknown): ComputeEnvironmentMutation {
  const v = object(value);
  if (v.action === "add") {
    keys(v, ["action", "input"], ["action", "input"]);
    patch(v.input, true);
  } else {
    text(v.id, 256);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(v.id)) throw new Error("Invalid environment id");
    integer(v.expectedRevision, 1, Number.MAX_SAFE_INTEGER);
    const base = ["action", "id", "expectedRevision"];
    switch (v.action) {
      case "update":
        keys(v, [...base, "patch"], [...base, "patch"]);
        patch(v.patch, false);
        if (v.id === "local" && Object.hasOwn(object(v.patch), "connection"))
          throw new Error("Local has no SSH configuration");
        break;
      case "remove":
      case "test":
      case "retry":
        keys(v, base, base);
        if (v.id === "local") throw new Error("Local has no SSH or removal controls");
        break;
      case "confirm-local":
        keys(v, [...base, "laneLimit", "priority", "resumeAdmission"], [...base, "laneLimit"]);
        if (v.id !== "local") throw new Error("Only local requires confirmation");
        integer(v.laneLimit, 0, 32);
        if (Object.hasOwn(v, "priority")) integer(v.priority, -100, 100);
        if (Object.hasOwn(v, "resumeAdmission") && typeof v.resumeAdmission !== "boolean")
          throw new Error("Invalid admission confirmation");
        break;
      case "approve-host-key":
        keys(v, [...base, "fingerprint"], [...base, "fingerprint"]);
        if (
          v.id === "local" ||
          typeof v.fingerprint !== "string" ||
          !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(v.fingerprint)
        )
          throw new Error("Invalid host fingerprint");
        break;
      default:
        throw new Error("Unknown environment action");
    }
  }
  return v as unknown as ComputeEnvironmentMutation;
}

/** Explicit allowlist. Agent identity, journals, public/private key bytes and raw probe output stay server-side. */
export function projectComputeEnvironment(v: DashboardComputeEnvironment): DashboardComputeEnvironment {
  const c = v.connection;
  return {
    id: v.id,
    label: v.label,
    kind: v.kind,
    enabled: v.enabled,
    laneLimit: v.laneLimit,
    priority: v.priority,
    revision: v.revision,
    connection:
      c === null
        ? null
        : {
            host: c.host,
            ...(c.user === undefined ? {} : { user: c.user }),
            ...(c.port === undefined ? {} : { port: c.port }),
            ...(c.executionMode === undefined ? {} : { executionMode: c.executionMode }),
            ...(c.wslDistribution === undefined ? {} : { wslDistribution: c.wslDistribution }),
            ...(c.entrypoint === undefined ? {} : { entrypoint: c.entrypoint }),
            ...(c.runtimePath === undefined ? {} : { runtimePath: c.runtimePath }),
            ...(c.workspaceRoot === undefined ? {} : { workspaceRoot: c.workspaceRoot }),
            ...(c.cacheRoot === undefined ? {} : { cacheRoot: c.cacheRoot }),
          },
    pinnedHostKey: v.pinnedHostKey === null ? null : { fingerprint: v.pinnedHostKey.fingerprint },
    hostKeyCandidate: v.hostKeyCandidate === null ? null : { fingerprint: v.hostKeyCandidate.fingerprint },
    configuredLanes: v.configuredLanes,
    onlineLanes: v.onlineLanes,
    availableLanes: v.availableLanes,
    running: v.running,
    reserved: v.reserved,
    unresolved: v.unresolved,
    status: v.status,
    lastContact: v.lastContact,
    effectiveExecutionMode: v.effectiveExecutionMode,
    effectiveWslDistribution: v.effectiveWslDistribution,
    diagnostic:
      v.diagnostic === null ? null : String(redactLogFields({ diagnostic: v.diagnostic }).diagnostic).slice(0, 512),
  };
}
export function projectComputeEnvironmentList(value: DashboardComputeEnvironmentList): DashboardComputeEnvironmentList {
  return {
    environments: value.environments
      .map(projectComputeEnvironment)
      .sort((a, b) => (a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind === "local" ? -1 : 1)),
    admissionHold: { held: value.admissionHold.held, reasons: [...value.admissionHold.reasons] },
  };
}

export const dashboardEnvironmentsHtml = `<section id="review-compute-environments" tabindex="-1" aria-labelledby="environments-title"><div class="section-head"><h2 id="environments-title">Review compute environments</h2><button class="secondary" id="refresh-environments" type="button">Refresh workers</button></div><p id="environment-hold" class="inline-message" role="status" hidden></p><p id="environment-message" class="inline-message" role="status" hidden></p><div id="environments"></div><div class="section-head"><h3 id="environment-add-title">Add SSH environment</h3></div><form id="environment-add" class="panel worker-card form-grid" aria-labelledby="environment-add-title"></form></section>`;

export const dashboardEnvironmentsScript = `
let environmentSequence=0,environmentInFlight=0;
const environmentCards=new Map(),environmentDirty=new Set(),environmentPending=new Set(),environmentReloads=new Map();
function environmentSummary(value){const sum=key=>value.environments.reduce((total,row)=>total+row[key],0);return 'Review lanes: '+sum('onlineLanes')+' online / '+sum('configuredLanes')+' configured · '+sum('running')+' running · '+sum('availableLanes')+' available · '+sum('reserved')+' reserved · '+sum('unresolved')+' unresolved'+(value.admissionHold?.held?' · admission held: '+value.admissionHold.reasons.join(', '):'')}
function environmentField(form,name,label,value,{type='text',min,max,placeholder,required=false}={}){
  const wrap=document.createElement('label'),input=document.createElement('input');
  input.name=name;input.type=type;
  if(type==='checkbox'){
    wrap.className='check toggle-switch';input.defaultChecked=input.checked=value;
    const caption=document.createElement('span');caption.textContent=label;wrap.append(input,caption);
  }else{
    wrap.className='form-label';wrap.textContent=label;input.className='field';
    input.defaultValue=input.value=value??'';input.required=required;
    if(placeholder)input.placeholder=placeholder;
    if(min!==undefined)input.min=String(min);
    if(max!==undefined)input.max=String(max);
    if(type==='number')input.step='1';
    wrap.append(input);
  }
  form.append(wrap);return input;
}
const environmentConnectionFields=[
  ['host','SSH host or alias','review-worker.example.com'],
  ['user','SSH user (optional)','parang'],
  ['port','SSH port (optional)','22'],
  ['wslDistribution','WSL distribution (optional)','Ubuntu-24.04'],
  ['entrypoint','Entrypoint (optional)','/usr/local/bin/parang'],
  ['runtimePath','Runtime path (optional)','/opt/parang/runtime'],
  ['workspaceRoot','Workspace root (optional)','/srv/parang/workspaces'],
  ['cacheRoot','Cache root (optional)','/var/cache/parang'],
];
function environmentForm(form,row){
  const fields={};
  fields.label=environmentField(form,'label','Label',row?.label??'',{required:true,placeholder:row?undefined:'Linux review worker'});
  fields.laneLimit=environmentField(form,'laneLimit','Lane limit (0–32)',row?.laneLimit??3,{type:'number',min:0,max:32,required:true});
  fields.priority=environmentField(form,'priority','Dispatch priority (−100–100)',row?.priority??0,{type:'number',min:-100,max:100,required:true});
  fields.enabled=environmentField(form,'enabled','Enabled',row?.enabled??true,{type:'checkbox'});
  if(row?.kind!=='local'){
    const c=row?.connection??{};
    for(const [key,label,example] of environmentConnectionFields){
      fields[key]=environmentField(form,key,label,c[key]??'',{
        placeholder:row?undefined:example,required:key==='host',
        ...(key==='port'?{type:'number',min:1,max:65535}:{}),
      });
    }
    const label=document.createElement('label');label.className='form-label';label.textContent='Execution mode';
    const select=document.createElement('select');select.name='executionMode';select.className='select';
    for(const [value,text] of [['auto','Auto'],['native','Native Linux'],['wsl','WSL']]){
      const option=document.createElement('option');option.value=value;option.textContent=text;
      option.defaultSelected=option.selected=(c.executionMode??'auto')===value;select.append(option);
    }
    label.append(select);form.append(label);fields.executionMode=select;
  }
  return fields;
}
function environmentValues(fields){
  const value={label:fields.label.value,laneLimit:fields.laneLimit.valueAsNumber,priority:fields.priority.valueAsNumber,enabled:fields.enabled.checked};
  if(fields.host){
    const connection={host:fields.host.value};
    for(const [key] of environmentConnectionFields){
      if(key==='host'||fields[key].value==='')continue;
      connection[key]=key==='port'?fields.port.valueAsNumber:fields[key].value;
    }
    if(fields.executionMode.value!=='auto')connection.executionMode=fields.executionMode.value;
    value.connection=connection;
  }
  return value;
}
function environmentPatch(fields,row){
  const {connection,...values}=environmentValues(fields),patch={};
  for(const [key,value] of Object.entries(values))if(value!==row[key])patch[key]=value;
  if(connection){
    const saved=row.connection??{},changed={};
    for(const [key] of environmentConnectionFields)if(connection[key]!==saved[key])changed[key]=connection[key]??null;
    if((connection.executionMode??'auto')!==(saved.executionMode??'auto'))changed.executionMode=connection.executionMode??'auto';
    if(Object.keys(changed).length)patch.connection=changed;
  }
  return patch;
}
function environmentMessage(node,text,error=false){
  node.hidden=!text;
  if(node.textContent!==text||node.classList.contains('error')!==error)say(node,text,error);
}
function environmentFeedback(form){
  const message=document.createElement('p');message.className='inline-message worker-feedback wide';
  message.setAttribute('role','status');message.hidden=true;form.append(message);return message;
}
function environmentDraft(id,dirty){
  if(dirty)environmentDirty.add(id);else environmentDirty.delete(id);
}
const environmentResponses={
  add:['added','SSH environment added. Readiness is shown separately.'],
  update:['updated','Worker settings saved. Availability is shown separately.'],
  remove:['removed','Worker removed.'],
  'confirm-local':['confirmed','Local capacity confirmed.'],
  'approve-host-key':['approved','Host key approved.'],
  test:['requested','Connection test requested for the saved settings.'],
  retry:['requested','Connection retry requested for the saved settings.'],
};
async function environmentMutation(value,id,feedback,apply){
  if(environmentPending.has(id))return;
  environmentPending.add(id);environmentReloads.delete(id);environmentSequence++;
  const record=environmentCards.get(id);
  const [expected,success]=environmentResponses[value.action];
  environmentMessage(feedback,'Submitting…');
  try{
    let result;
    try{
      result=await call('/dashboard/api/environments',jsonOptions(value));
      const returnsWorker=['update','confirm-local','approve-host-key'].includes(value.action);
      if(result?.status!==expected||(returnsWorker&&result.environment?.id!==id)){
        throw new Error('Worker action was not confirmed. Reload saved settings before retrying.');
      }
    }catch(error){
      if(!record?.removed)environmentMessage(feedback,error.message,true);
      return;
    }
    if(value.action==='remove'){
      if(record&&environmentCards.get(id)===record)discardEnvironmentCard(id,record.card);
      environmentMessage($('environment-message'),success);
    }else{
      apply?.(result);
      if(!record?.removed)environmentMessage(feedback,success);
    }
    // The forced read invalidates snapshots started before the acknowledgement.
    await refreshEnvironments(true,id);
  }finally{environmentPending.delete(id);}
}
function discardEnvironmentCard(id,card){
  if(card.contains(document.activeElement))$('refresh-environments').focus({preventScroll:true});
  card.remove();environmentCards.delete(id);environmentDirty.delete(id);environmentReloads.delete(id);
}
function renderEnvironment(row,hold){
  const card=document.createElement('article');card.className='panel worker-card';card.tabIndex=-1;
  const title=document.createElement('h3');card.append(title);
  function note(){const p=document.createElement('p');p.className='worker-meta';card.append(p);return p;}
  const capacity=note(),runtimeNote=note(),diagnostic=note(),pinned=note(),candidate=note();
  let live=row,approve,remove;
  function showNote(node,text){
    node.hidden=!text;
    if(node.textContent!==text)node.textContent=text;
  }
  function updateStatus(current){
    live=current;
    const heading=live.label+' · '+(live.kind==='local'?'Local':'SSH');
    if(title.textContent!==heading)title.textContent=heading;
    const occupied=live.running+live.reserved+live.unresolved;
    const draining=occupied>0&&(occupied>live.laneLimit||!live.enabled);
    const counts=[live.configuredLanes+' configured / '+live.onlineLanes+' ready / '+live.availableLanes+' available'];
    for(const key of ['running','reserved','unresolved'])if(live[key])counts.push(live[key]+' '+key);
    showNote(capacity,(live.enabled?'Enabled':'Disabled')+' · '+live.status+(draining?' · draining':'')+' · '+counts.join(' · '));
    const runtime=[];
    if(live.effectiveExecutionMode)runtime.push('Detected '+live.effectiveExecutionMode+(live.effectiveWslDistribution?' ('+live.effectiveWslDistribution+')':''));
    if(live.lastContact)runtime.push('Last contact: '+new Date(live.lastContact).toLocaleString());
    showNote(runtimeNote,runtime.join(' · '));
    showNote(diagnostic,live.diagnostic??'');
    showNote(pinned,live.pinnedHostKey?'Pinned host key: '+live.pinnedHostKey.fingerprint:'');
    showNote(candidate,live.hostKeyCandidate?'Unverified host key: '+live.hostKeyCandidate.fingerprint:'');
    const stateLabel=row.enabled?'Disable / drain':'Enable';
    if(state.textContent!==stateLabel)state.textContent=stateLabel;
    if(approve){
      approve.hidden=!live.hostKeyCandidate;
      approve.disabled=approve.hidden||live.revision!==row.revision;
      remove.disabled=occupied>0;
      if((approve.disabled&&document.activeElement===approve)||(remove.disabled&&document.activeElement===remove))card.focus({preventScroll:true});
    }
  }

  const form=document.createElement('form');form.className='form-grid';
  const fields=environmentForm(form,row);
  const resume=row.kind==='local'&&hold.reasons.includes('local_confirmation')
    ? environmentField(form,'resumeAdmission','Also resume operator pause',false,{type:'checkbox'}) : null;
  const draft=document.createElement('p');draft.className='inline-message worker-draft wide';draft.setAttribute('role','status');draft.hidden=true;
  const actions=document.createElement('div');actions.className='card-actions worker-actions wide';
  function button(key,label,action,className='secondary'){
    const b=document.createElement('button');b.type=action?'button':'submit';b.className=className;
    b.dataset.workerAction=key;b.textContent=label;if(action)b.onclick=action;actions.append(b);return b;
  }
  form.append(draft,actions);
  const feedback=environmentFeedback(form);
  let edits=0;
  function syncDraft(){
    const settingsChanged=Object.keys(environmentPatch(fields,row)).length>0;
    draft.hidden=!settingsChanged&&!resume?.checked;
    const text=settingsChanged?'Unsaved draft. Save settings to apply edits.':'The resume choice applies only when you confirm local capacity.';
    if(!draft.hidden&&draft.textContent!==text)draft.textContent=text;
    environmentDraft(row.id,!draft.hidden);
  }
  form.oninput=()=>{if(live){edits++;syncDraft();}};
  function mutate(action,extra,apply){
    if(!live)return;
    return environmentMutation({action,id:row.id,expectedRevision:row.revision,...extra},row.id,feedback,result=>{
      if(!live)return;
      if(result.environment?.id===row.id){
        row=result.environment;
        updateStatus(row.revision>=live.revision?row:live);
      }
      apply?.();syncDraft();
    });
  }
  button('save','Save settings',null,'primary');
  form.onsubmit=event=>{
    event.preventDefault();
    if(!live||environmentPending.has(row.id))return;
    const patch=environmentPatch(fields,row);
    if(!Object.keys(patch).length){environmentMessage(feedback,'No settings changed.');return;}
    return mutate('update',{patch});
  };
  const state=button('state','',()=>{
    if(!live||environmentPending.has(row.id))return;
    if(environmentDirty.has(row.id)){environmentMessage(feedback,'Save or reload the draft before using this shortcut.',true);return;}
    const enabled=!row.enabled;
    fields.enabled.checked=enabled;syncDraft();
    return mutate('update',{patch:{enabled}});
  });
  const reload=button('reload','Reload saved settings',()=>{
    if(live&&environmentPending.has(row.id))return;
    if(environmentDirty.has(row.id)&&!window.confirm('Discard this worker’s unsaved edits?'))return;
    if(!live){discardEnvironmentCard(row.id,card);return;}
    const edit=edits;
    environmentReloads.set(row.id,{feedback,apply:()=>{
      if(edit===edits)return true;
      environmentMessage(feedback,'New edits were made during reload. Draft retained.',true);
      return false;
    }});
    environmentMessage(feedback,'Reloading saved settings…');
    return refreshEnvironments(true);
  });
  if(resume){
    const confirm=button('confirm','Confirm local capacity',()=>{
      if(!live||!fields.laneLimit.reportValidity()||!fields.priority.reportValidity())return;
      const {laneLimit,priority}=environmentValues(fields);
      const resumeAdmission=resume.checked;
      return mutate('confirm-local',{laneLimit,priority,resumeAdmission},()=>{
        resume.checked=false;resume.disabled=true;confirm.disabled=true;
      });
    });
  }
  if(row.kind==='ssh'){
    button('test','Test connection',()=>mutate('test'));
    button('retry','Retry',()=>mutate('retry'));
    approve=button('approve','Approve host key',()=>{
      if(!live||approve.disabled||environmentPending.has(row.id))return;
      const fingerprint=live.hostKeyCandidate.fingerprint;
      if(window.confirm('Verify this fingerprint independently before allowing SSH authentication: '+fingerprint))return mutate('approve-host-key',{fingerprint});
    });
    remove=button('remove','Remove',()=>{
      if(!live||remove.disabled||environmentPending.has(row.id))return;
      if(window.confirm('Remove '+row.label+'? Existing or unresolved work and held worktrees prevent removal.')){
        return environmentMutation({action:'remove',id:row.id,expectedRevision:row.revision},row.id,feedback);
      }
    },'danger');
  }
  function markRemoved(){
    live=null;environmentReloads.delete(row.id);
    environmentMessage(feedback,'Worker removed. Settings are shown for reference only.');
    for(const note of [capacity,runtimeNote,diagnostic,pinned,candidate])showNote(note,'');
    if(!draft.hidden)draft.textContent='Unsaved draft retained. This worker no longer exists.';
    reload.textContent='Discard removed worker settings';
    if(card.contains(document.activeElement)&&document.activeElement!==card)reload.focus({preventScroll:true});
    for(const control of form.querySelectorAll('input,select,button'))if(control!==reload)control.disabled=true;
  }
  card.append(form);updateStatus(row);
  return {card,updateStatus,markRemoved,get removed(){return !live;}};
}
function renderEnvironments(value,activeId){
  const root=$('environments'),ids=new Set(value.environments.map(row=>row.id));
  for(const [id,record] of environmentCards){
    if(ids.has(id)||record.removed)continue;
    if(environmentDirty.has(id)||record.card.contains(document.activeElement)||environmentReloads.has(id)||
        (id!==activeId&&environmentPending.has(id)))record.markRemoved();
    else discardEnvironmentCard(id,record.card);
  }
  for(const [index,row] of value.environments.entries()){
    const record=environmentCards.get(row.id),active=row.id===activeId;
    if(record?.removed)continue;
    const focused=record?.card.contains(document.activeElement)?document.activeElement:null;
    const intent=active||!environmentPending.has(row.id)?environmentReloads.get(row.id):undefined;
    if(intent)environmentReloads.delete(row.id);
    const reloading=intent?.apply()===true;
    if(reloading)environmentDirty.delete(row.id);
    const hold=row.kind==='local'?value.admissionHold:{reasons:[]};
    const signature=JSON.stringify([row,hold]);
    if(!reloading&&record&&(intent||environmentDirty.has(row.id)||
        (!active&&(focused||environmentPending.has(row.id)))||signature===record.signature)){
      record.updateStatus(row);continue;
    }
    const nextRecord=renderEnvironment(row,hold),card=nextRecord.card;
    if(record){
      const previous=record.card.querySelector('.worker-feedback'),feedback=card.querySelector('.worker-feedback');
      environmentMessage(feedback,reloading?'Saved settings reloaded.':previous.textContent,!reloading&&previous.classList.contains('error'));
      focused?.blur();
      record.card.replaceWith(card);
      if(focused){
        const control=Array.from(card.querySelectorAll('input,select,button')).find(node=>
          !node.disabled&&!node.hidden&&(focused.name?node.name===focused.name:focused.dataset.workerAction&&node.dataset.workerAction===focused.dataset.workerAction));
        (control??card).focus({preventScroll:true});
      }
    }else{
      const next=value.environments.slice(index+1).find(candidate=>environmentCards.has(candidate.id));
      root.insertBefore(card,next?environmentCards.get(next.id).card:null);
    }
    nextRecord.signature=signature;environmentCards.set(row.id,nextRecord);
  }
}
async function refreshEnvironments(force=false,activeId){
  if(!force&&environmentInFlight)return;
  const sequence=++environmentSequence;environmentInFlight=sequence;
  try{
    const value=await call('/dashboard/api/environments',{method:'GET'});
    if(sequence!==environmentSequence)return;
    $('environment-summary').textContent=environmentSummary(value);
    environmentMessage($('environment-hold'),value.admissionHold.held?'Admission held: '+value.admissionHold.reasons.join(', ')+'. Saved limits are unchanged.':'');
    const message=$('environment-message');
    if(message.classList.contains('error'))environmentMessage(message,'');
    renderEnvironments(value,activeId);
  }catch(error){
    if(sequence!==environmentSequence)return;
    $('environment-summary').textContent='Review capacity unavailable';
    for(const [id,intent] of environmentReloads)if(!environmentPending.has(id)){
      environmentMessage(intent.feedback,error.message+'. Draft retained; reload still pending.',true);
    }
    environmentMessage($('environment-message'),error.message+'. Displayed worker status may be stale.',true);
  }finally{if(environmentInFlight===sequence)environmentInFlight=0;}
}
function manageWorkers(){selectTab('repositories');history.replaceState(null,'','#repositories/review-compute-environments');const section=$('review-compute-environments');section.focus();section.scrollIntoView({block:'start'})}
$('manage-workers').onclick=event=>{event.preventDefault();manageWorkers()};$('refresh-environments').onclick=()=>refreshEnvironments(true);
const environmentAdd=$('environment-add'),environmentAddFields=environmentForm(environmentAdd,null);
const addActions=document.createElement('div');addActions.className='card-actions worker-actions wide';
const addWorker=document.createElement('button');addWorker.type='submit';addWorker.className='primary';addWorker.textContent='Add SSH environment';addActions.append(addWorker);environmentAdd.append(addActions);
const addFeedback=environmentFeedback(environmentAdd);
environmentAdd.onsubmit=event=>{
  event.preventDefault();
  const input=environmentValues(environmentAddFields),submitted=JSON.stringify(input);
  return environmentMutation({action:'add',input},'$add',addFeedback,()=>{
    if(JSON.stringify(environmentValues(environmentAddFields))===submitted)environmentAdd.reset();
  });
};
void refreshEnvironments();setInterval(()=>void refreshEnvironments(),5000);
`;
