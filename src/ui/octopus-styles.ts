// The storage controls also appear in the standalone settings editor.
export const sessionStorageStyles = `
.dtr-session-storage .dtr-section-head p, .dtr-storage-row p {
  color: var(--dtr-muted);
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dtr-session-storage .dtr-section-head p { margin-block-start: 4px; }
.dtr-storage-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(245px, 33%);
  gap: 4px 24px;
  align-items: center;
  padding: 14px 16px;
}
.dtr-storage-row + .dtr-storage-row { border-block-start: 1px solid var(--dtr-border-soft); }
.dtr-storage-row label { font-weight: 600; }
.dtr-storage-row p { grid-column: 1; }
.dtr-storage-row p span { display: block; }
.dtr-storage-row > :is(input, button) { grid-column: 2; grid-row: 1 / span 2; }
.dtr-storage-row input.dtr-switch { margin: 0; appearance: none; cursor: pointer; justify-self: end; }
.dtr-storage-row input.dtr-switch:checked { background: var(--dtr-brand); border-color: var(--dtr-brand); }
.dtr-storage-row input.dtr-switch:checked::after { transform: translateX(18px); background: var(--dtr-on-brand); }
.dtr-storage-row input.dtr-switch:checked:dir(rtl)::after { transform: translateX(-18px); }
.dtr-storage-row[data-cleanup="delete"] p { color: var(--dtr-error); }
.dtr-storage-row .oct-sel-label, .oct-sel-menu.oct-cleanup-options .oct-sel-option-label { white-space: normal; overflow-wrap: anywhere; }
@container dtr-editor (max-width: 640px) {
  .dtr-storage-row { grid-template-columns: minmax(0, 1fr) auto; padding: 12px; gap: 8px; }
  .dtr-storage-row > :is(label, p, button, input[type=text]) { grid-column: 1 / -1; grid-row: auto; }
  .dtr-storage-row:has(.dtr-switch) label { grid-column: 1; }
  .dtr-storage-row input.dtr-switch { grid-row: 1; }
}
`;

