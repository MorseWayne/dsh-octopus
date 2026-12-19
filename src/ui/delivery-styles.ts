export const deliveryStyles = `
.dl-card .dl-complete{color:var(--wt-success);font-size:13px;white-space:nowrap}
.dl-delivered .dl-body{display:grid;gap:9px;padding:4px 16px 14px}
.dl-delivered .dl-body>*{min-width:0}
.dl-delivered pre{max-height:220px;overflow:auto;white-space:pre;font:13px/1.55 var(--wt-mono);margin:0}
.dl-delivered .dl-body summary{cursor:pointer}
.dl-cleanup{display:flex;gap:5px 14px;flex-wrap:wrap;font-size:13px}
.dl-cleanup div{flex-basis:100%;color:var(--wt-warn,var(--mm-warn))}
.dl-card, .dl-group {color:var(--wt-text);container-type:inline-size;font:inherit;overflow-wrap:anywhere}
.dl-card+.dl-card,.dl-card+.wt-task,.dl-group+.wt-task-panel{border-top:1px solid var(--wt-border)}
.dl-card>summary,.dl-group>summary{display:flex;align-items:center;gap:10px;cursor:pointer;list-style:none;padding:12px 16px}
.dl-card>summary::-webkit-details-marker,.dl-group>summary::-webkit-details-marker{display:none}
.dl-card>summary:after,.dl-group>summary:after{content:"";width:6px;height:6px;border:solid var(--wt-muted);
  border-width:0 1.5px 1.5px 0;transform:rotate(45deg);flex:none;margin-right:3px}
.dl-card[open]>summary:after,.dl-group[open]>summary:after{transform:rotate(225deg)}
.dl-card>summary>div:first-child{flex:1;min-width:0}
.dl-card>summary strong{font-size:15px;font-weight:620}
.dl-card>summary:hover,.dl-group>summary:hover{background:var(--wt-hover)}
.dl-card small,.dl-dest{display:block;font-size:13px;color:var(--wt-muted);margin-top:3px}
.dl-dest{font-family:var(--wt-mono);max-width:43%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dl-content{max-height:min(30dvh,310px);overflow:auto;overscroll-behavior:contain}
.dl-rows{padding:0 16px}
.dl-row,.dl-card footer,.dl-branch,.dl-actions,.dl-pick label{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dl-row,.dl-card footer{border-top:1px solid var(--wt-border);padding:9px 0;justify-content:space-between}
.dl-card footer,.dl-branch,.dl-alert,.dl-card>[role=alert],.dl-report{margin:0 16px}
.dl-card footer{position:sticky;bottom:0;background:var(--wt-bg);margin:0;padding:10px 16px;z-index:1}
.dl-branch,.dl-report,.dl-alert{padding:6px 0 10px;color:var(--wt-muted)}
.dl-branch>div{flex:1;min-width:0}
.dl-alert{display:flex;align-items:center;flex-wrap:wrap;gap:5px;max-height:95px;overflow:auto}
.dl-alert .dl-text{margin-left:auto}
.dl-alert,.dl-card>[role=alert]{color:var(--wt-danger)}
.dl-alert code{display:block;margin-top:4px;font:13px/1.5 var(--wt-mono)}
.dl-info{flex:1;min-width:124px}
.dl-info strong{font-size:14px;font-weight:560}
.dl-mark{align-self:flex-start;flex:none;width:26px;height:26px;color:var(--wt-warn)}
.dl-mark[data-state=review],.dl-mark[data-state=empty]{color:var(--wt-success)}
.dl-mark[data-state=live]{color:var(--wt-accent)}
.dl-mark[data-state=conflict]{color:var(--wt-danger)}
.dl-actions{gap:6px;max-width:100%}
.dl-card button,.dl-group button,.dl-pick input[type=text]{
  color:var(--wt-text);background:var(--wt-bg);border:1px solid var(--wt-border-strong);border-radius:8px;
  font:inherit;min-height:34px;padding:5px 10px;cursor:pointer;
}
.dl-card button.dl-text{background:transparent;border-color:transparent;color:var(--wt-muted);padding-inline:4px}
.dl-card button.dl-main{background:var(--wt-primary-bg);color:var(--wt-primary-fg);border-color:transparent;font-weight:550}
.dl-card button:enabled:hover,.dl-group button:enabled:hover{background:var(--wt-hover)}
.dl-card button.dl-main:enabled:hover{background:var(--wt-primary-hover)}
.dl-card button:disabled,.dl-group button:disabled{cursor:default;opacity:.55}
.dl-pick{display:grid;gap:8px;padding:0 16px 12px;max-height:36dvh;overflow:auto}
.dl-pick input[type=text]{cursor:text;flex:1;min-width:108px;max-width:100%}
.wt-tray:has(.dl-card){max-height:55dvh;overflow:auto;overscroll-behavior:contain}
.wt-tray:has(.dl-card)>*{flex-shrink:0}
@container (max-width:530px){
  .dl-row .dl-actions:has(:nth-child(2)){width:100%;padding-left:34px}
  .dl-row .dl-actions:has(:only-child) button{white-space:nowrap}
  .dl-row .dl-actions:empty{display:none}
  .dl-card footer .dl-actions,.dl-card footer .dl-main{flex:auto}
  .dl-card>summary{flex-wrap:wrap}
  .dl-dest{max-width:40%;font-size:12px}
  .dl-card.dl-delivered>summary{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:4px 10px}
  .dl-delivered>summary>div:first-child{display:contents}
  .dl-delivered>summary small{grid-area:2/1/3/-1;margin:0}
  .dl-delivered>summary .dl-dest{grid-area:3/1/4/-1;margin:0;max-width:100%}
  .dl-delivered>summary .dl-complete{grid-area:1/2}
  .dl-delivered>summary:after{grid-area:1/3}
  .dl-delivered .dl-cleanup{flex-direction:column}
}
/* The session panel supplies the 16px icon column, 8px gap and 6px gutter. */
.wt-sidebar-root {
  --dl-meta: var(--dsw-font-xxs-12, 12px/18px system-ui, sans-serif);
  --dl-dim: var(--dsw-alias-label-tertiary, var(--wt-muted));
  --dl-indent: 30px;
}
.wt-sidebar-root .dl-card > summary,
.wt-sidebar-root .dl-group > summary { padding: 4px 6px; gap: 6px; }
.wt-sidebar-root .dl-card > summary strong,
.wt-sidebar-root .dl-info strong { font: var(--dsw-font-xs-13, 13px/20px system-ui, sans-serif); }
.wt-sidebar-root .dl-rows { padding: 0 6px; }
.wt-sidebar-root .dl-row { gap: 8px; padding: 5px 0; }
.wt-sidebar-root .dl-mark { width: 16px; height: 20px; }
.wt-sidebar-root .dl-card small,
.wt-sidebar-root .dl-card .dl-report,
.wt-sidebar-root .dl-card .dl-alert,
.wt-sidebar-root .dl-card .dl-actions,
.wt-sidebar-root .dl-group { font: var(--dl-meta); }
.wt-sidebar-root .dl-card small { margin-top: 0; color: var(--dl-dim); }
.wt-sidebar-root .dl-card footer { position: static; background: transparent; padding: 6px; }
.wt-sidebar-root .dl-card :is(.dl-report,.dl-alert,.dl-branch,[role=alert]) { margin-inline: 6px; }
.wt-sidebar-root .dl-card .dl-row .dl-actions:has(:nth-child(2)) { padding-left: 24px; }
.wt-sidebar-root :is(.dl-card, .dl-group) button { min-height: 26px; padding: 3px 6px; border-radius: var(--dsw-radius-xs,4px); }
.dl-panel-delivery { min-width: 0; color: var(--wt-text); font: var(--dl-meta); }
.dl-panel-delivery + .dl-panel-delivery { border-top: 1px solid var(--wt-border); padding-top: 4px; }
.dl-panel-delivery > summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: flex-start;
  min-width: 0;
  border-radius: var(--dsw-radius-sm,6px);
  font: var(--dsw-font-xs-13, 13px/20px system-ui, sans-serif);
}
.dl-panel-delivery > summary::-webkit-details-marker { display: none; }
.dl-panel-delivery [data-row-part=icon], .dl-panel-delivery .dl-added { color: var(--wt-success); }
.dl-panel-delivery .dl-deleted { color: var(--wt-danger); }
.dl-panel-delivery [data-row-part=trailing] { margin-top: 4px; font: var(--dl-meta); line-height: 20px; color: var(--wt-success); }
.dl-panel-delivery .dl-fold {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 20px;
  color: var(--dl-dim);
  flex: none;
}
.dl-panel-delivery > summary .dl-fold { margin-top: 4px; }
.dl-panel-delivery .dl-fold::before {
  content: "";
  box-sizing: border-box;
  width: 6px;
  height: 6px;
  border: solid currentColor;
  border-width: 0 1.25px 1.25px 0;
  transform: translateY(-1px) rotate(45deg);
}
.dl-panel-delivery[open] > summary .dl-fold::before,
.dl-panel-delivery [aria-expanded=true] .dl-fold::before { transform: translateY(1px) rotate(225deg); }
.dl-panel-delivery .dl-content { max-height: none; overflow: visible; }
.dl-panel-delivery .dl-body {
  display: grid;
  grid-template-columns: minmax(0,1fr);
  row-gap: 4px;
  padding: 2px 6px 6px var(--dl-indent);
  overflow-wrap: anywhere;
}
.dl-panel-delivery :is(.dl-field,.dl-cleanup) {
  display: flex;
  gap: 2px 8px;
  align-items: baseline;
  font: inherit;
  color: var(--wt-muted);
}
.dl-panel-delivery .dl-key { color: var(--dl-dim); flex: 0 0 4em; }
.dl-panel-delivery .dl-field code { font: 12px/18px var(--wt-mono); }
.dl-panel-delivery .dl-field code:first-of-type { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dl-panel-delivery .dl-field code:last-of-type { color: var(--dl-dim); }
.dl-panel-delivery .dl-field code:last-child::before,
.dl-panel-delivery .dl-cleanup span:nth-child(3)::before {
  content: "·";
  margin-right: 8px;
  color: var(--dl-dim);
}
.dl-panel-delivery .dl-actions { gap: 6px; margin-top: 4px; }
.dl-panel-delivery .dl-actions button {
  background: color-mix(in srgb, var(--wt-text) 5%, transparent);
  padding: 2px 8px;
  color: var(--wt-muted);
}
.dl-panel-delivery button {
  display: inline-flex;
  align-items: center;
  min-height: 26px;
  min-width: 0;
  max-width: 100%;
  padding: 3px 6px;
  border: 0;
  border-radius: var(--dsw-radius-xs,4px);
  background: transparent;
  color: var(--wt-text);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.dl-panel-delivery :is(button,summary):focus-visible {
  outline: var(--dsw-focus-ring-width,1.5px) solid var(--dsw-focus-ring-color,var(--wt-accent));
  outline-offset: -2px;
}
.dl-panel-delivery button:enabled:hover, .dl-panel-delivery > summary:hover,
.dl-panel-delivery .dl-actions button[aria-expanded=true] { background: var(--wt-hover); color: var(--wt-text); }
.dl-panel-delivery button:disabled { cursor: default; opacity: .55; }
.dl-panel-delivery .dl-text { color: var(--wt-muted); margin-left: -6px; }
.dl-panel-history { border-top: 1px solid var(--wt-border); padding-top: 3px; }
.dl-panel-history .dl-text { width: 100%; justify-content: space-between; gap: 6px; }
.dl-panel-history .dl-text span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dl-panel-history .dl-text span:last-child { flex-shrink: 0; color: var(--dl-dim); }
.dl-panel-delivery pre {
  max-height: min(32dvh,220px);
  overflow: auto;
  font: 12px/18px var(--wt-mono);
  background: var(--wt-surface);
  border-radius: var(--dsw-radius-sm,6px);
  margin: 0 0 4px;
  padding: 6px;
}
@media(pointer:coarse){
  .dl-card button,.dl-group button,.wt-sidebar-root :is(.dl-card,.dl-group,.dl-panel-delivery) button,.dl-panel-delivery > summary{min-height:44px}
}
`;
