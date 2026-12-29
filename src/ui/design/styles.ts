/**
 * Unified Octopus Design System CSS tokens & component styles.
 * Inherits DSH host `--dsw-*` semantic variables so light and dark themes
 * stay native, crisp, and consistent across Workbench, Agents, Routing, and Review.
 */
export const UNIFIED_UI_STYLE_ID = 'oct-unified-design-system';

export const UNIFIED_DESIGN_CSS = `
.oct-ds-root,
.oct-ds-modal-backdrop,
.oct-ds-modal-dialog,
.oct-ds-header-trigger {
  --oct-bg: var(--dsw-alias-bg-base, Canvas);
  --oct-surface: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
  --oct-surface-raised: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.07));
  --oct-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
  --oct-border: var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  --oct-border-strong: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  --oct-text: var(--dsw-alias-label-primary, inherit);
  --oct-text-muted: var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.82));
  --oct-accent: var(--dsw-alias-brand-primary, #3b82f6);
  --oct-accent-soft: color-mix(in srgb, var(--oct-accent) 12%, transparent);
  --oct-btn-primary-bg: var(--dsw-alias-button-primary-fill, var(--oct-accent));
  --oct-btn-primary-hover: var(--dsw-alias-button-primary-hover, var(--oct-btn-primary-bg));
  --oct-btn-primary-fg: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-color, #ffffff));
  --oct-success: var(--dsw-alias-state-success-primary, #2e9b60);
  --oct-success-soft: color-mix(in srgb, var(--oct-success) 13%, transparent);
  --oct-warn: var(--dsw-alias-state-warn-label, #c68616);
  --oct-warn-soft: color-mix(in srgb, var(--oct-warn) 14%, transparent);
  --oct-danger: var(--dsw-alias-state-error-primary, #d94848);
  --oct-danger-soft: color-mix(in srgb, var(--oct-danger) 13%, transparent);
  --oct-radius-sm: 6px;
  --oct-radius-md: 10px;
  --oct-radius-lg: 14px;
  --oct-text-lg: 15px;
  --oct-text-md: 13px;
  --oct-text-sm: 12px;
  --oct-ease: cubic-bezier(0.22, 1, 0.36, 1);
}

.oct-ds-root {
  color: var(--oct-text);
  font-size: var(--oct-text-md);
  line-height: 1.5;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.oct-agent-icon {
  display: inline-grid; flex: none; place-items: center; vertical-align: middle;
  width: 1.35em; height: 1.35em; box-sizing: border-box;
  color: var(--dsw-alias-label-primary, inherit);
}
.oct-agent-icon:is([data-size=tile],[data-size=notice]) {
  width: 2em; height: 2em; padding: .14em;
  border: 1px solid var(--dsw-alias-border-l1, #8884); border-radius: .62em;
  background: var(--dsw-alias-bg-layer-1, #8881);
}
.oct-agent-icon[data-size=notice] { width: 2.35em; height: 2.35em; padding: .22em; }
.oct-agent-icon > svg {
  width: 100%; height: 100%; display: block;
}

.oct-notice {
  --notice-accent: var(--dsw-alias-state-success-label, var(--dsw-alias-state-success-primary, #2e9b60));
  display: grid; grid-template-columns: 2.35em minmax(0, 1fr); align-items: start; gap: .8em;
  padding: .65em 0; color: var(--dsw-alias-label-primary, inherit);
  font-size: var(--dsh-content-font-size-body, 14px); line-height: 1.55; overflow-wrap: anywhere;
}
.oct-notice[data-tone="waiting"] { --notice-accent: var(--dsw-alias-state-warn-label, #c48620); }
.oct-notice[data-tone="failed"] { --notice-accent: var(--dsw-alias-state-error-primary, #c75042); }
.oct-notice header { display: flex; align-items: baseline; gap: .15em .7em; flex-wrap: wrap; }
.oct-notice header span { font-size: .92em; color: var(--notice-accent); }
.oct-notice :is(time,small) { font-size: .86em; color: var(--dsw-alias-label-secondary, GrayText); }
.oct-notice time { margin-left: auto; }
.oct-notice p, .oct-notice details { margin: .28em 0 0; white-space: pre-wrap; }
.oct-notice summary { cursor: pointer; }
.oct-notice[data-oct-notice=question] p { border-left: 2px solid var(--notice-accent); padding-left: .75em; }

.oct-ds-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.oct-ds-section-title {
  margin: 0;
  font-size: var(--oct-text-lg);
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--oct-text);
}
.oct-ds-section-desc {
  margin: 4px 0 0;
  font-size: var(--oct-text-sm);
  color: var(--oct-text-muted);
  max-width: 65ch;
}

.oct-ds-surface {
  background: var(--oct-surface);
  border: 1px solid var(--oct-border);
  border-radius: var(--oct-radius-md);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oct-ds-surface-flat {
  padding: 12px 0;
  border-top: 1px solid var(--oct-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.oct-ds-surface-flat:first-child {
  border-top: none;
  padding-top: 0;
}

.oct-ds-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 9px;
  background: var(--oct-surface-raised);
  border: 1px solid var(--oct-border);
  flex-wrap: wrap;
}
.oct-ds-seg-item {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--oct-text-muted);
  font-size: var(--oct-text-sm);
  font-weight: 500;
  padding: 5px 11px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: background-color 160ms var(--oct-ease), color 160ms var(--oct-ease);
}
.oct-ds-seg-item:hover {
  color: var(--oct-text);
}
.oct-ds-seg-item[aria-selected="true"],
.oct-ds-seg-item[data-active="true"] {
  background: var(--oct-bg);
  color: var(--oct-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12), inset 0 0 0 1px var(--oct-border);
}

.oct-ds-btn {
  appearance: none;
  border: 1px solid var(--oct-border-strong);
  background: transparent;
  color: var(--oct-text);
  font-size: var(--oct-text-sm);
  font-weight: 500;
  padding: 6px 12px;
  border-radius: var(--oct-radius-sm);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  transition: background-color 150ms var(--oct-ease), border-color 150ms var(--oct-ease), opacity 150ms var(--oct-ease);
}
.oct-ds-btn:hover:not(:disabled) {
  background: var(--oct-surface-hover);
}
.oct-ds-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.oct-ds-btn[data-tone="primary"] {
  background: var(--oct-btn-primary-bg);
  border-color: var(--oct-btn-primary-bg);
  color: var(--oct-btn-primary-fg);
}
.oct-ds-btn[data-tone="primary"]:hover:not(:disabled) {
  background: var(--oct-btn-primary-hover);
  border-color: var(--oct-btn-primary-hover);
  opacity: 0.92;
}
.oct-ds-btn[data-tone="danger"] {
  border-color: color-mix(in srgb, var(--oct-danger) 45%, transparent);
  color: var(--oct-danger);
}
.oct-ds-btn[data-tone="danger"]:hover:not(:disabled) {
  background: var(--oct-danger-soft);
}
.oct-ds-btn[data-size="sm"] {
  padding: 4px 9px;
}

.oct-ds-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--oct-text-muted);
}
.oct-ds-dot[data-tone="ok"] { background: var(--oct-success); }
.oct-ds-dot[data-tone="warn"] { background: var(--oct-warn); }
.oct-ds-dot[data-tone="danger"] { background: var(--oct-danger); }
.oct-ds-dot[data-tone="accent"] { background: var(--oct-accent); }

.oct-ds-notice {
  border-radius: var(--oct-radius-sm);
  padding: 9px 12px;
  font-size: var(--oct-text-sm);
  border: 1px solid var(--oct-border);
  background: var(--oct-surface);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  overflow-wrap: anywhere;
}
.oct-ds-notice[data-tone="ok"] { background: var(--oct-success-soft); border-color: color-mix(in srgb, var(--oct-success) 35%, transparent); }
.oct-ds-notice[data-tone="warn"] { background: var(--oct-warn-soft); border-color: color-mix(in srgb, var(--oct-warn) 35%, transparent); }
.oct-ds-notice[data-tone="danger"] { background: var(--oct-danger-soft); border-color: color-mix(in srgb, var(--oct-danger) 35%, transparent); color: var(--oct-danger); }

.oct-ds-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.35;
  border: 1px solid var(--oct-border);
  background: var(--oct-surface-raised);
  color: var(--oct-text-muted);
  white-space: normal;
  overflow-wrap: anywhere;
}

.oct-ds-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}
.oct-ds-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.oct-ds-inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.oct-ds-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.oct-ds-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.oct-ds-label {
  font-size: var(--oct-text-sm);
  font-weight: 500;
  color: var(--oct-text);
}
.oct-ds-hint {
  font-size: var(--oct-text-sm);
  color: var(--oct-text-muted);
}
.oct-ds-input,
.oct-ds-select {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--oct-border-strong);
  border-radius: var(--oct-radius-sm);
  background: var(--dsw-specific-input-major, var(--oct-bg));
  color: var(--oct-text);
  font-size: var(--oct-text-md);
  padding: 6px 10px;
  transition: border-color 150ms var(--oct-ease);
}
.oct-ds-input:focus,
.oct-ds-select:focus {
  outline: none;
  border-color: var(--oct-accent);
}
.oct-ds-mono {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-variant-numeric: tabular-nums;
}
.oct-ds-num {
  font-variant-numeric: tabular-nums;
}

.oct-ds-bar-track {
  height: 6px;
  border-radius: 999px;
  background: var(--oct-surface-hover);
  overflow: hidden;
  width: 100%;
}
.oct-ds-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--oct-success);
  transition: width 200ms var(--oct-ease);
}
.oct-ds-bar-fill[data-tone="warn"] { background: var(--oct-warn); }
.oct-ds-bar-fill[data-tone="danger"] { background: var(--oct-danger); }

.oct-ds-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--oct-text-sm);
}
.oct-ds-table th,
.oct-ds-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--oct-border);
  vertical-align: middle;
}
.oct-ds-table th {
  font-weight: 500;
  color: var(--oct-text-muted);
}

.oct-agy-models {
  min-width: 0;
  gap: 4px;
  overflow-wrap: anywhere;
}
.oct-agy-models strong .oct-ds-num {
  margin-inline-start: 6px;
  font-weight: 500;
}
.oct-agy-models .oct-agy-models-scroll {
  container-type: inline-size;
  margin-block-start: 4px;
  overflow-x: auto;
}
.oct-agy-models .oct-agy-models-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: var(--oct-text-md);
}
.oct-agy-models th,
.oct-agy-models td {
  box-sizing: border-box;
  text-align: center;
  padding: 9px 4px;
  font-weight: 500;
}
.oct-agy-models th:first-child {
  min-width: 8em;
  padding-inline: 10px;
  text-align: left;
}
.oct-agy-models thead th {
  padding-block: 6px;
  background: color-mix(in srgb, var(--oct-text) 5%, transparent);
  font-size: var(--oct-text-sm);
  color: var(--oct-text-muted);
}
.oct-agy-models thead th:first-child {
  border-start-start-radius: var(--oct-radius-sm);
  border-end-start-radius: var(--oct-radius-sm);
}
.oct-agy-models thead th:last-child {
  border-start-end-radius: var(--oct-radius-sm);
  border-end-end-radius: var(--oct-radius-sm);
}
.oct-agy-models thead th + th {
  /* Keep effort columns near their label width and give spare room to names. */
  width: 1%;
  min-width: clamp(32px, 10cqi, 52px);
  max-width: 9em;
  overflow-wrap: break-word;
}
.oct-agy-models tbody :is(th, td) {
  border-bottom: 1px solid var(--oct-border);
}
.oct-agy-models th code {
  display: block;
  user-select: all;
  font-size: var(--oct-text-sm);
  font-weight: 400;
  color: var(--oct-text-muted);
}
.oct-agy-models [data-listed] {
  display: block;
  margin-inline: auto;
  color: color-mix(in srgb, var(--oct-success) 65%, currentColor);
}
.oct-agy-models [data-listed="false"] {
  color: var(--oct-text-muted);
  opacity: 0.6;
}
.oct-agy-models :is(.oct-agy-models-ids, .oct-agy-models-more) {
  border: none;
  color: var(--oct-text-muted);
}
.oct-agy-models .oct-agy-models-more {
  align-self: center;
}
.oct-agy-models .oct-agy-models-more[aria-expanded="true"] svg {
  transform: rotate(180deg);
}
.oct-agy-models :is(.oct-agy-models-ids, .oct-agy-models-more):hover,
.oct-agy-models .oct-agy-models-ids[aria-pressed="true"] {
  color: var(--oct-text);
}
.oct-agy-models :is(.oct-ds-btn, .oct-agy-models-scroll):focus-visible {
  outline: 2px solid var(--oct-accent);
  outline-offset: 2px;
}

.oct-ds-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: var(--dsw-alias-bg-mask-1, rgba(15, 20, 28, 0.56));
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.oct-ds-modal-dialog {
  width: min(920px, 100%);
  max-height: min(86vh, 860px);
  background: var(--dsw-alias-bg-base, #fff);
  color: var(--oct-text);
  border: 1px solid var(--oct-border-strong);
  border-radius: var(--oct-radius-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.28);
}
.oct-ds-modal-head {
  padding: 14px 18px;
  border-bottom: 1px solid var(--oct-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.oct-ds-modal-body {
  padding: 16px 18px;
  overflow-y: auto;
  flex: 1 1 auto;
}

.oct-ds-header-trigger {
  appearance: none;
  border: 1px solid var(--oct-border);
  background: transparent;
  color: var(--oct-text);
  font-size: var(--oct-text-sm);
  padding: 4px 10px;
  border-radius: 999px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: background-color 150ms var(--oct-ease), border-color 150ms var(--oct-ease);
}
.oct-ds-header-trigger:hover {
  background: var(--oct-surface-hover);
  border-color: var(--oct-border-strong);
}

@media (prefers-reduced-motion: reduce) {
  .oct-ds-seg-item,
  .oct-ds-btn,
  .oct-ds-input,
  .oct-ds-select,
  .oct-ds-bar-fill,
  .oct-ds-header-trigger {
    transition: none;
  }
}
`;

export function ensureUnifiedDesignStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(UNIFIED_UI_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = UNIFIED_UI_STYLE_ID;
  style.textContent = UNIFIED_DESIGN_CSS;
  document.head.appendChild(style);
}