export const workbenchStyles = `
/* 3-level quiet surface hierarchy (shell/rail vs primary canvas vs elevated surfaces) */
.oct-workbench,
.oct-launch {
  --oct-bg: var(--dsw-alias-bg-base, Canvas);
  --oct-rail-bg: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 2.4%, Canvas));
  --oct-elevated: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 4.8%, Canvas));
  --oct-line: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 8.5%, transparent));
  --oct-line-strong: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 15%, transparent));
  --oct-ring: color-mix(in srgb, currentColor 22%, transparent);
  --oct-accent: var(--dsw-alias-brand-primary, #356caa);
  --oct-info: var(--dsw-alias-state-business-primary, #4b8fe2);
  --oct-success: var(--dsw-alias-state-success-primary, #319462);
  --oct-warn: var(--dsw-alias-state-warn-label, #c48f36);
  --oct-danger: var(--dsw-alias-state-error-primary, #cf4a4a);
  --oct-btn-fill: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary, #1f2937));
  --oct-btn-fill-hover: var(--dsw-alias-button-primary-hover, var(--oct-btn-fill));
  --oct-btn-ink: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base, #ffffff));
  --oct-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5.5%, transparent));
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--oct-bg);
  font: inherit;
  font-size: 13.5px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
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
.oct-workbench [hidden] {
  display: none !important;
}
.oct-launch {
  padding: 20px;
  border: 1px solid var(--oct-line-strong);
  border-radius: 12px;
  background: var(--oct-rail-bg);
}
.oct-launch nav {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 14px;
}
.oct-launch p {
  margin: 4px 0;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-launch details {
  margin-top: 12px;
}

/* Top dispatch center bar (always stays visible, including during full-page diff review) */
.oct-bar {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 14px;
  min-height: 46px;
  box-sizing: border-box;
  padding: 0 14px;
  border-bottom: 1px solid var(--oct-line);
  background: var(--oct-bg);
}
.oct-bar-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.oct-bar h1 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 14.5px;
  font-weight: 620;
  white-space: nowrap;
  letter-spacing: -0.015em;
}
.oct-bar h1 svg {
  width: 18px;
  height: 18px;
  color: var(--oct-accent);
  flex: none;
}
.oct-bar button.oct-rail-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-bar button.oct-rail-toggle svg {
  width: 15px;
  height: 15px;
  color: currentColor;
}
.oct-bar button.oct-rail-toggle:hover {
  background: var(--oct-hover);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-tabs {
  display: flex;
  align-items: stretch;
  flex: 1;
  min-width: 0;
  flex-wrap: nowrap;
  overflow-x: auto;
  scroll-snap-type: x proximity;
  gap: 2px;
  padding: 0;
  scrollbar-width: none;
}
.oct-tabs::-webkit-scrollbar {
  display: none;
}
.oct-bar button,
.oct-filters button,
.oct-launch button,
.oct-form button {
  font: inherit;
  color: inherit;
  padding: 5px 10px;
  cursor: pointer;
  border: 1px solid var(--oct-line-strong);
  border-radius: 7px;
  background: transparent;
}
.oct-tabs button {
  position: relative;
  border: 0;
  border-radius: 0;
  padding: 0 11px;
  white-space: nowrap;
  scroll-snap-align: start;
  font-size: 13px;
  font-weight: 480;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-tabs button:hover {
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-tabs button[aria-current] {
  color: var(--dsw-alias-label-primary, CanvasText);
  font-weight: 590;
}
.oct-tabs button[aria-current]::after {
  content: '';
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 0;
  height: 1.75px;
  border-radius: 2px 2px 0 0;
  background: var(--dsw-alias-label-primary, CanvasText);
}
.oct-bar .oct-back {
  white-space: nowrap;
  font-size: 12.5px;
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  padding: 5px 9px;
}
.oct-bar .oct-back:hover {
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--oct-hover);
}
.oct-workbench h2,
.oct-launch h2 {
  font-size: 18px;
  font-weight: 620;
  letter-spacing: -0.015em;
  margin: 0 0 10px;
}
.oct-workbench h3 {
  font-size: 14px;
  margin: 8px 0;
}

/* Primary tasks body & session split */
.oct-tasks,
.oct-session {
  min-height: 0;
  min-width: 0;
  display: grid;
  flex: 1;
}
.oct-tasks {
  grid-template-columns: var(--oct-rail-width, 276px) minmax(0, 1fr);
  overflow: hidden;
}
.oct-tasks[data-rail-collapsed="true"],
.oct-tasks[data-full-diff="true"] {
  grid-template-columns: minmax(0, 1fr);
}
.oct-session {
  grid-template-columns: minmax(0, 1fr) minmax(290px, 344px);
  overflow: hidden;
}
.oct-session[data-inspector-open="false"] {
  grid-template-columns: minmax(0, 1fr);
}
.oct-control {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--oct-bg);
}
.oct-control .dtr-sv {
  flex: 1;
  min-height: 0;
  height: auto;
}

/* Collapsible & resizable left session rail */
.oct-rail {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 11px 10px 18px;
  border-right: 1px solid var(--oct-line);
  background: var(--oct-rail-bg);
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 16%, transparent) transparent;
}
.oct-rail-resizer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 4px;
  cursor: col-resize;
  z-index: 5;
  touch-action: none;
}
.oct-rail-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 2px;
  background: transparent;
  transition: background-color 140ms ease;
}
.oct-rail-resizer:hover::after,
.oct-rail-resizer:focus-visible::after,
.oct-rail-resizer[data-dragging="true"]::after {
  background: color-mix(in srgb, currentColor 28%, transparent);
}
.oct-rail-resizer:focus-visible {
  outline: none;
}
.oct-rail-toolbar {
  display: flex;
  gap: 6px;
  align-items: center;
  margin-bottom: 9px;
}
.oct-search {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
  padding: 0 8px;
  height: 30px;
  border: 1px solid var(--oct-line);
  border-radius: 7px;
  background: var(--oct-bg);
  color: var(--dsw-alias-label-tertiary, GrayText);
  transition: border-color 140ms cubic-bezier(.22,1,.36,1), box-shadow 140ms cubic-bezier(.22,1,.36,1);
}
.oct-search:focus-within {
  border-color: var(--oct-line-strong);
  box-shadow: 0 0 0 2px color-mix(in srgb, currentColor 5%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-search svg {
  flex: none;
  width: 13.5px;
  height: 13.5px;
}
.oct-search input {
  min-width: 0;
  width: 100%;
  border: 0;
  outline: none;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: transparent;
  font: inherit;
  font-size: 12px;
}
.oct-search input:focus-visible {
  outline: none;
}
.oct-search button {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
  padding: 0;
}
.oct-new {
  flex: none;
  width: auto;
  height: 30px;
  white-space: nowrap;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: var(--oct-btn-fill);
  color: var(--oct-btn-ink);
  font: inherit;
  font-size: 12px;
  font-weight: 560;
  cursor: pointer;
}
.oct-new:hover {
  background: var(--oct-btn-fill-hover);
  opacity: 0.9;
}
.oct-filters {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 2px;
  margin-bottom: 10px;
  padding: 2.5px;
  border-radius: 8px;
  border: 1px solid var(--oct-line);
  background: color-mix(in srgb, currentColor 3%, transparent);
}
.oct-filters button {
  flex: 1;
  min-width: 0;
  border: 0;
  padding: 4px 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  border-radius: 5.5px;
  font-size: 11.5px;
  font-weight: 480;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-rail .oct-filters { flex-wrap: wrap; container-type: inline-size; }
.oct-rail .oct-filters button { flex: auto; }
@container (max-width: 226px) {
  .oct-rail .oct-filters button { flex-basis: 40%; }
}
.oct-filters button:hover:not([aria-pressed="true"]) {
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-filters [aria-pressed="true"] {
  background: var(--oct-bg);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-weight: 580;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.oct-filters button span,
.oct-group-count,
.oct-run-rest,
.dtr-sv-file-counts {
  font-variant-numeric: tabular-nums;
}
.oct-filters button span {
  opacity: 0.6;
  font-size: 11px;
  margin-left: 1px;
}
.oct-dispatch-stats {
  font-size: 12px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
  margin: -4px 0 6px;
  padding: 0 6px 4px;
  border-bottom: 1px solid var(--oct-line);
}
.oct-dispatch-stats summary {
  padding: 5px 6px;
  margin-inline: -6px;
  cursor: pointer;
  border-radius: 5px;
  font-weight: 550;
}
.oct-dispatch-stats summary:hover { background: var(--oct-hover); }
.oct-dispatch-stats summary:active { background: var(--oct-line); }
.oct-dispatch-stats summary:focus-visible { outline: 2px solid var(--oct-accent); outline-offset: 1px; }
.oct-dispatch-stats summary span { float: right; font-weight: 400; }
.oct-dispatch-stats summary::after { content: ''; display: block; clear: both; }
.oct-dispatch-stats p, .oct-stat-ways, .oct-dispatch-stats summary span {
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, CanvasText 74%, Canvas));
}
.oct-dispatch-stats p { margin: 4px 0 6px; }
.oct-stat-agent, .oct-stat-group { border-top: 1px solid var(--oct-line); margin-top: 7px; padding-top: 7px; }
.oct-stat-line, .oct-stat-ways { display: flex; align-items: baseline; justify-content: space-between; gap: 2px 6px; }
.oct-stat-ways { flex-wrap: wrap; }
.oct-stat-line b, .oct-stat-breakdown strong { font-weight: 550; }
.oct-stat-line b { text-align: end; }
.oct-stat-ways span { white-space: nowrap; }
.oct-stat-breakdown { margin: 4px 0 6px 10px; }
.oct-no-matches {
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-size: 12px;
  padding: 12px 8px;
  text-align: center;
}
.oct-group {
  margin-top: 8px;
}
.oct-group:first-of-type {
  margin-top: 2px;
}
.oct-group-header {
  display: flex;
  align-items: center;
  height: 28px;
  position: relative;
}
.oct-group-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 6px;
  color: var(--dsw-alias-label-secondary, GrayText);
  border: 0;
  background: transparent;
  text-align: start;
  cursor: pointer;
  border-radius: 6px;
  font: inherit;
}
.oct-group-toggle:hover,
.oct-group-header:focus-within .oct-group-toggle {
  background: var(--oct-hover);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-group-toggle > svg {
  width: 13px;
  height: 13px;
  flex: none;
  opacity: 0.72;
}
.oct-chevron {
  display: flex;
  opacity: 0.7;
  transition: transform 150ms cubic-bezier(.22,1,.36,1);
}
.oct-chevron svg {
  width: 10.5px;
  height: 10.5px;
}
.oct-chevron[data-expanded="true"] {
  transform: rotate(90deg);
}
.oct-group-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 540;
}
.oct-group-count {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, GrayText);
}
.oct-group-status {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--oct-info);
}
.oct-group-status[data-status="live"],
.oct-run-dot[data-state="ongoing"] {
  background: var(--oct-info);
  animation: oct-pulse 2s ease-in-out infinite;
}
.oct-group-status[data-status="pending"],
.oct-run-dot[data-state="warning"] {
  background: var(--oct-warn);
}
.oct-run-dot[data-state="done"] {
  background: var(--oct-success);
}
.oct-run-dot[data-state="error"] {
  background: var(--oct-danger);
}
@keyframes oct-pulse {
  50% { box-shadow: 0 0 0 3px color-mix(in srgb, var(--oct-info) 22%, transparent); }
}
.oct-icon-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: none;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  cursor: pointer;
}
.oct-icon-button:hover {
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--oct-hover);
}
.oct-icon-danger:hover,
.oct-header-delete:hover {
  color: var(--oct-danger) !important;
  background: color-mix(in srgb, var(--oct-danger) 11%, transparent) !important;
  border-color: color-mix(in srgb, var(--oct-danger) 28%, transparent) !important;
}
.oct-group-clear {
  display: none;
  margin-left: 2px;
}
.oct-group-header:hover .oct-group-clear,
.oct-group-header:focus-within .oct-group-clear {
  display: inline-flex;
}
.oct-group-runs {
  position: relative;
  padding-left: 16px;
  margin-top: 2px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.oct-group-runs::before {
  content: '';
  position: absolute;
  left: 10px;
  top: 3px;
  bottom: 6px;
  width: 1px;
  background: var(--oct-line);
}
.oct-run {
  position: relative;
  display: flex;
  align-items: center;
  height: 32px;
  width: 100%;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  transition: background-color 120ms ease, color 120ms ease;
}
.oct-run:hover {
  background: var(--oct-hover);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-run[data-selected="true"],
.oct-run[data-selected="true"]:hover {
  background: color-mix(in srgb, currentColor 8.5%, transparent);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-run[data-selected="true"]::before {
  content: '';
  position: absolute;
  left: 0;
  top: 6px;
  bottom: 6px;
  width: 2px;
  border-radius: 2px;
  background: var(--dsw-alias-label-primary, CanvasText);
}
.oct-run-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  height: 100%;
  flex: 1;
  padding: 0 8px;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: start;
  font: inherit;
  cursor: pointer;
}
.oct-run-dot {
  position: relative;
  z-index: 1;
  flex: none;
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary, #89939f);
}
.oct-run-dot[data-unread="true"] {
  outline: 2px solid color-mix(in srgb, var(--oct-info) 40%, transparent);
  outline-offset: 2px;
}
.oct-run-title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12.5px;
}
.oct-run[data-selected="true"] .oct-run-title {
  font-weight: 560;
}
.oct-run-rest {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-size: 11px;
  transition: opacity 120ms ease;
}
.oct-branch-icon {
  display: flex;
  color: var(--oct-warn);
}
.oct-branch-icon[data-agent-merge="needs_attention"] {
  color: var(--oct-info);
}
.oct-branch-icon[data-agent-merge="merged"] {
  color: var(--oct-success);
}
.oct-branch-icon svg {
  width: 12px;
  height: 12px;
}
.oct-run-delete {
  position: absolute;
  right: 4px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}
.oct-run:hover .oct-run-rest,
.oct-run:focus-within .oct-run-rest {
  opacity: 0;
}
.oct-run:hover .oct-run-delete,
.oct-run:focus-within .oct-run-delete {
  opacity: 1;
  pointer-events: auto;
}
.oct-empty {
  margin: auto;
  padding: 24px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-size: 13px;
}

/* Settings pages hosted in workbench tabs */
.oct-page {
  flex: 1;
  min-width: 0;
  overflow: auto;
  box-sizing: border-box;
  inline-size: 100%;
  padding: 0;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 16%, transparent) transparent;
}
.oct-page-inner {
  box-sizing: border-box;
  inline-size: 100%;
  max-inline-size: 60rem;
  margin-inline: auto;
  padding: 24px 20px 44px;
}
/* Session management */
.oct-page-wide {
  max-inline-size: min(1280px, 100%);
}
.oct-sessions {
  --oct-text: var(--dsw-alias-label-primary, CanvasText);
  --oct-muted: var(--dsw-alias-label-secondary, GrayText);
  --oct-soft: color-mix(in srgb, var(--oct-accent) 8%, var(--oct-bg));
  font-variant-numeric: tabular-nums;
  font-size: 13px;
}
.oct-sm-head, .oct-sm-toolbar, .oct-sm-tools, .oct-sm-pills, .oct-sm-title, .oct-sm-detail,
.oct-sm-group > header, .oct-sm-group-toggle, .oct-sm-bulk, .oct-sm-actions > div {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 10px;
}
.oct-sm-head { justify-content: space-between; margin-bottom: 16px; }
.oct-sm-head h2 { margin: 0; font-size: 21px; font-weight: 620; letter-spacing: -.025em; }
.oct-sessions :where(button:not(.oct-sel-trigger, .oct-icon-button, .oct-filters button, .oct-modal button, .oct-search button)) {
  border: 0;
  padding: 0;
  color: inherit;
  background: transparent;
  font: inherit;
  cursor: pointer;
}
.oct-sessions button:disabled { cursor: not-allowed; opacity: .55; }
.oct-sessions :is(button, a, input[type=checkbox]):focus-visible {
  outline: 2px solid var(--oct-accent);
  outline-offset: 2px;
}
.oct-sessions .oct-icon-button { width: 30px; height: 30px; font-size: 18px; }
.oct-sessions .oct-sm-button {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  padding: 6px 11px;
  background: var(--oct-bg);
  border: 1px solid var(--oct-line-strong);
  border-radius: 8px;
  font-weight: 510;
}
.oct-sm-button svg { width: 14px; height: 14px; }
.oct-sessions .oct-sm-button:hover:not(:disabled), .oct-sm-actions button:hover:not(:disabled),
.oct-sm-actions a:hover { background: var(--oct-hover); }
.oct-sm-modes {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-block: -6px 16px;
}
.oct-sm-modes > span {
  padding: 4px 10px;
  color: var(--oct-muted);
  background: var(--oct-rail-bg);
  border: 1px solid var(--oct-line);
  border-radius: 999px;
}
.oct-sm-modes strong { color: var(--oct-text); font-weight: 600; margin-inline-end: 3px; }
.oct-sessions .oct-sm-modes button {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--oct-accent);
  font-weight: 550;
  padding: 6px;
  border-radius: 6px;
}
.oct-sm-modes button:hover:not(:disabled) { background: var(--oct-soft); }
.oct-sm-modes svg { width: 14px; height: 14px; }
.oct-sm-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 22px;
}
.oct-sm-metrics button {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  text-align: start;
  gap: 4px;
  padding: 14px 16px;
  border: 1px solid var(--oct-line);
  background: color-mix(in srgb, var(--oct-rail-bg) 55%, var(--oct-bg));
  border-radius: 12px;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.oct-sm-metrics button:hover { border-color: var(--oct-line-strong); background: var(--oct-hover); }
.oct-sm-metrics span { display: flex; align-items: center; justify-content: space-between; gap: 4px; font-weight: 520; }
.oct-sm-metrics svg { color: var(--oct-muted); flex: none; }
.oct-sm-metrics [data-metric="clean"] :is(svg, strong) { color: var(--oct-success); }
.oct-sm-metrics strong { font-size: 26px; font-weight: 600; letter-spacing: -.025em; line-height: 1.32; }
.oct-sm-metrics small { color: var(--oct-muted); font-size: 12px; overflow-wrap: anywhere; }
.oct-sm-toolbar { flex-wrap: wrap; margin-bottom: 12px; }
.oct-sm-toolbar .oct-filters { margin: 0; max-width: 100%; box-sizing: border-box; }
.oct-sm-toolbar .oct-filters button { flex: auto; padding-inline: 10px; font-size: 13px; }
.oct-sm-toolbar .oct-search { flex: 1 1 180px; height: 32px; }
.oct-sm-toolbar .oct-search input { font-size: 13px; }
.oct-sm-toolbar .oct-search input::-webkit-search-cancel-button { display: none; }
.oct-sm-toolbar button.oct-sel-trigger { min-height: 32px; font-size: 13px; max-width: min(100%, 180px); }
.oct-sm-pills { flex-wrap: wrap; gap: 4px; }
.oct-sm-pills button { padding: 5px 10px; border-radius: 999px; color: var(--oct-muted); }
.oct-sm-pills button:hover { background: var(--oct-hover); }
.oct-sm-pills button[aria-pressed="true"] { color: var(--oct-accent); background: var(--oct-soft); font-weight: 600; }
.oct-sm-tools { margin-inline-start: auto; gap: 4px; flex-wrap: wrap; }
.oct-sm-tools .oct-icon-button + .oct-sel-trigger { margin-inline-start: 6px; }
.oct-sm-notice:not(:empty), .oct-sm-bulk {
  color: var(--oct-accent);
  background: var(--oct-soft);
  border-radius: 10px;
  margin-block: 12px;
  padding: 10px 14px;
}
.oct-sm-bulk {
  position: sticky;
  top: 8px;
  z-index: 3;
  flex-wrap: wrap;
  gap: 8px;
  border: 1px solid color-mix(in srgb, var(--oct-accent) 30%, var(--oct-line));
  box-shadow: 0 4px 16px var(--oct-line);
  animation: oct-sm-appear 150ms cubic-bezier(.22,1,.36,1);
}
@keyframes oct-sm-appear { from { transform: translateY(-5px); opacity: 0; } }
.oct-sm-bulk > span { margin-inline-end: auto; color: var(--oct-muted); }
.oct-sessions .oct-sm-danger { color: var(--oct-danger); }
.oct-sm-bulk .oct-sm-danger { border-color: color-mix(in srgb, var(--oct-danger) 35%, var(--oct-line)); }
.oct-sm-group {
  border-radius: 12px;
  border: 1px solid var(--oct-line);
  margin-top: 14px;
}
.oct-sm-group > header, .oct-sm-row { padding-inline: 14px; gap: 10px; }
.oct-sm-group > header {
  background: var(--oct-rail-bg);
  border-radius: 11px 11px 0 0;
  min-height: 46px;
  color: var(--oct-muted);
}
.oct-sm-group > header:only-child { border-radius: 11px; }
.oct-sm-check { display: grid; place-items: center; min-height: 32px; cursor: pointer; }
.oct-sm-check input { width: 15px; height: 15px; margin: 0; accent-color: var(--oct-accent); cursor: pointer; }
.oct-sm-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding-inline: 4px 10px;
  font-weight: 550;
  white-space: nowrap;
}
.oct-sm-all:has(:checked, :indeterminate) { color: var(--oct-accent); }
.oct-sm-check input:disabled { opacity: .45; cursor: not-allowed; }
.oct-sessions .oct-sm-group-toggle { flex: 1; gap: 8px; text-align: start; min-height: 42px; }
.oct-sm-group-toggle strong, .oct-sm-path, .oct-session-open, .oct-sm-detail > * {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.oct-sm-group-toggle strong { font-size: 14px; font-weight: 600; color: var(--oct-text); }
.oct-sm-group-toggle .oct-chevron svg { width: 14px; height: 14px; }
.oct-sm-path { max-width: 45%; font-size: 12px; }
.oct-sm-count, .oct-sm-tag, .oct-sm-detail code {
  background: color-mix(in srgb, currentColor 6%, transparent);
  color: var(--oct-muted);
  border-radius: 5px;
  padding: 1px 6px;
  font-size: 12px;
}
.oct-sm-count { border-radius: 999px; min-width: 1em; text-align: center; }
.oct-sm-tag { display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; }
.oct-sm-tag svg { width: 12px; height: 12px; }
.oct-sm-tag[data-tone="error"] { color: var(--oct-danger); }
.oct-sm-tag[data-tone="isolated"] { color: var(--oct-accent); background: var(--oct-soft); }
.oct-sm-tag[data-tone="worktree"] { color: var(--oct-info); }
.oct-sm-group > header > span, .oct-sm-group time { white-space: nowrap; font-size: 12px; }
.oct-sessions .oct-session-merge {
  color: var(--oct-accent);
  font-size: 12px;
  font-weight: 520;
  padding: 4px 7px;
  border-radius: 6px;
  white-space: nowrap;
}
.oct-session-merge:hover { background: var(--oct-hover); }
.oct-sessions .oct-sm-group-delete {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 9px;
  border-radius: 7px;
  white-space: nowrap;
  font-weight: 550;
}
.oct-sessions .oct-sm-row-delete { color: var(--oct-muted); }
.oct-sessions :is(.oct-sm-row-delete, .oct-sm-group-delete, .oct-sm-button.oct-sm-danger):is(:hover, :focus-visible):not(:disabled) {
  background: color-mix(in srgb, var(--oct-danger) 10%, var(--oct-bg));
  color: var(--oct-danger);
  outline-color: var(--oct-danger);
}
.oct-sm-row {
  display: grid;
  align-items: center;
  grid-template-columns: 15px 8px minmax(0, 1fr) 84px 64px 30px 30px;
  min-height: 66px;
  box-sizing: border-box;
  padding-block: 10px;
}
.oct-sm-row + .oct-sm-row, .oct-sm-group > header + .oct-sm-row { border-top: 1px solid var(--oct-line); }
.oct-sm-row:first-child { border-start-start-radius: 11px; border-start-end-radius: 11px; }
.oct-sm-row:last-child { border-end-start-radius: 11px; border-end-end-radius: 11px; }
.oct-sm-row:hover { background: var(--oct-hover); }
.oct-sm-row[data-selected=true] { background: var(--oct-soft); }
.oct-sm-main { min-width: 0; }
.oct-sm-title { gap: 7px; }
.oct-sessions .oct-session-open { text-align: start; font-size: 14px; font-weight: 550; }
.oct-session-open:hover, .oct-sm-group-toggle:hover strong { color: var(--oct-accent); }
.oct-sm-detail { margin-top: 4px; font-size: 12px; color: var(--oct-muted); gap: 8px; }
.oct-sm-detail code { max-width: 32%; font-family: inherit; padding-block: 0; }
.oct-sm-size, .oct-sm-row time { text-align: end; color: var(--oct-muted); }
.oct-sm-size { font-weight: 510; }
.oct-sm-size[data-large=true] { color: var(--oct-warn); }
.oct-sm-size small { display: block; font-size: 11px; color: var(--oct-muted); }
.oct-sm-subject { display: block; overflow-wrap: anywhere; margin-block: 10px; }
.oct-sm-actions, .oct-sm-actions fieldset { display: grid; gap: 4px; }
.oct-sm-actions > div { justify-content: space-between; color: var(--oct-muted); }
.oct-sm-actions code { font-size: 12px; overflow-wrap: anywhere; user-select: all; }
.oct-sm-actions fieldset { border: 0; border-top: 1px solid var(--oct-line); padding: 8px 0 0; margin: 6px 0 0; min-width: 0; }
.oct-sm-actions button, .oct-sm-actions a { padding: 8px 10px; border-radius: 7px; text-align: start; font: inherit; color: inherit; border: 0; cursor: pointer; background: transparent; }
.oct-sm-actions a { color: var(--oct-accent); text-decoration: none; }
.oct-sm-actions > div button { flex: none; color: var(--oct-accent); }
.oct-sm-actions small { color: var(--oct-muted); padding-inline: 10px; }
.oct-cleanup-preview, .oct-session-skips { max-height: 290px; overflow: auto; padding: 0; margin: 12px 0; }
.oct-cleanup-preview > div, .oct-cleanup-preview > li, .oct-branch-list article {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 10px 0;
  border-bottom: 1px solid var(--oct-line); overflow-wrap: anywhere;
}
.oct-cleanup-preview strong, .oct-branch-list article > div:first-child { flex: 1 1 190px; min-width: 0; }
.oct-cleanup-preview code, .oct-branch-list .oct-storage-confirm { width: 100%; }
.oct-branch-list h3 { margin: 18px 0 6px; overflow-wrap: anywhere; font-size: 14px; }
.oct-branch-list input { padding: 8px; border-radius: 6px; border: 1px solid var(--oct-line); background: var(--oct-rail-bg); width: 100%; color: inherit; }
.oct-session-skips summary { cursor: pointer; color: var(--oct-accent); }
.oct-branch-list code, .oct-cleanup-preview code, .oct-session-skips code { font-size: 12px; overflow-wrap: anywhere; }
.oct-sm-owner-note { border-top: 1px solid var(--oct-line); padding-top: 12px; }
.oct-sessions .oct-modal-actions .oct-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--oct-danger) 85%, black);
}
.oct-session-ref { min-width: 0; max-width: 100%; font: inherit; background: none; padding: 0; border: 0; color: inherit; cursor: pointer; }
.oct-session-ref:hover code { color: var(--oct-accent); }
.oct-modal:has(.oct-cleanup-preview) { width: min(620px,100%); min-width: 0; background: var(--dsw-alias-bg-overlay, var(--oct-bg)); }
.oct-modal .oct-cleanup-preview { max-height: min(320px,30vh); }
.oct-modal .oct-cleanup-preview > div > div { display: grid; flex: 1 1 165px; gap: 2px; min-width: 0; }
.oct-modal .oct-cleanup-preview > div > span { color: var(--oct-muted); font-size: 13px; }
.oct-modal .oct-cleanup-preview > div > span[data-delete=true] { color: var(--oct-danger); }
.oct-modal .oct-cleanup-preview :is(code,small) { color: var(--oct-muted); }
.oct-modal:has(.oct-cleanup-preview) .oct-modal-actions {
  position: sticky; bottom: -20px; background: var(--dsw-alias-bg-overlay, var(--oct-bg)); padding-block: 12px;
  margin: 8px 0 -10px; z-index: 1; border-top: 1px solid var(--oct-line);
}
.oct-modal:has(.oct-cleanup-preview) .oct-sm-owner-note { border: 0; padding: 0; }
.oct-cleanup-preview button, .oct-modal .oct-keep button, .oct-modal button.oct-cleanup-preference {
  border: none; color: var(--oct-accent); font: inherit; font-weight: 500; cursor: pointer;
  font-size: 13px; padding: 4px 0; background: none; text-align: start;
}
.oct-cleanup-preview button:hover, .oct-keep button:hover, .oct-cleanup-preference:hover { text-decoration: underline; }
.oct-branch-list article > div:first-child { line-height: 1.65; }
.oct-branch-list article > div:first-child > div { font-size: 13px; color: var(--oct-muted); }
@container (max-width: 540px) {
  .oct-branch-list article > div:first-child { flex-basis: 100%; }
  .oct-modal .oct-cleanup-preview > div > div { flex-basis: 100%; }
  .oct-modal .oct-cleanup-preview { max-height: 24vh; }
}
.oct-sm-estimate { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px; margin: 14px 0; padding: 12px; background: var(--oct-rail-bg); border-radius: 8px; font-variant-numeric: tabular-nums; }
.oct-sm-estimate.oct-sm-blocked { align-items: baseline; }
.oct-sm-estimate.oct-sm-blocked p { flex-basis: 100%; margin: 2px 0 0; }
.oct-force-modes { display: grid; gap: 8px; border: 0; padding: 0; margin: 12px 0; min-width: 0; }
.oct-force-option {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 10px;
  padding: 11px 12px; border-radius: 10px; border: 1px solid var(--oct-line-strong);
  background: var(--oct-rail-bg); cursor: pointer;
}
.oct-force-option:has(input:disabled) { opacity: 0.6; cursor: not-allowed; }
.oct-force-option:has(input:focus-visible) { outline: 2px solid var(--oct-accent); outline-offset: 2px; }
.oct-force-option input { margin: 2px 0 0; accent-color: var(--oct-accent); }
.oct-force-option[data-tone="discard"] input { accent-color: var(--oct-danger); }
.oct-force-option[data-selected="true"][data-tone="keep"] {
  border-color: color-mix(in srgb, var(--oct-accent) 55%, var(--oct-line-strong));
  background: color-mix(in srgb, var(--oct-accent) 7%, var(--oct-rail-bg));
}
.oct-force-option[data-selected="true"][data-tone="discard"] {
  border-color: color-mix(in srgb, var(--oct-danger) 55%, var(--oct-line-strong));
  background: color-mix(in srgb, var(--oct-danger) 8%, var(--oct-rail-bg));
}
.oct-force-option > span { display: grid; gap: 4px; min-width: 0; }
.oct-force-option strong { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); line-height: 1.4; }
.oct-force-option small { font-size: 12px; color: var(--dsw-alias-label-secondary, GrayText); line-height: 1.45; }
.oct-force-warning, .oct-force-stale {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px;
  margin: 10px 0; padding: 10px 12px; border-radius: 9px; font-size: 12.5px; line-height: 1.45;
}
.oct-modal .oct-force-warning[role="alert"] {
  flex-wrap: nowrap;
  border: 1px solid color-mix(in srgb, var(--oct-danger) 48%, var(--oct-line-strong));
  background: color-mix(in srgb, var(--oct-danger) 9%, var(--oct-rail-bg));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-force-warning svg { flex: none; color: var(--oct-danger); }
.oct-modal .oct-force-stale[role="alert"] {
  justify-content: space-between;
  border: 1px solid color-mix(in srgb, var(--oct-warn) 48%, var(--oct-line-strong));
  background: color-mix(in srgb, var(--oct-warn) 9%, var(--oct-rail-bg));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-force-stale button {
  border: 1px solid var(--oct-line-strong); border-radius: 7px; padding: 4px 10px;
  background: var(--oct-bg); color: inherit; font: inherit; font-size: 12px; font-weight: 550; cursor: pointer;
}
.oct-force-stale button:hover:not(:disabled) { background: var(--oct-hover); }
.oct-force-loading { margin: 12px 0; color: var(--oct-muted); font-size: 13px; }
.oct-modal .oct-force-list > .oct-force-row { flex-wrap: nowrap; align-items: flex-start; }
.oct-force-check { display: grid; place-items: center; padding-top: 2px; cursor: pointer; }
.oct-force-check input { margin: 0; accent-color: var(--oct-danger); }
.oct-force-scope { font-size: 12px; font-weight: 520; }
.oct-force-scope[data-tone="danger"] { color: var(--oct-danger); }
.oct-force-meta, .oct-force-facts {
  display: flex; flex-wrap: wrap; gap: 4px 8px; margin-top: 4px;
  font-size: 12px; font-variant-numeric: tabular-nums;
}
.oct-force-meta > span { color: var(--oct-muted); overflow-wrap: anywhere; }
.oct-force-meta > span:not(.oct-force-stat) { flex-basis: 100%; }
.oct-force-stat {
  display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px;
  border: 1px solid var(--oct-line); background: var(--oct-rail-bg); color: var(--oct-muted);
}
.oct-force-stat[data-risk="true"] {
  border-color: color-mix(in srgb, var(--oct-danger) 42%, var(--oct-line));
  background: color-mix(in srgb, var(--oct-danger) 10%, var(--oct-rail-bg));
  color: color-mix(in srgb, var(--oct-danger) 55%, var(--dsw-alias-label-primary, CanvasText)); font-weight: 560;
}
.oct-force-skips { margin-top: 12px; }
.oct-force-skips h3 { margin: 0 0 6px; font-size: 12.5px; font-weight: 600; color: var(--oct-muted); }
.oct-force-skips .oct-cleanup-preview { margin-top: 0; }
.oct-force-facts > span {
  display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px;
  border: 1px solid var(--oct-line); background: var(--oct-rail-bg); color: var(--oct-muted); font-size: 11.5px;
}
.oct-force-facts > span[data-state="deleted"] {
  border-color: color-mix(in srgb, var(--oct-success) 42%, var(--oct-line));
  background: color-mix(in srgb, var(--oct-success) 10%, var(--oct-rail-bg));
  color: color-mix(in srgb, var(--oct-success) 40%, var(--dsw-alias-label-primary, CanvasText)); font-weight: 550;
}
.oct-force-facts > span[data-state="failed"] {
  border-color: color-mix(in srgb, var(--oct-danger) 42%, var(--oct-line));
  background: color-mix(in srgb, var(--oct-danger) 10%, var(--oct-rail-bg));
  color: color-mix(in srgb, var(--oct-danger) 55%, var(--dsw-alias-label-primary, CanvasText)); font-weight: 550;
}
.oct-force-facts > span[data-state="unknown"] {
  border-color: color-mix(in srgb, var(--oct-warn) 48%, var(--oct-line));
  background: color-mix(in srgb, var(--oct-warn) 12%, var(--oct-rail-bg));
  color: color-mix(in srgb, var(--oct-warn) 45%, var(--dsw-alias-label-primary, CanvasText)); font-weight: 560;
}
.oct-force-facts > span[data-state="unsent"] {
  border-color: var(--oct-line-strong);
  background: var(--oct-bg);
  color: var(--oct-muted); font-weight: 520;
}
.oct-modal .oct-force-results .oct-force-reason { color: color-mix(in srgb, var(--oct-danger) 55%, var(--dsw-alias-label-primary, CanvasText)); font-size: 12.5px; }
@container (max-width: 960px) {
  .oct-sm-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .oct-sm-tools { margin-inline-start: 0; }
}
@container (max-width: 740px) {
  .oct-page-wide { padding: 16px 12px 32px; }
  .oct-sm-toolbar .oct-search { flex-basis: 100%; order: -1; }
  .oct-sm-pills { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: thin; max-width: 100%; }
  .oct-sm-pills button { white-space: nowrap; }
  .oct-sm-group > header, .oct-sm-row { padding-inline: 9px; gap: 7px; }
  .oct-sm-path { display: none; }
  .oct-sm-title { flex-wrap: wrap; gap: 4px; }
  .oct-sm-title .oct-session-open { max-width: 100%; }
  .oct-sm-detail { flex-wrap: wrap; gap: 4px; }
  .oct-sm-detail > span { white-space: normal; overflow-wrap: anywhere; }
  .oct-sm-detail code { max-width: 100%; }
}
@container (max-width: 530px) {
  .oct-sm-metrics { gap: 8px; margin-bottom: 14px; }
  .oct-sm-metrics button { padding: 10px; }
  .oct-sm-metrics strong { font-size: 21px; }
  .oct-sm-toolbar, .oct-sm-tools { gap: 4px; }
  .oct-sm-toolbar .oct-filters button { padding-inline: 6px; }
  .oct-sm-toolbar .oct-filters[role=group] { width: 100%; }
  .oct-sm-tools { justify-content: space-between; width: 100%; }
  .oct-sm-tools button.oct-sel-trigger { max-width: calc(50% - 42px); }
  .oct-sm-group > header { flex-wrap: wrap; padding-block: 6px; gap: 4px 8px; }
  .oct-sessions .oct-sm-group-toggle { flex-basis: calc(100% - 26px); min-height: 32px; }
  .oct-sm-group > header > span { margin-inline-start: 24px; }
  .oct-sm-group-delete { margin-inline-start: auto; }
  .oct-sm-row { grid-template-columns: 15px 7px minmax(0, 1fr) 30px 30px; gap: 6px; }
  .oct-sm-main { grid-column: 3; }
  .oct-sm-row-delete { grid-column: 4; grid-row: 1; }
  .oct-sm-more { grid-column: 5; grid-row: 1; }
  .oct-sm-size { grid-column: 3; grid-row: 2; text-align: start; font-size: 12px; }
  .oct-sm-size small { display: inline; margin-inline-start: 4px; }
  .oct-sm-row time { grid-column: 4 / -1; grid-row: 2; }
  .oct-sm-bulk { gap: 5px; padding: 8px; }
  .oct-sm-bulk > span { width: 100%; }
  .oct-sessions .oct-sm-button { padding-inline: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .oct-sm-bulk, .oct-sm-row .oct-run-dot { animation: none; }
  .oct-sm-group-toggle .oct-chevron { transition: none; }
}
.oct-sim-notice {
  margin: 0 0 10px;
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid var(--oct-line-strong);
  background: var(--oct-rail-bg);
  color: var(--dsw-alias-label-secondary, GrayText);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.oct-sim-notice[data-dirty="true"] {
  border-color: color-mix(in srgb, var(--oct-warn) 45%, var(--oct-line-strong));
  background: color-mix(in srgb, var(--oct-warn) 8%, var(--oct-rail-bg));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-page .oct-form fieldset {
  grid-template-columns: repeat(auto-fit, minmax(156px, 1fr));
  align-items: end;
}
.oct-form fieldset,
.oct-form details[open] {
  display: grid;
  gap: 10px;
}
.oct-form fieldset {
  border: 0;
  padding: 6px 0;
  margin: 0;
  min-width: 0;
}
.oct-form label {
  display: grid;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-form label:has(input[type="checkbox"]) {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--dsw-alias-label-primary, CanvasText);
  cursor: pointer;
}
.oct-form input:not([type="checkbox"]),
.oct-form textarea {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  font: inherit;
  font-size: 13px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary, CanvasText);
  border: 1px solid var(--oct-line-strong);
  border-radius: 8px;
  background: var(--oct-bg);
  padding: 7px 10px;
}
.oct-form input:not([type="checkbox"]):focus,
.oct-form textarea:focus {
  outline: none;
  border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 32%, transparent));
  box-shadow: 0 0 0 2.5px color-mix(in srgb, currentColor 7%, transparent);
}
.oct-form textarea {
  resize: vertical;
}
.oct-form .oct-primary,
.oct-launch .oct-primary {
  background: var(--oct-btn-fill);
  border-color: transparent;
  color: var(--oct-btn-ink);
  font-weight: 580;
  border-radius: 8px;
  padding: 7px 14px;
}
.oct-form .oct-primary:hover:not(:disabled),
.oct-launch .oct-primary:hover:not(:disabled) {
  background: var(--oct-btn-fill-hover);
  opacity: 0.9;
}
.oct-form button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.oct-workbench summary,
.oct-launch summary {
  cursor: pointer;
  padding: 5px 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-workbench [role="alert"] {
  color: var(--oct-danger);
  font-size: 12.5px;
}

/* Modals */
.oct-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.48);
  backdrop-filter: blur(5px);
}
.oct-modal {
  box-sizing: border-box;
  width: min(468px, 100%);
  max-height: min(85vh, 780px);
  overflow: auto;
  padding: 20px 22px;
  border: 1px solid var(--oct-line-strong);
  border-radius: 14px;
  background: var(--dsw-alias-bg-overlay, var(--oct-rail-bg));
  box-shadow: 0 22px 64px rgba(0, 0, 0, 0.34);
}
.oct-modal-head,
.oct-inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.oct-modal-head {
  margin-bottom: 10px;
}
.oct-modal-head h2 {
  font-size: 15.5px;
  margin: 0;
}
.oct-modal p {
  color: var(--dsw-alias-label-secondary, GrayText);
  font-size: 13px;
}
.oct-sm-cleanup, .oct-modal .oct-native-delete-note {
  border-block-start: 1px solid var(--oct-line);
  padding-block-start: 14px;
  margin-block: 14px;
}
.oct-sm-cleanup { display: grid; grid-template-columns: minmax(0, 1fr); gap: 7px; }
.oct-sm-cleanup label { font-weight: 600; }
.oct-sm-cleanup button.oct-sel-trigger { font-size: 13px; min-height: 36px; }
.oct-sm-cleanup .oct-sel-label, .oct-sel-menu.oct-cleanup-options .oct-sel-option-label { white-space: normal; overflow-wrap: anywhere; }
.oct-sm-cleanup p { margin: 0; line-height: 1.5; }
.oct-modal .oct-sm-cleanup[data-cleanup="delete"] p,
.oct-modal .oct-native-delete-note[data-cleanup="delete"] { color: var(--oct-danger); font-weight: 550; }
.oct-modal .oct-delete-title strong {
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-delete-warning {
  color: var(--oct-warn) !important;
}
.oct-branch-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border: 1px solid var(--oct-line-strong);
  border-radius: 6px;
  font-size: 12px;
  background: var(--oct-bg);
}
.oct-discard-option {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0;
  cursor: pointer;
}
.oct-modal-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
.oct-modal-actions button {
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  padding: 6px 12px;
  border: 1px solid var(--oct-line-strong);
  border-radius: 8px;
  color: inherit;
  background: transparent;
}
.oct-modal-actions button:hover:not(:disabled) {
  background: var(--oct-hover);
}
.oct-modal-actions .oct-force-trigger {
  color: var(--oct-danger);
  border-color: color-mix(in srgb, var(--oct-danger) 45%, var(--oct-line-strong));
}
.oct-modal-actions .oct-force-trigger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--oct-danger) 10%, transparent);
}
.oct-modal-actions .oct-force-confirm-keep {
  color: var(--oct-btn-ink);
  background: var(--oct-btn-fill);
  border-color: transparent;
  font-weight: 560;
}
.oct-modal-actions .oct-force-confirm-keep:hover:not(:disabled) {
  background: var(--oct-btn-fill-hover);
}
.oct-modal-actions .oct-danger {
  color: #fff;
  background: var(--oct-danger);
  border-color: transparent;
  font-weight: 560;
}
.oct-modal-actions .oct-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--oct-danger) 85%, black);
}
.oct-modal button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* Session header & transcript rhythm inside workbench */
.oct-control .dtr-sv-header {
  padding: 12px 24px 11px;
  gap: 5px;
  border-bottom: 1px solid var(--oct-line);
  background: color-mix(in srgb, var(--oct-bg) 92%, transparent);
  backdrop-filter: blur(12px);
}
.oct-control .dtr-sv-title {
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
}
.oct-control .dtr-sv-actions {
  gap: 4px;
}
.oct-control .dtr-sv-actions .dtr-sv-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border-color: transparent;
  font-weight: 480;
}
.oct-control .dtr-sv-actions .dtr-sv-btn:hover:not(:disabled) {
  background: var(--oct-hover);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-control .oct-inspector-toggle {
  border-color: var(--oct-line) !important;
  background: color-mix(in srgb, currentColor 2.5%, transparent);
}
.oct-control .oct-inspector-toggle[aria-expanded="true"] {
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: var(--dsw-alias-label-primary, CanvasText);
  border-color: var(--oct-line-strong) !important;
}
.oct-inspector-indicator {
  color: var(--oct-warn);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.oct-control .oct-header-delete {
  width: 28px;
  padding: 0 !important;
  justify-content: center;
}
.oct-session-meta {
  position: relative;
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-size: 12px;
  gap: 4px 10px;
}
.oct-routing-details {
  display: inline-block;
}
.oct-routing-details summary {
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  transition: background-color 120ms ease, color 120ms ease;
}
.oct-routing-details summary:hover {
  background: var(--oct-hover);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-routing-tray {
  padding: 10px 13px;
  margin-top: 7px;
  border: 1px solid var(--oct-line-strong);
  border-radius: 9px;
  background: var(--oct-rail-bg);
  color: var(--dsw-alias-label-secondary, GrayText);
  font-size: 12px;
  line-height: 1.55;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.1);
}
.oct-routing-tray p {
  margin: 2px 0;
}
.oct-control .dtr-sv-scroll {
  padding: 22px 24px 30px;
  gap: 16px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 16%, transparent) transparent;
}
.oct-control .dtr-sv-stream,
.oct-control .dtr-sv-scroll > .dtr-sv-user-row {
  box-sizing: border-box;
  max-width: var(--dsh-chat-content-width, 760px);
  width: 100%;
  margin-inline: auto;
}
.oct-control .dtr-sv-stream {
  gap: 10px;
}
.oct-control .dtr-sv-msg {
  line-height: 1.65;
}
.oct-control .dtr-sv-composer-actions .dtr-sv-btn-primary {
  height: 30px;
  padding: 0 11px;
  border: 0;
  border-radius: 9px;
  background: var(--oct-btn-fill);
  color: var(--oct-btn-ink);
  font-weight: 560;
}
.oct-control .dtr-sv-composer-actions .dtr-sv-btn-primary:hover:not(:disabled) {
  background: var(--oct-btn-fill-hover);
  opacity: 0.9;
}
.oct-control .dtr-sv-composer-actions .dtr-sv-btn-primary:disabled {
  opacity: 0.34;
}

/* Compact Right Inspector Drawer (overview launching Full-Page Diff) */
.oct-inspector {
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  padding: 13px 14px 18px;
  border-left: 1px solid var(--oct-line);
  background: var(--oct-rail-bg);
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 16%, transparent) transparent;
}
.oct-inspector-head {
  padding-bottom: 10px;
  margin-bottom: 11px;
  border-bottom: 1px solid var(--oct-line);
  flex: none;
}
.oct-inspector-head h3 {
  margin: 0;
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: -0.005em;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-inspector-empty {
  margin: 8px 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, GrayText);
  line-height: 1.5;
}
.oct-ins-overview {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-width: 0;
}
.oct-ins-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px;
  border: 1px solid var(--oct-line);
  border-radius: 10px;
  background: var(--oct-bg);
}
.oct-ins-branch-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.oct-ins-branch {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-ins-stat-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.oct-ins-expand-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 32px;
  padding: 0 12px;
  border: 0;
  border-radius: 8px;
  background: var(--oct-btn-fill);
  color: var(--oct-btn-ink);
  font: inherit;
  font-size: 12.5px;
  font-weight: 560;
  cursor: pointer;
}
.oct-ins-expand-btn:hover:not(:disabled) {
  background: var(--oct-btn-fill-hover);
  opacity: 0.91;
}
.oct-ins-expand-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.oct-ins-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.oct-ins-actions .dtr-sv-btn {
  flex: 1 1 auto;
  justify-content: center;
  height: 28px;
  border-radius: 7px;
  font-weight: 500;
}
.oct-ins-notes-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--oct-info) 32%, var(--oct-line));
  background: color-mix(in srgb, var(--oct-info) 7%, var(--oct-bg));
  font-size: 12px;
}
.oct-ins-files {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.oct-ins-file-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.oct-ins-file-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 29px;
  padding: 4px 7px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary, CanvasText);
  font: inherit;
  font-size: 12px;
  text-align: start;
  cursor: pointer;
}
.oct-ins-file-row:hover {
  background: var(--oct-hover);
}
.oct-ins-file-row[data-viewed="true"] .dtr-sv-file-name {
  opacity: 0.55;
}
.oct-ins-dir-summary {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 520;
  color: var(--dsw-alias-label-secondary, GrayText);
  cursor: pointer;
}
.oct-ins-dir-summary:hover {
  background: var(--oct-hover);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.oct-ins-status {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  flex: none;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10px;
  font-weight: 700;
}
.oct-ins-status[data-status="added"],
.oct-ins-status[data-status="untracked"] {
  color: var(--oct-success);
  background: color-mix(in srgb, var(--oct-success) 13%, transparent);
}
.oct-ins-status[data-status="modified"] {
  color: var(--oct-info);
  background: color-mix(in srgb, var(--oct-info) 13%, transparent);
}
.oct-ins-status[data-status="renamed"] {
  color: var(--oct-warn);
  background: color-mix(in srgb, var(--oct-warn) 14%, transparent);
}
.oct-ins-status[data-status="deleted"] {
  color: var(--oct-danger);
  background: color-mix(in srgb, var(--oct-danger) 13%, transparent);
}
.dtr-sv-file-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-sv-file-dir {
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-size: 11px;
}
.dtr-sv-file-counts {
  display: inline-flex;
  gap: 4px;
  flex: none;
  font-size: 11px;
}
.oct-ins-pips {
  display: inline-flex;
  gap: 2px;
  align-items: center;
}
.oct-ins-pip {
  width: 6px;
  height: 6px;
  border-radius: 1.5px;
  background: color-mix(in srgb, currentColor 13%, transparent);
}
.oct-ins-pip[data-kind="add"] { background: var(--oct-success); }
.oct-ins-pip[data-kind="del"] { background: var(--oct-danger); }
.oct-ins-gen-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--oct-line);
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.oct-ins-gen-btn:hover {
  background: var(--oct-hover);
  color: var(--dsw-alias-label-primary, CanvasText);
}

/* Calm keyboard focus indicators */
.oct-workbench :is(button, input, textarea),
.oct-launch button {
  transition: color 140ms cubic-bezier(.22,1,.36,1), background-color 140ms cubic-bezier(.22,1,.36,1), border-color 140ms cubic-bezier(.22,1,.36,1), box-shadow 140ms cubic-bezier(.22,1,.36,1), opacity 140ms cubic-bezier(.22,1,.36,1);
}
.oct-workbench :is(button, input):focus-visible,
.oct-launch button:focus-visible {
  outline: 2px solid var(--oct-ring);
  outline-offset: 1.5px;
}

/* Responsive container adjustments */
@container (max-width: 960px) {
  .oct-session {
    display: flex;
    flex-direction: column;
    overflow: auto;
  }
  .oct-session[data-inspector-open="false"] {
    display: grid;
  }
  .oct-control {
    flex: 1;
    min-height: 420px;
  }
  .oct-inspector {
    flex: none;
    border-left: 0;
    border-top: 1px solid var(--oct-line);
    max-height: 48vh;
  }
}
@container (max-width: 800px) {
  .oct-bar {
    flex-wrap: wrap;
    gap: 2px 12px;
    padding-block: 4px;
  }
  .oct-tabs {
    order: 3;
    flex-basis: 100%;
    min-height: 36px;
    padding-inline-end: 20px;
    mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 22px), transparent 100%);
    -webkit-mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 22px), transparent 100%);
  }
  .oct-back {
    margin-inline-start: auto;
  }
}
@container (max-width: 620px) {
  .oct-tasks {
    display: flex;
    flex-direction: column;
    overflow: auto;
  }
  .oct-tasks[data-full-diff="true"],
  .oct-tasks[data-rail-collapsed="true"] {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }
  .oct-rail {
    max-height: 44%;
    flex: none;
    border-right: 0;
    border-bottom: 1px solid var(--oct-line);
  }
  .oct-rail-resizer {
    display: none;
  }
  .oct-rail-toolbar {
    flex-wrap: wrap;
  }

  .oct-control .dtr-sv .oct-routing-tray { max-height: 34vh; }
  .oct-control .dtr-sv-header {
    padding: 10px 14px;
  }
  .oct-control .dtr-sv-scroll {
    padding: 14px;
  }
  .oct-control .dtr-sv-composer-shell {
    padding: 4px 12px 12px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .oct-workbench *,
  .oct-launch * {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}

.oct-storage { container-type: inline-size; min-width: 0; overflow-wrap: anywhere; }
.oct-storage .oct-storage-mode { gap: 2px; margin-bottom: 16px; padding: 3px; width: fit-content; max-width: 100%; border-radius: 9px; background: var(--oct-rail-bg); }
.oct-storage .oct-storage-mode button { flex: 1 0 auto; color: inherit; background: transparent; border-color: transparent; }
.oct-storage .oct-storage-mode button[aria-pressed=true] { color: var(--oct-accent); background: var(--oct-bg); border-color: var(--oct-line-strong); font-weight: 600; }
.oct-storage .oct-storage-deletion { margin-block-end: 14px; }
.oct-merge-scope { display: grid; gap: 12px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.oct-merge-scope > div { display: grid; gap: 4px; min-width: 0; font-weight: 550; }
.oct-merge-scope button.oct-sel-trigger { min-width: 0; max-width: 100%; min-height: 38px; padding-inline: 8px; background: var(--oct-bg); border: 1px solid var(--oct-line-strong); border-radius: 7px; color: inherit; font: inherit; font-weight: 400; }
.oct-merge-select { line-height: 1.5; font-size: 14px; }
.oct-merge-select > small, .oct-merge-task small { display: block; margin: 4px 0; font-size: 13px; color: var(--dsw-alias-label-secondary, inherit); }
.oct-merge-select .oct-storage-actions { margin-block: 16px 8px; }
.oct-merge-select .oct-storage-actions strong { margin-inline-end: auto; }
.oct-merge-task { display: flex; align-items: center; padding: 10px 12px; gap: 12px; border-top: 1px solid var(--oct-line); cursor: pointer; }
.oct-merge-task:hover { background: var(--oct-hover); }
.oct-merge-task[data-selected=true] { background: color-mix(in srgb, var(--oct-accent) 9%, transparent); }
.oct-merge-task span { min-width: 0; overflow-wrap: anywhere; }
.oct-merge-task strong { font-weight: 550; }
.oct-merge-task input { flex: none; width: 17px; height: 17px; margin: 0; accent-color: var(--oct-accent); }
.oct-storage :is(button, select, input):focus-visible { outline: 2px solid var(--oct-accent); outline-offset: 2px; }
.oct-storage-head, .oct-storage-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.oct-storage-head { justify-content: space-between; gap: 8px 16px; margin-bottom: 14px; }
.oct-storage h2 { margin: 0; font-size: 1.25rem; }
.oct-storage-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 10px;
  margin: 0 0 14px;
}
.oct-storage-stats > div {
  padding: 9px 12px;
  border: .5px solid var(--oct-line);
  border-radius: 8px;
  background: var(--oct-rail-bg);
}
.oct-storage-stats dt, .oct-storage-stats small, .oct-storage-meta time, .oct-storage-detail {
  color: var(--dsw-alias-label-secondary, GrayText);
  font-size: 11.5px;
}
.oct-storage-stats dt { text-transform: uppercase; letter-spacing: .035em; }
.oct-storage-stats dd { margin: 3px 0 0; font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
.oct-storage-stats small { margin-inline-start: 3px; font-weight: 400; }
.oct-storage button:not(.oct-sel-trigger) { white-space: normal; overflow-wrap: anywhere; max-width: 100%; min-height: 34px; }
.oct-storage-actions button, .oct-storage-rows button {
  color: inherit;
  background: var(--oct-bg);
  border: .5px solid var(--oct-line-strong);
  border-radius: 6px;
  padding: 4px 9px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.oct-storage button:disabled { opacity: .5; cursor: default; }
.oct-storage-clean:enabled { --storage-ink: var(--oct-accent); }
.oct-storage-delete:enabled { --storage-ink: var(--oct-danger); }
.oct-storage-actions :is(.oct-storage-clean, .oct-storage-delete):enabled {
  color: var(--storage-ink);
  border-color: color-mix(in srgb, currentColor 26%, transparent);
  background: color-mix(in srgb, currentColor 10%, var(--oct-bg));
}
.oct-storage-actions button:hover:enabled, .oct-storage-rows button:hover:enabled { box-shadow: inset 0 0 0 20px var(--oct-hover); }
.oct-storage-confirm, .oct-storage-notice { margin:10px 0; padding:8px 12px; background:var(--oct-rail-bg); border-inline-start:2px solid var(--oct-accent); }
.oct-storage-confirm { border-color:var(--oct-warn); }
.oct-storage [role=alert], .oct-storage .oct-danger { color:var(--oct-danger); }
.oct-storage-confirm p { margin:0 0 8px; }
.oct-storage-review { margin: 12px 0; padding: 12px; background: var(--oct-rail-bg); border-radius: 8px; }
.oct-storage-review h3 { margin: 4px 0 8px; font-size: 14px; }
.oct-storage-review ul { padding: 0; margin: 0 0 12px; list-style: none; }
.oct-storage-review li { display: flex; align-items: baseline; gap: 8px; padding: 4px 0; overflow-wrap: anywhere; }
.oct-storage-review input { accent-color: var(--oct-accent); }
.oct-storage-filters { flex-wrap: wrap; width: fit-content; max-width: 100%; box-sizing: border-box; margin: 14px 0 10px; }
.oct-storage-filters button { flex: none; padding: 4px 9px; }
.oct-storage-groups { display: flex; flex-direction: column; gap: 14px; }
.oct-storage-group { min-width: 0; }
.oct-storage-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 4px 6px;
}
.oct-storage-group-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  cursor: pointer;
}
.oct-storage-group-label input { margin: 0; accent-color: var(--oct-accent); flex: none; }
.oct-storage-group-label strong {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oct-storage-group-meta {
  flex: none;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.oct-storage-rows { padding: 0; margin: 0; list-style: none; }
.oct-storage-rows li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 4px 12px;
  padding: 9px 12px;
  background: var(--oct-rail-bg);
  border: .5px solid var(--oct-line);
}
.oct-storage-rows li:first-child { border-radius: 8px 8px 0 0; }
.oct-storage-rows li:last-child { border-radius: 0 0 8px 8px; }
.oct-storage-rows li:only-child { border-radius: 8px; }
.oct-storage-rows li + li { border-top: 0; }
.oct-storage-rows li:hover { background: var(--oct-hover); }
.oct-storage-rows input { margin: 0; accent-color: var(--oct-accent); }
.oct-storage-info { min-width: 0; }
.oct-storage-title { display: flex; align-items: center; gap: 6px; }
.oct-storage-title strong, .oct-storage-detail { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.oct-storage-title strong { font-weight: 550; }
.oct-storage-detail { margin-top: 2px; }
.oct-storage-badge {
  flex: none;
  border-radius: 5px;
  padding: 1px 6px;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: color-mix(in srgb, currentColor 10%, transparent);
  font-size: 11px;
}
.oct-storage-badge[data-cls=live] { color: var(--oct-accent); }
.oct-storage-badge:is([data-cls=pending_changes], [data-cls=diverged]) { color: var(--oct-warn); }
.oct-storage-badge[data-cls=merged_external] { color: var(--oct-success); }
.oct-storage-badge[data-cls=orphan_dirty] { color: var(--oct-danger); }
.oct-storage-meta { text-align: end; font-variant-numeric: tabular-nums; white-space: nowrap; }
.oct-storage-meta time { display: block; }
@media (pointer: coarse), (max-width: 530px) {
  .oct-storage button:not(.oct-sel-trigger), .oct-merge-scope button.oct-sel-trigger, .oct-ins-actions .dtr-sv-btn, .oct-session [data-manual-merge], .oct-sessions [data-manual-merge] { min-height: 44px; }
}
@container (max-width: 530px) {
  .oct-merge-scope { grid-template-columns: minmax(0, 1fr); }
  .oct-storage .oct-storage-mode { width: 100%; }
  .oct-storage .oct-storage-mode button { flex: 1 1 0; min-width: 0; padding-inline: 4px; }
  .oct-merge-select .oct-storage-actions strong { flex: 1 0 100%; }
  .oct-storage-rows li { grid-template-columns: auto minmax(0, 1fr) auto; }
  .oct-storage-info { grid-column: 2 / -1; }
  .oct-storage-meta { grid-column: 2; text-align: start; }
}
`;
