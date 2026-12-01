import { jsx as _jsx } from "react/jsx-runtime";
import * as React from 'react';
const CSS = `
.dtr-pool { display: grid; gap: 10px; padding-block-start: 14px; border-block-start: 1px solid var(--dtr-border-soft); min-inline-size: 0; }
.dtr-pool-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; }
.dtr-pool-head-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-inline-size: 0; }
.dtr-pool-head-meta h4 { font-size: 14px; font-weight: 600; color: var(--dtr-ink); }
.dtr-pool-actions { display: flex; align-items: center; gap: 6px; }

.dtr-pool-empty-banner {
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px dashed color-mix(in srgb, var(--dtr-warn) 45%, var(--dtr-border));
  background: color-mix(in srgb, var(--dtr-warn) 7%, var(--dtr-base));
  color: var(--dtr-ink);
  font-size: 12.5px;
}

.dtr-pool-picker { position: relative; min-inline-size: 0; }
.dtr-editor .dtr-pool-trigger {
  inline-size: 100%;
  min-block-size: 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  text-align: start;
  border-radius: 9px;
  background: var(--dtr-base);
}
.dtr-pool-trigger-main { display: flex; align-items: center; gap: 8px; min-inline-size: 0; flex: 1 1 auto; }
.dtr-pool-trigger-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.dtr-pool-trigger-icon { color: var(--dtr-muted); flex: none; }

.dtr-pool-menu {
  position: absolute; z-index: 25; inset: auto; inset-inline-start: 0; inset-block-start: calc(100% + 6px);
  inline-size: 100%; max-inline-size: 100%; max-block-size: var(--dtr-pool-menu-available, min(28rem, 58vh));
  margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden;
  color: var(--dtr-ink); border: 1px solid var(--dtr-border); border-radius: 12px;
  background: var(--dtr-overlay); box-shadow: 0 12px 32px var(--dtr-shadow);
}
.dtr-pool-menu[data-up=true]:not([popover]) { inset-block-start: auto; inset-block-end: calc(100% + 6px); }
.dtr-pool-menu[popover] { position: fixed; inset: auto; left: var(--dtr-pool-menu-left); inline-size: var(--dtr-pool-menu-width); max-inline-size: calc(100vw - 16px); }
.dtr-pool-menu[popover][data-up=false] { top: var(--dtr-pool-menu-edge); }
.dtr-pool-menu[popover][data-up=true] { bottom: var(--dtr-pool-menu-edge); }
.dtr-pool-menu[popover]:not(:popover-open) { display: none; }

.dtr-pool-search-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 8px 10px; border-block-end: 1px solid var(--dtr-border-soft); background: var(--dtr-surface); flex: none; }
.dtr-pool-search-wrap { display: flex; align-items: center; flex: 1 1 10rem; min-inline-size: 0; }
.dtr-editor .dtr-pool-search-input { inline-size: 100%; min-block-size: 32px; padding: 5px 10px; border-radius: 8px; }
.dtr-editor .dtr-pool-clear-query { flex: none; min-block-size: 30px; padding: 4px 8px; font-size: 12px; color: var(--dtr-muted); }
.dtr-editor .dtr-pool-done { flex: none; min-block-size: 32px; padding: 5px 12px; font-weight: 600; border-radius: 8px; }
.dtr-pool-menu-alert { padding: 7px 10px; font-size: 12px; border-block-end: 1px solid var(--dtr-border-soft); background: color-mix(in srgb, var(--dtr-warn) 10%, var(--dtr-surface)); overflow-wrap: anywhere; flex: none; }

.dtr-pool-listbox { overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; padding: 6px; flex: 1 1 auto; min-block-size: 0; }
.dtr-pool-group { display: grid; gap: 2px; min-inline-size: 0; }
.dtr-pool-group + .dtr-pool-group { margin-block-start: 8px; padding-block-start: 8px; border-block-start: 1px solid var(--dtr-border-soft); }
.dtr-pool-group-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 8px 4px; }
.dtr-pool-group-label { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 6px; min-inline-size: 0; font-size: 11.5px; font-weight: 650; color: var(--dtr-muted); overflow-wrap: anywhere; }
.dtr-pool-group-label > span { min-inline-size: 0; }
.dtr-pool-group-id { font-weight: 400; opacity: .8; }
.dtr-pool-group-failed { color: var(--dtr-warn); font-weight: 600; }
.dtr-editor .dtr-pool-group-action {
  min-block-size: 24px;
  padding: 2px 8px;
  font-size: 11px;
  border-radius: 6px;
  border-color: transparent;
  background: transparent;
  color: var(--dtr-accent);
}
.dtr-editor .dtr-pool-group-action:hover:not(:disabled) { background-color: var(--dtr-tint); }

.dtr-pool-option {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 9px;
  padding: 7px 8px; min-block-size: 36px; border-radius: 8px; border: 1px solid transparent;
  cursor: pointer; user-select: none; transition: background-color 120ms ease, border-color 120ms ease;
}
.dtr-pool-option:hover:not([aria-disabled=true]) { background-color: var(--dtr-hover); }
.dtr-pool-option[aria-selected=true] { background-color: var(--dtr-tint); }
.dtr-pool-option[data-active=true] { border-color: var(--dtr-accent); background-color: color-mix(in srgb, var(--dtr-accent) 13%, var(--dtr-surface)); }
.dtr-pool-option[aria-disabled=true] { opacity: .55; cursor: not-allowed; }
.dtr-pool-checkbox { display: grid; place-items: center; inline-size: 16px; block-size: 16px; margin-block-start: 2px; border-radius: 4px; border: 1.5px solid var(--dtr-outline); background: var(--dtr-base); color: var(--dtr-on-brand); flex: none; }
.dtr-pool-option[aria-selected=true] .dtr-pool-checkbox { border-color: var(--dtr-brand); background: var(--dtr-brand); }
.dtr-pool-checkbox svg { inline-size: 11px; block-size: 11px; }
.dtr-pool-option-body { display: grid; gap: 2px; min-inline-size: 0; overflow-wrap: anywhere; }
.dtr-pool-option-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 6px; min-inline-size: 0; font-size: 13px; line-height: 1.35; }
.dtr-pool-option-name { font-weight: 550; }
.dtr-pool-option-id { font-size: 11px; color: var(--dtr-muted); }
.dtr-pool-option-meta { display: flex; flex-wrap: wrap; gap: 3px 8px; min-inline-size: 0; font-size: 11px; color: var(--dtr-muted); }
.dtr-pool-option-warn { color: var(--dtr-warn); }
.dtr-pool-empty-menu { display: grid; gap: 8px; padding: 12px 10px; font-size: 13px; overflow-wrap: anywhere; }

.dtr-pool-menu-footer { display: grid; gap: 5px; padding: 7px 10px; border-block-start: 1px solid var(--dtr-border-soft); background: var(--dtr-surface); font-size: 11px; color: var(--dtr-muted); overflow-wrap: anywhere; flex: none; }
.dtr-pool-menu-footer-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 10px; }
.dtr-editor .dtr-pool-more { min-block-size: 26px; padding: 2px 9px; font-size: 12px; }

/* Selected roster: calm summary bar + clean provider-grouped compact pills */
.dtr-pool-roster { display: grid; gap: 10px; min-inline-size: 0; }
.dtr-pool-summary-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding: 7px 10px;
  border-radius: 9px;
  border: 1px solid var(--dtr-border-soft);
  background: var(--dtr-base);
  font-size: 12px;
  color: var(--dtr-muted);
}
.dtr-pool-summary-stats { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; min-inline-size: 0; }
.dtr-pool-summary-filter { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.dtr-editor .dtr-pool-filter-pill {
  min-block-size: 24px;
  padding: 2px 8px;
  font-size: 11.5px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dtr-muted);
}
.dtr-editor .dtr-pool-filter-pill[aria-pressed=true] {
  border-color: var(--dtr-border);
  background: var(--dtr-raised);
  color: var(--dtr-ink);
  font-weight: 600;
}

.dtr-pool-groups { display: grid; gap: 8px; min-inline-size: 0; }
.dtr-pool-provider-box {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--dtr-border-soft);
  border-radius: 10px;
  background: var(--dtr-base);
  min-inline-size: 0;
}
.dtr-pool-provider-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-inline-size: 0;
}
.dtr-pool-provider-name {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dtr-muted);
  min-inline-size: 0;
  overflow-wrap: anywhere;
}
.dtr-editor .dtr-pool-provider-clear {
  min-block-size: 22px;
  padding: 1px 7px;
  font-size: 11px;
  border-color: transparent;
  background: transparent;
  color: var(--dtr-muted);
  border-radius: 6px;
}
.dtr-editor .dtr-pool-provider-clear:hover:not(:disabled) {
  color: var(--dtr-error);
  background-color: color-mix(in srgb, var(--dtr-error) 10%, transparent);
}

.dtr-pool-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  list-style: none;
  padding: 0;
  margin: 0;
  min-inline-size: 0;
}
.dtr-pool-chip {
  display: inline-flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 6px;
  max-inline-size: 100%;
  min-inline-size: 0;
  block-size: 30px;
  padding: 0 5px 0 9px;
  border: 1px solid var(--dtr-border);
  border-radius: 8px;
  background: var(--dtr-surface);
  font-size: 12.5px;
  line-height: 1;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.dtr-pool-chip:hover { border-color: var(--dtr-outline); }
.dtr-pool-chip[data-state=unavailable] {
  border-color: color-mix(in srgb, var(--dtr-error) 45%, var(--dtr-border));
  background: color-mix(in srgb, var(--dtr-error) 6%, var(--dtr-surface));
}
.dtr-pool-chip[data-state=unverified] { border-style: dashed; }

.dtr-pool-dot {
  inline-size: 7px;
  block-size: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dtr-muted);
}
.dtr-pool-dot[data-tone=ok] { background: var(--dtr-success); }
.dtr-pool-dot[data-tone=warn] { background: var(--dtr-warn); }
.dtr-pool-dot[data-tone=error] { background: var(--dtr-error); }
.dtr-pool-dot[data-tone=muted] { background: transparent; border: 1.5px solid var(--dtr-muted); }

.dtr-pool-chip-label {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  min-inline-size: 0;
  overflow: hidden;
  white-space: nowrap;
}
.dtr-pool-chip-name {
  font-weight: 550;
  color: var(--dtr-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-pool-chip-id {
  font-size: 11px;
  color: var(--dtr-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-pool-chip-effort {
  flex: none;
  font-size: 10.5px;
  padding: 2px 5px;
  border-radius: 5px;
  background: var(--dtr-tint);
  color: var(--dtr-ink);
}
.dtr-editor .dtr-pool-chip-convert {
  flex: none;
  min-block-size: 20px;
  padding: 1px 6px;
  font-size: 10.5px;
  border-radius: 5px;
  color: var(--dtr-accent);
  border-color: color-mix(in srgb, var(--dtr-accent) 40%, var(--dtr-border));
  background: transparent;
}
.dtr-editor .dtr-pool-chip-remove {
  display: grid;
  place-items: center;
  flex: none;
  inline-size: 20px;
  block-size: 20px;
  min-block-size: 20px;
  padding: 0;
  border-radius: 5px;
  border-color: transparent;
  background: transparent;
  color: var(--dtr-muted);
}
.dtr-editor .dtr-pool-chip-remove:hover:not(:disabled) {
  color: var(--dtr-error);
  background-color: color-mix(in srgb, var(--dtr-error) 12%, transparent);
}
.dtr-pool-chip-remove svg { inline-size: 12px; block-size: 12px; }

@container dtr-editor (max-width: 32rem) {
  .dtr-pool-head { align-items: flex-start; }
  .dtr-pool-option { min-block-size: 40px; padding: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .dtr-pool-option, .dtr-pool-chip { transition: none !important; }
}
`;
export const poolPickerStyles = _jsx("style", { children: CSS });
//# sourceMappingURL=PoolPickerStyles.js.map