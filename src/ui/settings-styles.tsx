import * as React from 'react';
import { sessionStorageStyles } from './octopus-styles.ts';

const CSS = `
.dtr-editor {
  --dtr-ink: var(--dsw-alias-label-primary, CanvasText);
  --dtr-muted: var(--dsw-alias-label-secondary, GrayText);
  --dtr-base: var(--dsw-alias-bg-base, Canvas);
  --dtr-surface: var(--dsw-alias-bg-layer-1, Canvas);
  --dtr-raised: var(--dsw-alias-bg-layer-2, var(--dtr-surface));
  --dtr-overlay: var(--dsw-alias-bg-overlay, var(--dtr-raised));
  --dtr-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dtr-ink) 6%, transparent));
  --dtr-subtle: var(--dsw-alias-bg-module-platform, color-mix(in srgb, var(--dtr-ink) 5%, transparent));
  --dtr-border: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 20%, transparent));
  --dtr-border-soft: var(--dsw-alias-border-l1, color-mix(in srgb, var(--dtr-ink) 10%, transparent));
  --dtr-outline: var(--dsw-alias-border-selected, var(--dtr-border));
  --dtr-brand: var(--dsw-alias-brand-primary, #356caa);
  --dtr-on-brand: var(--dsw-alias-label-primary-foreground, var(--dtr-base));
  --dtr-accent: var(--dsw-alias-state-business-primary, var(--dtr-brand));
  --dtr-tint: color-mix(in srgb, var(--dtr-brand) 10%, var(--dtr-surface));
  --dtr-shadow: color-mix(in srgb, var(--dtr-ink) 14%, transparent);
  --dtr-warn: var(--dsw-alias-state-warn-primary, #996600);
  --dtr-error: var(--dsw-alias-state-error-primary, #b93737);
  --dtr-success: var(--dsw-alias-state-success-primary, #31865d);
  container: dtr-editor / inline-size;
  color: var(--dtr-ink);
  font-size: 13.5px;
  line-height: 1.5;
  inline-size: 100%;
  max-inline-size: 72rem;
  min-inline-size: 0;
  margin-inline: auto;
  padding-block: 4px 0;
}
.dtr-editor * { box-sizing: border-box; }
.dtr-editor :is(h2, h3, h4, p, ul) { margin: 0; }
.dtr-editor h2 { font-size: 19px; line-height: 1.3; font-weight: 650; letter-spacing: -0.01em; }
.dtr-editor h3 { font-size: 15px; line-height: 1.35; font-weight: 650; letter-spacing: -0.005em; }
.dtr-editor h4 { font-size: 13.5px; font-weight: 620; }
.dtr-editor svg { display: block; flex: none; inline-size: 15px; block-size: 15px; }
.dtr-muted { color: var(--dtr-muted); font-size: 12.5px; }
.dtr-text-warn { color: var(--dtr-warn); }

/* Top bar: segmented tabs + compact live status strip */
.dtr-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  margin-block-end: 18px;
  padding-block-end: 12px;
  border-block-end: 1px solid var(--dtr-border-soft);
}
.dtr-editor .dtr-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 10px;
  border: 1px solid var(--dtr-border-soft);
  background: var(--dtr-surface);
}
.dtr-editor .dtr-tabs button {
  min-block-size: 30px;
  padding: 4px 13px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--dtr-muted);
  font-size: 13px;
  font-weight: 550;
}
.dtr-editor .dtr-tabs button:hover:not([aria-selected=true]) {
  color: var(--dtr-ink);
  background: var(--dtr-hover);
}
.dtr-editor .dtr-tabs button[aria-selected=true] {
  background: var(--dtr-raised);
  color: var(--dtr-ink);
  font-weight: 650;
  box-shadow: 0 1px 3px color-mix(in srgb, var(--dtr-ink) 10%, transparent);
}
.dtr-editor [role=tabpanel][hidden] { display: none; }

.dtr-policy-status {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  font-size: 12.5px;
  min-inline-size: 0;
}
.dtr-policy-status strong { font-size: 13px; font-weight: 650; color: var(--dtr-ink); }
.dtr-status-dot {
  inline-size: 8px;
  block-size: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--dtr-muted);
}
.dtr-status-dot[data-active=true] { background: var(--dtr-success); }
.dtr-status-dot[data-active=warn] { background: var(--dtr-warn); }
.dtr-status-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--dtr-surface);
  border: 1px solid var(--dtr-border-soft);
  color: var(--dtr-muted);
  font-size: 11.5px;
  line-height: 1.4;
}
.dtr-status-chip-warn {
  color: var(--dtr-warn);
  border-color: color-mix(in srgb, var(--dtr-warn) 40%, var(--dtr-border));
  background: color-mix(in srgb, var(--dtr-warn) 8%, var(--dtr-surface));
}
.dtr-host-notices { display: grid; gap: 6px; margin-block-end: 12px; }

/* Smart routing card */
.dtr-smart-card {
  display: grid;
  gap: 16px;
  padding: 16px 18px;
  border: 1px solid var(--dtr-border);
  border-radius: 14px;
  background: var(--dtr-surface);
  transition: border-color 160ms ease;
}
.dtr-smart-card-active {
  border-color: color-mix(in srgb, var(--dtr-brand) 38%, var(--dtr-border));
}
.dtr-smart-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}
.dtr-smart-header-copy { display: grid; gap: 4px; min-inline-size: 0; }
.dtr-smart-title-row { gap: 8px; }
.dtr-smart-toggle-wrap { flex: none; display: flex; align-items: center; gap: 8px; padding-block-start: 2px; }
.dtr-smart-body { display: grid; gap: 16px; min-inline-size: 0; }
.dtr-smart-controls-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 14px 18px;
  padding-block-start: 14px;
  border-block-start: 1px solid var(--dtr-border-soft);
  align-items: start;
}
.dtr-smart-field-block { display: grid; gap: 6px; min-inline-size: 0; }
.dtr-smart-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dtr-ink);
}
.dtr-required-mark { color: var(--dtr-error); font-weight: 700; }
.dtr-smart-micro { font-size: 12px; line-height: 1.45; }
.dtr-smart-static-val { font-size: 13px; font-weight: 600; }
.dtr-editor .dtr-reviewer-select { min-block-size: 36px; border-radius: 9px; padding-inline: 10px; }
.dtr-editor .dtr-field-attention {
  border-color: color-mix(in srgb, var(--dtr-warn) 70%, var(--dtr-border));
  background: color-mix(in srgb, var(--dtr-warn) 5%, var(--dtr-base));
}
.dtr-smart-legacy-bar { padding-block-start: 10px; border-block-start: 1px solid var(--dtr-border-soft); }
.dtr-smart-block-note { padding: 8px 10px; border-radius: 8px; background: var(--dtr-base); }

/* Segmented preference control */
.dtr-segmented {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 3px;
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--dtr-border);
  background: var(--dtr-base);
}
.dtr-editor .dtr-seg-btn {
  min-block-size: 30px;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dtr-muted);
  font-size: 12.5px;
  font-weight: 550;
  white-space: nowrap;
}
.dtr-editor .dtr-seg-btn:hover:not(:disabled):not([aria-checked=true]) {
  color: var(--dtr-ink);
  background: var(--dtr-hover);
}
.dtr-editor .dtr-seg-btn[aria-checked=true] {
  background: var(--dtr-brand);
  color: var(--dtr-on-brand);
  font-weight: 650;
}

/* Try-a-task fold inside smart card */
.dtr-try-fold {
  border-block-start: 1px solid var(--dtr-border-soft);
  padding-block-start: 8px;
}
.dtr-try-fold > summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 7px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dtr-muted);
  list-style: none;
}
.dtr-try-fold > summary::-webkit-details-marker { display: none; }
.dtr-try-fold > summary::before { content: '▸'; font-size: 11px; }
.dtr-try-fold[open] > summary::before { content: '▾'; }
.dtr-try-fold > summary:hover { color: var(--dtr-ink); background: var(--dtr-hover); }

.dtr-bench {
  display: grid;
  gap: 10px;
  margin-block-start: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dtr-border-soft);
  background: var(--dtr-base);
}
.dtr-sample { display: grid; grid-template-columns: minmax(10rem, 1fr) minmax(12rem, 1.8fr); align-items: end; gap: 14px; }
.dtr-result { display: grid; gap: 3px; min-width: 0; overflow-wrap: anywhere; }
.dtr-result small { color: var(--dtr-muted); font-size: 11.5px; }
.dtr-result strong { font-size: 13.5px; }
.dtr-bench-reason { font-size: 12.5px; color: var(--dtr-ink); }
.dtr-bench-reasons summary { font-size: 12px; color: var(--dtr-muted); padding-block: 4px; }
.dtr-breakdown { list-style: none; padding: 6px 0 0; display: grid; gap: 5px; font-size: 12px; }
.dtr-breakdown li { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; padding-block: 3px; border-block-end: 1px solid var(--dtr-border-soft); }
.dtr-breakdown li:last-child { border-block-end: 0; }

/* Fixed preferences section */
.dtr-fixed-panel { display: grid; gap: 18px; margin-block-start: 22px; }
.dtr-section-head { display: grid; gap: 4px; }
.dtr-section-subhead { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dtr-routing-list { margin-block-start: 4px; }
.dtr-preset-note { margin-block-start: 6px; }

/* Base primitives */
.dtr-header, .dtr-stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px; min-inline-size: 0; }
.dtr-section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; margin-block-start: 20px; min-inline-size: 0; }
.dtr-card { border: 1px solid var(--dtr-border-soft); border-radius: 12px; background: var(--dtr-surface); }
.dtr-note { display: grid; gap: 8px; padding: 12px 14px; overflow-wrap: anywhere; }
.dtr-inline { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dtr-editor fieldset { border: 0; margin: 0; padding: 0; min-inline-size: 0; }
.dtr-editor :where(button, input, select, summary, [tabindex]) { scroll-margin-block: 16px 96px; }
.dtr-editor :where(button, input, select) {
  font: inherit;
  font-size: 13px;
  color: inherit;
  border: 1px solid var(--dtr-border);
  border-radius: 8px;
  background: var(--dtr-base);
  min-inline-size: 0;
}
.dtr-editor :where(button, summary) { cursor: pointer; }
.dtr-editor :where(button, select, input:not([type=checkbox]):not([type=radio])) { min-block-size: 34px; padding: 6px 11px; }
.dtr-editor :where(select, input:not([type=checkbox]):not([type=radio])) { inline-size: 100%; }
.dtr-editor :where(button, select, input, summary) { transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease; }
.dtr-editor :where(button, summary):hover:not(:disabled) { background-color: var(--dtr-hover); }
.dtr-editor :focus-visible { outline: 2px solid var(--dtr-accent); outline-offset: 2px; }
.dtr-editor :where(button, input, select):disabled { opacity: .5; cursor: not-allowed; }
.dtr-editor [aria-invalid=true] { border-color: var(--dtr-error); }
.dtr-editor button.dtr-primary {
  background-color: var(--dtr-brand);
  color: var(--dtr-on-brand);
  border-color: var(--dtr-brand);
  font-weight: 620;
}
.dtr-editor button.dtr-primary:hover:not(:disabled) {
  background-color: color-mix(in srgb, var(--dtr-brand) 88%, var(--dtr-base));
}
.dtr-editor button.dtr-ghost-btn {
  min-block-size: 28px;
  padding: 3px 10px;
  font-size: 12px;
  border-color: transparent;
  background: transparent;
  color: var(--dtr-muted);
}
.dtr-editor button.dtr-ghost-btn:hover:not(:disabled) {
  color: var(--dtr-ink);
  background-color: var(--dtr-hover);
}
.dtr-editor button.dtr-danger-button { color: var(--dtr-error); border-color: color-mix(in srgb, var(--dtr-error) 40%, var(--dtr-border)); background: transparent; }
.dtr-editor button.dtr-danger-button:hover:not(:disabled) { background-color: color-mix(in srgb, var(--dtr-error) 10%, var(--dtr-base)); }
.dtr-field { display: grid; gap: 4px; min-inline-size: 0; color: var(--dtr-muted); font-size: 12px; }
.dtr-editor .dtr-field :where(input, select, button) { color: var(--dtr-ink); }
.dtr-sr-only { position: absolute; inline-size: 1px; block-size: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* Host presets save independently from the routing draft below. */
.dtr-editor > .dtr-work-style { margin-block-start: 0; }
.dtr-presets { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-block-start: 6px; overflow-wrap: anywhere; }
.dtr-preset-heading, .dtr-preset-session, .dtr-preset-feedback { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.dtr-preset-heading { align-items: baseline; }
.dtr-preset-session { justify-content: space-between; }
.dtr-exposure { margin-block: 20px; }
.dtr-exposure summary { font-size: 13px; cursor: pointer; color: var(--dtr-brand); }
.dtr-exposure-report { font-size: 13px; padding-top: 10px; }
.dtr-exposure-report > button { float: inline-end; margin-inline-start: 8px; }
.dtr-exposure-stats { display: flex; flex-wrap: wrap; gap: 6px 18px; font-variant-numeric: tabular-nums; }
.dtr-exposure-report { container-type: inline-size; }
.dtr-exposure-report > p { margin-block: 6px; }
.dtr-exposure-report > .dtr-exposure-stats { padding-block: 6px; }
.dtr-tool-perspective { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin: 12px 0; }
.dtr-tool-perspective button { font-size: 12px; padding: 6px 9px; }
.dtr-tool-perspective [aria-pressed=true] { color: var(--dtr-brand); background: var(--dtr-tint); border-color: var(--dtr-brand); }
.dtr-bridge-summary { background: var(--dtr-surface); border: 1px solid var(--dtr-border); padding: 10px; margin: 8px 0; border-radius: 10px; }
.dtr-bridge-summary progress { width: 100%; height: 8px; accent-color: var(--dtr-brand); }
.dtr-tool-changes { margin: 8px 0; font-size: 12px; }
.dtr-tool-controls { margin-block-start: 12px; }
.dtr-tool-controls > * { min-width: 0; }
.dtr-tool-controls { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.dtr-tool-sort { display: grid; grid-template-columns: minmax(0, 1fr) 34px; gap: 4px; }
.dtr-tool-sort > button:last-child { padding: 0; font: 600 17px/1 system-ui, sans-serif; }
.dtr-exposure-tools { margin-block: 10px; overflow: auto; max-block-size: min(480px,60vh); scrollbar-gutter: stable;
  border: 1px solid var(--dtr-border); border-radius: 10px; font-variant-numeric: tabular-nums; }
.dtr-exposure-tools table { width: 100%; table-layout: fixed; border-spacing: 0; font-size: 12px; }
.dtr-exposure-tools td { padding: 0; }
.dtr-tool-line > td { padding: 10px 4px; border-block-start: 1px solid var(--dtr-border); }
.dtr-tool-line > td:first-child, .dtr-tool-head th:first-child { padding-inline-start: 10px; }
.dtr-tool-line > td:last-child { padding-inline-end: 10px; }
.dtr-tool-line small { display: block; margin-block-start: 3px; color: var(--dtr-muted); font-size: 11px; }
.dtr-tool-head { position: sticky; inset-block-start: 0; background: var(--dtr-base); z-index: 1; }
.dtr-tool-head th { padding: 3px 4px; text-align: start; font-weight: 600; }
.dtr-tool-head th:nth-child(2) { width: 74px; }
.dtr-tool-head th:nth-child(3) { width: 56px; }
.dtr-tool-head th:nth-child(4) { width: 64px; }
.dtr-tool-head th:nth-child(5) { width: 100px; }
.dtr-tool-head th:last-child { width: 139px; }
.dtr-tool-head button { display: flex; align-items: center; gap: 3px; width: 100%; padding: 0;
  font: inherit; white-space: nowrap; border: 0; background: transparent; }
.dtr-tool-head button span { color: var(--dtr-muted); font: 500 14px/1 system-ui, sans-serif; }
.dtr-tool-head [aria-sort] button span { font-size: 16px; font-weight: 700; }
.dtr-tool-head [aria-sort] button, .dtr-tool-head [aria-sort] button span,
.dtr-tool-head button:is(:hover, :focus-visible) { color: var(--dtr-brand); }
.dtr-tool-head button:is(:hover, :focus-visible) { background: var(--dtr-hover); }
.dtr-tool-item:focus-within, .dtr-tool-item:hover { background: var(--dtr-surface); }
.dtr-editor button.dtr-tool-name { text-align: start; border: 0; padding: 0; min-block-size: 22px;
  background: none; color: var(--dtr-brand); font-size: 12px; }
.dtr-tool-name code { overflow-wrap: anywhere; white-space: normal; }
.dtr-tool-name[aria-expanded=true] { text-decoration: underline; }
.dtr-tool-history { border-inline-start: 2px solid var(--dtr-brand); margin: 0 10px 12px;
  padding-inline-start: 10px; font-size: 12px; }
.dtr-tool-record, .dtr-tool-bars { display: flex; align-items: center; gap: 6px 16px; margin-block: 6px; flex-wrap: wrap; }
.dtr-tool-record time { color: var(--dtr-muted); }
.dtr-tool-bars { flex-wrap: nowrap; align-items: end; gap: 3px; color: var(--dtr-muted); }
.dtr-tool-bars [role=img] { background: var(--dtr-brand); flex: 1; border-radius: 2px; }
@container (max-width: 590px) {
  .dtr-tool-controls { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dtr-tool-head { display: none; }
  .dtr-exposure-tools :is(table, tbody, tr, td) { display: block; }
  .dtr-tool-item + .dtr-tool-item { border-block-start: 1px solid var(--dtr-border); }
  .dtr-tool-item .dtr-tool-line { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: center; padding: 10px; gap: 8px; }
  .dtr-tool-item .dtr-tool-line > td { border: 0; padding: 0; min-width: 0; }
  .dtr-tool-line > td:first-child { grid-column: 1 / -1; }
  .dtr-tool-line > td:last-child { grid-row: 2; grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; }
  .dtr-tool-line > td:last-child > :first-child { max-inline-size: 54%; }
  .dtr-tool-line > td[data-label]::before { content: attr(data-label) ' '; color: var(--dtr-muted); }
}
.dtr-preset-feedback:empty { display: none; }
.dtr-preset-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.dtr-preset-choice { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 10px; padding: 13px 15px;
  cursor: pointer; border-radius: 12px; border: 1px solid var(--dtr-border); background: var(--dtr-surface);
  transition: background-color 140ms ease-out, border-color 140ms ease-out; }
.dtr-preset-choice:hover:not(:has(:disabled)) { background: var(--dtr-hover); }
.dtr-presets .dtr-preset-choice[data-selected=true] { background: var(--dtr-tint); border-color: color-mix(in srgb, var(--dtr-brand) 65%, var(--dtr-border)); }
.dtr-preset-choice:has(:focus-visible) { outline: 2px solid var(--dtr-accent); outline-offset: 2px; }
.dtr-preset-choice:has(:disabled) { cursor: default; }
.dtr-preset-choice input[type=radio] { appearance: none; margin: 2px 0 0; inline-size: 16px; block-size: 16px;
  border: 1px solid var(--dtr-muted); border-radius: 50%; background: transparent; cursor: inherit; }
.dtr-preset-choice input[type=radio]:checked { border-color: var(--dtr-brand); background: var(--dtr-brand) content-box; padding: 3px; }
@media (forced-colors: active) { .dtr-preset-choice input[type=radio] { appearance: auto; } }
.dtr-preset-choice strong { display: block; margin-block-end: 4px; font-size: 14px; font-weight: 620; }
.dtr-preset-heading > span, .dtr-preset-choice span span, .dtr-preset-session span, .dtr-preset-feedback {
  font-size: 13px; color: color-mix(in srgb, var(--dtr-muted) 75%, var(--dtr-ink)); }
.dtr-preset-warning { font-size: 13px; color: var(--dtr-warn); }
@container dtr-editor (max-width: 36rem) {
  .dtr-preset-options { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .dtr-preset-choice { padding: 11px 12px; }
  .dtr-preset-session button, .dtr-preset-session .dtr-inline { inline-size: 100%; }
  .dtr-preset-choice span span { text-wrap: balance; display: block; }
}

/* Local agent write policy */
.dtr-editor .dtr-mode {
  contain: layout style;
  display: grid;
  grid-template-columns: 1fr auto;
  align-content: start;
  align-items: center;
  gap: 6px 8px;
  padding: 13px 14px;
  border-radius: 12px;
  border: 1px solid var(--dtr-border-soft);
  text-align: start;
  background: var(--dtr-surface);
}
.dtr-mode-check { align-self: center; color: var(--dtr-brand); }
.dtr-mode-title { grid-column: 1 / -1; font-weight: 620; font-size: 13.5px; color: var(--dtr-ink); }
.dtr-editor .dtr-mode:not(:has(.dtr-mode-icon)) .dtr-mode-title { grid-column: 1 / 2; }
.dtr-editor .dtr-mode:not(:has(.dtr-mode-icon)) .dtr-mode-check { grid-column: 2 / 3; justify-self: end; }
.dtr-mode-copy { grid-column: 1 / -1; color: var(--dtr-muted); font-size: 12px; line-height: 1.45; }
.dtr-editor .dtr-mode[aria-checked=true], .dtr-editor .dtr-mode[aria-checked=true]:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--dtr-brand) 55%, var(--dtr-border));
  background-color: var(--dtr-tint);
}
.dtr-summary-bar { display: flex; gap: 8px; align-items: center; padding: 8px 12px; border-radius: 9px; background: var(--dtr-subtle); font-size: 12.5px; color: var(--dtr-muted); }
.dtr-scope { display: flex; gap: 8px; align-items: start; padding-inline: 2px; }
.dtr-scope svg { margin-block-start: 2px; }
.dtr-toggle-row { display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 12px 14px; }
.dtr-toggle-row strong { display: block; margin-block-end: 2px; font-weight: 620; font-size: 13.5px; }
.dtr-toggle-copy { display: grid; gap: 3px; min-inline-size: 0; }
.dtr-wt-automation-card { display: grid; }
.dtr-wt-automation-card .dtr-toggle-row + .dtr-toggle-row { border-block-start: 1px solid var(--dtr-border-soft); }

/* Switches */
.dtr-editor .dtr-switch { position: relative; flex: none; inline-size: 42px; block-size: 24px; min-block-size: 0; padding: 0; border-radius: 999px; border-color: var(--dtr-outline); background-color: var(--dtr-subtle); }
.dtr-editor .dtr-switch::after { content: ''; position: absolute; inset-block-start: 3px; inset-inline-start: 3px; inline-size: 16px; block-size: 16px; border-radius: 50%; background: var(--dtr-muted); transition: transform 150ms ease, background-color 150ms ease; }
.dtr-editor .dtr-switch[aria-checked=true], .dtr-editor .dtr-switch[aria-checked=true]:hover:not(:disabled) { border-color: var(--dtr-brand); background-color: var(--dtr-brand); }
.dtr-editor .dtr-switch[aria-checked=true]::after { transform: translateX(18px); background: var(--dtr-on-brand); }
.dtr-editor .dtr-switch[aria-checked=true]:dir(rtl)::after { transform: translateX(-18px); }
.dtr-editor .dtr-switch-lg { inline-size: 46px; block-size: 26px; }
.dtr-editor .dtr-switch-lg::after { inset-block-start: 3px; inset-inline-start: 3px; inline-size: 18px; block-size: 18px; }
.dtr-editor .dtr-switch-lg[aria-checked=true]::after { transform: translateX(20px); }
.dtr-editor .dtr-switch-lg[aria-checked=true]:dir(rtl)::after { transform: translateX(-20px); }
.dtr-editor .dtr-switch-sm { inline-size: 34px; block-size: 20px; }
.dtr-editor .dtr-switch-sm::after { inset-block-start: 2px; inset-inline-start: 2px; inline-size: 14px; block-size: 14px; }
.dtr-editor .dtr-switch-sm[aria-checked=true]::after { transform: translateX(14px); }
.dtr-editor .dtr-switch-sm[aria-checked=true]:dir(rtl)::after { transform: translateX(-14px); }

/* Category routing rows */
.dtr-toolbar { justify-content: space-between; align-items: center; gap: 8px 14px; }
.dtr-preset-bar { gap: 6px 8px; }
.dtr-toolset { gap: 8px 10px; }
.dtr-editor .dtr-scope-select { inline-size: auto; max-inline-size: 14rem; }
.dtr-check { cursor: pointer; gap: 6px; }
.dtr-check input { accent-color: var(--dtr-brand); margin: 0; }
.dtr-catalog-status { padding: 8px 10px; overflow-wrap: anywhere; }
.dtr-catalog-status p { flex: 1 1 10rem; }
.dtr-groups-stack { display: grid; gap: 16px; }
.dtr-group { display: grid; gap: 7px; }
.dtr-group-heading { gap: 6px 8px; padding: 0 2px; }
.dtr-pill { display: inline-flex; align-items: center; font-size: 11px; line-height: 1.4; color: var(--dtr-muted); border-radius: 999px; background: var(--dtr-subtle); padding: 2px 8px; font-weight: 550; }
.dtr-pill-brand { color: var(--dtr-brand); background: color-mix(in srgb, var(--dtr-brand) 12%, transparent); }
.dtr-pill-accent { color: var(--dtr-accent); background: color-mix(in srgb, var(--dtr-accent) 12%, transparent); }
.dtr-pill-success { color: var(--dtr-success); background: color-mix(in srgb, var(--dtr-success) 12%, transparent); }
.dtr-pill-warn { color: var(--dtr-warn); background: color-mix(in srgb, var(--dtr-warn) 14%, transparent); }
.dtr-pill-err { color: var(--dtr-error); background: color-mix(in srgb, var(--dtr-error) 12%, transparent); }
.dtr-pill-muted { color: var(--dtr-muted); background: var(--dtr-subtle); }
.dtr-count { color: var(--dtr-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.dtr-route {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr);
  gap: 8px 14px;
  align-items: center;
  padding: 11px 14px;
  min-inline-size: 0;
}
.dtr-route-default { border-color: var(--dtr-border); background: var(--dtr-raised); padding: 13px 14px; }
.dtr-route-disabled { opacity: .72; border-style: dashed; background: var(--dtr-base); }
.dtr-dormant-note { font-size: 12px; }
.dtr-route-title { gap: 5px 7px; }
.dtr-route-id { color: var(--dtr-muted); font-size: 11px; padding-inline: 3px; overflow-wrap: anywhere; }
.dtr-route-purpose { color: var(--dtr-muted); font-size: 12px; overflow-wrap: anywhere; }
.dtr-controls { display: flex; flex-wrap: wrap; align-items: end; justify-content: flex-end; gap: 8px; min-inline-size: 0; }
.dtr-controls .dtr-picker { flex: 1 1 8rem; }
.dtr-effort { flex: 0 1 8rem; }
.dtr-route .dtr-warning { grid-column: 1 / -1; }
.dtr-editor .dtr-icon-button { display: grid; place-items: center; inline-size: 34px; padding: 0; color: var(--dtr-muted); background: transparent; }

.dtr-default-collapse { border: 1px dashed var(--dtr-border-soft); border-radius: 10px; background: color-mix(in srgb, var(--dtr-surface) 45%, var(--dtr-base)); }
.dtr-default-collapse summary { padding: 8px 12px; font-size: 12.5px; color: var(--dtr-muted); border-radius: 10px; }
.dtr-collapse-body { padding: 0 8px 8px; }

.dtr-custom-section { margin-block-start: 4px; }
.dtr-custom-header { justify-content: space-between; }
.dtr-template-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.dtr-template-card { display: grid; gap: 10px; align-content: space-between; padding: 12px; background: var(--dtr-base); }
.dtr-custom-form { grid-column: 1 / -1; display: grid; gap: 10px; padding-block-start: 10px; border-block-start: 1px solid var(--dtr-border-soft); }
.dtr-custom-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.dtr-custom-confirm { grid-column: 1 / -1; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--dtr-warn) 45%, var(--dtr-border)); background: color-mix(in srgb, var(--dtr-warn) 8%, var(--dtr-surface)); font-size: 13px; }

/* ModelPicker dropdown */
.dtr-picker { position: relative; }
.dtr-editor .dtr-trigger { inline-size: 100%; display: flex; align-items: center; justify-content: space-between; gap: 6px; text-align: start; }
.dtr-trigger-copy { display: flex; align-items: baseline; min-inline-size: 0; gap: 6px; }
.dtr-trigger-name, .dtr-trigger-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dtr-trigger-name { flex: 0 1 auto; }
.dtr-trigger-detail { flex: 1 1 auto; color: var(--dtr-muted); font-size: 12px; }
.dtr-trigger[data-follows=true] .dtr-trigger-name { color: var(--dtr-muted); }
.dtr-menu {
  position: absolute;
  z-index: 20;
  inset: auto;
  inset-inline-end: 0;
  inset-block-start: calc(100% + 4px);
  inline-size: max(100%, min(20rem, 88cqw));
  max-block-size: var(--dtr-menu-available, min(28rem, 57vh));
  margin: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 8px;
  color: var(--dtr-ink);
  border: 1px solid var(--dtr-border);
  border-radius: 12px;
  background: var(--dtr-overlay);
  box-shadow: 0 10px 28px var(--dtr-shadow);
}
.dtr-menu[data-up=true]:not([popover]) { inset-block-start: auto; inset-block-end: calc(100% + 4px); }
.dtr-menu[popover] { position: fixed; inset: auto; left: var(--dtr-menu-left); inline-size: var(--dtr-menu-width); }
.dtr-menu[popover][data-up=false] { top: var(--dtr-menu-edge); }
.dtr-menu[popover][data-up=true] { bottom: var(--dtr-menu-edge); }
.dtr-menu[popover]:not(:popover-open) { display: none; }
.dtr-menu input { flex: none; }
.dtr-options { overflow: auto; overscroll-behavior: contain; margin-block-start: 6px; }
.dtr-option-group-label { padding: 8px 8px 3px; font-size: 11px; font-weight: 650; color: var(--dtr-muted); }
.dtr-editor .dtr-option { display: flex; align-items: center; justify-content: space-between; inline-size: 100%; text-align: start; gap: 8px; border: 0; background-color: transparent; overflow-wrap: anywhere; }
.dtr-editor .dtr-option[aria-pressed=true] { background-color: var(--dtr-tint); }
.dtr-option svg { color: var(--dtr-brand); }
.dtr-option-detail { display: block; color: var(--dtr-muted); font-size: 11px; }
.dtr-options :focus-visible { outline-offset: -2px; }
.dtr-options .dtr-muted { padding: 6px 8px; }

/* Advanced & feedback */
.dtr-advanced summary, .dtr-diagnostics summary { padding: 11px 14px; border-radius: 12px; font-weight: 600; font-size: 13.5px; color: var(--dtr-muted); }
.dtr-advanced[open] summary { color: var(--dtr-ink); }
.dtr-advanced-body { display: grid; gap: 12px; padding: 2px 14px 14px; }
.dtr-advanced-body .dtr-toggle-row { padding: 0; }
.dtr-history { max-inline-size: 12rem; }
.dtr-preview-list { display: grid; gap: 7px; list-style: none; padding: 0; }
.dtr-preview-list li { display: grid; gap: 4px; }
.dtr-diff { gap: 4px 6px; }
.dtr-diff .dtr-pill { border-radius: 6px; }
.dtr-diff svg { color: var(--dtr-muted); }
.dtr-feedback { display: grid; gap: 8px; margin-block-start: 14px; }
.dtr-feedback:empty { display: none; }
.dtr-warning, .dtr-error { border-inline-start: 2px solid var(--dtr-warn); padding-inline-start: 10px; overflow-wrap: anywhere; font-size: 12.5px; }
.dtr-error { border-inline-start-color: var(--dtr-error); color: var(--dtr-error); }
.dtr-diagnostics { border-inline-start: 2px solid var(--dtr-warn); }
.dtr-diagnostics-models { margin: 0; padding-inline-start: 18px; display: grid; gap: 4px; font-size: 12.5px; }
.dtr-diagnostics-models code { font-size: 12px; overflow-wrap: anywhere; }
.dtr-diagnostics details { border: 1px solid var(--dtr-border); border-radius: 8px; }
.dtr-diagnostics pre { margin: 0; padding: 0 12px 10px; color: var(--dtr-muted); white-space: pre-wrap; overflow-wrap: anywhere; }

/* Unified sticky footer */
.dtr-footer {
  position: sticky;
  z-index: 6;
  inset-block-end: 0;
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-block-start: 22px;
  padding: 11px 4px;
  border-block-start: 1px solid var(--dtr-border);
  background: var(--dtr-base);
  box-shadow: 0 -8px 16px -12px var(--dtr-shadow);
}
.dtr-footer-meta { display: grid; gap: 3px; flex: 1 1 18rem; min-inline-size: 0; }
.dtr-footer-warn { color: var(--dtr-warn); font-size: 12px; }
.dtr-footer-scope { color: var(--dtr-muted); font-size: 12.5px; line-height: 1.4; overflow-wrap: anywhere; }
.dtr-footer-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-inline-start: auto; }
.dtr-status { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 7px; font-size: 12.5px; font-weight: 560; }
.dtr-status::before { content: ''; inline-size: 7px; block-size: 7px; flex: none; border-radius: 50%; background: var(--dtr-muted); }
.dtr-status[data-status=dirty]::before { background: var(--dtr-warn); }
.dtr-status[data-status=saved]::before { background: var(--dtr-success); }

.dtr-scenario-row {
  display: grid; grid-template-columns: minmax(7em,1fr) repeat(2,minmax(0,1.6fr)) minmax(7em,.9fr);
  align-items: center; gap: .65rem; padding: .55rem 0; border-bottom: 1px solid var(--dtr-border-soft);
}
.dtr-scenario-row > * { min-inline-size: 0; overflow-wrap: anywhere; }
.dtr-scenario-name { display: grid; gap: 3px; align-content: center; }
.dtr-scenario-name > strong { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.dtr-scenario-meta { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; font-size: 11.5px; }
.dtr-scenario-meta code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
.dtr-advanced > summary { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dtr-scenario-cell { display: grid; grid-template-columns: minmax(0,1fr); gap: .25rem; }
.dtr-scenario-label { display: none; color: var(--dtr-muted); }
@container dtr-editor (max-width: 640px) {
  .dtr-scenario-row { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .dtr-scenario-head { display: none; }
  .dtr-scenario-label { display: block; }
}
.dtr-editor .dtr-scenario-actions, .dtr-editor .dtr-footer-actions { min-inline-size: 0; }
.dtr-editor :is(.dtr-footer, .dtr-replace-preview, .dtr-local-card-meta) { overflow-wrap: anywhere; }
.dtr-scenario-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dtr-replace-preview { display: grid; gap: 10px; min-inline-size: 0; border: 1px solid var(--dtr-border); border-radius: 8px; padding: 12px; }
.dtr-replace-preview:focus-visible { outline: 2px solid var(--dtr-brand); outline-offset: 3px; }
.dtr-replace-list { list-style: none; padding: 0; min-inline-size: 0; }
.dtr-replace-item { display: grid; gap: 5px; padding-block: 9px; border-block-start: 1px solid var(--dtr-border-soft); overflow-wrap: anywhere; }
.dtr-replace-diff-line {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
  font-size: 12px;
  color: var(--dtr-muted);
}
.dtr-replace-diff-line strong { color: var(--dtr-ink); font-weight: 600; }
.dtr-replace-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.dtr-scenario-toggle-only {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--dtr-border-soft);
  min-inline-size: 0;
}
.dtr-scenario-toggle-only strong { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; }
.dtr-scenario-toggle-only input { accent-color: var(--dtr-brand); margin: 0; }
.dtr-local-models-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 10px; }
.dtr-local-models-list { padding-block: 4px; color: var(--dtr-ink); overflow-wrap: anywhere; }

.dtr-editor .dtr-check-line { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: 2px 7px; min-block-size: 28px; align-content: center; overflow-wrap: anywhere; cursor: pointer; }
.dtr-check-line input { accent-color: var(--dtr-brand); margin: 0; }
.dtr-category-choices legend { font-weight: 600; font-size: 13px; }
.dtr-category-choices .dtr-inline { gap: 2px 16px; }
.dtr-dialog { border: 1px solid color-mix(in srgb, var(--dtr-brand) 40%, var(--dtr-border)); border-radius: 10px; background: var(--dtr-base); padding: 12px 14px; display: grid; gap: 8px; overflow-wrap: anywhere; }

/* Local CLI agents tab */
.dtr-local-pane { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; min-inline-size: 0; }
.dtr-local-priority-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; min-inline-size: 0; }
.dtr-local-write-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; min-inline-size: 0; }
.dtr-local-cards-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; min-inline-size: 0; }
.dtr-local-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; min-inline-size: 0; }
.dtr-local-card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 14px 16px; border: 1px solid var(--dtr-border-soft); border-radius: 12px; background: var(--dtr-surface); min-inline-size: 0; }
.dtr-local-card-ready { border-color: color-mix(in srgb, var(--dtr-success) 35%, var(--dtr-border)); }
.dtr-local-card-off { opacity: .76; border-style: dashed; background: var(--dtr-base); }
.dtr-local-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-inline-size: 0; }
.dtr-local-card-title { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-inline-size: 0; }
.dtr-local-card-meta { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; font-size: 12.5px; color: var(--dtr-muted); min-inline-size: 0; }
.dtr-local-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  border: 1px solid var(--dtr-border-soft);
  border-radius: 12px;
  background: var(--dtr-surface);
  overflow: clip;
  min-inline-size: 0;
}
.dtr-local-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding: 14px 16px;
  border-block-start: 1px solid var(--dtr-border-soft);
  min-inline-size: 0;
}
.dtr-local-row:first-child { border-block-start: 0; }
/* The host's saturated status colors are accents, not small text colors. */
.dtr-local-list, .dtr-host-agents, .dtr-agent-tabs {
  --dtr-warn: color-mix(in srgb, var(--dsw-alias-state-warn-primary, currentColor) 40%, var(--dtr-ink));
  --dtr-success: color-mix(in srgb, var(--dsw-alias-state-success-primary, currentColor) 40%, var(--dtr-ink));
  --dtr-error: color-mix(in srgb, var(--dsw-alias-state-error-primary, currentColor) 45%, var(--dtr-ink));
}
.dtr-agents-shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  min-inline-size: 0;
}
.dtr-agent-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  min-inline-size: 0;
}
.dtr-editor button.dtr-agent-tab {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 3px;
  justify-items: start;
  align-content: center;
  text-align: start;
  min-inline-size: 0;
  min-block-size: 46px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dtr-border-soft);
  background: var(--dtr-surface);
  color: var(--dtr-ink);
  cursor: pointer;
}
.dtr-editor button.dtr-agent-tab:hover:not([aria-selected=true]) {
  background: var(--dtr-hover);
  border-color: var(--dtr-border);
}
.dtr-editor button.dtr-agent-tab[aria-selected=true] {
  background: var(--dtr-raised);
  border-color: color-mix(in srgb, var(--dtr-brand) 48%, var(--dtr-border));
  box-shadow: 0 1px 3px color-mix(in srgb, var(--dtr-ink) 8%, transparent);
}
.dtr-editor button.dtr-agent-tab:focus-visible {
  outline: 2px solid var(--dtr-brand);
  outline-offset: -2px;
}
.dtr-agent-tab-head {
  display: flex;
  align-items: center;
  gap: 6px;
  inline-size: 100%;
  min-inline-size: 0;
}
.dtr-agent-tab-dot {
  inline-size: 7px;
  block-size: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dtr-muted);
}
.dtr-agent-tab-dot[data-tone=ready] { background: var(--dtr-success); }
.dtr-agent-tab-dot[data-tone=warn] { background: var(--dtr-warn); }
.dtr-agent-tab-dot[data-tone=err] { background: var(--dtr-error); }
.dtr-agent-tab-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--dtr-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}
.dtr-editor button.dtr-agent-tab[aria-selected=true] .dtr-agent-tab-name {
  font-weight: 650;
}
.dtr-agent-tab-dirty {
  inline-size: 6px;
  block-size: 6px;
  border-radius: 50%;
  flex: none;
  margin-inline-start: auto;
  background: var(--dtr-warn);
}
.dtr-agent-tab-status {
  inline-size: 100%;
  font-size: 13px;
  line-height: 1.3;
  font-weight: 450;
  font-variant-numeric: tabular-nums;
  color: var(--dtr-muted);
  overflow-wrap: anywhere;
  white-space: normal;
  text-align: start;
}
.dtr-agent-tab[data-tab-tone=warn] .dtr-agent-tab-status { color: var(--dtr-warn); }
.dtr-agent-tab[data-tab-tone=err] .dtr-agent-tab-status { color: var(--dtr-error); }
.dtr-agent-tabpanel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  min-inline-size: 0;
}
.dtr-agent-tabpanel > .dtr-section {
  padding-block: 4px 0;
  border-block-end: 0;
}
.dtr-local-card-title > .dtr-pill:first-of-type { font-weight: 600; }
.dtr-local-row-warn > .dtr-local-row-detail .dtr-local-row-copy { color: var(--dtr-warn); }
.dtr-local-row-err > .dtr-local-row-detail .dtr-local-row-copy { color: var(--dtr-error); }
.dtr-local-row-off { background: var(--dtr-base); }
.dtr-local-row-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 12.5px;
  color: var(--dtr-muted);
  min-inline-size: 0;
}
.dtr-local-row-detail {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  font-size: 12.5px;
  min-inline-size: 0;
}
.dtr-local-row-copy { display: grid; gap: 3px; flex: 1 1 18rem; min-inline-size: 0; }
.dtr-local-row-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex: none; }
.dtr-local-row-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 7px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--dtr-warn) 10%, transparent);
  font-size: 12px;
  min-inline-size: 0;
}
.dtr-local-path-readonly {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px dashed var(--dtr-border);
  background: var(--dtr-base);
  font-size: 12.5px;
  min-inline-size: 0;
  grid-column: 1 / -1;
}
.dtr-accounts, .dtr-account-edit {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding-block: 10px;
  min-inline-size: 0;
  border-block: 1px solid var(--dtr-border-soft);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.dtr-account-feedback { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 16px; }
.dtr-account-feedback > span { flex-basis: 100%; }
.dtr-accounts :is(.dtr-account-feedback, .dtr-account-edit) { scroll-margin-block: 16px 8rem; }
.dtr-accounts [role=status]:empty { display: none; }
.dtr-account-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 5px 12px; }
.dtr-account-row > div:first-child { min-inline-size: 0; color: var(--dtr-muted); }
.dtr-account-row strong { color: var(--dtr-ink); }
.dtr-account-edit { border-block-end: 0; padding-block-end: 0; }
.dtr-device-code { user-select: all; letter-spacing: .08em; font-variant-numeric: tabular-nums; }
.dtr-auth-callout {
  display: grid;
  gap: 4px;
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid var(--dtr-border);
  background: var(--dtr-surface);
  color: var(--dtr-ink);
  font-size: 12.5px;
  line-height: 1.45;
}
.dtr-auth-callout-info {
  border-color: color-mix(in srgb, var(--dtr-brand) 42%, var(--dtr-border));
  background: color-mix(in srgb, var(--dtr-brand) 9%, var(--dtr-surface));
  font-weight: 550;
}
.dtr-auth-callout-success {
  border-color: color-mix(in srgb, var(--dtr-success) 45%, var(--dtr-border));
  background: color-mix(in srgb, var(--dtr-success) 10%, var(--dtr-surface));
  color: var(--dtr-success);
  font-weight: 600;
}
.dtr-auth-callout-success .dtr-muted { font-weight: 400; }
.dtr-agent-accounts { min-inline-size: 0; overflow-wrap: anywhere; }
.dtr-agent-advanced summary { color: var(--dtr-muted); font-size: 13px; }
.dtr-agent-advanced[open] summary { margin-block-end: 8px; }
.dtr-agent-advanced { border-block-start: 1px solid var(--dtr-border-soft); padding-block-start: 10px; }
.dtr-participants, .dtr-write-permissions { font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.dtr-participants legend { padding: 0; font-weight: 600; }
.dtr-participant-options { display: flex; flex-wrap: wrap; gap: 0 20px; margin-block: 4px; }
.dtr-participant-options .dtr-check {
  display: flex; align-items: baseline; min-block-size: 28px; padding-block: 4px; min-inline-size: 0;
}
.dtr-participant-options .dtr-check:has(:disabled) {
  color: var(--dtr-muted); cursor: default;
}
.dtr-write-row {
  display: grid; grid-template-columns: 6rem minmax(0, 1fr); gap: 4px 10px; padding-block: 7px;
  border-block-start: 1px solid var(--dtr-border-soft);
}
.dtr-write-options { display: grid; gap: 2px; min-inline-size: 0; }
.dtr-write-permissions > .dtr-muted { margin-block-start: 4px; }
@container dtr-editor (max-width: 440px) {
  .dtr-write-row { grid-template-columns: minmax(0, 1fr); }
}
.dtr-local-shared-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  border-block-start: 1px solid var(--dtr-border-soft);
  padding-block-start: 9px;
  font-size: 12px;
  min-inline-size: 0;
}
.dtr-local-shared-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-inline-size: 0; }
.dtr-editor button.dtr-local-shared-link { min-block-size: 24px; font-size: 12px; flex: none; }
.dtr-local-shared-entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  padding-block: 13px;
  border-block-start: 1px solid var(--dtr-border-soft);
  min-inline-size: 0;
}
.dtr-local-shared-entry-copy { display: grid; gap: 4px; flex: 1 1 18rem; min-inline-size: 0; }
.dtr-local-shared-entry-btn { flex: none; }
.dtr-host-header .dtr-pill,
.dtr-host-agent-head .dtr-pill,
.dtr-local-card-title .dtr-pill,
.dtr-local-shared-summary .dtr-pill,
.dtr-local-shared-entry .dtr-pill {
  white-space: normal;
  overflow-wrap: anywhere;
  max-inline-size: 100%;
}
.dtr-host-group-notice {
  margin: 0 12px 10px;
  font-size: 12px;
  line-height: 1.45;
}

/* DSH host capabilities card */
.dtr-host-card { padding-block: 16px; border-block-start: 1px solid var(--dtr-border-soft); gap: 14px; min-inline-size: 0; transition: border-color 180ms ease, box-shadow 180ms ease; }
.dtr-host-card[data-highlighted=true] {
  border-color: color-mix(in srgb, var(--dtr-brand) 65%, var(--dtr-border));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dtr-brand) 22%, transparent);
}
.dtr-host-heading { scroll-margin-block: 20px 96px; border-radius: 4px; }
.dtr-host-agents {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding-block: 11px;
  border-block: 1px solid var(--dtr-border-soft);
  min-inline-size: 0;
}
.dtr-host-agents-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; list-style: none; padding: 0; margin: 0; }
.dtr-host-agent-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
  padding-block: 5px;
  border-block-end: 1px solid var(--dtr-border-soft);
  min-inline-size: 0;
}
.dtr-host-agent-row:last-child { border-block-end: 0; padding-block-end: 0; }
.dtr-host-agent-head { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; min-inline-size: 0; }
.dtr-host-agent-head strong { font-size: 12.5px; font-weight: 620; color: var(--dtr-ink); }
.dtr-host-agent-detail { font-size: 12px; color: var(--dtr-muted); overflow-wrap: anywhere; flex: 1 1 16rem; text-align: end; }
.dtr-host-agents-note { font-size: 11.5px; line-height: 1.45; color: var(--dtr-muted); }
.dtr-host-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; min-inline-size: 0; }
.dtr-host-header-copy { display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px; flex: 1 1 auto; min-inline-size: 0; }
.dtr-host-settings { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-inline-size: 0; }
.dtr-host-settings:disabled { opacity: .65; }
.dtr-host-subblock { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-inline-size: 0; }
.dtr-host-sublabel { font-size: 12.5px; font-weight: 600; color: var(--dtr-muted); }
.dtr-host-preset-card {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 10px;
  padding: 11px 13px;
  border: 1px solid var(--dtr-border-soft);
  border-radius: 10px;
  background: var(--dtr-base);
  cursor: pointer;
  min-inline-size: 0;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.dtr-host-preset-card input { accent-color: var(--dtr-brand); margin: 3px 0 0; flex: none; }
.dtr-host-preset-card:hover { border-color: var(--dtr-border); }
.dtr-host-preset-card:has(:checked) {
  border-color: color-mix(in srgb, var(--dtr-brand) 48%, var(--dtr-border));
  background: var(--dtr-tint);
}
.dtr-host-preset-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; min-inline-size: 0; }
.dtr-host-preset-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-inline-size: 0; }
.dtr-host-preset-head strong { font-size: 13px; font-weight: 620; color: var(--dtr-ink); }
.dtr-host-preset-desc { font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.dtr-host-ext-panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  padding: 14px;
  border-radius: 11px;
  border: 1px solid var(--dtr-border-soft);
  background: var(--dtr-base);
  min-inline-size: 0;
}
.dtr-host-readonly-toggle {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 8px;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid var(--dtr-border-soft);
  background: var(--dtr-surface);
  cursor: pointer;
  min-inline-size: 0;
}
.dtr-host-readonly-toggle input { accent-color: var(--dtr-brand); margin: 3px 0 0; flex: none; }
.dtr-host-readonly-copy { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; min-inline-size: 0; }
.dtr-host-readonly-copy > span:first-child { font-size: 12.5px; font-weight: 560; color: var(--dtr-ink); }
.dtr-host-search { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-inline-size: 0; }
.dtr-host-search input { flex: 1 1 14rem; min-inline-size: 0; }
.dtr-host-groups {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-inline-size: 0;
}
.dtr-host-group-card {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dtr-border-soft);
  border-radius: 10px;
  background: var(--dtr-surface);
  min-inline-size: 0;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.dtr-host-group-card-active {
  border-color: color-mix(in srgb, var(--dtr-brand) 42%, var(--dtr-border));
  background: color-mix(in srgb, var(--dtr-brand) 4%, var(--dtr-surface));
}
.dtr-host-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 12px;
  min-inline-size: 0;
}
.dtr-editor button.dtr-host-group-toggle {
  flex: 1 1 14rem;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-block-size: 0;
  padding: 2px 4px;
  margin: -2px -4px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  text-align: start;
  min-inline-size: 0;
}
.dtr-editor button.dtr-host-group-toggle:hover:not(:disabled) { background: var(--dtr-hover); }
.dtr-host-chevron { flex: none; inline-size: 14px; font-size: 11px; line-height: 1.7; color: var(--dtr-muted); text-align: center; }
.dtr-host-group-copy { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; flex: 1 1 auto; min-inline-size: 0; }
.dtr-host-group-copy strong { font-size: 13px; font-weight: 620; color: var(--dtr-ink); overflow-wrap: anywhere; }
.dtr-host-group-desc { font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }
.dtr-host-group-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex: none; }
.dtr-editor button.dtr-host-group-btn { min-block-size: 28px; padding: 3px 9px; font-size: 12px; }
.dtr-host-group-tools {
  display: flex;
  flex-direction: column;
  border-block-start: 1px solid var(--dtr-border-soft);
  border-radius: 0 0 9px 9px;
  background: var(--dtr-base);
  padding: 4px 10px;
  min-inline-size: 0;
}
.dtr-host-tool {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 8px;
  padding: 7px 4px;
  border-block-end: 1px solid var(--dtr-border-soft);
  cursor: pointer;
  min-inline-size: 0;
}
.dtr-host-tool:last-child { border-block-end: 0; }
.dtr-host-tool input { accent-color: var(--dtr-brand); margin: 3px 0 0; flex: none; }
.dtr-host-tool-copy { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; min-inline-size: 0; }
.dtr-host-tool code { font-size: 12.5px; font-weight: 550; overflow-wrap: anywhere; }
.dtr-host-description { display: block; min-inline-size: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.dtr-exception-list { display: grid; gap: 8px; }
.dtr-exception-row {
  display: grid;
  grid-template-columns: minmax(7.5rem, 0.85fr) minmax(9rem, 1.1fr) minmax(10rem, 1.35fr) minmax(6.5rem, 0.75fr) auto;
  gap: 8px;
  align-items: center;
  padding: 10px 12px;
  border: 1px solid var(--dtr-border-soft);
  border-radius: 10px;
  background: var(--dtr-surface);
}
.dtr-exception-row-dup { border-color: color-mix(in srgb, var(--dtr-error) 55%, var(--dtr-border)); }
.dtr-exception-empty { padding: 14px 16px; border: 1px dashed var(--dtr-border); border-radius: 10px; background: var(--dtr-surface); }

@container dtr-editor (max-width: 48rem) {
  .dtr-exception-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container dtr-editor (max-width: 42rem) {
  .dtr-smart-controls-grid, .dtr-local-grid, .dtr-local-priority-grid, .dtr-local-write-grid { grid-template-columns: minmax(0, 1fr); }
  .dtr-host-agent-detail { text-align: start; }
}
@container dtr-editor (max-width: 38rem) {
  .dtr-route, .dtr-template-grid, .dtr-custom-form-grid { grid-template-columns: minmax(0, 1fr); }
  .dtr-editor .dtr-mode { grid-template-columns: auto minmax(0, 1fr) auto; column-gap: 9px; }
  .dtr-mode-title { grid-area: 1 / 2; }
  .dtr-mode-check { grid-area: 1 / 3; }
  .dtr-mode-copy { grid-column: 2 / -1; }
  .dtr-local-write-grid .dtr-mode-copy { grid-area: 2 / 1 / 3 / -1; }
  .dtr-controls { justify-content: flex-start; }
}
@container dtr-editor (max-width: 34rem) {
  .dtr-agent-tabs {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@container dtr-editor (max-width: 32rem) {
  .dtr-sample { grid-template-columns: 1fr; }
  .dtr-accounts :is(.dtr-account-edit, .dtr-account-feedback, input, button) { scroll-margin-block-end: 10rem; }
  .dtr-accounts:has(.dtr-account-edit) .dtr-account-row .dtr-controls { display: none; }
  .dtr-account-edit .dtr-controls { justify-content: flex-end; }
}
@media (prefers-reduced-motion: reduce) {
  .dtr-editor *, .dtr-editor *::after { transition: none !important; }
}

.oct-page .dtr-editor { max-inline-size: 60rem; }
.oct-page .dtr-editor :is(h2, h3), .oct-page .agy-acp-root :is(h2, h3) { font-size: 15px; }
.oct-page .dtr-editor :is(h4, button, input, select, textarea, label), .oct-page .agy-acp-root :is(h4, button, input, select, textarea, label) { font-size: 13.5px; }
.oct-page .dtr-editor :is(.dtr-muted, .dtr-mode-copy, .dtr-count, .dtr-pill, .dtr-smart-micro, .dtr-route-purpose, .dtr-route-id), .oct-page .agy-acp-root :is(.agy-acp-muted, .agy-acp-caption, .agy-acp-pill) { font-size: 12px; }

.oct-page .dtr-section { border: 0; border-block-end: 1px solid var(--dtr-border-soft); border-radius: 0; padding: 20px 0; margin: 0; background: transparent; }
.oct-page .dtr-section:first-child { padding-block-start: 0; }
.oct-page .dtr-smart-card { border: 0; border-radius: 0; box-shadow: none; background: transparent; padding: 20px 0; }
.oct-page .dtr-fixed-panel { border: 0; padding-inline: 0; background: transparent; }
.oct-page .dtr-readiness { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; padding: 11px 16px; margin-block-end: 6px; border: 1px solid var(--dtr-border-soft); border-radius: 10px; background: var(--dtr-surface); color: var(--dtr-muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.oct-page .dtr-readiness .dtr-link { margin-inline-start: auto; }
.dtr-readiness span, .dtr-quick-agent { display: inline-flex; align-items: center; gap: 8px; }
.dtr-link { color: var(--dtr-brand) !important; background: transparent !important; border: 0 !important; padding: 2px 0 !important; font-weight: 550; }
.dtr-link:hover { text-decoration: underline; }
.dtr-quick-agents { display: grid; gap: 0; margin-top: 12px; padding: 2px 14px; border: 1px solid var(--dtr-border-soft); border-radius: 10px; background: var(--dtr-surface); }
.dtr-quick-agent { padding: 10px 0; border-block-end: 1px solid var(--dtr-border-soft); }
.dtr-quick-agent .dtr-switch { margin-inline-start: auto; }
.dtr-quick-agents > .dtr-link { justify-self: start; padding: 9px 0 !important; font-size: 12.5px; }
.dtr-quick-footer { padding: 16px 0 8px; color: var(--dtr-muted); font-size: 12.5px; }
.dtr-quick-preference { margin-top: 16px; }
.oct-page .dtr-local-pane > fieldset, .oct-page .dtr-editor > fieldset { border: 0; margin: 0; padding: 0; min-inline-size: 0; }
.oct-page .dtr-advanced > summary { padding: 8px 0; font-weight: 650; cursor: pointer; }
@media (prefers-reduced-motion: reduce) { .dtr-editor *, .dtr-editor *::before, .dtr-editor *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; } }
`;

export const editorStyles = <style>{CSS + sessionStorageStyles}</style>;
