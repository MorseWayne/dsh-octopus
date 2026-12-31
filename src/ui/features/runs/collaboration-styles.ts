export const COLLABORATION_CSS = `
.oct-collab.oct-ds-root {
  container-type: inline-size;
  box-sizing: border-box;
  gap: 0;
  min-width: 0;
  font-size: var(--oct-text-md);
  font-variant-numeric: tabular-nums;
}
.oct-collab.oct-dock {
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 2 * var(--dsh-composer-dock-inset, 8px));
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - 2 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto;
  border: 1px solid var(--oct-border-strong);
  border-bottom: 1px solid var(--oct-border);
  background: var(--oct-surface);
  border-radius: var(--oct-radius-lg);
}
.oct-collab.oct-side { min-height: 2px; width: 100%; }
.oct-collab[data-oct-side="tab"] { padding: 1em; height: 100%; overflow: auto; }
.oct-collab :is(.oct-bar,.oct-line,.oct-links,.oct-task,.oct-stack) { display: flex; align-items: center; min-width: 0; }
.oct-collab .oct-bar { padding: 0 .75em; position: relative; gap: .2em; }
.oct-collab :is(.oct-bar,.oct-list,.oct-detail,.oct-line) button {
  display: inline-flex; align-items: center; justify-content: center; gap: .45em;
  border: 0; padding: .42em; cursor: pointer; background: transparent; color: var(--oct-text-muted);
  border-radius: var(--oct-radius-sm); font: inherit; min-width: 0;
}
.oct-collab button:disabled { opacity: .6; cursor: default; }
.oct-collab button:focus-visible { outline: 2px solid var(--oct-accent); outline-offset: -2px; }
.oct-collab button:not(:disabled):hover { color: var(--oct-text); background: var(--oct-surface-hover); }
.oct-collab button.oct-toggle { flex: 1; justify-content: flex-start; gap: .8em; padding: 0 2em 0 .25em; min-height: 3.15em; }
.oct-collab button.oct-toggle:hover { background: transparent; }
.oct-collab .oct-toggle > svg { position: absolute; right: 1em; }
.oct-collab .oct-toggle[aria-expanded=true] { padding-right: 0; }
.oct-collab .oct-toggle[aria-expanded=true] > svg { transform: rotate(180deg); }
.oct-collab .oct-bar :is(.oct-review,.oct-move,.oct-clear-failed) { font-size: .92em; margin-right: .4em; white-space: nowrap; flex: none; }
.oct-collab .oct-bar button:last-child:not(.oct-toggle) { margin-right: 2em; }
.oct-collab .oct-stack { flex: none; gap: .45em; }
.oct-collab .oct-stack-item { display: inline-flex; align-items: center; gap: .12em; font-size: .94em; }
.oct-collab .oct-stack-item small { font-size: .95em; }
.oct-collab :is(strong,.oct-count) { white-space: nowrap; }
.oct-collab strong { font-weight: 600; color: var(--oct-text); }
.oct-collab :is(.oct-summary,.oct-subject,.oct-choose strong) { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.oct-collab :is(.oct-count,.oct-summary,.oct-caption,.oct-subject small,time) { color: var(--oct-text-muted); font-size: .93em; }
.oct-collab .oct-summary { margin-left: auto; }
.oct-collab .oct-recap { font-size: .93em; color: var(--oct-text-muted); white-space: nowrap; }
.oct-collab .oct-recap::before { content: '✓'; color: var(--oct-success); margin-right: .4em; }
.oct-collab .oct-bar .oct-dismiss { font-size: 1.25em; line-height: 1; }
.oct-collab[data-recap] .oct-toggle { padding-right: 0; }
@container (max-width: 490px) {
  .oct-collab[data-recap] .oct-stack { display: none; }
  .oct-collab .oct-bar :is(.oct-review,.oct-move,.oct-clear-failed) { margin-right: .15em; }
}
@container (max-width: 330px) {
  .oct-collab[data-recap] .oct-toggle:has(.oct-recap) strong { display: none; }
}
.oct-collab :is(.oct-list,.oct-review-tray) { border-top: 1px solid var(--oct-border); max-height: min(42dvh,360px); overflow: auto; padding: .5em; }
.oct-collab .oct-task { border: 1px solid transparent; border-radius: var(--oct-radius-md); flex-wrap: wrap; padding-right: .45em; }
.oct-collab .oct-task .oct-remove { flex: none; width: 2.1em; height: 2.1em; padding: 0; color: var(--oct-text-muted); }
.oct-collab .oct-task .oct-remove:not(:disabled):hover { color: var(--oct-text); background: color-mix(in srgb, var(--oct-text) 10%, transparent); }
@container (min-width: 621px) {
  .oct-collab .oct-task:not(:has(.oct-stop,.oct-remove)) { padding-right: 3.4em; }
  .oct-collab .oct-task .oct-remove { margin-left: .85em; }
}
.oct-collab .oct-task:hover { background: var(--oct-surface-hover); }
.oct-collab .oct-task[data-selected=true] { background: var(--oct-accent-soft); border-color: color-mix(in srgb,var(--oct-accent) 38%,transparent); }
.oct-collab .oct-task[data-selected=true] .oct-subject { color: var(--oct-accent); }
.oct-collab button.oct-choose { display: grid; flex: 1; grid-template-columns: auto 8em minmax(0,1fr) auto 4.8em; gap: .75em; text-align: left; padding: .64em; color: var(--oct-text); }
.oct-collab button.oct-choose:not(:disabled):hover { background: transparent; }
.oct-collab .oct-subject small:not(:empty)::before { content: ' · '; margin: 0 .6em; }
.oct-collab .oct-subject i { display: inline-block; background: var(--oct-accent); width: .45em; height: .45em; margin-right: .5em; border-radius: 50%; }
.oct-collab .oct-choose time { text-align: right; white-space: nowrap; }
.oct-collab .oct-state { display: flex; align-items: center; gap: .45em; font-size: .93em; color: var(--oct-text-muted); }
.oct-collab .oct-state::before { content: ''; width: .55em; height: .55em; background: currentColor; border-radius: 50%; flex: none; }
.oct-collab .oct-state[data-tone=warning] { color: var(--oct-warn); }
.oct-collab .oct-state[data-tone=error], .oct-collab [role=alert], .oct-collab button.oct-stop[data-stage=confirm] { color: var(--oct-danger); }
.oct-collab .oct-state[data-tone=done] { color: var(--dsw-alias-state-success-label, var(--oct-success)); }
.oct-collab .oct-state[data-tone=ongoing] { color: var(--oct-accent); }
.oct-collab .oct-state[data-tone=ongoing]::before { background: none; border: .12em solid; border-top-color: transparent; animation: oct-spin-task 1.5s linear infinite; }
@keyframes oct-spin-task { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .oct-collab .oct-state[data-tone=ongoing]::before { animation: none; } }
.oct-collab [role=alert] { flex-basis: 100%; padding: .3em; }
.oct-collab .oct-line, .oct-collab .oct-links { gap: .5em; justify-content: space-between; flex-wrap: wrap; }
.oct-collab .oct-line .oct-state { margin-left: auto; }
.oct-collab .oct-detail { overflow-wrap: anywhere; padding: .5em 0; }
.oct-collab .oct-detail h3 { font-size: 1.13em; margin: .85em 0 .3em; }
.oct-collab .oct-detail dl { display: grid; grid-template-columns: auto minmax(0,1fr); gap: .85em; padding: 1em 0; border-block: 1px solid var(--oct-border); }
.oct-collab .oct-detail dt { color: var(--oct-text-muted); }
.oct-collab .oct-detail dd { margin: 0; text-align: right; }
.oct-collab .oct-question { margin: 1em 0; padding: .75em; border-radius: var(--oct-radius-md); background: var(--oct-warn-soft); white-space: pre-wrap; max-height: 12em; overflow: auto; }
.oct-collab .oct-evidence { margin-block: .75em; border-bottom: 1px solid var(--oct-border); padding-bottom: .8em; }
.oct-collab .oct-evidence small { color: var(--oct-text-muted); font-size: .9em; }
.oct-collab .oct-evidence p { white-space: pre-wrap; margin: .45em 0; }
.oct-collab .oct-evidence ul { margin: .5em 0; padding: 0; max-height: 14em; overflow: auto; }
.oct-collab .oct-evidence li { display: flex; align-items: baseline; justify-content: space-between; gap: .4em; padding: .34em 0; }
.oct-collab .oct-evidence code { font: .93em var(--ds-font-family-code, monospace); }
.oct-collab .oct-stat { white-space: nowrap; }
.oct-collab .oct-stat b { font-weight: 500; color: var(--oct-success); }
.oct-collab .oct-stat em { font-style: normal; color: var(--oct-danger); }
.oct-collab .oct-command { margin-top: .5em; }
.oct-collab .oct-command pre { font-size: .92em; padding: .75em; border-radius: var(--oct-radius-sm); max-height: 12em; overflow: auto; background: var(--oct-bg); white-space: pre-wrap; margin: .35em 0; }
.oct-collab .oct-command code { display: inline; color: var(--oct-accent); }
.oct-collab .oct-links button { border: 1px solid var(--oct-border-strong); }
.oct-collab .oct-links button:last-child { border-color: transparent; color: var(--oct-accent); margin-left: auto; }
.oct-collab.oct-side .oct-list { padding-inline: 0; max-height: 65dvh; }
@container (max-width: 620px) {
  .oct-collab button.oct-choose { grid-template-columns: auto minmax(0,1fr) auto; gap: .3em .6em; }
  .oct-collab .oct-choose .oct-agent-icon { grid-row: 1/3; }
  .oct-collab .oct-choose .oct-subject { grid-area: 2/2; }
  .oct-collab .oct-choose .oct-state { justify-self: end; }
  .oct-collab .oct-count, .oct-collab .oct-move span { display: none; }
}
@container (max-width: 390px) {
  .oct-collab .oct-stack, .oct-collab .oct-subject small { display: none; }
  .oct-collab .oct-bar { padding-inline: .55em; gap: .1em; }
  .oct-collab .oct-bar :is(.oct-review,.oct-clear-failed) { padding-inline: .3em; font-size: .88em; }
  .oct-collab .oct-choose .oct-agent-icon { font-size: .84em; }
  .oct-collab button.oct-choose { padding-inline: .4em; }
  .oct-collab .oct-choose .oct-subject { grid-area: 2/2; }
  .oct-collab .oct-task + .oct-task { border-top-color: var(--oct-border); }
  .oct-collab .oct-task .oct-stop { padding: .35em; font-size: .9em; }
  .oct-collab .oct-task:has(.oct-stop) .oct-choose { grid-template-columns: auto minmax(0,1fr) auto; }
  .oct-collab .oct-task:has(.oct-stop) .oct-choose .oct-subject { grid-column: 2 / 4; }
  .oct-collab .oct-task:has(.oct-stop) time { display:none; }
}
`;
