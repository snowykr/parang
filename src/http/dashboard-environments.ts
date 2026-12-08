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

export const dashboardEnvironmentsHtml = `<section id="review-compute-environments" tabindex="-1" aria-labelledby="environments-title"><div class="section-head"><h2 id="environments-title">Review compute environments</h2><button class="secondary" id="refresh-environments" type="button">Refresh workers</button></div><p class="inline-message">One lane runs one whole review. Zero drains new starts; edits never cancel existing work. Offline limits are saved, not available capacity.</p><p id="environment-hold" class="inline-message" role="status"></p><p id="environment-message" class="inline-message" role="status" aria-live="polite"></p><p id="environment-draft" class="inline-message" role="status"></p><div id="environments"></div><div class="section-head"><h3>Add SSH environment</h3></div><form id="environment-add" class="panel"></form></section>`;

export const dashboardEnvironmentsScript = `
let environmentSequence=0,environmentEditing=false,environmentEditSequence=0,environmentInFlight=0;const environmentDirty=new Set();
function environmentSummary(value){const sum=key=>value.environments.reduce((total,row)=>total+row[key],0);return 'Review lanes: '+sum('onlineLanes')+' online / '+sum('configuredLanes')+' configured · '+sum('running')+' running · '+sum('availableLanes')+' available · '+sum('reserved')+' reserved · '+sum('unresolved')+' unresolved'+(value.admissionHold?.held?' · admission held: '+value.admissionHold.reasons.join(', '):'')}
function environmentField(form,name,label,value,type='text',min,max){const wrap=document.createElement('label');wrap.className='form-label';wrap.textContent=label;const input=document.createElement('input');input.className='field';input.name=name;input.type=type;if(type==='checkbox')input.checked=value;else input.value=value??'';if(min!==undefined)input.min=String(min);if(max!==undefined)input.max=String(max);if(type==='number')input.step='1';wrap.append(input);form.append(wrap);return input}
function environmentForm(form,row){const fields={};fields.label=environmentField(form,'label','Label',row?.label??'');fields.laneLimit=environmentField(form,'laneLimit','Configured lanes (0–32)',row?.laneLimit??3,'number',0,32);fields.priority=environmentField(form,'priority','Dispatch priority (-100–100)',row?.priority??0,'number',-100,100);fields.enabled=environmentField(form,'enabled','Enabled',row?.enabled??true,'checkbox');if(row?.kind!=='local'){const c=row?.connection??{};for(const [key,label] of [['host','SSH host or alias'],['user','SSH user (optional)'],['port','SSH port (optional)'],['wslDistribution','WSL distribution (optional)'],['entrypoint','Entrypoint (optional)'],['runtimePath','Runtime path (optional)'],['workspaceRoot','Workspace root (optional)'],['cacheRoot','Cache root (optional)']])fields[key]=environmentField(form,key,label,c[key]??'');const label=document.createElement('label');label.className='form-label';label.textContent='Execution mode';const select=document.createElement('select');select.name='executionMode';select.className='field';for(const [value,text] of [['auto','Auto'],['native','Native Linux'],['wsl','WSL']]){const option=document.createElement('option');option.value=value;option.textContent=text;option.selected=(c.executionMode??'auto')===value;select.append(option)}label.append(select);form.append(label);fields.executionMode=select}return fields}
function environmentValues(fields,originalConnection){const value={label:fields.label.value,laneLimit:fields.laneLimit.value.trim()===''?NaN:Number(fields.laneLimit.value),priority:fields.priority.value.trim()===''?NaN:Number(fields.priority.value),enabled:fields.enabled.checked};if(fields.host){const connection={host:fields.host.value,executionMode:fields.executionMode.value};for(const key of ['user','wslDistribution','entrypoint','runtimePath','workspaceRoot','cacheRoot'])if(fields[key].value!=='')connection[key]=fields[key].value;else if(originalConnection?.[key]!==undefined)connection[key]=null;if(fields.port.value!=='')connection.port=Number(fields.port.value);else if(originalConnection?.port!==undefined)connection.port=null;value.connection=connection}return value}
async function environmentMutation(value,editedId){environmentSequence++;const editSequence=environmentEditSequence;try{const result=await call('/dashboard/api/environments',jsonOptions(value));if(editedId&&editSequence===environmentEditSequence)environmentDirty.delete(editedId);environmentEditing=environmentDirty.size>0;say($('environment-message'),result.status??'Worker settings saved.');await refreshEnvironments(true);return true}catch(error){say($('environment-message'),error.message,true);return false}}
function renderEnvironment(row,hold){const card=document.createElement('article');card.className='panel';const title=document.createElement('h3');title.textContent=row.label+' · '+(row.kind==='local'?'Local':'SSH');card.append(title);const info=document.createElement('p');const occupied=row.running+row.reserved+row.unresolved,draining=occupied>0&&(occupied>row.laneLimit||!row.enabled||row.laneLimit===0);info.textContent=(row.enabled?'Enabled':'Disabled')+' · '+row.status+(draining?' · draining':'')+' · requested mode '+(row.kind==='local'?'Native Linux':row.connection?.executionMode??'auto')+' · detected '+(row.effectiveExecutionMode??'not verified')+(row.effectiveWslDistribution?' ('+row.effectiveWslDistribution+')':'')+' · priority '+row.priority+' · '+row.configuredLanes+' configured / '+row.onlineLanes+' ready / '+row.availableLanes+' available · '+row.running+' running / '+row.reserved+' reserved / '+row.unresolved+' unresolved · Last contact: '+(row.lastContact?new Date(row.lastContact).toLocaleString():'never');card.append(info);if(row.diagnostic){const note=document.createElement('p');note.textContent=row.diagnostic;card.append(note)}if(row.pinnedHostKey){const key=document.createElement('p');key.textContent='Pinned host key: '+row.pinnedHostKey.fingerprint;card.append(key)}const form=document.createElement('form');form.className='form-grid';const fields=environmentForm(form,row);form.oninput=()=>{environmentDirty.add(row.id);environmentEditSequence++;environmentEditing=true};const actions=document.createElement('div');actions.className='card-actions wide';function button(label,action,danger=false){const b=document.createElement('button');b.type='button';b.className=danger?'danger':'secondary';b.textContent=label;b.onclick=action;actions.append(b);return b}const save=button('Save',()=>form.requestSubmit());form.onsubmit=async event=>{event.preventDefault();save.disabled=true;try{await environmentMutation({action:'update',id:row.id,expectedRevision:row.revision,patch:environmentValues(fields,row.connection)},row.id)}finally{save.disabled=false}};button(row.enabled?'Disable / drain':'Enable',()=>environmentMutation({action:'update',id:row.id,expectedRevision:row.revision,patch:{enabled:!row.enabled}}));button('Reload saved settings',()=>{if(!environmentEditing||window.confirm('Discard unsaved worker edits?')){environmentDirty.clear();environmentEditing=false;void refreshEnvironments(true)}});if(row.kind==='local'){if(hold.reasons.includes('local_confirmation')){const resume=environmentField(form,'resumeAdmission','Also resume operator pause',false,'checkbox');button('Confirm local capacity',()=>environmentMutation({action:'confirm-local',id:'local',expectedRevision:row.revision,laneLimit:environmentValues(fields).laneLimit,priority:environmentValues(fields).priority,resumeAdmission:resume.checked},row.id))}}else{button('Test connection',()=>environmentMutation({action:'test',id:row.id,expectedRevision:row.revision}));button('Retry',()=>environmentMutation({action:'retry',id:row.id,expectedRevision:row.revision}));if(row.hostKeyCandidate){const candidate=document.createElement('p');candidate.textContent='Unverified host key: '+row.hostKeyCandidate.fingerprint;card.append(candidate);button('Approve host key',()=>{if(window.confirm('Verify this fingerprint independently before allowing SSH authentication: '+row.hostKeyCandidate.fingerprint))return environmentMutation({action:'approve-host-key',id:row.id,expectedRevision:row.revision,fingerprint:row.hostKeyCandidate.fingerprint})})}const remove=button('Remove',()=>{if(window.confirm('Remove '+row.label+'? Existing or unresolved work and held worktrees prevent removal.'))return environmentMutation({action:'remove',id:row.id,expectedRevision:row.revision})},true);remove.disabled=row.running+row.reserved+row.unresolved>0}form.append(actions);card.append(form);return card}
async function refreshEnvironments(force=false){if(!force&&environmentInFlight)return;const sequence=++environmentSequence;environmentInFlight=sequence;try{const value=await call('/dashboard/api/environments',{method:'GET'});if(sequence!==environmentSequence)return;$('environment-summary').textContent=environmentSummary(value);$('environment-hold').textContent=value.admissionHold.held?'Admission held: '+value.admissionHold.reasons.join(', ')+'. Saved limits are unchanged.':'';$('environment-draft').textContent=environmentEditing?'Capacity totals are current; worker cards remain unchanged while there are unsaved edits.':'';if(environmentEditing||(!force&&state.busy))return;$('environments').replaceChildren(...value.environments.map(row=>renderEnvironment(row,value.admissionHold)))}catch(error){if(sequence===environmentSequence){say($('environment-message'),error.message+'. Displayed worker status may be stale.',true);$('environment-summary').textContent='Review capacity unavailable'}}finally{if(environmentInFlight===sequence)environmentInFlight=0}}
function manageWorkers(){selectTab('repositories');history.replaceState(null,'','#repositories/review-compute-environments');const section=$('review-compute-environments');section.focus();section.scrollIntoView({block:'start'})}
$('manage-workers').onclick=event=>{event.preventDefault();manageWorkers()};$('refresh-environments').onclick=()=>refreshEnvironments();
const environmentAdd=$('environment-add'),environmentAddFields=environmentForm(environmentAdd,null);environmentAdd.classList.add('form-grid');environmentAdd.oninput=()=>{environmentDirty.add('$add');environmentEditSequence++;environmentEditing=true};const addWorker=document.createElement('button');addWorker.type='submit';addWorker.className='primary';addWorker.textContent='Add SSH environment';environmentAdd.append(addWorker);environmentAdd.onsubmit=async event=>{event.preventDefault();addWorker.disabled=true;try{if(await environmentMutation({action:'add',input:environmentValues(environmentAddFields)},'$add')){if(!environmentDirty.has('$add'))environmentAdd.reset()}}finally{addWorker.disabled=false}};
void refreshEnvironments();setInterval(()=>void refreshEnvironments(),5000);
`;
