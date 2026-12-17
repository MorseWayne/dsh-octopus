import { routeEvidenceStyles } from "../../RouteEvidence.tsx";
import { worktreeHistoryStyles } from "../../WorktreeMergeNotice.tsx";

export const SESSION_VIEW_STYLES = `
${routeEvidenceStyles}
.dtr-sv {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: var(--dsh-content-font-size-body, 14px);
}
.dtr-sv-header {
  position: relative;
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 16px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dtr-sv-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dtr-sv-title {
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-sv-actions {
  flex-wrap: wrap;
  max-width: 100%;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.dtr-sv-top:has([data-manual-merge]),
.dtr-sv-actions:has([data-manual-merge]) { flex-wrap: wrap; max-width: 100%; }
.dtr-sv-top:has([data-manual-merge]) .dtr-sv-title { flex-basis: 8em; }
.dtr-sv .oct-routing-details { position: relative; }
.dtr-sv .oct-routing-details summary { cursor: pointer; white-space: nowrap; }
.dtr-sv-header:has(.oct-routing-details[open]) { z-index: 5; }
.dtr-sv .oct-routing-details[open] { position: static; }
.dtr-sv .oct-routing-tray { position: absolute; z-index: 5; right: 12px; top: calc(100% - 6px); box-sizing: border-box; width: min(390px, 100% - 24px);
  max-height: min(50vh, 460px); overflow: auto; overflow-wrap: anywhere; line-height: 1.5; font-size: 12px;
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, CanvasText 74%, Canvas)); padding: 12px; border: 1px solid var(--dsw-alias-border-l2, #888); border-radius: 8px; background: var(--dsw-alias-bg-layer-2, Canvas); box-shadow: 0 6px 20px rgba(0,0,0,.15); }
.dtr-sv .oct-routing-tray p { margin: 4px 0; }
.dtr-sv-scroll-wrap { position: relative; display: flex; flex: 1 1 auto; min-height: 0; }
.dtr-sv-scroll-wrap .dtr-sv-scroll-bottom { position: absolute; bottom: 12px; right: 24px; z-index: 2; border-radius: 50%; }
.dtr-sv-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.dtr-sv-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-sv-btn-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 40%, transparent);
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-sv-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
@media (pointer: coarse), (max-width: 530px) {
  button.dtr-sv-btn[data-manual-merge] { min-height: 44px; white-space: normal; overflow-wrap: anywhere; }
}
.dtr-sv-btn:disabled { opacity: 0.48; cursor: default; }
.dtr-sv-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #888);
  font-variant-numeric: tabular-nums;
}
.dtr-sv-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
}
.dtr-sv-pill[data-merge-blocked] {
  cursor: help;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
}
.dtr-sv-pill[data-merge-blocked][data-tone="warn"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c68616) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c68616) 30%, transparent);
  color: var(--dsw-alias-state-warn-label, #c68616);
}
.dtr-sv-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dtr-sv-user-row {
  display: flex;
  justify-content: flex-end;
  width: 100%;
  max-width: var(--dsh-chat-content-width, 760px);
  margin: 0 auto;
}
.dtr-sv-copy { border: 0; background: transparent; color: var(--dsw-alias-label-tertiary, #888); cursor: pointer; padding: 4px; }
@media (hover: hover) { .dtr-sv-copy { opacity: 0; }
.dtr-sv-msg:hover .dtr-sv-copy, .dtr-sv-msg:focus-within .dtr-sv-copy, .dtr-sv-user-row:hover .dtr-sv-copy, .dtr-sv-user-row:focus-within .dtr-sv-copy { opacity: 1; }
}
.dtr-sv-copy:hover, .dtr-sv-copy:focus-visible { color: var(--dsw-alias-label-primary, inherit); }
.dtr-sv-images { display:flex; flex-wrap:wrap; gap:8px; margin:6px 0; }
.dtr-sv-image { position:relative; display:inline-flex; }
.dtr-sv-image img { display:block; width:64px; height:64px; object-fit:cover; border-radius:8px; }
.dtr-sv-image-preview { padding:0; border:0; background:transparent; cursor:pointer; }
.dtr-sv-image-remove { position:absolute; right:-5px; top:-5px; border:0; border-radius:50%; cursor:pointer; }
.dtr-sv-user-bubble {
  max-width: min(88%, 680px);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.dtr-sv-user-toggle {
  display: inline-block;
  margin-top: 6px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 11.5px;
  cursor: pointer;
}
.dtr-sv-user-toggle:hover { color: var(--dsw-alias-label-primary, inherit); }
.dtr-sv-stream {
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-chat-content-width, 760px);
  margin: 0 auto;
}
.dtr-sv-status {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary, #888);
  padding: 1px 2px;
}
.dtr-sv-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-status[data-tone="warning"] { color: var(--dsw-alias-state-warn-label, #d29922); }
.dtr-sv-status[data-tone="success"] { color: var(--dsw-alias-label-secondary, inherit); }
.dtr-sv-status-detail {
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 11px;
  opacity: 0.78;
  word-break: break-all;
}
.dtr-sv-row {
  display: flex;
  flex-direction: column;
}
.dtr-sv-think-body {
  margin: 4px 0 6px 20px;
  padding: 6px 12px;
  border-left: 1.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.dtr-sv-iocard {
  margin: 4px 0 6px 20px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-lg, 10px);
  background: var(--dsw-alias-markdown-code-block, rgba(128,128,128,.07));
  overflow: hidden;
}
.dtr-sv-iosec {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 12px;
  padding: 9px 13px;
  max-height: 220px;
  overflow-y: auto;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.5;
}
.dtr-sv-iosec + .dtr-sv-iosec {
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.2));
}
.dtr-sv-iolabel {
  color: var(--dsw-alias-label-caption, #888);
  user-select: none;
}
.dtr-sv-iotext {
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-sv-msg {
  padding: 4px 2px;
}
.dtr-sv-footer {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 16px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-layer-1, transparent);
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  display: inline-block;
  background: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-dot[data-state="ongoing"] {
  background: var(--dsw-alias-state-business-primary, #58a6ff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 24%, transparent);
  animation: dtr-sv-pulse 1.6s ease-in-out infinite;
}
.dtr-sv-dot[data-state="done"] { background: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-sv-dot[data-state="error"] { background: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-dot[data-state="warning"] { background: var(--dsw-alias-state-warn-label, #d29922); }
@keyframes dtr-sv-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
.dtr-sv-tabtitle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.dtr-sv-tabtitle-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-sv-empty {
  padding: 28px 18px;
  text-align: center;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  transition: transform 120ms ease;
}
.dtr-sv-chev[data-open="1"] { transform: rotate(90deg); }
.dtr-sv-wt-bar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 3%, transparent));
  font-size: 12px;
}
.dtr-sv-wt-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dtr-sv-wt-branch {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-sv-wt-stats {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-variant-numeric: tabular-nums;
}
.dtr-sv-add { color: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-sv-del { color: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-wt-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dtr-sv-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary, #3b82f6));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  font-weight: 540;
}
.dtr-sv-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #2563eb));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  opacity: 0.92;
}
.dtr-sv-wt-msg {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-sv-wt-msg[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-wt-msg[data-tone="warning"] { color: var(--dsw-alias-state-warn-label, #c48f36); }
.dtr-sv-wt-msg[data-tone="success"] { color: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-sv-diff-panel {
  max-height: 420px;
  overflow: auto;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-base, rgba(128,128,128,.06));
}
.dtr-sv-diff-toolbar {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font-size: 11.5px;
}
.dtr-sv-diff-files {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18));
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
}
.dtr-sv-diff-file-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 5px;
  border: 0.5px solid transparent;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.dtr-sv-diff-file-chip:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12));
}
.dtr-sv-diff-file-chip[data-active="1"] {
  border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.3));
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14));
}
.dtr-sv-diff-file-head {
  padding: 5px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18));
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.08));
  font-weight: 600;
  font-size: 11px;
}
.dtr-sv-diff-code {
  margin: 0;
  padding: 0;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  line-height: 1.48;
}
.dtr-sv-diff-line {
  display: flex;
  align-items: stretch;
  padding: 0 10px 0 4px;
  white-space: pre;
}
.dtr-sv-diff-line[data-annotatable="1"] {
  cursor: pointer;
}
.dtr-sv-diff-line[data-annotatable="1"]:hover {
  background-image: linear-gradient(color-mix(in srgb, currentColor 4%, transparent), color-mix(in srgb, currentColor 4%, transparent));
}
.dtr-sv-diff-gutter {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 56px;
  padding-right: 8px;
  color: var(--dsw-alias-label-caption, #888);
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.dtr-sv-diff-plus {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  font-size: 11px;
  font-weight: 700;
  opacity: 0;
  color: var(--dsw-alias-state-business-primary, #58a6ff);
}
.dtr-sv-diff-line[data-annotatable="1"]:hover .dtr-sv-diff-plus {
  opacity: 1;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 16%, transparent);
}
.dtr-sv-diff-text {
  flex: 1 1 auto;
  min-width: 0;
}
.dtr-sv-diff-line[data-kind="add"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 12%, transparent);
}
.dtr-sv-diff-line[data-kind="del"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dtr-sv-diff-line[data-kind="hunk"] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 9%, transparent);
  color: var(--dsw-alias-state-business-primary, #58a6ff);
  padding-block: 2px;
}
.dtr-sv-note-box {
  margin: 4px 10px 6px 54px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3));
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font-family: inherit;
  font-size: 12px;
  white-space: normal;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dtr-sv-note-card {
  margin: 3px 10px 5px 54px;
  padding: 6px 9px;
  border-left: 2.5px solid var(--dsw-alias-state-business-primary, #58a6ff);
  border-radius: 0 6px 6px 0;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 8%, transparent);
  font-family: inherit;
  font-size: 12px;
  white-space: normal;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.dtr-sv-note-text {
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-primary, inherit);
  line-height: 1.45;
}
.dtr-sv-note-actions {
  display: inline-flex;
  gap: 6px;
  flex: none;
}
.dtr-sv-merge-panel {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-base, transparent);
}
.dtr-sv-merge-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}
.dtr-sv-merge-input {
  flex: 1 1 160px;
  min-width: 0;
  padding: 5px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  outline: none;
}
.dtr-sv-merge-input:focus {
  border-color: var(--dsw-alias-border-l3, rgba(128,128,128,.4));
}
.dtr-sv-select {
  max-width: 210px;
}
.dtr-sv-queue-strip {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06));
  font-size: 12px;
}
.dtr-sv-queue-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--dsw-alias-label-secondary, inherit);
  font-weight: 500;
}
.dtr-sv-queue-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 7px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-base, rgba(128,128,128,.06));
}
.dtr-sv-queue-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-sv-composer-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
}
.dtr-sv-handoff-bar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16));
  background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 3%, transparent));
  font-size: 12px;
}
.dtr-sv-handoff-approval {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-sv-stepgroup {
  border-left: 1.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  padding-left: 6px;
}
.dtr-sv-stepgroup-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 0 4px 10px;
}
.dtr-sv-changes-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.04));
  font-size: 12px;
}
.dtr-sv-changes-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dtr-sv-composer {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-base, transparent);
}
.dtr-sv-composer-row {
  display: grid;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 760px);
  margin: 0 auto;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 8px;
}
.dtr-sv-composer-row .dtr-sv-textarea { grid-column: 1 / -1; width: 100%; box-sizing: border-box; }
.dtr-sv-composer-row:focus-within { border-color: var(--dsw-alias-border-l3, currentColor); }
.dtr-sv-composer-row .dtr-sv-textarea { border: 0; background: transparent; resize: none; }
.dtr-sv-composer-row .dtr-sv-composer-controls { grid-column: 1; min-width: 0; }
.dtr-sv-composer-row .dtr-sv-composer-actions { grid-column: 2; }
.dtr-sv-textarea {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 36px;
  max-height: 140px;
  padding: 7px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13px;
  line-height: 1.48;
  resize: vertical;
  outline: none;
}
.dtr-sv-textarea:focus,
.dtr-sv-textarea:focus-visible {
  border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 32%, transparent));
  outline: none;
}
${worktreeHistoryStyles}
`;

export function ensureSessionViewStyles(): boolean {
  if (typeof document === 'undefined' || !document.head) return false;
  if (!document.getElementById('dtr-session-view-styles')) {
    const el = document.createElement('style');
    el.id = 'dtr-session-view-styles';
    el.textContent = SESSION_VIEW_STYLES;
    document.head.appendChild(el);
  }
  return true;
}

