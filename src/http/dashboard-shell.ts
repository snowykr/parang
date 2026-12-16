/** Frontend-only dashboard shell: tab routing and the manual review request. */
export const dashboardShellScript = String.raw`function settingsHash(){const match=location.hash.match(/^#repositories(?:\/(review-compute-environments|appearance))?$/);return match?match[1]||'repositories':null}
function selectTab(name,persist=true){if(!['overview','reviews','repositories'].includes(name))name='overview';
closeOtherSelects(null);
document.querySelectorAll('.tab').forEach(tab=>{const active=tab.dataset.tab===name;tab.setAttribute('aria-selected',active?'true':'false');tab.tabIndex=active?0:-1});
document.querySelectorAll('.tab-panel').forEach(panel=>panel.classList.toggle('active',panel.dataset.panel===name));
const filter=document.querySelector('dialog.filter-dialog[open]');
if(filter&&!document.querySelector('.tab-panel.active .filter-trigger[aria-controls="'+filter.id+'"]')){
  filter.dispatchEvent(new Event('cancel',{cancelable:true}));
  document.querySelector('.tab[aria-selected="true"]')?.focus({preventScroll:true});
}
if(persist)history.replaceState(null,'','#'+name);
if(name==='repositories'){refreshRepositories();markSettingsSection(settingsHash()||'repositories')}
if(name==='reviews')refreshSessions()}
const dashboardTabs=Array.from(document.querySelectorAll('.tab'));
dashboardTabs.forEach((tab,index)=>{
  tab.onclick=()=>selectTab(tab.dataset.tab);
  tab.onkeydown=(event)=>{
    const count=dashboardTabs.length;
    const next=event.key==='ArrowRight'?(index+1)%count:event.key==='ArrowLeft'?(index+count-1)%count:event.key==='Home'?0:event.key==='End'?count-1:null;
    if(next===null)return;
    event.preventDefault();
    selectTab(dashboardTabs[next].dataset.tab);
    dashboardTabs[next].focus();
  };
});
$('review-form').onsubmit=async event=>{event.preventDefault();const url=$('review-url').value.trim();const feedback=$('review-message');
if(!url){say(feedback,'Enter a pull request URL to queue a review.',true);$('review-url').focus();return}
try{const result=await call('/dashboard/api/reviews',jsonOptions({pullRequestUrl:url}));say(feedback,typeof result.message==='string'?result.message:'Review queued.');$('review-url').value='';await refresh(true)}catch(error){say(feedback,error.message,true)}};
function markSettingsSection(id){for(const link of document.querySelectorAll('[data-settings-jump]')){if(link.dataset.settingsJump===id)link.setAttribute('aria-current','location');else link.removeAttribute('aria-current')}}
function jumpSettings(id, focus = id!=='repositories'){const target=$(id);if(!target)return;markSettingsSection(id);if(focus)target.focus({preventScroll:true});target.scrollIntoView({block:'start'});syncTopbarHeight()}
for(const link of document.querySelectorAll('[data-settings-jump]'))link.addEventListener('click',event=>{event.preventDefault();const id=link.dataset.settingsJump;history.replaceState(null,'',id==='repositories'?'#repositories':'#repositories/'+id);selectTab('repositories',false);jumpSettings(id,true)});
function routeHash(){const settings=settingsHash();if(settings!==null){selectTab('repositories',false);jumpSettings(settings);return}const name=location.hash.slice(1).split('/')[0]||'overview';selectTab(name,false);if(name==='repositories')jumpSettings('repositories')}
window.addEventListener('hashchange',routeHash);
document.addEventListener('keydown',event=>{
  if(event.key==='Escape')for(const hint of document.querySelectorAll('.worker-hint:not([hidden])'))hint.hidden=true;
});
`;
