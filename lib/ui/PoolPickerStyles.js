import { jsx as _jsx } from "react/jsx-runtime";
import * as React from 'react';
const CSS = `
.dtr-pool-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; }
.dtr-pool-head-meta { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 10px; min-inline-size: 0; }
.dtr-pool-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }

.dtr-pool-picker { position: relative; min-inline-size: 0; }
.dtr-editor .dtr-pool-trigger { inline-size: 100%; min-block-size: 38px; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 11px; text-align: start; background: var(--dtr-base); }
.dtr-pool-trigger-main { display: flex; align-items: center; gap: 8px; min-inline-size: 0; flex: 1 1 auto; }
.dtr-pool-trigger-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dtr-pool-trigger-icon { color: var(--dtr-muted); flex: none; }

.dtr-pool-menu {
  position: absolute; z-index: 25; inset: auto; inset-inline-start: 0; inset-block-start: calc(100% + 4px);
  inline-size: 100%; max-inline-size: 100%; max-block-size: var(--dtr-pool-menu-available, min(28rem, 58vh));
  margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden;
  color: var(--dtr-ink); border: 1px solid var(--dtr-border); border-radius: 10px;
  background: var(--dtr-raised); box-shadow: 0 8px 24px var(--dtr-shadow);
}
.dtr-pool-menu[data-up=true]:not([popover]) { inset-block-start: auto; inset-block-end: calc(100% + 4px); }
.dtr-pool-menu[popover] { position: fixed; inset: auto; left: var(--dtr-pool-menu-left); inline-size: var(--dtr-pool-menu-width); max-inline-size: calc(100vw - 16px); }
.dtr-pool-menu[popover][data-up=false] { top: var(--dtr-pool-menu-edge); }
.dtr-pool-menu[popover][data-up=true] { bottom: var(--dtr-pool-menu-edge); }
.dtr-pool-menu[popover]:not(:popover-open) { display: none; }

.dtr-pool-search-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 8px; border-block-end: 1px solid var(--dtr-border); background: var(--dtr-surface); flex: none; }
.dtr-pool-search-wrap { display: flex; align-items: center; flex: 1 1 10rem; min-inline-size: 0; }
.dtr-editor .dtr-pool-search-input { inline-size: 100%; min-block-size: 34px; padding: 5px 10px; }
.dtr-editor .dtr-pool-clear-query { flex: none; min-block-size: 30px; padding: 4px 8px; font-size: 12px; color: var(--dtr-muted); }
.dtr-editor .dtr-pool-done { flex: none; min-block-size: 34px; padding: 5px 11px; font-weight: 600; }
.dtr-pool-menu-alert { padding: 7px 10px; font-size: 12px; border-block-end: 1px solid var(--dtr-border); background: color-mix(in srgb, var(--dtr-warn) 10%, var(--dtr-surface)); overflow-wrap: anywhere; flex: none; }

.dtr-pool-listbox { overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; padding: 4px 6px 6px; flex: 1 1 auto; min-block-size: 0; }
.dtr-pool-group { display: grid; gap: 2px; min-inline-size: 0; }
.dtr-pool-group + .dtr-pool-group { margin-block-start: 6px; padding-block-start: 6px; border-block-start: 1px solid var(--dtr-border); }
.dtr-pool-group-label { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 6px; min-inline-size: 0; padding: 5px 8px 4px; font-size: 11px; font-weight: 650; color: var(--dtr-muted); overflow-wrap: anywhere; }
.dtr-pool-group-label > span { min-inline-size: 0; }
.dtr-pool-group-id { font-weight: 400; opacity: .85; }
.dtr-pool-group-failed { color: var(--dtr-warn); font-weight: 600; }

.dtr-pool-option {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 8px;
  padding: 7px 8px; min-block-size: 36px; border-radius: 7px; border: 1px solid transparent;
  cursor: pointer; user-select: none; transition: background-color 120ms ease, border-color 120ms ease;
}
.dtr-pool-option:hover:not([aria-disabled=true]) { background-color: var(--dsw-alias-interactive-bg-hover, var(--dtr-subtle)); }
.dtr-pool-option[aria-selected=true] { background-color: var(--dtr-tint); }
.dtr-pool-option[data-active=true] { border-color: var(--dtr-accent); background-color: color-mix(in srgb, var(--dtr-accent) 13%, var(--dtr-surface)); }
.dtr-pool-option[aria-disabled=true] { opacity: .55; cursor: not-allowed; }
.dtr-pool-checkbox { display: grid; place-items: center; inline-size: 17px; block-size: 17px; margin-block-start: 2px; border-radius: 4px; border: 1.5px solid var(--dtr-outline); background: var(--dtr-base); color: var(--dtr-on-brand); flex: none; }
.dtr-pool-option[aria-selected=true] .dtr-pool-checkbox { border-color: var(--dtr-brand); background: var(--dtr-brand); }
.dtr-pool-checkbox svg { inline-size: 12px; block-size: 12px; }
.dtr-pool-option-body { display: grid; gap: 2px; min-inline-size: 0; overflow-wrap: anywhere; }
.dtr-pool-option-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 6px; min-inline-size: 0; font-size: 13px; line-height: 1.35; }
.dtr-pool-option-name { font-weight: 550; }
.dtr-pool-option-id { font-size: 11px; color: var(--dtr-muted); }
.dtr-pool-option-meta { display: flex; flex-wrap: wrap; gap: 3px 8px; min-inline-size: 0; font-size: 11px; color: var(--dtr-muted); }
.dtr-pool-option-warn { color: var(--dtr-warn); }
.dtr-pool-empty-menu { display: grid; gap: 8px; padding: 12px 10px; font-size: 13px; overflow-wrap: anywhere; }

.dtr-pool-menu-footer { display: grid; gap: 6px; padding: 7px 10px; border-block-start: 1px solid var(--dtr-border); background: var(--dtr-surface); font-size: 11px; color: var(--dtr-muted); overflow-wrap: anywhere; flex: none; }
.dtr-pool-menu-footer-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 10px; }
.dtr-editor .dtr-pool-more { min-block-size: 28px; padding: 3px 9px; font-size: 12px; }

.dtr-pool-chips { display: flex; flex-wrap: wrap; gap: 8px; list-style: none; padding: 0; margin: 0; min-inline-size: 0; }
.dtr-pool-chip { display: grid; gap: 5px; max-inline-size: 100%; min-inline-size: 0; padding: 7px 8px 7px 10px; border: 1px solid var(--dtr-border); border-radius: 10px; background: var(--dtr-surface); overflow-wrap: anywhere; }
.dtr-pool-chip[data-state=unavailable] { border-color: color-mix(in srgb, var(--dtr-warn) 50%, var(--dtr-border)); background: color-mix(in srgb, var(--dtr-warn) 6%, var(--dtr-surface)); }
.dtr-pool-chip[data-state=unverified] { border-style: dashed; }
.dtr-pool-chip-top { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 6px 8px; min-inline-size: 0; }
.dtr-pool-chip-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 6px; flex: 1 1 10rem; min-inline-size: 0; font-size: 13px; line-height: 1.35; }
.dtr-pool-chip-provider { max-inline-size: 100%; font-size: 11px; color: var(--dtr-muted); background: var(--dtr-subtle); border-radius: 6px; padding: 1px 6px; overflow-wrap: anywhere; }
.dtr-pool-chip-name { font-weight: 600; }
.dtr-pool-chip-id { font-size: 11px; color: var(--dtr-muted); }
.dtr-pool-chip-actions { display: inline-flex; align-items: center; gap: 4px; margin-inline-start: auto; flex: none; }
.dtr-editor .dtr-pool-chip-convert { min-block-size: 26px; padding: 2px 8px; font-size: 11px; border-radius: 6px; color: var(--dtr-accent); border-color: color-mix(in srgb, var(--dtr-accent) 45%, var(--dtr-border)); background: transparent; }
.dtr-editor .dtr-pool-chip-remove { display: grid; place-items: center; inline-size: 26px; block-size: 26px; min-block-size: 26px; padding: 0; border-radius: 6px; border-color: transparent; background: transparent; color: var(--dtr-muted); }
.dtr-editor .dtr-pool-chip-remove:hover:not(:disabled) { color: var(--dtr-error); border-color: color-mix(in srgb, var(--dtr-error) 35%, var(--dtr-border)); background-color: color-mix(in srgb, var(--dtr-error) 10%, var(--dtr-base)); }
.dtr-pool-chip-remove svg { inline-size: 14px; block-size: 14px; }
.dtr-pool-chip-meta { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; min-inline-size: 0; }
.dtr-pool-tag { display: inline-block; max-inline-size: 100%; font-size: 11px; line-height: 1.35; padding: 1px 7px; border-radius: 6px; background: var(--dtr-subtle); color: var(--dtr-muted); overflow-wrap: anywhere; }
.dtr-pool-tag-warn { color: var(--dtr-warn); background: color-mix(in srgb, var(--dtr-warn) 12%, transparent); }
.dtr-pool-tag-legacy { color: var(--dtr-ink); background: var(--dtr-tint); }

@container dtr-editor (max-width: 32rem) {
  .dtr-pool-head { align-items: flex-start; }
  .dtr-pool-chip { inline-size: 100%; }
  .dtr-pool-option { min-block-size: 40px; padding: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .dtr-pool-option { transition: none !important; }
}
`;
export const poolPickerStyles = _jsx("style", { children: CSS });
//# sourceMappingURL=PoolPickerStyles.js.map