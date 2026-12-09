import { DASHBOARD_PALETTES, DEFAULT_DARK_PALETTE, DEFAULT_LIGHT_PALETTE } from "./dashboard-theme.js";

const paletteModes = Object.fromEntries(DASHBOARD_PALETTES.map((palette) => [palette.id, palette.mode]));

/**
 * Runs in the head before the stylesheet paints. Storage may be blocked; the
 * page still resolves to the Parang defaults in that case.
 */
export const dashboardThemeBootScript =
  String.raw`(()=>{const KEY='parang.appearance.v1',modes=` +
  JSON.stringify(paletteModes) +
  String.raw`,defaults={mode:'system',light:'` +
  DEFAULT_LIGHT_PALETTE +
  String.raw`',dark:'` +
  DEFAULT_DARK_PALETTE +
  String.raw`'};
const read=()=>{try{const value=JSON.parse(localStorage.getItem(KEY)||'null');if(!value||typeof value!=='object')return {...defaults};return {mode:['system','light','dark'].includes(value.mode)?value.mode:defaults.mode,light:modes[value.light]==='light'?value.light:defaults.light,dark:modes[value.dark]==='dark'?value.dark:defaults.dark}}catch{return {...defaults}}};
const mq=window.matchMedia?window.matchMedia('(prefers-color-scheme: dark)'):null;
const state=read();
const resolve=()=>{const mode=state.mode;const dark=mode==='dark'||(mode==='system'&&mq&&mq.matches);return {mode,palette:dark?state.dark:state.light}};
const apply=()=>{const {mode,palette}=resolve();document.documentElement.dataset.theme=palette;document.documentElement.dataset.mode=mode};
apply();
window.__parangAppearance={state,defaults,read,resolve,apply,save(next){Object.assign(state,next);try{localStorage.setItem(KEY,JSON.stringify(state))}catch{}apply()},isDark(){return resolve().mode==='dark'},mq};
if(mq&&mq.addEventListener)mq.addEventListener('change',()=>{if(state.mode==='system'){apply();window.dispatchEvent(new Event('parang-theme-change'))}});
})();`;

export const dashboardAppearanceMarkup = String.raw`<section id="appearance" class="settings-section" tabindex="-1" aria-labelledby="appearance-title">
<div class="section-head"><h2 id="appearance-title">Appearance</h2></div>
<div class="appearance-card">
<div class="appearance-row"><span class="label">Mode</span><div class="segmented" role="group" aria-label="Appearance mode">
<button type="button" data-appearance-mode="system" aria-pressed="true">System</button>
<button type="button" data-appearance-mode="light" aria-pressed="false">Light</button>
<button type="button" data-appearance-mode="dark" aria-pressed="false">Dark</button>
</div></div>
<div class="appearance-row" data-palette-row="light"><span class="label">Light palette</span><div class="control" id="appearance-light"></div></div>
<div class="appearance-row" data-palette-row="dark"><span class="label">Dark palette</span><div class="control" id="appearance-dark"></div></div>
</div>
</section>`;

const paletteOptions = {
  light: DASHBOARD_PALETTES.filter((palette) => palette.mode === "light").map((palette) => ({
    value: palette.id,
    label: palette.label,
  })),
  dark: DASHBOARD_PALETTES.filter((palette) => palette.mode === "dark").map((palette) => ({
    value: palette.id,
    label: palette.label,
  })),
};

export const dashboardAppearanceScript =
  String.raw`const appearanceOptions=` +
  JSON.stringify(paletteOptions) +
  String.raw`;
function initAppearance(){
  const api=window.__parangAppearance;if(!api)return;
  const light=uiSelect({label:'Light palette',value:api.state.light,options:appearanceOptions.light,onChange:value=>{api.save({light:value});syncAppearance()}});
  const dark=uiSelect({label:'Dark palette',value:api.state.dark,options:appearanceOptions.dark,onChange:value=>{api.save({dark:value});syncAppearance()}});
  $('appearance-light').append(light.element);$('appearance-dark').append(dark.element);
  function syncAppearance(){
    for(const button of document.querySelectorAll('[data-appearance-mode]'))button.setAttribute('aria-pressed',String(button.dataset.appearanceMode===api.state.mode));
    light.setValue(api.state.light);dark.setValue(api.state.dark);
    document.querySelector('[data-palette-row=light]').hidden=api.state.mode==='dark';
    document.querySelector('[data-palette-row=dark]').hidden=api.state.mode==='light';
  }
  for(const button of document.querySelectorAll('[data-appearance-mode]'))button.onclick=()=>{api.save({mode:button.dataset.appearanceMode});syncAppearance()};
  window.addEventListener('parang-theme-change',syncAppearance);
  syncAppearance();
}
initAppearance();`;
