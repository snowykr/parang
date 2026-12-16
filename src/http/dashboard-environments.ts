import { redactLogFields } from "../observability/logger.js";
import {
  type ComputeEnvironment,
  type ComputeEnvironmentInput,
  type ComputeEnvironmentPatch,
  SSH_DISABLED_IDLE_DIAGNOSTIC,
  type SSHConnection,
} from "../storage/compute-environments.js";

export type DashboardComputeEnvironment = Omit<ComputeEnvironment, "pinnedHostKey" | "hostKeyCandidate"> & {
  readonly pinnedHostKey: { readonly fingerprint: string } | null;
  readonly hostKeyCandidate: { readonly fingerprint: string } | null;
  readonly probe?: {
    readonly generation: number;
    readonly kind: "test" | "retry";
    readonly requestedAt: string;
    readonly state: "pending" | "succeeded" | "failed";
  };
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
    hasHeldWorktrees: v.hasHeldWorktrees,
    status: v.status,
    lastContact: v.lastContact,
    effectiveExecutionMode: v.effectiveExecutionMode,
    effectiveWslDistribution: v.effectiveWslDistribution,
    ...(v.probe === undefined
      ? {}
      : {
          probe: {
            generation: v.probe.generation,
            kind: v.probe.kind,
            requestedAt: v.probe.requestedAt,
            state: v.probe.state,
          },
        }),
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

export const dashboardEnvironmentsHtml = `<section id="review-compute-environments" tabindex="-1" class="settings-section" aria-labelledby="environments-title">
<div class="section-head"><h2 id="environments-title">Review compute environments</h2><button class="icon-btn" id="refresh-environments" type="button" aria-label="Refresh workers" title="Refresh workers"></button></div>
<p id="environment-hold" class="inline-message" role="status" hidden></p><p id="environment-message" class="inline-message" role="status" hidden></p>
<div id="environments" class="worker-list"></div>
<details class="add-card"><summary id="environment-add-title">Add SSH environment</summary><form id="environment-add" class="worker-form" aria-labelledby="environment-add-title"></form></details>
<p id="environment-add-feedback" class="inline-message worker-feedback" role="status" hidden></p>
</section>`;

export const dashboardEnvironmentsScript = `
let environmentSequence=0,environmentInFlight=0,environmentReadFailed=false;
const environmentCards=new Map(),environmentDirty=new Set(),environmentPending=new Set(),environmentReloads=new Map();
function environmentSummary(value){const sum=key=>value.environments.reduce((total,row)=>total+row[key],0);return 'Review lanes: '+sum('onlineLanes')+' online / '+sum('configuredLanes')+' configured · '+sum('running')+' running · '+sum('availableLanes')+' available · '+sum('reserved')+' reserved · '+sum('unresolved')+' unresolved'+(value.admissionHold?.held?' · admission held: '+value.admissionHold.reasons.join(', '):'')}
function environmentDisclosure(label,className='worker-section'){
  const details=document.createElement('details');details.className=className;
  const summary=document.createElement('summary'),chevron=iconSvg('chevronRight');chevron.classList.add('chev');
  summary.append(chevron,label);details.append(summary);return {details,summary};
}
function environmentField(grid,name,label,value,{type='text',min,max,placeholder,required=false}={}){
  const wrap=document.createElement('label'),caption=document.createElement('span'),input=document.createElement('input');
  wrap.className='form-label';caption.textContent=label;
  if(required){
    const mark=document.createElement('span');mark.className='req';mark.setAttribute('aria-hidden','true');
    mark.textContent=' *';caption.append(mark);
  }
  input.name=name;input.type=type;input.className='field';
  input.defaultValue=input.value=value??'';input.required=required;
  if(placeholder)input.placeholder=placeholder;
  if(min!==undefined)input.min=String(min);
  if(max!==undefined)input.max=String(max);
  if(type==='number')input.step='1';
  wrap.append(caption,input);grid.append(wrap);return input;
}
const environmentConnectionFields=[
  ['host','SSH host or alias','review-worker.example.com'],
  ['user','SSH user','parang'],
  ['port','SSH port','22'],
  ['wslDistribution','WSL distribution','Ubuntu-24.04'],
  ['entrypoint','Entrypoint','/usr/local/bin/parang'],
  ['runtimePath','Runtime path','/opt/parang/runtime'],
  ['workspaceRoot','Workspace root','/srv/parang/workspaces'],
  ['cacheRoot','Cache root','/var/cache/parang'],
];
function environmentForm(form,row){
  const fields={};
  const grid=document.createElement('div');grid.className='form-grid';form.append(grid);
  fields.label=environmentField(grid,'label','Label',row?.label??'',{required:true,placeholder:row?undefined:'Linux review worker'});
  fields.laneLimit=environmentField(grid,'laneLimit','Lane limit (0–32)',row?.laneLimit??3,{type:'number',min:0,max:32,required:true});
  fields.priority=environmentField(grid,'priority','Dispatch priority (−100–100)',row?.priority??0,{type:'number',min:-100,max:100,required:true});
  if(!row){
    const enabled=uiSwitch({label:'Enabled',name:'enabled',checked:true,visibleLabel:true});
    fields.enabled=enabled.querySelector('input');fields.enabled.defaultChecked=true;grid.append(enabled);
  }
  if(row?.kind!=='local'){
    const c=row?.connection??{},connection=document.createElement('div');connection.className='form-grid';
    for(const [key,label,example] of environmentConnectionFields){
      fields[key]=environmentField(connection,key,label,c[key]??'',{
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
    label.append(select);connection.append(label);fields.executionMode=select;
    if(row){
      const {details}=environmentDisclosure('Connection settings');details.open=true;
      details.append(connection);form.append(details);
      form.addEventListener('invalid',event=>{if(connection.contains(event.target))details.open=true;},true);
    }else form.append(connection);
  }
  return fields;
}
function environmentValues(fields){
  const value={label:fields.label.value,laneLimit:fields.laneLimit.valueAsNumber,priority:fields.priority.valueAsNumber};
  if(fields.enabled)value.enabled=fields.enabled.checked;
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
  let ownsPending=true;
  const record=environmentCards.get(id);
  record?.syncPending();
  const [expected,saved]=environmentResponses[value.action];
  const updatesAdmission=value.action==='update'&&typeof value.patch.enabled==='boolean';
  const success=updatesAdmission
    ? value.patch.enabled?'Admission enabled. Readiness is shown separately.':'Admission disabled. Existing work continues.'
    : saved;
  feedback('Submitting…');
  try{
    let result;
    try{
      result=await call('/dashboard/api/environments',jsonOptions(value));
      const returnsWorker=['update','confirm-local','approve-host-key'].includes(value.action);
      const isProbe=value.action==='test'||value.action==='retry';
      if(result?.status!==expected||(returnsWorker&&result.environment?.id!==id)||
          (isProbe&&(!Number.isSafeInteger(result.probeGeneration)||result.probeGeneration<1||result.probeRevision!==value.expectedRevision))){
        throw new Error('Worker action was not confirmed. Reload saved settings before retrying.');
      }
    }catch(error){
      if(!record?.removed){
        if(error.code==='environment_conflict'&&record){
          record.markSettingsConflict();
          feedback('');
        }else feedback(error.message,true);
      }
      return;
    }
    if(value.action==='remove'){
      if(record&&environmentCards.get(id)===record)discardEnvironmentCard(id,record.card);
      environmentMessage($('environment-message'),success);
    }else{
      apply?.(result);
      if(!record?.removed){
        if(value.action==='test'||value.action==='retry')record?.trackProbe(value.action,value.expectedRevision,result.probeGeneration);
        else feedback(success);
      }
    }
    // Invalidate reads started before the acknowledgement. The drain banner lives in Overview status.
    if(updatesAdmission)void refreshWorkerActivity();
    if(value.action==='test'||value.action==='retry'){
      environmentPending.delete(id);ownsPending=false;record?.syncPending();
    }
    await refreshEnvironments(true,id);
  }finally{if(ownsPending){environmentPending.delete(id);record?.syncPending();}}
}
function discardEnvironmentCard(id,card){
  if(card.contains(document.activeElement))$('refresh-environments').focus({preventScroll:true});
  card.remove();environmentCards.delete(id);environmentDirty.delete(id);environmentReloads.delete(id);
}
function renderEnvironment(row,hold){
  const card=document.createElement('article');card.className='worker-card';card.tabIndex=-1;
  card.dataset.workerId=row.id;
  const head=document.createElement('header');head.className='worker-head';
  const title=document.createElement('h3');title.className='worker-title';
  const titleLabel=document.createElement('span'),kind=document.createElement('span');kind.className='kind';
  kind.textContent=' · '+(row.kind==='local'?'Local':'SSH');title.append(titleLabel,kind);
  const state=document.createElement('div');state.className='worker-state';
  const status=badge('');status.setAttribute('role','status');
  const admissionLabel=uiSwitch({label:'Accept new reviews for '+row.label,checked:row.enabled,onChange:changeAdmission});
  const admission=admissionLabel.querySelector('input');admission.dataset.workerAction='admission';
  admission.title='Turn off admission to drain. Existing work is not stopped.';
  state.append(status,admissionLabel);head.append(title,state);card.append(head);
  const capacity=document.createElement('div');capacity.className='worker-capacity';
  const usageSummary=document.createElement('button');usageSummary.type='button';usageSummary.className='capacity-trigger';
  const chevron=iconSvg('chevronRight');chevron.classList.add('chev');
  const usageCount=document.createElement('strong'),used=document.createElement('small');used.textContent='Used';
  usageSummary.append(usageCount,used,chevron);
  const breakdown=document.createElement('div');breakdown.className='capacity-breakdown';
  const counts={};
  for(const key of ['running','reserved','unresolved']){counts[key]=document.createElement('span');breakdown.append(counts[key]);}
  breakdown.id='worker-usage-'+encodeURIComponent(row.id);breakdown.hidden=true;
  usageSummary.setAttribute('aria-controls',breakdown.id);
  usageSummary.setAttribute('aria-expanded','false');
  usageSummary.onclick=()=>{
    if(!live)return;
    breakdown.hidden=!breakdown.hidden;
    usageSummary.setAttribute('aria-expanded',String(!breakdown.hidden));
  };
  capacity.append(usageSummary);head.append(capacity);card.append(breakdown);
  function note(className,root=card){const p=document.createElement('p');p.className=className;root.append(p);return p;}
  const stamp=document.createElement('div');stamp.className='worker-stamp';card.append(stamp);
  const runtimeNote=note('worker-meta',stamp),contact=note('worker-meta',stamp),observed=note('worker-meta',stamp);
  const diagnostic=note('worker-diagnostic'),pinned=note('worker-note'),candidate=note('worker-note');
  const staleSettings=note('inline-message worker-stale');staleSettings.setAttribute('role','status');
  const {details:editor}=environmentDisclosure('Edit environment');
  const form=document.createElement('form');form.className='worker-form';
  const fields=environmentForm(form,row);
  const resumeLabel=row.kind==='local'?uiSwitch({label:'Also resume operator pause',visibleLabel:true,name:'resumeAdmission',checked:false}):null;
  const resume=resumeLabel?.querySelector('input');
  if(resumeLabel)form.append(resumeLabel);
  const draft=document.createElement('p');draft.className='inline-message worker-draft';draft.setAttribute('role','status');draft.hidden=true;
  const actions=document.createElement('div');actions.className='worker-actions';
  function button(key,label,action,className='btn'){
    const b=document.createElement('button');b.type=action?'button':'submit';b.className=className;
    b.dataset.workerAction=key;b.textContent=label;if(action)b.onclick=action;actions.append(b);return b;
  }
  form.append(actions);editor.append(form);card.append(draft,editor);
  const feedbackNode=environmentFeedback(card);
  const requeueSection=document.createElement('section');requeueSection.className='worker-requeue';
  const requeueButton=document.createElement('button');requeueButton.type='button';requeueButton.className='btn btn-danger';
  requeueButton.dataset.workerAction='stop-requeue';requeueButton.textContent='Stop and requeue reviews';
  const discardPending=document.createElement('button');discardPending.type='button';discardPending.className='btn';
  discardPending.dataset.workerAction='discard-local-requeue';discardPending.textContent='Discard local pending request';discardPending.hidden=true;
  const requeueResults=document.createElement('div');requeueResults.setAttribute('role','status');
  const requeueMessage=document.createElement('p');requeueMessage.className='inline-message';requeueMessage.setAttribute('role','status');requeueMessage.hidden=true;
  requeueSection.append(requeueButton,discardPending,requeueMessage,requeueResults);card.append(requeueSection);
  let live=row,testConnection,retry,approve,remove,removalHint,confirmCapacity,localConfirmation=false,confirming=false,edits=0,lastContact;
  let requeueBusy=false,requeueRefreshing=false,trackedProbe=null,notice={text:'',error:false};
  const probeCopy={
    pending:' requested; checking saved settings… If this takes too long, use Reload saved settings to allow another request; it does not cancel this one.',
    succeeded:' succeeded.',failed:' failed.',superseded:' superseded by newer settings or another request.',
  };
  // The last action and the tracked probe report independently in one message.
  function showFeedback(){
    const probe=trackedProbe?'Connection '+trackedProbe.kind+probeCopy[trackedProbe.state]:'';
    const action=probe?notice.text.replace(/[^.…!?]$/,'$&.'):notice.text;
    environmentMessage(feedbackNode,[action,probe].filter(Boolean).join(' '),
      notice.error||trackedProbe?.state==='failed'||trackedProbe?.state==='superseded');
  }
  function feedback(text,error=false){
    notice={text,error};
    if(!error&&trackedProbe?.state!=='pending')trackedProbe=null;
    showFeedback();
  }
  function showRequeueCount(targets){
    const count=Array.isArray(targets)?targets.length:null;
    requeueButton.textContent=count===null?'Stop and requeue reviews':'Stop and requeue '+count+' '+(count===1?'review':'reviews');
  }
  const requeueKey='parang.v2.environment-requeue.'+row.id;
  const legacyRequeueKey='parang.environment-requeue.'+row.id;
  const requeueUrl='/dashboard/api/environment-requeue?environmentId='+encodeURIComponent(row.id);
  let storageProblem='',storageWriteFailed=false,trustedRequest=null;
  const requeueLocks=window.navigator?.locks;
  const lockAvailable=typeof requeueLocks?.request==='function';
  const lockMessage='Cross-tab browser locking is unavailable. Stop and requeue is disabled. Use HTTPS or localhost in a browser that supports Web Locks.';
  async function withRequeueLock(action){
    if(!lockAvailable)throw new Error(lockMessage);
    return requeueLocks.request(requeueKey,{mode:'exclusive'},action);
  }
  function readPendingRequeue(){
    try{
      if(localStorage.getItem(legacyRequeueKey)!==null){storageProblem='An older browser request exists. Stop and requeue is disabled; preserve it and ask an administrator to reconcile it.';return null;}
      const raw=localStorage.getItem(requeueKey);
      if(raw===null){storageProblem=storageWriteFailed?'Browser storage cannot save requeue requests. Stop and requeue is disabled.':'';return null;}
      let value;
      try{value=JSON.parse(raw);}catch{value=null;}
      const valid=value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')==='environmentId,id,revision,targets'&&
        typeof value.id==='string'&&value.id.length>0&&value.id.length<=255&&value.environmentId===row.id&&
        Number.isSafeInteger(value.revision)&&value.revision>0&&Array.isArray(value.targets)&&value.targets.length<=1000&&
        value.targets.every(target=>target&&typeof target==='object'&&!Array.isArray(target)&&Object.keys(target).sort().join(',')==='attempt,jobId,pullRequestNumber'&&
          typeof target.jobId==='string'&&target.jobId.length>0&&target.jobId.length<=255&&Number.isSafeInteger(target.attempt)&&target.attempt>0&&
          Number.isSafeInteger(target.pullRequestNumber)&&target.pullRequestNumber>0);
      if(!valid||new Set(value.targets.map(target=>JSON.stringify([target.jobId,target.attempt]))).size!==value.targets.length){storageProblem='Stored requeue request is invalid or belongs to another worker. Submission is disabled; review browser storage before proceeding.';return null;}
      if(storageWriteFailed){if(!storageProblem)storageProblem='Browser storage cannot safely save requeue requests. Stop and requeue is disabled.';return null;}
      storageProblem='';return value;
    }catch{
      storageProblem='Browser storage is unavailable. Stop and requeue is disabled because the request cannot be safely recovered.';return null;
    }
  }
  function currentCard(revision){
    return live!==null&&environmentCards.get(row.id)?.card===card&&card.isConnected&&live.revision===revision;
  }
  async function clearMatchingRequeue(request,revision=live?.revision,requireAbsent=false){
    try{
      if(requireAbsent){
        if(!currentCard(revision))return 'stale';
        let result;
        try{result=await call('/dashboard/api/environment-requeue?operationId='+encodeURIComponent(request.id),{method:'GET'});}catch{return 'unavailable';}
        if(!result||!Object.prototype.hasOwnProperty.call(result,'operation'))return 'unavailable';
        if(result.operation!==null)return 'exists';
      }
      return await withRequeueLock(()=>{
        if(!currentCard(revision))return 'stale';
        const current=readPendingRequeue();
        if(storageProblem)return 'unavailable';
        if(!current||JSON.stringify(current)!==JSON.stringify(request))return 'changed';
        localStorage.removeItem(requeueKey);
        if(localStorage.getItem(requeueKey)!==null)throw new Error('Removal was not persisted');
        return 'removed';
      });
    }catch{storageWriteFailed=true;storageProblem=lockAvailable?'Browser storage cannot safely save requeue requests. Stop and requeue is disabled.':lockMessage;return 'unavailable';}
  }
  function revokeTrustedRequeue(request){
    if(trustedRequest===JSON.stringify(request))trustedRequest=null;
  }
  async function submitRequeue(request){
    try{
      await call('/dashboard/api/environment-requeue',jsonOptions(request));
      revokeTrustedRequeue(request);
      await clearMatchingRequeue(request);
    }catch(error){
      if(error.status===409&&error.code==='environment_requeue_rejected'){
        revokeTrustedRequeue(request);
        await clearMatchingRequeue(request);
      }
      throw error;
    }
  }
  function requeueOutcome(item){
    if(item.state==='checking')return 'Checking physical termination; not yet requeued. Reviews of this PR, including new commits, are blocked until termination is verified. If evidence is lost, the block may be indefinite.';
    if(item.state==='requeued')return 'Requeued for normal scheduling; dispatch is not confirmed.';
    switch(item.reason){
      case 'publication_pending':return 'Excluded: publication was awaiting reconciliation at exclusion; no review was replayed.';
      case 'result_unknown':return 'Excluded: execution ended, but its result is unknown; no review was replayed. Check GitHub for an existing review. Only if none was posted and repeated analysis is acceptable, use parang review retry <job-id> --ack-unknown-result '+item.attempt+'.';
      case 'completed_or_publication_owned':return 'Excluded: review completed or publication already owns this attempt.';
      case 'stale_or_publication_owned':return 'Excluded: attempt is stale or publication already owns it.';
      case 'superseded':return 'Excluded: attempt was superseded.';
      case 'superseded_or_result':return 'Excluded: attempt was superseded or produced a result.';
      default:return 'Excluded: no requeue was performed.';
    }
  }
  function showRequeueOperations(operations){
    requeueResults.replaceChildren();
    for(const operation of operations){
      const group=document.createElement('div'),heading=document.createElement('strong'),list=document.createElement('ul');
      heading.textContent='Operation '+operation.id;group.append(heading,list);
      for(const item of operation.items){const entry=document.createElement('li');entry.textContent='PR #'+item.pullRequestNumber+' · '+item.jobId+' · attempt '+item.attempt+': '+requeueOutcome(item);list.append(entry);}
      requeueResults.append(group);
    }
  }
  function operationMatchesRequest(operation,request){
    const identities=items=>items.map(({jobId,attempt,pullRequestNumber})=>JSON.stringify([jobId,attempt,pullRequestNumber])).sort();
    return operation.id===request.id&&operation.environmentId===request.environmentId&&operation.environmentRevision===request.revision&&
      JSON.stringify(identities(operation.items))===JSON.stringify(identities(request.targets));
  }
  async function refreshRequeues(){
    if(requeueRefreshing||requeueBusy)return;
    requeueRefreshing=true;showRequeueCount(null);
    const countRevision=live?.revision;
    try{
      const pending=readPendingRequeue();
      try{
        const data=await call(requeueUrl,{method:'GET'});
        if(requeueMessage.textContent.startsWith('Requeue status unavailable: '))environmentMessage(requeueMessage,'');
        if(live?.revision===countRevision)showRequeueCount(data.targets);
        if(trustedRequest){
          const trusted=JSON.parse(trustedRequest);
          if(data.operations.some(operation=>operationMatchesRequest(operation,trusted)))revokeTrustedRequeue(trusted);
        }
        showRequeueOperations(data.operations);
        if(pending){
          const current=readPendingRequeue();
          if(!current||JSON.stringify(current)!==JSON.stringify(pending))return;
          let operation=data.operations.find(operation=>operation.id===pending.id);
          if(!operation){
            const result=await call('/dashboard/api/environment-requeue?operationId='+encodeURIComponent(pending.id),{method:'GET'});
            if(!result||!Object.prototype.hasOwnProperty.call(result,'operation')||result.operation===undefined)throw new Error('Operation lookup unavailable');
            operation=result.operation;
          }
          const matches=operation&&operationMatchesRequest(operation,pending);
          if(matches)revokeTrustedRequeue(pending);
          if(!currentCard(countRevision)||JSON.stringify(readPendingRequeue())!==JSON.stringify(pending))return;
          if(operation){
            if(matches)await clearMatchingRequeue(pending,countRevision);
            else{storageWriteFailed=true;storageProblem='Stored requeue request does not match server history. Stop and requeue is disabled.';}
          }else if(trustedRequest===JSON.stringify(pending)){
            let submission;
            try{
              await withRequeueLock(()=>{
                if(!currentCard(countRevision)||trustedRequest!==JSON.stringify(pending))return;
                const current=readPendingRequeue();
                if(!current||JSON.stringify(current)!==trustedRequest)return;
                const probe=requeueKey+'.probe.'+crypto.randomUUID();
                localStorage.setItem(probe,'1');
                if(localStorage.getItem(probe)!=='1')throw new Error('Storage write failed');
                localStorage.removeItem(probe);
                if(localStorage.getItem(probe)!==null)throw new Error('Storage cleanup failed');
                if(!currentCard(countRevision)||JSON.stringify(readPendingRequeue())!==trustedRequest)return;
                submission=submitRequeue(pending);
              });
            }catch{storageWriteFailed=true;storageProblem='Browser storage cannot safely save requeue requests. Stop and requeue is disabled.';return;}
            if(submission)try{await submission;}catch(error){environmentMessage(requeueMessage,'Requeue request: '+error.message,true);}
          }else{
            storageProblem='Stored requeue request cannot be verified against server history. Stop and requeue is disabled. Preserve browser storage and ask an administrator to reconcile the operation ID before taking further action.';
            environmentMessage(requeueMessage,storageProblem,true);
          }
        }
      }catch(error){environmentMessage(requeueMessage,'Requeue status unavailable: '+error.message,true);}
    }finally{requeueRefreshing=false;if(live)updateStatus(live);}
  }
  discardPending.onclick=async()=>{
    const pending=readPendingRequeue();
    if(!live||!pending||storageProblem||!lockAvailable||requeueBusy||requeueRefreshing||confirming||trustedRequest===JSON.stringify(pending))return;
    const revision=live.revision,identity=JSON.stringify(pending);
    if(!await confirmWorkerAction(discardPending,{
      title:'Discard local pending request?',
      copy:'This removes only this browser’s saved request for operation '+pending.id+'. It does not cancel a server operation. A request still in flight could be accepted later. Verify its outcome before starting another operation.',
      confirmLabel:'Discard local request',cancelLabel:'Keep local request',
    }))return;
    if(!live||live.revision!==revision||requeueBusy||requeueRefreshing)return;
    const current=readPendingRequeue();
    if(!current||JSON.stringify(current)!==identity)return;
    requeueBusy=true;updateStatus(live);
    try{
      const outcome=await clearMatchingRequeue(pending,revision,true);
      if(outcome==='stale')throw new Error('Worker settings changed; local request retained.');
      if(outcome==='changed')throw new Error('Local request changed; it was not discarded.');
      if(outcome==='exists')throw new Error('A server operation with this ID exists; local request retained.');
      if(outcome!=='removed')throw new Error('Operation lookup or browser storage is unavailable; local request retained.');
      environmentMessage(requeueMessage,'Local pending request discarded. No server operation was cancelled.');
    }catch(error){environmentMessage(requeueMessage,'Local request retained: '+error.message,true);}
    finally{requeueBusy=false;if(live)updateStatus(live);}
  };
  requeueButton.onclick=async()=>{
    const pending=readPendingRequeue();
    if(!live||live.enabled||hasStaleSettings()||requeueBusy||requeueRefreshing||pending||storageProblem||!lockAvailable||confirming){if(live)updateStatus(live);return;}
    requeueBusy=true;requeueButton.disabled=true;environmentMessage(requeueMessage,'');
    try{
      const revision=live.revision,label=live.label;
      showRequeueCount(null);
      const snapshot=await call(requeueUrl,{method:'GET'});
      if(live?.revision===revision)showRequeueCount(snapshot.targets);
      if(!live||live.enabled||live.revision!==revision||hasStaleSettings())throw new Error('Worker settings changed. Reload before confirming.');
      if(!snapshot.targets.length){feedback('No running reviews to stop.');return;}
      const targets=snapshot.targets.map(({jobId,attempt,pullRequestNumber})=>({jobId,attempt,pullRequestNumber}));
      const descriptions=snapshot.targets.map(target=>'PR #'+target.pullRequestNumber+' · '+target.jobId+' · attempt '+target.attempt).join('\\n');
      if(!await confirmWorkerAction(requeueButton,{title:'Stop and requeue reviews on '+label+'?',copy:'Progress will be lost. Reviews of each affected PR, including new commits, are blocked until termination is verified. If evidence is lost, the block may be indefinite. Only these exact attempts are included:\\n'+descriptions,confirmLabel:'Stop and requeue'}))return;
      if(!live||live.enabled||live.revision!==revision||hasStaleSettings())throw new Error('Worker settings changed. Reload before confirming.');
      const request={id:crypto.randomUUID(),environmentId:row.id,revision,targets};
      let submission;
      try{
        const outcome=await withRequeueLock(()=>{
          if(!currentCard(revision)||live.enabled||hasStaleSettings())return 'stale';
          if(readPendingRequeue())return 'changed';
          if(storageProblem)throw new Error(storageProblem);
          try{localStorage.setItem(requeueKey,JSON.stringify(request));}catch(error){storageWriteFailed=true;throw error;}
          const saved=readPendingRequeue();
          if(!saved||JSON.stringify(saved)!==JSON.stringify(request)){storageWriteFailed=true;throw new Error('The exact requeue request could not be saved.');}
          if(!currentCard(revision)||live.enabled||hasStaleSettings())return 'saved-stale';
          trustedRequest=JSON.stringify(request);
          submission=submitRequeue(request);
          return 'saved';
        });
        if(outcome==='stale')throw new Error('Worker settings changed; no request was saved.');
        if(outcome==='changed')throw new Error('Local request changed; no request was saved.');
        if(outcome==='saved-stale')throw new Error('Worker settings changed; saved request retained without submission.');
      }catch(error){if(storageWriteFailed||!lockAvailable){storageProblem=lockAvailable?'Browser storage cannot safely save requeue requests. Stop and requeue is disabled.':lockMessage;}throw error;}
      await submission;
    }catch(error){environmentMessage(requeueMessage,'Requeue request: '+error.message,true);}
    finally{requeueBusy=false;if(live)updateStatus(live);if(!readPendingRequeue())void refreshRequeues();}
  };
  const occupied=()=>live.running+live.reserved+live.unresolved;
  let settingsConflict=false;
  const hasStaleSettings=()=>live!==null&&(settingsConflict||live.revision!==row.revision);
  function showNote(node,text){
    node.hidden=!text;
    if(node.textContent!==text)node.textContent=text;
  }
  function availability(control,disabled,hidden=false,wrapper=control){
    const apply=()=>{wrapper.hidden=hidden;control.disabled=disabled;};
    if((disabled||hidden)&&document.activeElement===control){
      control.setAttribute('aria-disabled','true');control.onblur=apply;
    }else{
      control.removeAttribute('aria-disabled');control.onblur=null;apply();
    }
  }
  function syncAdmission(){
    if(live)admission.checked=live.enabled;
    availability(admission,!live||hasStaleSettings()||environmentPending.has(row.id)||environmentDirty.has(row.id));
  }
  function updateStatus(current){
    reconcileProbe(current);
    if(live&&live.revision!==current.revision)showRequeueCount(null);
    live=current;
    if(titleLabel.textContent!==live.label){
      titleLabel.textContent=live.label;admission.setAttribute('aria-label','Accept new reviews for '+live.label);
    }
    const labels={ready:'Ready',offline:'Offline',blocked:'Blocked',reconciling:'Reconciling'};
    const label=Object.hasOwn(labels,live.status)?labels[live.status]:'Unknown state';
    const draining=occupied()>0&&(occupied()>live.configuredLanes||!live.enabled);
    const statusText=(live.enabled?label:'Disabled')+(draining?' · draining':'');
    const tone=draining?'warn':!live.enabled?'neutral':live.status==='ready'?'ok':live.status==='blocked'?'danger':'warn';
    if(status.textContent!==statusText)status.textContent=statusText;
    status.className='badge tone-'+tone;
    // Only the server decides that an idle disabled SSH worker is deliberately unmonitored.
    // Local heartbeat loss and fresh failed observations remain a runtime report.
    const unmonitored=!live.enabled&&live.kind==='ssh'&&live.status==='offline'&&live.diagnostic===${JSON.stringify(SSH_DISABLED_IDLE_DIAGNOSTIC)};
    showNote(observed,live.enabled||unmonitored?'':'Runtime: '+label);
    const occupiedText=occupied()+'/'+live.configuredLanes;
    if(usageCount.textContent!==occupiedText)usageCount.textContent=occupiedText;
    for(const key of Object.keys(counts)){
      const count=key[0].toUpperCase()+key.slice(1)+': '+live[key];
      if(counts[key].textContent!==count)counts[key].textContent=count;
    }
    const mode=live.effectiveExecutionMode==='wsl'?'WSL':live.effectiveExecutionMode==='native'?'Native Linux':'';
    showNote(runtimeNote,mode?'Detected: '+mode+(live.effectiveWslDistribution?' ('+live.effectiveWslDistribution+')':''):'');
    if(live.lastContact!==lastContact){
      lastContact=live.lastContact;
      const time=uiTime(lastContact);contact.hidden=!time;contact.replaceChildren();
      if(time)contact.append('Last contact: ',time);
    }
    showNote(diagnostic,live.diagnostic??'');
    showNote(pinned,live.pinnedHostKey?'Pinned host key: '+live.pinnedHostKey.fingerprint:'');
    showNote(candidate,live.hostKeyCandidate?'Unverified host key: '+live.hostKeyCandidate.fingerprint:'');
    const stale=hasStaleSettings();
    environmentMessage(staleSettings,stale?'Saved settings changed. Reload saved settings before taking worker actions.':'');
    availability(save,stale);
    if(approve){
      availability(testConnection,stale||trackedProbe?.state==='pending');
      availability(retry,stale||trackedProbe?.state==='pending');
      availability(approve,stale||!live.hostKeyCandidate,!live.hostKeyCandidate);
    }
    if(confirmCapacity){
      availability(confirmCapacity,stale||!localConfirmation,!localConfirmation);
      availability(resume,false,!localConfirmation&&!resume.checked,resumeLabel);
    }
    const pending=readPendingRequeue();
    if(storageProblem||(!lockAvailable&&(!live.enabled||pending)))environmentMessage(requeueMessage,storageProblem||lockMessage,true);
    else if(requeueMessage.textContent===lockMessage)environmentMessage(requeueMessage,'');
    availability(requeueButton,stale||requeueBusy||requeueRefreshing||!!pending||!!storageProblem||!lockAvailable||environmentPending.has(row.id),live.enabled);
    availability(discardPending,requeueBusy||requeueRefreshing||confirming||!!storageProblem||!lockAvailable,!pending||trustedRequest===JSON.stringify(pending));
    syncAdmission();syncRemoval();
  }
  // Remove stays focusable while blocked (aria-disabled, never native disabled) so every reason can be explained.
  function removalReasons(){
    const reasons=[];
    const valid=typeof live.hasHeldWorktrees==='boolean'&&[live.running,live.reserved,live.unresolved].every(count=>Number.isSafeInteger(count)&&count>=0);
    if(environmentReadFailed||!valid)reasons.push('Worker status is unavailable. Refresh workers to check again.');
    if(hasStaleSettings())reasons.push('Settings changed. Reload saved settings.');
    if(environmentPending.has(row.id))reasons.push('A worker request is in progress. Wait for it to finish.');
    if(!environmentReadFailed&&valid){
      if(occupied()>0)reasons.push('Work is still assigned. Turn off admission and wait for running, reserved, and unresolved work to finish.');
      if(live.hasHeldWorktrees)reasons.push('Worktrees are still held. Check them with parang worktree list and resolve them before removing this worker.');
    }
    return reasons;
  }
  function placeRemovalHint(){
    removalHint.style.removeProperty('--hint-shift');removalHint.dataset.side='top';
    if(typeof removalHint.getBoundingClientRect!=='function')return;
    const box=removalHint.getBoundingClientRect(),margin=8,width=document.documentElement.clientWidth||window.innerWidth;
    if(!box.width)return;
    if(box.top<margin)removalHint.dataset.side='bottom';
    const shift=box.left<margin?margin-box.left:box.right>width-margin?width-margin-box.right:0;
    if(shift)removalHint.style.setProperty('--hint-shift',Math.round(shift)+'px');
  }
  function showRemovalHint(){
    if(!remove||remove.getAttribute('aria-disabled')!=='true'||!removalHint.hidden)return;
    removalHint.hidden=false;placeRemovalHint();
  }
  function hideRemovalHint(){if(removalHint)removalHint.hidden=true;}
  function syncRemoval(){
    if(!remove)return;
    if(!live){hideRemovalHint();remove.removeAttribute('aria-describedby');return;}
    const reasons=removalReasons();
    if(!reasons.length){
      hideRemovalHint();remove.removeAttribute('aria-describedby');remove.removeAttribute('aria-disabled');return;
    }
    const text=reasons.join(' ');
    if(removalHint.textContent!==text)removalHint.textContent=text;
    remove.setAttribute('aria-disabled','true');remove.setAttribute('aria-describedby',removalHint.id);
    if(!removalHint.hidden)placeRemovalHint();
  }
  function syncPending(){syncAdmission();syncRemoval();}
  function syncDraft(){
    const settingsChanged=Object.keys(environmentPatch(fields,row)).length>0;
    draft.hidden=!settingsChanged&&!resume?.checked;
    const text=settingsChanged?'Unsaved draft. Save or reload settings before changing admission.':'The resume choice applies only when you confirm local capacity.';
    if(!draft.hidden&&draft.textContent!==text)draft.textContent=text;
    environmentDraft(row.id,!draft.hidden);syncAdmission();
  }
  form.oninput=()=>{
    if(!live)return;
    edits++;syncDraft();
    if(resume&&!localConfirmation)availability(resume,false,!resume.checked,resumeLabel);
  };
  function mutate(action,extra,apply){
    if(!live||hasStaleSettings()||((action==='test'||action==='retry')&&trackedProbe?.state==='pending'))return;
    return environmentMutation({action,id:row.id,expectedRevision:row.revision,...extra},row.id,feedback,result=>{
      if(!live)return;
      if(result.environment?.id===row.id){
        row=result.environment;
        updateStatus(row.revision>=live.revision?row:live);
      }
      apply?.();syncDraft();
    });
  }
  const save=button('save','Save settings',null,'btn btn-primary');
  // A focused stale Save remains enabled for focus, but must not trigger native validation.
  save.onclick=event=>{if(!live||hasStaleSettings())event.preventDefault();};
  form.onsubmit=event=>{
    event.preventDefault();
    if(!live||hasStaleSettings()||environmentPending.has(row.id))return;
    const patch=environmentPatch(fields,row);
    if(!Object.keys(patch).length){feedback('No settings changed.');return;}
    return mutate('update',{patch});
  };
  function changeAdmission(enabled){
    syncAdmission();
    if(!live||hasStaleSettings()||environmentPending.has(row.id)||confirming)return;
    if(environmentDirty.has(row.id)){feedback('Save or reload the draft before changing admission.',true);return;}
    if(enabled===live.enabled)return;
    return mutate('update',{patch:{enabled}});
  }
  async function confirmWorkerAction(trigger,options){
    if(confirming)return false;
    confirming=true;
    try{return await confirmDialog({...options,trigger,fallback:()=>card.isConnected?card:$('refresh-environments')});}
    finally{confirming=false;}
  }
  const reload=button('reload','Reload saved settings',async()=>{
    if(environmentPending.has(row.id)||confirming)return;
    const edit=edits;
    if(environmentDirty.has(row.id)&&!await confirmWorkerAction(reload,{
      title:'Discard unsaved worker edits?',copy:'Unsaved changes for '+row.label+' will be discarded.',
      confirmLabel:'Discard edits',cancelLabel:'Keep editing',
    }))return;
    if(environmentPending.has(row.id)||edit!==edits)return;
    if(!live){discardEnvironmentCard(row.id,card);return;}
    trackedProbe=null;
    updateStatus(live);
    environmentReloads.set(row.id,{feedback,apply:()=>{
      if(edit===edits)return true;
      feedback('New edits were made during reload. Draft retained.',true);
      return false;
    }});
    feedback('Reloading saved settings…');
    return refreshEnvironments(true);
  });
  if(resume){
    confirmCapacity=button('confirm','Confirm local capacity',()=>{
      if(!live||hasStaleSettings()||!localConfirmation||!fields.laneLimit.reportValidity()||!fields.priority.reportValidity())return;
      const {laneLimit,priority}=environmentValues(fields);
      const resumeAdmission=resume.checked;
      return mutate('confirm-local',{laneLimit,priority,resumeAdmission},()=>{
        localConfirmation=false;resume.checked=false;
        updateStatus(live);
      });
    });
  }
  if(row.kind==='ssh'){
    testConnection=button('test','Test connection',()=>mutate('test'));
    retry=button('retry','Retry',()=>mutate('retry'));
    approve=button('approve','Approve host key',async()=>{
      if(!live?.hostKeyCandidate||hasStaleSettings()||environmentPending.has(row.id))return;
      const {fingerprint}=live.hostKeyCandidate,revision=row.revision;
      if(!await confirmWorkerAction(approve,{
        title:'Approve host key for '+row.label+'?',
        copy:'Verify this fingerprint independently before allowing SSH authentication: '+fingerprint,
        confirmLabel:'Approve host key',
      }))return;
      if(live?.hostKeyCandidate?.fingerprint!==fingerprint||live.revision!==revision||row.revision!==revision){
        if(live)feedback('The host key or saved settings changed. Review the current fingerprint before approving.',true);
        return;
      }
      return mutate('approve-host-key',{fingerprint});
    });
    remove=button('remove','Remove',async()=>{
      if(!live)return;
      syncRemoval();
      // A blocked activation (mouse, keyboard or touch) only explains why.
      if(remove.getAttribute('aria-disabled')==='true'){showRemovalHint();return;}
      const revision=row.revision;
      if(!await confirmWorkerAction(remove,{
        title:'Remove '+row.label+'?',copy:'This removes the worker from the registry. Existing or unresolved work and held worktrees prevent removal.',
        confirmLabel:'Remove worker',
      }))return;
      if(!live)return;
      // Re-check against the latest read: anything that appeared while the confirmation was open cancels the request.
      if(removalReasons().length||environmentCards.get(row.id)?.card!==card||live.revision!==revision||row.revision!==revision){
        syncRemoval();
        feedback('Worker status or saved settings changed. Review the current worker before removing it.',true);
        return;
      }
      return mutate('remove');
    },'btn btn-danger');
    const removal=document.createElement('span');removal.className='worker-removal';
    removalHint=document.createElement('span');removalHint.className='worker-hint';
    removalHint.id='worker-remove-hint-'+encodeURIComponent(row.id);removalHint.setAttribute('role','tooltip');removalHint.hidden=true;
    remove.replaceWith(removal);removal.append(remove,removalHint);
    const hoverStart=event=>{if(event.pointerType!=='touch')showRemovalHint();};
    const hoverEnd=event=>{if(event.pointerType!=='touch'&&document.activeElement!==remove)hideRemovalHint();};
    remove.addEventListener('pointerenter',hoverStart);remove.addEventListener('mouseenter',hoverStart);
    remove.addEventListener('pointerleave',hoverEnd);remove.addEventListener('mouseleave',hoverEnd);
    remove.addEventListener('focus',showRemovalHint);remove.addEventListener('blur',hideRemovalHint);
  }
  function markRemoved(){
    live=null;trackedProbe=null;environmentReloads.delete(row.id);
    environmentMessage(staleSettings,'');
    feedback('Worker removed. Settings are shown for reference only.');
    capacity.hidden=true;breakdown.hidden=true;usageSummary.disabled=true;usageSummary.setAttribute('aria-expanded','false');
    stamp.hidden=true;requeueButton.hidden=true;requeueButton.disabled=true;discardPending.hidden=true;discardPending.disabled=true;
    for(const node of [diagnostic,pinned,candidate])showNote(node,'');
    status.textContent='Removed';status.className='badge tone-neutral';
    if(!draft.hidden)draft.textContent='Unsaved draft retained. This worker no longer exists.';
    reload.textContent='Discard removed worker settings';
    syncAdmission();syncRemoval();
    for(const control of form.querySelectorAll('input,select,button'))if(control!==reload){
      if(control===document.activeElement&&control.matches('input:not([type=checkbox])'))control.readOnly=true;
      availability(control,true,control.hidden);
    }
  }
  function reconcileProbe(current){
    if(!trackedProbe||trackedProbe.state==='superseded')return;
    const probe=current.probe;
    if(current.revision!==trackedProbe.revision||(probe&&probe.generation>trackedProbe.generation)){
      if(trackedProbe.state==='pending')trackedProbe.state='superseded';else trackedProbe=null;
    }else if(trackedProbe.state==='pending'&&probe&&probe.generation===trackedProbe.generation&&probe.kind===trackedProbe.kind){
      trackedProbe.state=probe.state;
    }
    showFeedback();
  }
  function update(current,nextHold,load,reloading=false){
    if(current.revision<row.revision||current.revision<live.revision)return;
    reconcileProbe(current);
    localConfirmation=nextHold.reasons.includes('local_confirmation');
    if(load&&(!settingsConflict||current.revision>row.revision)){
      settingsConflict=false;
      row=current;
      for(const key of ['label','laneLimit','priority']){
        if(fields[key].value!==String(row[key]))fields[key].value=row[key];
      }
      if(fields.host){
        for(const [key] of environmentConnectionFields){
          const value=String(row.connection?.[key]??'');
          if(fields[key].value!==value)fields[key].value=value;
        }
        const mode=row.connection?.executionMode??'auto';
        if(fields.executionMode.value!==mode)fields.executionMode.value=mode;
      }
      if(reloading&&resume)resume.checked=false;
      syncDraft();
      if(reloading)feedback('Saved settings reloaded.');
    }else if(reloading)feedback('');
    updateStatus(current);
  }
  update(row,hold,false);
  return {card,update,markRemoved,syncPending,syncRemoval,refreshRequeues,trackProbe(kind,revision,generation){
      trackedProbe={kind,revision,generation,state:'pending'};
      feedback('');
      if(live){reconcileProbe(live);updateStatus(live);}
    },markSettingsConflict(){settingsConflict=true;updateStatus(live);},
    get confirming(){return confirming;},get removed(){return !live;}};
}
function renderEnvironments(value,activeId){
  const root=$('environments'),ids=new Set(value.environments.map(row=>row.id));
  for(const [id,record] of environmentCards){
    if(ids.has(id)||record.removed)continue;
    if(environmentDirty.has(id)||record.card.contains(document.activeElement)||environmentReloads.has(id)||record.confirming||
        (id!==activeId&&environmentPending.has(id)))record.markRemoved();
    else discardEnvironmentCard(id,record.card);
  }
  for(const [index,row] of value.environments.entries()){
    const record=environmentCards.get(row.id),active=row.id===activeId;
    if(record?.removed)continue;
    const hold=row.kind==='local'?value.admissionHold:{reasons:[]};
    if(record){
      const intent=active||!environmentPending.has(row.id)?environmentReloads.get(row.id):undefined;
      if(intent)environmentReloads.delete(row.id);
      const reloading=intent?.apply()===true;
      const load=reloading||(!intent&&!environmentDirty.has(row.id)&&!record.confirming&&
        !record.card.contains(document.activeElement)&&(active||!environmentPending.has(row.id)));
      record.update(row,hold,load,reloading);
    }else{
      const nextRecord=renderEnvironment(row,hold);
      const next=value.environments.slice(index+1).find(candidate=>environmentCards.has(candidate.id));
      root.insertBefore(nextRecord.card,next?environmentCards.get(next.id).card:null);
      environmentCards.set(row.id,nextRecord);
    }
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
    environmentReadFailed=false;
    renderEnvironments(value,activeId);
    for(const record of environmentCards.values())if(!record.removed){record.syncRemoval();void record.refreshRequeues();}
  }catch(error){
    if(sequence!==environmentSequence)return;
    environmentReadFailed=true;
    for(const record of environmentCards.values())record.syncRemoval();
    $('environment-summary').textContent='Review capacity unavailable';
    for(const [id,intent] of environmentReloads)if(!environmentPending.has(id)){
      intent.feedback(error.message+'. Draft retained; reload still pending.',true);
    }
    environmentMessage($('environment-message'),error.message+'. Displayed worker status may be stale.',true);
  }finally{if(environmentInFlight===sequence)environmentInFlight=0;}
}
function manageWorkers(){
  history.replaceState(null,'','#repositories/review-compute-environments');
  selectTab('repositories',false);jumpSettings('review-compute-environments');
}
$('manage-workers').onclick=event=>{event.preventDefault();manageWorkers();};
const refreshWorkers=$('refresh-environments');refreshWorkers.append(iconSvg('refresh'));
refreshWorkers.onclick=()=>refreshEnvironments(true);
const environmentAdd=$('environment-add'),environmentAddFields=environmentForm(environmentAdd,null);
const addActions=document.createElement('div');addActions.className='worker-actions';
const addWorker=document.createElement('button');addWorker.type='submit';addWorker.className='btn btn-primary';addWorker.textContent='Add SSH environment';addActions.append(addWorker);environmentAdd.append(addActions);
const addFeedback=(text,error)=>environmentMessage($('environment-add-feedback'),text,error);
environmentAdd.onsubmit=event=>{
  event.preventDefault();
  const input=environmentValues(environmentAddFields),submitted=JSON.stringify(input);
  return environmentMutation({action:'add',input},'$add',addFeedback,()=>{
    if(JSON.stringify(environmentValues(environmentAddFields))===submitted)environmentAdd.reset();
  });
};
void refreshEnvironments();setInterval(()=>void refreshEnvironments(),5000);
`;
