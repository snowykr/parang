import { dashboardPaletteCss } from "./dashboard-theme.js";

/**
 * The single dashboard stylesheet. Components consume semantic roles only, so
 * selecting another palette never changes layout, labels, or behavior.
 */
export const dashboardStyles = String.raw`
:root{
--page-max:1440px;--page-gutter:clamp(16px,4.2vw,60px);--space-1:4px;--space-2:8px;--space-3:12px;--space-4:16px;--space-5:24px;--space-6:32px;
--radius-card:8px;--radius-control:8px;--radius-dialog:12px;--control-height:40px;--control-height-compact:32px;
--font:14px/1.45 Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
--shadow-popover:0 12px 32px #00000033;--shadow-card:none}
${dashboardPaletteCss()}
html[data-theme]{background:var(--canvas)}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{scroll-padding-top:96px}
body{margin:0;background:var(--canvas);color:var(--text);font:var(--font);-webkit-text-size-adjust:100%}
button,input,select,textarea{font:inherit;color:inherit}
button{cursor:pointer}
a{color:var(--link)}
h1,h2,h3,h4,p{margin:0}
h1{font-size:24px;line-height:1.2;letter-spacing:-.02em;font-weight:650}
h2{font-size:16px;line-height:1.3;letter-spacing:-.01em;font-weight:600}
h3{font-size:14px;line-height:1.3;font-weight:600}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
::selection{background:var(--accent);color:var(--on-accent)}
.muted{color:var(--muted)}
.faint{color:var(--faint)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;overflow-wrap:anywhere}
.num{font-variant-numeric:tabular-nums}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

/* Shell */
.topbar{position:sticky;top:0;z-index:40;background:color-mix(in srgb,var(--canvas) 88%,transparent);border-bottom:1px solid var(--line);backdrop-filter:blur(14px);padding-top:env(safe-area-inset-top)}
.topbar-inner{max-width:var(--page-max);margin:0 auto;padding:0 max(var(--page-gutter),env(safe-area-inset-right)) 0 max(var(--page-gutter),env(safe-area-inset-left));display:flex;align-items:center;gap:var(--space-5);min-height:56px;flex-wrap:wrap}
.brand{display:inline-flex;align-items:center;gap:10px;color:var(--text);text-decoration:none;font-weight:650;letter-spacing:-.02em}
.brand-mark{display:grid;place-items:center;width:26px;height:26px;border-radius:7px;background:var(--accent);color:var(--on-accent);flex:none}
.brand-mark svg{width:16px;height:16px;fill:currentColor}
.tabs{display:flex;gap:2px;align-items:stretch;margin-left:var(--space-3);flex-wrap:wrap}
.tab{appearance:none;border:0;border-bottom:2px solid transparent;background:none;color:var(--muted);padding:0 12px;min-height:44px;font-weight:520;text-decoration:none;border-radius:0}
.tab:hover{color:var(--text);background:color-mix(in srgb,var(--text) 4%,transparent)}
.tab[aria-selected=true]{color:var(--text);border-bottom-color:var(--accent)}
main{max-width:var(--page-max);margin:0 auto;padding:var(--space-5) max(var(--page-gutter),env(safe-area-inset-right)) 0 max(var(--page-gutter),env(safe-area-inset-left))}
.page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--space-4);margin:var(--space-2) 0 var(--space-5)}
.page-head p{color:var(--muted);margin-top:6px;max-width:70ch}
.updated{color:var(--faint);font-size:12px;white-space:nowrap;font-variant-numeric:tabular-nums}
.tab-panel{display:none}
.tab-panel.active{display:block}
.version-footer{margin:var(--space-6) 0 0;padding:var(--space-4) 0 max(var(--space-5),env(safe-area-inset-bottom));border-top:1px solid var(--line);color:var(--faint);font-size:12px;text-align:center}

/* Buttons */
.btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:var(--control-height);padding:0 12px;border:1px solid var(--line);border-radius:var(--radius-control);background:var(--surface);color:var(--text);font-weight:520;text-decoration:none;white-space:nowrap;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.btn:hover{background:var(--raised);border-color:var(--control)}
.btn:active{background:color-mix(in srgb,var(--text) 10%,var(--surface))}
.btn[disabled],.btn[aria-disabled=true]{opacity:.55;cursor:not-allowed}
.btn[disabled]:hover,.btn[aria-disabled=true]:hover{background:var(--surface);border-color:var(--line)}
.btn-primary{background:var(--accent);border-color:transparent;color:var(--on-accent)}
.btn-primary:hover{background:var(--accent-hover);border-color:transparent;color:var(--on-accent)}
.btn-ghost{background:transparent;border-color:transparent;color:var(--muted);text-decoration:none}
.btn-ghost:hover{background:var(--raised);border-color:transparent;color:var(--text)}
.btn-danger{background:transparent;border-color:var(--danger);color:var(--danger)}
.btn-danger:hover{background:var(--danger-bg);border-color:var(--danger);color:var(--danger)}
.btn-compact,.small-button{min-height:var(--control-height-compact);padding:0 9px;font-size:12px;border-radius:7px}
.icon-btn{display:inline-grid;place-items:center;width:var(--control-height);height:var(--control-height);min-width:var(--control-height);min-height:var(--control-height);padding:0;border:1px solid var(--line);border-radius:var(--radius-control);background:var(--surface);color:var(--muted);text-decoration:none}
.icon-btn:hover{background:var(--raised);border-color:var(--control);color:var(--text)}
.icon-btn.danger{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 45%,var(--line))}
.icon-btn.danger:hover{background:var(--danger-bg);border-color:var(--danger)}
.icon-btn svg{width:16px;height:16px;fill:currentColor}
.icon-btn[disabled]{opacity:.5;cursor:not-allowed}
/* Aliases keep existing markup and selectors on the same primitive. */
.primary{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:var(--control-height);padding:0 12px;border:1px solid transparent;border-radius:var(--radius-control);background:var(--accent);color:var(--on-accent);font-weight:520;text-decoration:none}
.primary:hover{background:var(--accent-hover)}
.secondary{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:var(--control-height);padding:0 12px;border:1px solid var(--line);border-radius:var(--radius-control);background:var(--surface);color:var(--text);font-weight:520;text-decoration:none}
.secondary:hover{background:var(--raised);border-color:var(--control)}
.danger{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:var(--control-height);padding:0 12px;border:1px solid var(--danger);border-radius:var(--radius-control);background:transparent;color:var(--danger);font-weight:520}
.danger:hover{background:var(--danger-bg)}
.icon-button{display:inline-grid;place-items:center;width:var(--control-height);height:var(--control-height);min-width:var(--control-height);min-height:var(--control-height);padding:0;border:1px solid var(--line);border-radius:var(--radius-control);background:var(--surface);color:var(--muted)}
.icon-button:hover{background:var(--raised);border-color:var(--control);color:var(--text)}
.icon-button svg{width:16px;height:16px;fill:currentColor}
.card-top-actions{display:flex;gap:6px;margin-left:auto;align-items:flex-start}
.card-top-actions .icon-button,.icon-btn.compact{width:32px;min-width:32px;height:32px;min-height:32px;padding:0;border-radius:8px}
.card-top-actions .danger{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 40%,var(--line))}
.card-top-actions .danger:hover{background:var(--danger-bg);border-color:var(--danger)}

/* Form controls */
.field,.select{appearance:auto;border:1px solid var(--control);background:var(--canvas);color:var(--text);border-radius:var(--radius-control);padding:0 10px;min-width:0;min-height:var(--control-height);width:100%}
.field::placeholder{color:var(--faint)}
textarea.field{min-height:88px;padding:9px 10px;resize:vertical}
.form-label{display:flex;flex-direction:column;gap:6px;color:var(--muted);font-size:12px;min-width:0}
.form-label .req{color:var(--danger)}
.form-grid,.policy-grid{--field-gap:var(--space-4);display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,max(245px,calc((100% - 2 * var(--field-gap)) / 3))),1fr));gap:var(--space-3) var(--field-gap)}
.repo-body > .form-grid{grid-template-columns:repeat(auto-fit,minmax(min(100%,max(245px,calc((100% - var(--field-gap)) / 2))),1fr))}
.form-grid .wide{grid-column:1/-1}
.form-grid .half{grid-column:span 1}
.check{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13px;min-height:40px}
.check input{accent-color:var(--accent);width:16px;height:16px}
.ui-switch{display:inline-flex;align-items:center;gap:10px;cursor:pointer;user-select:none;min-height:40px}
.ui-switch input{appearance:none;width:38px;height:22px;margin:0;padding:2px;border:1px solid var(--control);border-radius:999px;background:var(--raised);display:inline-flex;align-items:center;transition:background-color .16s ease,border-color .16s ease}
.ui-switch input::after{content:"";width:16px;height:16px;border-radius:50%;background:var(--muted);transform:translateX(0);transition:transform .16s ease,background-color .16s ease}
.ui-switch input:checked{border-color:var(--accent);background:var(--accent)}
.ui-switch input:checked::after{background:var(--on-accent);transform:translateX(16px)}
.ui-switch input:disabled,.ui-switch input[aria-disabled=true]{cursor:not-allowed;opacity:.55}
.ui-switch:has(input:disabled),.ui-switch:has(input[aria-disabled=true]){cursor:not-allowed;color:var(--muted)}
.toggle-switch{display:inline-flex;align-items:center;gap:10px;cursor:pointer;user-select:none}
.toggle-switch input{appearance:none;width:38px;height:22px;margin:0;padding:2px;border:1px solid var(--control);border-radius:999px;background:var(--raised);display:inline-flex;align-items:center}
.toggle-switch input::after{content:"";width:16px;height:16px;border-radius:50%;background:var(--muted);transform:translateX(0);transition:transform .16s ease}
.toggle-switch input:checked{border-color:var(--accent);background:var(--accent)}
.toggle-switch input:checked::after{background:var(--on-accent);transform:translateX(16px)}
.ui-select{position:relative;display:inline-flex;min-width:0;width:100%}
.ui-select-trigger{display:flex;align-items:center;gap:8px;width:100%;min-height:var(--control-height);padding:0 10px;border:1px solid var(--control);border-radius:var(--radius-control);background:var(--surface);color:var(--text);text-align:left;justify-content:space-between}
.ui-select-trigger:hover{background:var(--raised)}
.ui-select-trigger .ui-select-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ui-select-trigger svg{width:16px;height:16px;fill:currentColor;flex:none;color:var(--muted)}
.ui-select[data-open=true] .ui-select-trigger{border-color:var(--focus);box-shadow:0 0 0 2px color-mix(in srgb,var(--focus) 25%,transparent)}
.ui-select-menu{position:absolute;z-index:60;top:calc(100% + 4px);left:0;min-width:max(100%,180px);max-height:min(320px,60vh);overflow:auto;padding:4px;border:1px solid var(--line);border-radius:var(--radius-card);background:var(--overlay);box-shadow:var(--shadow-popover)}
.ui-select-menu[hidden]{display:none}
.ui-select-menu[data-side=up]{top:auto;bottom:calc(100% + 4px)}
.ui-select-option{display:flex;align-items:center;gap:8px;width:100%;min-height:36px;padding:0 8px;border:0;border-radius:6px;background:none;color:var(--text);text-align:left}
.ui-select-option[aria-selected=true]{background:var(--raised)}
.ui-select-option:hover,.ui-select-option:focus-visible{background:var(--raised)}
.ui-select-option .checkmark{width:16px;color:var(--accent);flex:none;visibility:hidden}
.ui-select-option[aria-selected=true] .checkmark{visibility:visible}
.ui-select-option .option-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* Badges */
.badge,.chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--line);border-radius:999px;padding:2px 8px;font-size:12px;line-height:1.4;color:var(--muted);background:var(--raised);white-space:nowrap;max-width:100%}
.badge::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.badge.tone-ok,.chip.verdict-approved,.chip.queued-ready{color:var(--ok);background:var(--ok-bg);border-color:color-mix(in srgb,var(--ok) 40%,transparent)}
.badge.tone-warn,.chip.verdict-ci,.chip.queued-ci-running{color:var(--warn);background:var(--warn-bg);border-color:color-mix(in srgb,var(--warn) 40%,transparent)}
.badge.tone-danger,.chip.verdict-changes,.chip.queued-ci-failed,.chip.queued-conflicting,.chip.execution-failed{color:var(--danger);background:var(--danger-bg);border-color:color-mix(in srgb,var(--danger) 40%,transparent)}
.badge.tone-info{color:var(--info);background:var(--info-bg);border-color:color-mix(in srgb,var(--info) 40%,transparent)}
.badge.tone-merged,.chip.verdict-merged{color:var(--merged);background:var(--merged-bg);border-color:color-mix(in srgb,var(--merged) 40%,transparent)}
.badge.tone-neutral,.chip.queued-review-requested{color:var(--muted);background:var(--raised);border-color:var(--line)}
.badge.plain::before{display:none}

/* Overview */
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--space-3);margin:0 0 var(--space-5)}
.metric{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-card);padding:var(--space-4)}
/* Only a wrapped board turns a tile into a lane jump; it keeps the static tile look. */
button.metric{display:block;width:100%;margin:0;text-align:left;font:inherit;color:inherit;-webkit-appearance:none;appearance:none}
button.metric:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
div.metric[tabindex="-1"]:focus{outline:none}
.metric-label{color:var(--muted);font-size:12px}
.metric-value{font-size:28px;line-height:1.1;font-weight:650;letter-spacing:-.03em;margin-top:6px;font-variant-numeric:tabular-nums}
.metric-note{color:var(--faint);font-size:12px;margin-top:4px}
.notice[hidden]{display:none}
.notice{display:flex;align-items:center;gap:var(--space-3);flex-wrap:wrap;border:1px solid color-mix(in srgb,var(--warn) 50%,var(--line));background:var(--warn-bg);color:var(--text);border-radius:var(--radius-card);padding:10px 14px;margin:0 0 var(--space-4)}
.notice .notice-icon{color:var(--warn);font-weight:700}
.notice p{flex:1 1 240px;min-width:0;overflow-wrap:anywhere}
.section-head{display:flex;justify-content:space-between;align-items:flex-end;gap:var(--space-3);margin:var(--space-5) 0 var(--space-3);flex-wrap:wrap}
.section-head h2{font-size:16px}
.section-head .section-meta{color:var(--faint);font-size:12px;margin-top:4px}
.toolbar{display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap}
.toolbar .field-group{display:flex;align-items:center;gap:6px;color:var(--muted);font-size:12px}
.toolbar .ui-select{width:auto;min-width:150px}
.section-actions{display:flex;align-items:center;gap:var(--space-2);flex:none}
.board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--space-3);align-items:start}
.lane{min-height:150px;background:color-mix(in srgb,var(--surface) 60%,var(--canvas));border:1px solid var(--line);border-radius:var(--radius-card);padding:10px;min-width:0}
.lane-head{display:flex;justify-content:space-between;align-items:center;gap:8px;color:var(--muted);font-size:12px;font-weight:560;letter-spacing:.02em;padding:2px 2px 8px}
.lane-head h3{outline:none}
.lane-head h3:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}
.lane-count{color:var(--faint);font-variant-numeric:tabular-nums}
.lane-count .match{color:var(--text)}
.card{position:relative;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-card);padding:12px;margin-top:8px;min-width:0;overflow-wrap:anywhere}
.card:hover{border-color:var(--control)}
/* #379 pending Retry/Stop: an inset layer inside the card; canvas darkens dark themes and tints light ones. */
.card-pending{position:absolute;inset:0;pointer-events:none;z-index:2;display:grid;place-items:center;padding:8px;border-radius:inherit;background:color-mix(in srgb,var(--canvas) 62%,transparent)}
.card-pending-status{display:inline-flex;align-items:center;gap:8px;max-width:100%;padding:8px 14px;border:1px solid var(--line);border-radius:999px;background:var(--overlay);color:var(--text);box-shadow:0 4px 16px #0000002e}
.card-pending-spinner{flex:none;width:20px;height:20px;border:2.5px solid color-mix(in srgb,var(--text) 28%,transparent);border-top-color:var(--text);border-radius:50%;animation:card-pending-spin .8s linear infinite}
.card-pending-label{font-size:16px;font-weight:600;line-height:1.25;color:var(--text);white-space:nowrap}
@keyframes card-pending-spin{to{transform:rotate(360deg)}}
/* Status follows the title in the first column; actions only size the header as a whole. */
.overview-card-head{display:grid;grid-template-columns:minmax(0,1fr);grid-auto-flow:column;align-items:start;column-gap:8px}
.overview-card-head .card-top-actions{margin-left:0}
.card-head{display:flex;align-items:flex-start;gap:8px}
.card-identity{min-width:0;flex:1}
.card-identity .pr-link{color:var(--text);font-weight:600;text-decoration:none;overflow-wrap:anywhere}
.card-identity .pr-link:hover{color:var(--link)}
.card-identity .repo{color:var(--muted);font-size:12px;margin-top:2px;overflow-wrap:anywhere}
.card-identity .author{color:var(--faint);font-size:12px;overflow-wrap:anywhere}
.overview-card-head .pr-link{display:block;width:fit-content;max-width:100%}
.card-state{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:9px}
.card-identity:has(> .author) + .card-state{margin-top:4px}
.card-state .badge{white-space:normal}
.card-environment,.card-publication{min-width:0;max-width:100%;color:var(--muted);font-size:12px;overflow-wrap:anywhere}
.card-reason{color:var(--muted);font-size:12px;line-height:1.45;margin-top:6px;overflow-wrap:anywhere}
.card-meta{color:var(--faint);font-size:12px;margin-top:6px;display:flex;gap:8px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
.reason-box{border:1px solid var(--line);background:var(--raised);border-radius:6px;padding:7px 8px;margin-top:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.45;color:var(--muted);overflow-wrap:anywhere;white-space:pre-wrap}
.reason-box.error{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 40%,var(--line))}
.card-actions{display:flex;gap:6px;align-items:center;margin-top:10px;flex-wrap:wrap}
.card-actions .ui-select{flex:1;min-width:96px}
.card-subline{color:var(--faint);font-size:12px;margin-top:3px}
.card-subline span{display:block}
.status-dot{display:none}
.inline-message{min-height:18px;color:var(--muted);font-size:13px;margin:10px 0;overflow-wrap:anywhere}
.inline-message:empty{display:none}
.inline-message.error{color:var(--danger)}
.empty{padding:24px 8px;color:var(--faint);font-size:13px;text-align:center}
.lane-more{margin-top:8px;width:100%;justify-content:center;color:var(--muted)}

/* History */
.manual-panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-card);padding:var(--space-4)}
.manual-panel > .section-head{margin-top:0}
.manual-row{display:flex;gap:var(--space-2);align-items:flex-end}
.manual-row .field{flex:1}
.manual-row .form-label{flex:1;min-width:0}
.manual-row .btn{flex:none}
.scope-note{color:var(--faint);font-size:12px;margin:0 0 var(--space-3)}
.history{border:1px solid var(--line);border-radius:var(--radius-card);background:var(--surface);overflow:hidden}
.history-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.history table{border-collapse:collapse;width:100%;min-width:760px;font-size:13px}
.history th,.history td{text-align:left;padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:top}
.history th{color:var(--faint);font-size:11px;font-weight:560;text-transform:uppercase;letter-spacing:.06em;white-space:nowrap}
.history tr:last-child td{border-bottom:0}
.history td{color:var(--muted)}
.history .identity{min-width:180px}
.history .identity a{color:var(--text);font-weight:600;text-decoration:none}
.history .identity a:hover{text-decoration:underline}
.history .attempt{color:var(--faint);font-size:12px;margin-top:2px;overflow-wrap:anywhere}
.history .status{min-width:240px;max-width:440px}
.history .status .reason{margin-top:5px;overflow-wrap:anywhere}
.history .status details > summary{display:inline-flex;align-items:center;min-height:32px;cursor:pointer;color:var(--muted)}
.history .status details > summary:hover{color:var(--text)}
.history .status details[open] > summary{margin-bottom:4px}
.history .time{white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--muted)}
.history .time time{display:block}
.history tr.retained td:first-child{box-shadow:inset 3px 0 0 var(--control)}
.pagination{display:flex;align-items:center;gap:var(--space-2);padding:10px 14px;border-top:1px solid var(--line);color:var(--faint);font-size:12px;flex-wrap:wrap}
.pagination .range{font-variant-numeric:tabular-nums}
.pagination .spacer{margin-left:auto}
.filter-choice-list{max-height:min(220px,32dvh);overflow-y:auto;overscroll-behavior:contain;border-top:1px solid var(--line);margin-top:2px;padding-top:2px}
.history-empty{padding:32px 16px;text-align:center;color:var(--faint)}
.history-empty strong{display:block;color:var(--text);font-size:14px;margin-bottom:4px}

/* Settings */
.settings-layout{display:grid;grid-template-columns:150px minmax(0,1fr);gap:var(--space-5);align-items:start}
.settings-rail{position:sticky;top:calc(var(--topbar-height,57px) + 22px);display:flex;flex-direction:column;gap:2px;padding-top:4px}
.settings-rail a{color:var(--muted);text-decoration:none;padding:7px 10px;border-radius:7px;font-size:13px}
.settings-rail a:hover{background:var(--raised);color:var(--text)}
.settings-rail a[aria-current=location]{background:var(--raised);color:var(--text);font-weight:550}
.settings-main{min-width:0;display:flex;flex-direction:column;gap:var(--space-6)}
.settings-section{scroll-margin-top:calc(var(--topbar-height,57px) + 18px);outline:none}
.settings-section > .section-head{margin-top:0}
.settings-section h2:focus-visible,.settings-section:focus-visible{outline:2px solid var(--focus);outline-offset:4px;border-radius:4px}
.repo-list,.worker-list{display:flex;flex-direction:column;gap:var(--space-3)}
.repo-card,.worker-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-card);padding:var(--space-4);min-width:0;overflow-wrap:anywhere}
.repo-card[data-paused=true]{background:var(--canvas)}
.repo-card summary,.worker-card summary,.add-card summary{display:flex;align-items:center;gap:10px;cursor:pointer;list-style:none;min-height:32px}
.repo-card summary::-webkit-details-marker,.worker-card summary::-webkit-details-marker,.add-card summary::-webkit-details-marker{display:none}
.repo-card summary .chev,.worker-card summary .chev,.capacity-trigger .chev,.add-card summary .chev{width:16px;height:16px;fill:currentColor;color:var(--faint);transition:transform .12s ease;flex:none}
.repo-card summary:hover .chev,.worker-card summary:hover .chev,.add-card summary:hover .chev{color:var(--text)}
details[open] > summary .chev,.capacity-trigger[aria-expanded=true] .chev{transform:rotate(90deg)}
.repo-title{display:flex;align-items:center;gap:8px;min-width:0;flex:1;font-weight:600}
.repo-title .name{overflow-wrap:anywhere}
.repo-summary,.repo-management-state{color:var(--faint);font-size:12px}
.repo-card[data-paused=true] .repo-management-state{font-weight:600}
.repo-body{padding-top:var(--space-4);margin-top:var(--space-3);border-top:1px solid var(--line);display:flex;flex-direction:column;gap:var(--space-3)}
.repo-management{padding-bottom:var(--space-3);border-bottom:1px solid var(--line)}
.repo-management p{margin:var(--space-2) 0 0;color:var(--muted);font-size:13px}
.repo-management input[aria-disabled=true]{opacity:.6}
.policy-grid .ui-switch{min-height:36px;font-size:13px;color:var(--text)}
.repo-actions{display:flex;justify-content:flex-end;gap:var(--space-2);align-items:center;padding-top:var(--space-3);border-top:1px solid var(--line)}
.add-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-card);padding:var(--space-4)}
.repo-list:has(> .repo-card) + .add-card,.worker-list:has(> .worker-card) + .add-card{margin-top:var(--space-3)}
.add-card summary{color:var(--text);font-weight:550}
.add-card .form-grid{padding-top:var(--space-4)}
.worker-head{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap}
.worker-title{display:flex;align-items:center;gap:8px;min-width:0;min-height:32px;flex:1 1 min-content;font-weight:600;overflow-wrap:anywhere}
.worker-title > span:first-child{min-width:0}
.worker-title .kind{color:var(--faint);font-weight:400;font-size:12px;flex:none}
.worker-state{display:flex;align-items:center;gap:10px;min-height:32px;max-width:100%;flex-wrap:wrap}
.worker-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted)}
.worker-capacity{display:flex;align-items:center;min-width:0;max-width:100%;margin-inline-start:auto;font-size:12px;color:var(--muted)}
.worker-capacity .capacity-trigger{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--raised);color:var(--text);border-radius:999px;padding:5px 10px;min-height:32px}
.worker-capacity .capacity-trigger strong{font-size:13px}
.worker-capacity .capacity-trigger small{font-weight:400;color:var(--faint)}
.capacity-breakdown:not([hidden]){display:flex;justify-content:flex-end;gap:4px 10px;flex-wrap:wrap;margin-top:6px;font-size:12px;color:var(--muted)}
.capacity-breakdown > span{white-space:nowrap}
.worker-stamp{display:flex;gap:14px;flex-wrap:wrap;color:var(--faint);font-size:12px;margin-top:8px}
.worker-note{color:var(--faint);font-size:12px;margin-top:6px;overflow-wrap:anywhere}
.worker-note .mono{color:var(--muted)}
.worker-section{margin-top:var(--space-3);border-top:1px solid var(--line);padding-top:var(--space-3)}
.worker-section > summary{color:var(--muted);font-size:13px;min-height:32px}
.worker-section[open] > summary{color:var(--text)}
.worker-form{display:flex;flex-direction:column;gap:var(--space-4);padding-top:var(--space-3)}
.worker-form .form-section{border-top:1px solid var(--line);padding-top:var(--space-3)}
.worker-form .form-section > .section-title{font-size:12px;color:var(--muted);margin-bottom:var(--space-2)}
.worker-actions{display:flex;gap:var(--space-2);flex-wrap:wrap;align-items:center}
.worker-actions .spacer{margin-left:auto}
.worker-removal{position:relative;display:inline-flex}
.worker-hint{position:absolute;z-index:20;inset-inline-start:0;bottom:calc(100% + 6px);translate:var(--hint-shift,0) 0;width:max-content;max-width:min(320px,calc(100vw - 16px));padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--overlay);color:var(--text);font-size:12px;line-height:1.45;box-shadow:0 8px 24px #00000033;overflow-wrap:anywhere;white-space:normal;pointer-events:none}
.worker-hint[data-side=bottom]{bottom:auto;top:calc(100% + 6px)}
.worker-hint[hidden]{display:none}
.worker-requeue{margin-top:var(--space-3);overflow-wrap:anywhere}
.worker-requeue ul{margin:var(--space-2) 0;padding-left:var(--space-5)}
.worker-feedback{min-height:18px}
.worker-feedback:empty{display:none}
.worker-meta{color:var(--muted);font-size:13px}
.worker-diagnostic{border:1px solid var(--line);background:var(--raised);border-radius:6px;padding:8px 10px;font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere;white-space:pre-wrap}
.worker-diagnostic:empty{display:none}
.environment-summary{color:var(--faint);font-size:12px}
#review-compute-environments{scroll-margin-top:calc(var(--topbar-height,57px) + 18px)}
#manage-workers{text-decoration:none;white-space:nowrap}

/* Appearance */
.appearance-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-card);padding:var(--space-4);display:flex;flex-direction:column;gap:var(--space-4)}
.appearance-row{display:flex;align-items:center;gap:var(--space-4);flex-wrap:wrap}
.appearance-row .label{width:110px;color:var(--muted);font-size:13px;flex:none}
.appearance-row .control{flex:1;min-width:220px;max-width:320px}
.segmented{display:inline-flex;border:1px solid var(--line);border-radius:var(--radius-control);padding:2px;background:var(--raised);gap:2px}
.segmented button{appearance:none;border:0;background:none;color:var(--muted);border-radius:6px;min-height:32px;padding:0 12px;font-size:13px}
.segmented button:hover{color:var(--text)}
.segmented button[aria-pressed=true]{background:var(--surface);color:var(--text);box-shadow:0 1px 2px #0003}

/* Dialogs */
dialog{margin:auto;border:1px solid var(--line);border-radius:var(--radius-dialog);background:var(--overlay);color:var(--text);padding:0;width:min(440px,calc(100vw - 32px));max-height:calc(100dvh - 32px);box-shadow:0 24px 90px #00000055}
dialog::backdrop{background:var(--backdrop);backdrop-filter:blur(3px)}
.dialog-inner{padding:var(--space-5)}
.dialog-inner h2{font-size:17px;margin:0 0 6px;overflow-wrap:anywhere}
.dialog-inner .dialog-copy{color:var(--muted);margin:0 0 var(--space-5);overflow-wrap:anywhere;white-space:pre-line}
.dialog-actions{display:flex;justify-content:flex-end;gap:var(--space-2);flex-wrap:wrap}

/* Filters */
.filter-trigger[data-active=true]{color:var(--accent);border-color:var(--accent)}
.filter-trigger[data-active=true]:hover{color:var(--accent);border-color:var(--accent)}
.filter-dialog{width:min(480px,calc(100vw - 32px));overflow:hidden}
.filter-dialog .dialog-inner{display:flex;flex-direction:column;max-height:calc(100dvh - 34px)}
.filter-dialog .dialog-inner h2{flex:none;margin-bottom:var(--space-4)}
.filter-dialog-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.filter-dialog .dialog-actions{flex:none;padding-top:var(--space-4);border-top:1px solid var(--line)}
.filter-dialog .filter-reset{margin-right:auto}
.filter-field{border:0;margin:0 0 var(--space-4);padding:0;min-width:0}
.filter-field legend,.filter-field-label{display:block;padding:0;margin:0 0 6px;color:var(--muted);font-size:12px;font-weight:560}
.filter-repository-list{max-height:min(280px,40dvh);overflow-y:auto;overscroll-behavior:contain;border-top:1px solid var(--line);margin-top:2px;padding-top:2px}
.filter-option{align-items:flex-start;padding:10px 2px;min-height:0;color:var(--text)}
.filter-option input{flex:none;margin:2px 0 0}
.filter-option span{min-width:0;overflow-wrap:anywhere}
.filter-sort svg{width:16px;height:16px;fill:currentColor;flex:none;transition:transform .12s ease}
.filter-sort[aria-pressed=true] svg{transform:scaleY(-1)}

/* Tables */
.execution-table{min-width:760px}
.execution-table .execution-status{min-width:260px;max-width:440px}
.execution-table .card-head{gap:8px}
.execution-meta{color:var(--faint);margin-top:4px;overflow-wrap:anywhere}
.execution-summary{margin-top:6px;white-space:pre-wrap;overflow-wrap:anywhere}
.execution-time{white-space:nowrap;font-variant-numeric:tabular-nums}

@media (max-width:1199px){
.board{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media (max-width:860px){
.settings-layout{grid-template-columns:1fr;gap:var(--space-3)}
.settings-rail{position:static;flex-direction:row;flex-wrap:wrap;gap:4px;padding:0 0 4px;border-bottom:1px solid var(--line)}
.settings-rail a{white-space:nowrap;min-height:40px;display:inline-flex;align-items:center}
.appearance-row .label{width:100%}
.appearance-row .control{max-width:none;width:100%}
}
@media (max-width:767px){
.board{grid-template-columns:1fr}
.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}
.topbar-inner{gap:var(--space-2);padding-top:6px;padding-bottom:6px}
.brand{font-size:14px}
.tabs{margin-left:auto;order:3;width:100%}
.tab{flex:1;justify-content:center;padding:0 8px}
.page-head{flex-direction:column;gap:6px;margin-bottom:var(--space-4)}
.updated{white-space:normal}
.section-head{align-items:flex-start}
.toolbar .field-group{width:100%}
.toolbar .ui-select{flex:1;min-width:0}
.section-actions{margin-left:auto}
.manual-row{flex-direction:column;align-items:stretch}
.manual-row .btn{align-self:flex-end}
.settings-main{gap:var(--space-5)}
.repo-actions{justify-content:stretch;flex-wrap:wrap}
.repo-actions .btn{flex:1}
}
@media (max-width:767px){
.history-scroll{container-type:inline-size}
.history table{table-layout:fixed;width:calc(100cqw + 320px);min-width:0}
.history th,.history td{padding:8px}
.history th:nth-child(1){width:43cqw}
.history th:nth-child(2){width:57cqw}
.history th:nth-child(n+3){width:160px}
.history .identity,.history .status{min-width:0;max-width:none}
.history .time{white-space:normal;overflow-wrap:anywhere}
.pagination .range{width:100%}
}
@media (max-width:479px){
.tab{font-size:13px}
.dialog-inner{padding:18px}
.dialog-actions{flex-direction:column-reverse}
.dialog-actions .btn{width:100%}
}
@media (pointer:coarse){
.btn,.field,.select,.ui-select-trigger,.icon-btn,.icon-button,.tab{min-height:44px}
.icon-btn,.icon-button,.icon-btn.compact,.card-top-actions .icon-button{width:44px;height:44px;min-width:44px;min-height:44px}
.segmented button,.capacity-trigger,.worker-capacity .capacity-trigger,.repo-card summary,.worker-card summary,.add-card summary,.settings-rail a,.worker-title,.worker-state{min-height:44px}
details > summary{min-height:44px}
.ui-switch,.policy-grid .ui-switch{min-height:44px}
.filter-option{min-height:44px;align-items:center}
.filter-option input{width:20px;height:20px;margin:0}
.ui-switch input{width:44px;height:26px}
.ui-switch input::after{width:20px;height:20px}
.ui-switch input:checked::after{transform:translateX(18px)}
input,select,textarea,.field{font-size:16px}
}
@media (forced-colors:active){
.ui-select-menu{border:1px solid CanvasText}
.badge,.chip{border:1px solid CanvasText}
.card,.lane,.panel,.repo-card,.worker-card{border:1px solid CanvasText}
.btn,.icon-btn,.icon-button{border:1px solid ButtonText}
.filter-trigger[data-active=true]{border:2px solid Highlight;color:Highlight}
.worker-hint{border:1px solid CanvasText}
.card-pending-status{border:1px solid CanvasText;background:Canvas;color:CanvasText}
.card-pending-spinner{border-color:GrayText;border-top-color:CanvasText}
}
@media (prefers-reduced-motion:reduce){
*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}
.card-pending-spinner{animation:none}
}
`;
