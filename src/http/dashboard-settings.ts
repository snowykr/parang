/** Frontend-only dashboard asset; assembled into the single page script. */
export const dashboardSettingsScript = String.raw`
for(const summary of document.querySelectorAll('.add-card > summary')){
  const chevron=iconSvg('chevronRight');chevron.classList.add('chev');summary.prepend(chevron);
}
function rows(value){
  if(Array.isArray(value))return value;
  if(value&&Array.isArray(value.repositories))return value.repositories;
  return [];
}
const repositoryCards=new Map();
let repositoryRefreshSequence=0;
const repositoryPolicyLabels={
  enabled:'Automatic reviews',requirePassedCi:'Require passed CI',useWebhook:'Webhook',
  autoSelfReview:'Auto self-review',prNotices:'PR notices',
};
function repositoryPolicyValues(repo){
  return {
    enabled:repo.enabled!==false,requirePassedCi:repo.requirePassedCi!==false,useWebhook:repo.useWebhook===true,
    autoSelfReview:repo.autoSelfReview===true,prNotices:repo.prNotices!==false,
    ciSource:repo.ciSource||'rest_check_runs',requiredCiChecks:(repo.requiredCiChecks||[]).join('\n'),
  };
}
function repositorySaveMessage(key,value,result){
  if(key==='enabled')return value?'Automatic reviews on.':'Automatic reviews off. Queued and running reviews continue.';
  if(key==='useWebhook')return result.status==='pending'?'Webhook change is converging; polling remains active.':value?'Webhook acceleration enabled.':'Polling-only mode enabled.';
  if(key==='autoSelfReview')return value?'Auto self-review on. New self reviews also require Automatic reviews.':'Auto self-review off. Already admitted queued and running reviews, including retries, continue.';
  if(key==='prNotices')return value?'PR notices on. Parang comments on a waiting pull request whose CI failed or that has a merge conflict.':'PR notices off. Existing comments stay as they are; reviews are unchanged.';
  return result.reviewsRequeued?'Saved. Reviews queued or running under the previous settings were queued again under the new settings.':'Saved.';
}
function renderRepository(repository,status){
  const id=String(repository.id),saved=repositoryPolicyValues(repository),pending=new Set();
  let present=true,removing=false,label='',shownChecks=saved.requiredCiChecks;
  let managed=repository.managed===true,managementRevision=repository.managementRevision;
  let diagnosticsSignature;
  const card=document.createElement('details');card.className='repo-card';
  const summary=document.createElement('summary'),chevron=iconSvg('chevronRight');
  chevron.classList.add('chev');
  const name=document.createElement('span');name.className='repo-title repo-name';
  const managementState=document.createElement('span');managementState.className='repo-management-state';
  const policy=document.createElement('span');policy.className='repo-summary';
  summary.append(chevron,name,managementState,policy);
  const body=document.createElement('div');body.className='repo-body';
  const management=document.createElement('div');management.className='repo-management';
  const managementControl=uiSwitch({label:'Managed',checked:managed,visibleLabel:true,onChange:changeManagement});
  const managementInput=managementControl.querySelector('input');managementInput.dataset.managed='true';managementInput.dataset.repositoryId=id;
  const managementHelp=document.createElement('p');managementHelp.textContent='Pause management to stop new work and claims. Work already running and publication may continue to drain. Saved review preferences are unchanged.';
  management.append(managementControl,managementHelp);
  const grid=document.createElement('div');grid.className='policy-grid';
  const fields=document.createElement('div');fields.className='form-grid';
  const diagnostics=document.createElement('div');diagnostics.hidden=true;
  const actions=document.createElement('div');actions.className='repo-actions';
  const remove=document.createElement('button');remove.type='button';remove.className='btn btn-danger btn-compact';remove.textContent='Remove';
  actions.append(remove);body.append(diagnostics,management,grid,fields,actions);card.append(summary,body);
  const switches={};
  for(const [key,text] of Object.entries(repositoryPolicyLabels)){
    const control=uiSwitch({label:text,checked:saved[key],visibleLabel:true,onChange:(value,input)=>save(key,value,input)});
    const input=control.querySelector('input');input.dataset[key]='true';input.dataset.repositoryId=id;
    switches[key]=input;grid.append(control);
  }
  const ci=document.createElement('select');ci.className='select';ci.dataset.ciSource='true';
  for(const [value,text] of [['rest_check_runs','REST check runs'],['graphql_status_check_rollup','GraphQL status rollup']]){
    const option=document.createElement('option');option.value=value;option.textContent=text;ci.append(option);
  }
  ci.value=saved.ciSource;ci.onchange=()=>save('ciSource',ci.value,ci);
  const checks=document.createElement('textarea');checks.className='field';checks.rows=2;
  checks.placeholder='One check name per line';checks.dataset.requiredCiChecks='true';checks.value=shownChecks;
  checks.onchange=()=>save('requiredCiChecks',checks.value.split('\n').map(check=>check.trim()).filter(Boolean),checks);
  for(const [caption,control] of [['CI source',ci],['Required checks',checks]]){
    const field=document.createElement('label');field.className='form-label';field.append(caption,control);fields.append(field);
  }
  function showManagementState(){
    card.dataset.paused=String(!managed);
    managementState.textContent=managed?'Managed':'Paused';
  }
  async function changeManagement(value,input){
    input.checked=managed;
    if(!present||removing||pending.has('managed')||!Number.isSafeInteger(managementRevision))return;
    pending.add('managed');input.setAttribute('aria-disabled','true');input.setAttribute('aria-busy','true');
    ++repositoryRefreshSequence;
    try{
      const result=await call('/dashboard/api/repositories/management',jsonOptions({repositoryId:id,managed:value,expectedRevision:managementRevision}));
      managed=result.managed;managementRevision=result.revision;input.checked=managed;showManagementState();
      say($('repository-message'),managed?'Management resumed.':'Management paused. Running work and publication may continue to drain.');
    }catch(error){
      if(error.code==='management_conflict')managementRevision=undefined;
      say($('repository-message'),error.message,true);
    }finally{pending.delete('managed');input.setAttribute('aria-disabled',String(!Number.isSafeInteger(managementRevision)));input.removeAttribute('aria-busy');}
    await refreshRepositories();
  }
  function setControl(key,input){
    if(key in switches)input.checked=saved[key];
    else if(key==='requiredCiChecks')shownChecks=input.value=saved[key];
    else input.value=saved[key];
  }
  async function save(key,value,input){
    if(pending.has(key))return;
    if(!present||removing){if(key!=='requiredCiChecks')setControl(key,input);return;}
    pending.add(key);input.disabled=true;
    const endpoint=key==='useWebhook'?'/dashboard/api/repositories/use-webhook':'/dashboard/api/repositories/settings';
    try{
      const result=await call(endpoint,jsonOptions({repositoryId:id,[key]:value}));
      saved[key]=key==='requiredCiChecks'?value.join('\n'):value;
      setControl(key,input);
      say($('repository-message'),repositorySaveMessage(key,value,result));
    }catch(error){
      setControl(key,input);
      say($('repository-message'),error.message,true);
      return;
    }finally{pending.delete(key);input.disabled=false;}
    await refreshRepositories();
  }
  remove.onclick=async()=>{
    if(!present||removing)return;
    if(pending.size){say($('repository-message'),'Settings are still saving. Wait before removing this repository.',true);return;}
    removing=true;remove.disabled=true;
    try{
      await call('/dashboard/api/repositories/'+encodeURIComponent(id),{method:'DELETE'});
      record.discard();
      say($('repository-message'),'Repository removed from the list. Queued and running reviews continue.');
      await refreshRepositories();
    }catch(error){say($('repository-message'),error.message,true);}
    finally{removing=false;remove.disabled=false;}
  };
  function update(repo,state){
    present=true;
    const newLabel=String(repo.externalId||repo.id);
    if(label!==newLabel){
      label=newLabel;name.textContent=label;
      for(const [key,input] of Object.entries(switches))input.setAttribute('aria-label',repositoryPolicyLabels[key]+' for '+label);
      ci.setAttribute('aria-label','CI source for '+label);
      checks.setAttribute('aria-label','Required checks for '+label+', one per line');
      remove.setAttribute('aria-label','Remove '+label);
      managementInput.setAttribute('aria-label','Managed for '+label);
    }
    if(!pending.has('managed')){
      managed=repo.managed===true;managementRevision=repo.managementRevision;
      managementInput.checked=managed;managementInput.setAttribute('aria-disabled',String(!Number.isSafeInteger(managementRevision)));showManagementState();
    }
    for(const [key,value] of Object.entries(repositoryPolicyValues(repo)))if(!pending.has(key))saved[key]=value;
    for(const [key,input] of Object.entries(switches))if(!pending.has(key))setControl(key,input);
    if(!pending.has('ciSource')&&document.activeElement!==ci&&ci.value!==saved.ciSource)setControl('ciSource',ci);
    if(!pending.has('requiredCiChecks')&&checks.value===shownChecks&&document.activeElement!==checks&&checks.value!==saved.requiredCiChecks){
      setControl('requiredCiChecks',checks);
    }
    const failures=state?.discoveryErrors||[],webhookError=state?.webhookLastError;
    const problems=failures.length+Number(Boolean(webhookError));
    const policyText=(saved.requirePassedCi?'CI required':'CI optional')+' · '+(saved.useWebhook?'Webhook':'Polling')+(problems?' · '+problems+' '+(problems===1?'warning':'warnings'):'');
    if(policy.textContent!==policyText)policy.textContent=policyText;
    const nextSignature=JSON.stringify([failures,webhookError]);
    if(nextSignature===diagnosticsSignature)return;
    diagnosticsSignature=nextSignature;
    diagnostics.replaceChildren();diagnostics.hidden=!problems;
    for(const failure of failures){
      const note=document.createElement('p');note.className='inline-message error';note.dataset.discoveryError=String(failure.component);
      note.textContent='Reading '+({open_prs:'review requests',completed_reviews:'completed reviews',ci:'CI'}[failure.component]||failure.component)+' fails: '+({not_found:'repository not found or not accessible',rate_limited:'rate limited',transient:'GitHub unavailable',error:'error, see the daemon log'}[failure.kind]||failure.kind)+(failure.lastSuccessAt?' (last success '+new Date(failure.lastSuccessAt).toLocaleString()+')':'');
      diagnostics.append(note);
    }
    if(webhookError){
      const note=document.createElement('p');note.className='inline-message error';note.dataset.webhookError='true';note.textContent=String(webhookError);diagnostics.append(note);
    }
  }
  const record={card,update,missing(){
    if(pending.size||removing||checks.value!==shownChecks||card.contains(document.activeElement)){
      present=false;policy.textContent='Repository no longer listed';
    }else record.discard();
  },discard(){
    if(card.contains(document.activeElement))$('refresh-repositories').focus({preventScroll:true});
    card.remove();repositoryCards.delete(id);
  }};
  update(repository,status);
  return record;
}
async function refreshRepositories(){
  const root=$('repository-list'),sequence=++repositoryRefreshSequence;
  try{
    const [list,status]=await Promise.all([call('/dashboard/api/repositories',{method:'GET'}),call('/dashboard/api/repositories/status',{method:'GET'})]);
    if(sequence!==repositoryRefreshSequence)return;
    const repos=rows(list),ids=new Set(repos.map(repo=>String(repo.id))),statuses=new Map(rows(status).map(item=>[String(item.id),item]));
    root.querySelector('.empty')?.remove();
    for(const [id,record] of repositoryCards)if(!ids.has(id))record.missing();
    for(const [index,repo] of repos.entries()){
      const id=String(repo.id),state=statuses.get(id),record=repositoryCards.get(id);
      if(record){record.update(repo,state);continue;}
      const entry=renderRepository(repo,state);
      const next=repos.slice(index+1).find(candidate=>repositoryCards.has(String(candidate.id)));
      root.insertBefore(entry.card,next?repositoryCards.get(String(next.id)).card:null);
      repositoryCards.set(id,entry);
    }
    if(!repositoryCards.size){
      const empty=document.createElement('div');empty.className='empty';empty.textContent='No repositories configured.';root.append(empty);
    }
  }catch(error){
    if(sequence!==repositoryRefreshSequence)return;
    let warning=root.querySelector('.empty');
    if(!warning){warning=document.createElement('div');root.prepend(warning);}
    warning.className='empty error';warning.textContent=error.message;
  }
  if(sequence===repositoryRefreshSequence)await refresh(true);
}
const repositoryRefreshButton=$('refresh-repositories');
repositoryRefreshButton.append(iconSvg('refresh'));
for(const key of ['enabled','requirePassedCi','autoSelfReview']){
  const defaultSwitch=$('repository-form').elements.namedItem(key);
  const control=uiSwitch({label:repositoryPolicyLabels[key],name:key,checked:defaultSwitch.defaultChecked,visibleLabel:true});
  control.querySelector('input').defaultChecked=defaultSwitch.defaultChecked;
  defaultSwitch.closest('label').replaceWith(control);
}
$('refresh-repositories').onclick=async()=>{
  try{await call('/dashboard/api/repositories/refresh',jsonOptions({}));await refreshRepositories();}
  catch(error){say($('repository-message'),error.message,true);}
};$('repository-form').onsubmit=async event=>{
  event.preventDefault();
  const target=event.currentTarget,form=new FormData(target);
  const body={repositoryUrl:String(form.get('repositoryUrl')||''),defaultBranch:String(form.get('defaultBranch')||''),enabled:form.get('enabled')==='on',requirePassedCi:form.get('requirePassedCi')==='on',autoSelfReview:form.get('autoSelfReview')==='on'};
  try{
    await call('/dashboard/api/repositories',jsonOptions(body));
    say($('repository-message'),'Repository added.');target.reset();
    await refreshRepositories();
  }catch(error){say($('repository-message'),error.message,true);}
};
`;
