export const workbenchStyles = `
.oct-workbench,
.oct-launch {
  --oct-bg: var(--dsw-alias-bg-base, Canvas);
  --oct-line: var(
    --dsw-alias-border-secondary,
    color-mix(in srgb, currentColor 17%, transparent)
  );
  --oct-accent: var(--dsw-alias-brand-primary, #356caa);
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--oct-bg);
  font: inherit;
}
.oct-workbench {
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  padding-top: var(--dsh-frame-top-clearance, 0px);
  padding-left: var(--dsh-frame-leading-clearance, 0px);
  container-type: inline-size;
}
.oct-launch {
  padding: 18px;
  border: 1px solid var(--oct-line);
  border-radius: 12px;
}
.oct-launch nav,
.oct-tabs,
.oct-filters,
.oct-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.oct-bar {
  justify-content: space-between;
  padding: 16px 20px 8px;
}
.oct-bar h1 {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  font-size: 21px;
  letter-spacing: -0.03em;
}
.oct-bar svg {
  width: 24px;
  height: 24px;
  color: var(--oct-accent);
}
.oct-tabs {
  border-bottom: 1px solid var(--oct-line);
  padding: 0 16px;
  gap: 4px;
}
.oct-tabs button,
.oct-bar button,
.oct-filters button,
.oct-launch button,
.oct-form button {
  font: inherit;
  color: inherit;
  padding: 6px 10px;
  cursor: pointer;
  border: 1px solid var(--oct-line);
  border-radius: 6px;
  background: transparent;
}
.oct-tabs button {
  border: 0;
  border-radius: 0;
  border-bottom: 2px solid transparent;
  padding: 10px;
}
.oct-tabs button[aria-current] {
  border-color: var(--oct-accent);
  font-weight: 600;
}
.oct-workbench h2,
.oct-launch h2 {
  font-size: 20px;
  margin: 0 0 12px;
}
.oct-workbench h3 {
  font-size: 15px;
  margin: 8px 0;
}
.oct-tasks,
.oct-session {
  min-height: 0;
  min-width: 0;
  display: grid;
  flex: 1;
}
.oct-tasks {
  grid-template-columns: minmax(218px, 24%) minmax(0, 1fr);
}
.oct-session {
  grid-template-columns: minmax(0, 1.35fr) minmax(240px, 1fr);
}
.oct-control {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.oct-control header,
.oct-inspector,
.oct-rail,
.oct-page {
  padding: 16px;
}
.oct-control header {
  border-bottom: 1px solid var(--oct-line);
}
.oct-control header p {
  margin: 4px 0;
  overflow-wrap: anywhere;
}
.oct-control .dtr-sv {
  flex: 1;
  min-height: 0;
  height: auto;
}
.oct-rail,
.oct-inspector,
.oct-page {
  min-width: 0;
  overflow: auto;
}
.oct-rail {
  border-right: 1px solid var(--oct-line);
}
.oct-inspector {
  border-left: 1px solid var(--oct-line);
}
.oct-page {
  flex: 1;
}
.oct-page > .oct-form {
  margin-bottom: 24px;
  border-bottom: 1px solid var(--oct-line);
  padding-bottom: 16px;
}
.oct-page .oct-form fieldset {
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  align-items: end;
}
.oct-form fieldset,
.oct-form details[open] {
  display: grid;
  gap: 9px;
}
.oct-form fieldset {
  border: 0;
  padding: 8px 0;
  margin: 0;
  min-width: 0;
}
.oct-form label {
  display: grid;
  gap: 4px;
  font-size: 13px;
}
.oct-form label:has(input[type="checkbox"]) {
  display: flex;
  align-items: center;
}
.oct-form input:not([type="checkbox"]),
.oct-form textarea,
.oct-form select {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  font: inherit;
  color: inherit;
  border: 1px solid var(--oct-line);
  border-radius: 6px;
  background: var(--oct-bg);
  padding: 6px;
}
.oct-form textarea {
  resize: vertical;
}
.oct-form .oct-primary {
  background: var(--oct-accent);
  border-color: var(--oct-accent);
  color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base, white));
  font-weight: 600;
}
.oct-form button:disabled {
  opacity: 0.6;
  cursor: wait;
}
.oct-workbench summary,
.oct-launch summary {
  cursor: pointer;
  padding: 6px 0;
}
.oct-rail > details > summary {
  font-size: 16px;
  font-weight: 600;
}
.oct-launch details {
  margin-top: 12px;
}
.oct-filters {
  gap: 2px;
}
.oct-filters button {
  font-size: 13px;
  border-color: transparent;
}
.oct-filters [aria-pressed="true"],
.oct-run[aria-pressed="true"] {
  background: color-mix(in srgb, var(--oct-accent) 11%, transparent);
}
.oct-run {
  font: inherit;
  background: none;
  border: 0;
  border-top: 1px solid var(--oct-line);
  width: 100%;
  text-align: start;
  color: inherit;
  display: grid;
  gap: 5px;
  padding: 12px 8px;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.oct-run small[data-live="true"] {
  color: var(--oct-accent);
}
.oct-run code {
  font-size: 12px;
}
.oct-empty {
  margin: auto;
  padding: 20px;
}
.oct-inspector .dtr-sv-diff-panel {
  max-height: none;
}
.oct-inspector .dtr-sv-diff-code {
  font-size: 13px;
}
.oct-workbench [role="alert"] {
  color: var(--dsw-alias-label-danger, indianred);
}
@container (max-width:960px) {
  .oct-session {
    display: flex;
    flex-direction: column;
    overflow: auto;
  }
  .oct-control {
    flex: 1;
    min-height: 420px;
  }
  .oct-inspector {
    flex: none;
    border-left: 0;
    border-top: 1px solid var(--oct-line);
    max-height: 55vh;
  }
}
@container (max-width:620px) {
  .oct-tasks {
    display: flex;
    flex-direction: column;
    overflow: auto;
  }
  .oct-rail {
    max-height: 46%;
    flex: none;
    border-right: 0;
    border-bottom: 1px solid var(--oct-line);
  }
  .oct-tabs {
    padding-inline: 4px;
  }
  .oct-tabs button {
    padding: 7px 5px;
  }
  .oct-bar {
    padding: 10px;
  }
  .oct-session {
    min-height: 220px;
  }
}

/* Compact workbench and shared settings surface */
.oct-workbench, .oct-launch { --oct-line: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 13%, transparent)); font-size: 13.5px; line-height: 1.45; font-variant-numeric: tabular-nums; }
.oct-bar { flex-wrap: nowrap; gap: 18px; padding: 8px 20px; border-bottom: 1px solid var(--oct-line); background: var(--dsw-alias-bg-base, Canvas); }
.oct-bar h1 { font-size: 15.5px; font-weight: 650; white-space: nowrap; letter-spacing: -0.01em; }
.oct-bar svg { width: 19px; height: 19px; }
.oct-tabs { flex: 1; flex-wrap: nowrap; overflow-x: auto; border: 0; padding: 0; gap: 2px; }
.oct-tabs button { white-space: nowrap; padding: 9px 12px; color: var(--dsw-alias-label-secondary, GrayText); border-radius: 0; }
.oct-tabs button:hover { color: var(--dsw-alias-label-primary, CanvasText); }
.oct-tabs button[aria-current] { color: var(--dsw-alias-label-primary, CanvasText); }
.oct-back { white-space: nowrap; font-size: 12.5px; color: var(--dsw-alias-label-secondary, GrayText); }
.oct-back:hover { color: var(--dsw-alias-label-primary, CanvasText); background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent)); }
.oct-page { box-sizing: border-box; inline-size: 100%; max-inline-size: none; margin: 0; padding: 0; }
.oct-page[hidden] { display: none; }
.oct-page-inner { box-sizing: border-box; inline-size: 100%; max-inline-size: 60rem; margin-inline: auto; padding: 24px 20px 44px; }
.oct-agy-section { margin-block-start: 28px; padding-block-start: 22px; border-block-start: 1px solid var(--oct-line); }
.oct-agy-section[hidden] { display: none; }
.oct-rail { padding: 14px 12px; background: var(--dsw-alias-bg-layer-1, transparent); }
.oct-new { width: 100%; font: inherit; font-weight: 600; border: 0; border-radius: 8px; padding: 9px 12px; background: var(--oct-accent); color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base, white)); cursor: pointer; }
.oct-new:hover { opacity: 0.92; }
.oct-launch .oct-primary { background: var(--oct-accent); border-color: var(--oct-accent); color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base, white)); font-weight: 600; }
.oct-launch p { margin: 4px 0; color: var(--dsw-alias-label-secondary, GrayText); }
.oct-rail h3 { margin: 18px 4px 8px; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-secondary, GrayText); }
.oct-filters { display: flex; flex-wrap: nowrap; margin-bottom: 10px; padding: 3px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 5%, transparent)); }
.oct-filters button { flex: 1; padding: 5px 4px; white-space: nowrap; border-radius: 6px; font-size: 12.5px; color: var(--dsw-alias-label-secondary, GrayText); }
.oct-filters [aria-pressed="true"] { background: var(--dsw-alias-bg-base, Canvas); color: var(--dsw-alias-label-primary, CanvasText); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.oct-run { border: 1px solid transparent; border-radius: 8px; margin: 2px 0; padding: 10px; }
.oct-run:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)); }
.oct-run[aria-pressed="true"] { border-color: color-mix(in srgb, var(--oct-accent) 35%, var(--oct-line)); background: color-mix(in srgb, var(--oct-accent) 9%, transparent); }
.oct-run strong { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; line-height: 1.4; font-size: 13px; }
.oct-run span, .oct-run small { color: var(--dsw-alias-label-secondary, GrayText); font-size: 12px; }
.oct-phase { display: flex; gap: 6px; align-items: center; }
.oct-phase > span { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary, #89939f); }
.oct-phase[data-phase="running"] > span, .oct-phase[data-phase="selecting"] > span, .oct-phase[data-phase="reviewing"] > span { background: var(--dsw-alias-state-business-primary, #3985c7); }
.oct-phase[data-phase="completed"] > span { background: var(--dsw-alias-state-success-primary, #31865d); }
.oct-phase[data-phase="failed"] > span { background: var(--dsw-alias-state-error-primary, #c44747); }
.oct-workbench :is(button, input, select, textarea), .oct-launch button { transition: color 160ms ease-out, background-color 160ms ease-out, border-color 160ms ease-out, box-shadow 160ms ease-out, opacity 160ms ease-out; }
.oct-workbench :is(button, input, select, textarea):focus-visible, .oct-launch button:focus-visible { outline: 2px solid var(--oct-accent); outline-offset: 2px; }
.oct-form :is(input:not([type="checkbox"]), textarea, select), .oct-form button, .oct-bar button, .oct-launch button { border-radius: 8px; }
.oct-inspector .dtr-sv-file-browser { display: grid; gap: 8px; padding: 8px 0; }
.dtr-sv-file-browser input { width: 100%; box-sizing: border-box; padding: 7px 10px; border: 1px solid var(--oct-line); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, Canvas); color: inherit; font: inherit; font-size: 12.5px; }
.dtr-sv-file-controls { display: flex; gap: 6px; flex-wrap: wrap; }
.oct-inspector .dtr-sv-diff-files { display: grid; align-content: start; max-height: 300px; overflow: auto; padding: 0; gap: 2px; }
.dtr-sv-file-browser details { min-width: 0; }
.dtr-sv-file-browser summary { padding: 5px 6px; border-radius: 6px; color: var(--dsw-alias-label-secondary, GrayText); font-size: 12px; font-weight: 550; overflow-wrap: anywhere; }
.dtr-sv-file-browser summary:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)); color: var(--dsw-alias-label-primary, CanvasText); }
.dtr-sv-file-browser .dtr-sv-diff-file-chip { display: block; width: 100%; text-align: start; overflow-wrap: anywhere; }
.dtr-sv-evidence { color: var(--dsw-alias-label-secondary, GrayText); font-size: 12px; margin-top: 2px; }
.dtr-sv-evidence summary { padding: 2px 0; color: var(--dsw-alias-label-tertiary, GrayText); }
.dtr-sv-evidence p { margin: 4px 0; overflow-wrap: anywhere; }
.oct-control .dtr-sv-meta { gap: 4px 6px; }
.oct-control .dtr-sv-pill { border: 0; padding: 0; background: transparent; color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; }
.oct-control .dtr-sv-meta > *:not(:first-child)::before { content: "·"; margin-right: 6px; opacity: 0.45; }
.oct-launch nav { margin-top: 14px; }
@container (max-width: 800px) { .oct-bar { flex-wrap: wrap; gap: 4px 12px; } .oct-tabs { order: 3; flex-basis: 100%; } .oct-back { margin-inline-start: auto; } }

/* Session hierarchy and quiet workbench surfaces */
.oct-workbench { --oct-line: color-mix(in srgb, currentColor 9%, transparent); }
.oct-bar { min-height: 46px; box-sizing: border-box; padding: 0 16px; gap: 16px; }
.oct-tabs { align-self: stretch; }
.oct-tabs button { border-radius: 0; padding-block: 0; border-bottom: 2px solid transparent; }
.oct-tabs button[aria-current] { border-bottom-color: var(--oct-accent); }
.oct-bar .oct-back { border-color: transparent; background: transparent; }
.oct-tasks { grid-template-columns: minmax(256px, 304px) minmax(0, 1fr); }
.oct-session { grid-template-columns: minmax(0, 1fr) minmax(300px, 380px); }
.oct-session[data-inspector-open="false"] { grid-template-columns: minmax(0, 1fr); }
.oct-rail { padding: 12px 10px 18px; background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 2%, transparent)); }
.oct-rail-toolbar { display: flex; gap: 6px; align-items: center; margin-bottom: 10px; }
.oct-search { display: flex; align-items: center; gap: 5px; min-width: 0; flex: 1; padding: 0 8px; height: 30px; border: 1px solid var(--oct-line); border-radius: 7px; background: var(--dsw-alias-bg-base, Canvas); color: var(--dsw-alias-label-tertiary, GrayText); transition: border-color 140ms cubic-bezier(.22,1,.36,1), box-shadow 140ms cubic-bezier(.22,1,.36,1); }
.oct-search:focus-within { border-color: color-mix(in srgb, var(--oct-accent) 55%, transparent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--oct-accent) 12%, transparent); color: var(--dsw-alias-label-secondary, GrayText); }
.oct-search svg { flex: none; width: 14px; height: 14px; }
.oct-search input { min-width: 0; width: 100%; border: 0; outline: 0; color: var(--dsw-alias-label-primary, CanvasText); background: transparent; font: inherit; font-size: 12px; }
.oct-search button { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 16px; padding: 0; }
.oct-new { flex: none; width: auto; white-space: nowrap; padding: 6px 9px; border: 1px solid color-mix(in srgb, var(--oct-accent) 20%, transparent); border-radius: 7px; background: color-mix(in srgb, var(--oct-accent) 10%, var(--oct-bg)); color: var(--dsw-alias-label-primary, CanvasText); box-shadow: 0 1px 2px #0000000d; font-size: 12px; }
.oct-new:hover { background: color-mix(in srgb, var(--oct-accent) 17%, var(--oct-bg)); }
.oct-filters { gap: 2px; }
.oct-filters button { border: 0; }
.oct-filters button span, .oct-group-count, .oct-run-rest, .dtr-sv-file-counts { font-variant-numeric: tabular-nums; }
.oct-filters button span { opacity: .65; }
.oct-no-matches { color: var(--dsw-alias-label-secondary, GrayText); padding: 8px; }
.oct-group { margin-top: 6px; }
.oct-group:first-of-type { margin-top: 2px; }
.oct-group-header { display: flex; align-items: center; height: 30px; position: relative; }
.oct-group-toggle { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; height: 30px; padding: 0 6px; color: var(--dsw-alias-label-secondary, GrayText); border: 0; background: transparent; text-align: start; cursor: pointer; border-radius: 6px; font: inherit; }
.oct-group-toggle:hover, .oct-group-header:focus-within .oct-group-toggle { background: color-mix(in srgb, currentColor 5%, transparent); }
.oct-group-toggle > svg { width: 14px; height: 14px; flex: none; }
.oct-chevron { display: flex; transition: transform 160ms cubic-bezier(.22,1,.36,1); }
.oct-chevron svg { width: 11px; height: 11px; }
.oct-chevron[data-expanded="true"] { transform: rotate(90deg); }
.oct-group-title { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 550; }
.oct-group-count { font-size: 11px; opacity: .7; }
.oct-group-status { width: 6px; height: 6px; border-radius: 50%; background: var(--oct-accent); }
.oct-group-status[data-status="live"], .oct-run-dot[data-phase="running"], .oct-run-dot[data-phase="reviewing"], .oct-run-dot[data-phase="selecting"] { background: var(--dsw-alias-state-business-primary, #3985c7); animation: oct-pulse 2s ease-in-out infinite; }
.oct-group-status[data-status="pending"], .oct-run-dot[data-phase="killed"] { background: var(--dsw-alias-state-warn-label, #bf8a35); }
.oct-run-dot[data-phase="completed"] { background: var(--dsw-alias-state-success-primary, #31865d); }
.oct-run-dot[data-phase="failed"] { background: var(--dsw-alias-state-error-primary, #c44747); }
@keyframes oct-pulse { 50% { box-shadow: 0 0 0 3px color-mix(in srgb, #3985c7 18%, transparent); } }
.oct-icon-button { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; flex: none; border: 0; border-radius: 5px; background: transparent; color: var(--dsw-alias-label-secondary, GrayText); cursor: pointer; }
.oct-icon-button:hover { color: var(--dsw-alias-label-primary, CanvasText); background: color-mix(in srgb, currentColor 7%, transparent); }
.oct-icon-danger:hover, .oct-header-delete:hover { color: var(--dsw-alias-state-error-primary, #c44747) !important; background: color-mix(in srgb, #c44747 11%, transparent) !important; border-color: color-mix(in srgb, #c44747 28%, transparent) !important; }
.oct-group-clear { display: none; margin-left: 2px; }
.oct-group-header:hover .oct-group-clear, .oct-group-header:focus-within .oct-group-clear { display: inline-flex; }
.oct-group-runs { position: relative; padding-left: 18px; margin-top: 2px; }
.oct-group-runs::before { content: ''; position: absolute; left: 11px; top: 2px; bottom: 6px; width: 1px; background: var(--oct-line); }
.oct-run { position: relative; display: flex; align-items: center; height: 34px; width: 100%; padding: 0; margin: 1px 0; border: 0; border-radius: 6px; background: transparent; transition: background-color 140ms cubic-bezier(.22,1,.36,1); }
.oct-run:hover { background: color-mix(in srgb, currentColor 4.5%, transparent); }
.oct-run[data-selected="true"], .oct-run[data-selected="true"]:hover { background: color-mix(in srgb, currentColor 8.5%, transparent); }
.oct-run[data-selected="true"]::before { content: ''; position: absolute; left: 0; top: 5px; bottom: 5px; width: 2px; border-radius: 2px; background: var(--oct-accent); }
.oct-run-main { display: flex; align-items: center; gap: 8px; min-width: 0; height: 100%; flex: 1; padding: 0 7px; border: 0; background: transparent; color: inherit; text-align: start; font: inherit; cursor: pointer; }
.oct-run-dot { position: relative; z-index: 1; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary, #89939f); }
.oct-run-dot[data-unread="true"] { outline: 2px solid color-mix(in srgb, var(--oct-accent) 35%, transparent); outline-offset: 2px; }
.oct-run-title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 13px; }
.oct-run[data-selected="true"] .oct-run-title { font-weight: 550; }
.oct-run-rest { display: flex; flex: none; align-items: center; gap: 5px; color: var(--dsw-alias-label-tertiary, GrayText); font-size: 11.5px; transition: opacity 140ms cubic-bezier(.22,1,.36,1); }
.oct-branch-icon { display: flex; color: var(--dsw-alias-state-warn-label, #bf8a35); }
.oct-branch-icon svg { width: 13px; height: 13px; }
.oct-run-delete { position: absolute; right: 5px; opacity: 0; pointer-events: none; transition: opacity 140ms cubic-bezier(.22,1,.36,1), color 140ms cubic-bezier(.22,1,.36,1), background-color 140ms cubic-bezier(.22,1,.36,1); }
.oct-run:hover .oct-run-rest, .oct-run:focus-within .oct-run-rest { opacity: 0; }
.oct-run:hover .oct-run-delete, .oct-run:focus-within .oct-run-delete { opacity: 1; pointer-events: auto; }
.oct-modal-backdrop { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 20px; background: #0007; backdrop-filter: blur(4px); }
.oct-modal { box-sizing: border-box; width: min(460px, 100%); max-height: min(85vh, 780px); overflow: auto; padding: 20px; border: 1px solid var(--oct-line); border-radius: 14px; background: var(--dsw-alias-bg-layer-1, var(--oct-bg)); box-shadow: 0 18px 60px #0005; }
.oct-modal-head, .oct-inspector-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.oct-modal-head h2 { font-size: 16px; margin: 0; }
.oct-modal p { color: var(--dsw-alias-label-secondary, GrayText); }
.oct-modal .oct-delete-title strong { color: var(--dsw-alias-label-primary, CanvasText); }
.oct-delete-warning { color: var(--dsw-alias-state-warn-label, #bf8a35) !important; }
.oct-branch-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 7px; border: 1px solid var(--oct-line); border-radius: 6px; font-size: 12px; }
.oct-discard-option { display: flex; align-items: center; gap: 8px; margin: 14px 0; }
.oct-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }
.oct-modal-actions button { font: inherit; cursor: pointer; padding: 6px 12px; border: 1px solid var(--oct-line); border-radius: 7px; color: inherit; background: transparent; }
.oct-modal-actions .oct-danger { color: white; background: var(--dsw-alias-state-error-primary, #b84242); border-color: transparent; }
.oct-modal button:disabled { opacity: .55; cursor: wait; }
.oct-control .dtr-sv-header { padding: 12px 24px; background: color-mix(in srgb, var(--dsw-alias-bg-base, Canvas) 92%, transparent); backdrop-filter: blur(10px); }
.oct-control .dtr-sv-title { font-size: 14.5px; font-weight: 600; letter-spacing: -.015em; }
.oct-control .dtr-sv-actions { gap: 5px; }
.oct-control .dtr-sv-actions .dtr-sv-btn { display: inline-flex; align-items: center; gap: 5px; border-radius: 7px; }
.oct-control .oct-inspector-toggle[aria-expanded="true"] { background: color-mix(in srgb, currentColor 8%, transparent); color: var(--dsw-alias-label-primary, CanvasText); border-color: color-mix(in srgb, currentColor 18%, transparent); }
.oct-inspector-indicator { color: var(--dsw-alias-state-warn-label, #bf8a35); font-variant-numeric: tabular-nums; }
.oct-session-meta { position: relative; color: var(--dsw-alias-label-secondary, GrayText); }
.oct-control .oct-session-meta > *:not(:first-child)::before { content: none; }
.oct-routing-details { display: inline-block; }
.oct-routing-details summary { padding: 0; color: var(--dsw-alias-label-tertiary, GrayText); }
.oct-routing-tray { padding: 9px 12px; margin-top: 7px; border: 1px solid var(--oct-line); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, var(--oct-bg)); font-size: 12px; line-height: 1.5; }
.oct-routing-tray p { margin: 3px 0; }
.oct-inspector { padding: 14px; background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 2%, transparent)); }
.oct-inspector-head { padding-bottom: 10px; margin-bottom: 10px; border-bottom: 1px solid var(--oct-line); }
.oct-inspector-head h3 { margin: 0; font-size: 13px; font-weight: 600; }
.oct-control .dtr-sv-scroll { padding: 20px 24px 28px; }
.oct-control .dtr-sv-stream, .oct-control .dtr-sv-composer-shell, .oct-control .dtr-sv-scroll > .dtr-sv-user-row { box-sizing: border-box; max-width: 840px; width: 100%; margin-inline: auto; }
.oct-control .dtr-sv-composer-shell { flex: none; padding: 0 24px 18px; }
.oct-control .dtr-sv-composer { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; padding: 10px; border: 1px solid var(--oct-line); border-radius: 14px; background: var(--dsw-alias-bg-layer-1, var(--oct-bg)); box-shadow: 0 3px 14px #0000000d; }
.oct-control .dtr-sv-composer:focus-within { border-color: color-mix(in srgb, var(--oct-accent) 50%, transparent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--oct-accent) 12%, transparent); }
.oct-control .dtr-sv-composer-row { display: contents; }
.oct-control .dtr-sv-textarea { grid-column: 1 / -1; width: 100%; box-sizing: border-box; border: 0; outline: 0; padding: 4px; background: transparent; resize: vertical; }
.oct-control .dtr-sv-textarea:focus { outline: 0; }
.oct-control .dtr-sv-queue-strip, .oct-control .dtr-sv-composer > .dtr-sv-wt-msg { grid-column: 1 / -1; }
.oct-control .dtr-sv-composer-controls { grid-column: 1; min-width: 0; }
.oct-control .dtr-sv-composer-controls select { max-width: 170px; border: 0; border-radius: 6px; background: transparent; }
.oct-control .dtr-sv-composer-controls select:hover { background: color-mix(in srgb, currentColor 6%, transparent); }
.oct-control .dtr-sv-composer-actions { grid-column: 2; display: flex; align-items: center; gap: 8px; }
.dtr-sv-send-actions { display: flex; gap: 4px; }
.oct-enter-hint { color: var(--dsw-alias-label-tertiary, GrayText); font-size: 11px; }
.oct-control .dtr-sv-composer-actions .dtr-sv-btn-primary { border-radius: 8px; }
.dtr-sv-file-browser .dtr-sv-diff-file-chip { display: flex; align-items: center; gap: 7px; }
.dtr-sv-file-status[data-status="added"], .dtr-sv-file-status[data-status="untracked"] { color: var(--dsw-alias-state-success-primary, #31865d); }
.dtr-sv-file-status[data-status="modified"], .dtr-sv-file-status[data-status="renamed"] { color: var(--dsw-alias-state-business-primary, #3985c7); }
.dtr-sv-file-status[data-status="deleted"] { color: var(--dsw-alias-state-error-primary, #c44747); }
.dtr-sv-file-name { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dtr-sv-file-dir { color: var(--dsw-alias-label-tertiary, GrayText); }
.dtr-sv-file-counts { display: flex; gap: 4px; }
.oct-workbench :is(button, input, select, textarea), .oct-launch button { transition-timing-function: cubic-bezier(.22,1,.36,1); }
@container (max-width: 960px) { .oct-session[data-inspector-open="false"] { display: grid; } }
@container (max-width: 620px) { .oct-tasks { grid-template-columns: minmax(0,1fr); } .oct-rail-toolbar { flex-wrap: wrap; } }
@media (prefers-reduced-motion: reduce) { .oct-workbench *, .oct-launch * { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; } }
`;
//# sourceMappingURL=octopus-styles.js.map