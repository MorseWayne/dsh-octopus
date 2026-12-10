export const BENCHMARK_BOARD_CSS = `
.dtr-benchmark-board {
  --bb-ink: var(--dtr-ink, var(--dsw-alias-label-primary, CanvasText));
  --bb-muted: var(--dtr-muted, var(--dsw-alias-label-secondary, GrayText));
  --bb-base: var(--dtr-base, var(--dsw-alias-bg-base, Canvas));
  --bb-surface: var(--dtr-surface, var(--dsw-alias-bg-layer-1, Canvas));
  --bb-raised: var(--dtr-raised, var(--dsw-alias-bg-layer-2, var(--bb-surface)));
  --bb-hover: var(--dtr-hover, var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--bb-ink) 6%, transparent)));
  --bb-subtle: var(--dtr-subtle, var(--dsw-alias-bg-module-platform, color-mix(in srgb, var(--bb-ink) 5%, transparent)));
  --bb-border: var(--dtr-border, var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 20%, transparent)));
  --bb-border-soft: var(--dtr-border-soft, var(--dsw-alias-border-l1, color-mix(in srgb, var(--bb-ink) 10%, transparent)));
  --bb-brand: var(--dtr-brand, var(--dsw-alias-brand-primary, LinkText));
  --bb-on-brand: var(--dtr-on-brand, var(--dsw-alias-label-primary-foreground, var(--bb-base)));
  --bb-accent: var(--dtr-accent, var(--dsw-alias-state-business-primary, var(--bb-brand)));
  --bb-success: var(--dtr-success, var(--dsw-alias-state-success-primary, var(--bb-ink)));
  --bb-warn: var(--dtr-warn, var(--dsw-alias-state-warn-primary, var(--bb-ink)));
  --bb-error: var(--dtr-error, var(--dsw-alias-state-error-primary, var(--bb-ink)));
  container: dtr-bb / inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  min-inline-size: 0;
  color: var(--bb-ink);
}
.dtr-benchmark-board *, .dtr-benchmark-board *::before, .dtr-benchmark-board *::after {
  box-sizing: border-box;
}
.dtr-bb-head {
  display: grid;
  gap: 3px;
  min-inline-size: 0;
}
.dtr-bb-head h3 {
  font-size: 1.25rem;
  letter-spacing: -0.025em;
}
.dtr-bb-caveat {
  color: var(--bb-muted);
  font-size: 0.8125rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

/* Source strip */
.dtr-bb-sources {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  min-inline-size: 0;
}
.dtr-bb-source {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px 10px;
  padding: 9px 12px;
  border: 1px solid var(--bb-border-soft);
  border-radius: 10px;
  background: var(--bb-surface);
  min-inline-size: 0;
}
.dtr-bb-source[data-active="true"] {
  border-color: color-mix(in srgb, var(--bb-brand) 36%, var(--bb-border-soft));
}
.dtr-bb-source[data-state="stale-error"] {
  border-color: color-mix(in srgb, var(--bb-warn) 46%, var(--bb-border-soft));
  background: color-mix(in srgb, var(--bb-warn) 5%, var(--bb-surface));
}
.dtr-bb-source[data-state="error"] {
  border-color: color-mix(in srgb, var(--bb-error) 46%, var(--bb-border-soft));
  background: color-mix(in srgb, var(--bb-error) 5%, var(--bb-surface));
}
.dtr-bb-source-main {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
}
.dtr-bb-source-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-inline-size: 0;
}
.dtr-bb-source-title strong {
  font-size: 0.8125rem;
  font-weight: 640;
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.dtr-bb-dot {
  inline-size: 7px;
  block-size: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--bb-muted);
}
.dtr-bb-dot[data-state="loaded"] { background: var(--bb-success); }
.dtr-bb-dot[data-state="stale-error"] { background: var(--bb-warn); }
.dtr-bb-dot[data-state="error"] { background: var(--bb-error); }
.dtr-bb-dot[data-state="loading"], .dtr-bb-dot[data-state="refreshing"] { background: var(--bb-accent); }
.dtr-bb-source-meta {
  display: block;
  color: var(--bb-muted);
  font-size: 0.8125rem;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dtr-bb-source-err {
  color: var(--bb-error);
  font-size: 0.8125rem;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.dtr-benchmark-board button.dtr-bb-refresh {
  min-block-size: 28px;
  padding: 3px 10px;
  font-size: 0.8125rem;
  font-weight: 560;
  border-radius: 7px;
  white-space: nowrap;
  flex: none;
  border: 1px solid var(--bb-border);
  background: var(--bb-base);
  color: var(--bb-ink);
}
.dtr-benchmark-board button.dtr-bb-refresh[data-retry="true"] {
  border-color: color-mix(in srgb, var(--bb-warn) 55%, var(--bb-border));
  color: var(--bb-warn);
}
.dtr-bb-host-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 8px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--bb-error) 45%, var(--bb-border-soft));
  background: color-mix(in srgb, var(--bb-error) 7%, var(--bb-surface));
  color: var(--bb-error);
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}

/* Badges / chips */
.dtr-bb-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 0.8125rem;
  line-height: 1.45;
  font-weight: 580;
  white-space: nowrap;
  background: var(--bb-subtle);
  color: var(--bb-muted);
  border: 1px solid transparent;
}
.dtr-bb-chip-brand {
  color: var(--bb-brand);
  background: color-mix(in srgb, var(--bb-brand) 12%, transparent);
  border-color: color-mix(in srgb, var(--bb-brand) 22%, transparent);
}
.dtr-bb-chip-success {
  color: var(--bb-success);
  background: color-mix(in srgb, var(--bb-success) 12%, transparent);
  border-color: color-mix(in srgb, var(--bb-success) 24%, transparent);
}
.dtr-bb-chip-warn {
  color: var(--bb-warn);
  background: color-mix(in srgb, var(--bb-warn) 13%, transparent);
  border-color: color-mix(in srgb, var(--bb-warn) 26%, transparent);
}
.dtr-bb-chip-error {
  color: var(--bb-error);
  background: color-mix(in srgb, var(--bb-error) 12%, transparent);
  border-color: color-mix(in srgb, var(--bb-error) 25%, transparent);
}
.dtr-bb-effort {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 0.8125rem;
  line-height: 1.55;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: var(--bb-subtle);
  border: 1px solid var(--bb-border-soft);
  color: var(--bb-ink);
  white-space: nowrap;
}

/* Filter bar */
.dtr-bb-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-inline-size: 0;
}
.dtr-bb-scenario {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 14rem;
  max-inline-size: 22rem;
  min-inline-size: 0;
}
.dtr-bb-scenario-label {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--bb-muted);
  white-space: nowrap;
  flex: none;
}
.dtr-bb-scenario > :last-child {
  flex: 1 1 auto;
  min-inline-size: 0;
}
.dtr-bb-scope-toggle {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 9px;
  border: 1px solid var(--bb-border);
  background: var(--bb-base);
  max-inline-size: 100%;
  min-inline-size: 0;
}
.dtr-benchmark-board button.dtr-bb-scope-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 3px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--bb-muted);
  font-size: 0.8125rem;
  font-weight: 560;
  white-space: nowrap;
}
.dtr-benchmark-board button.dtr-bb-scope-btn:hover:not(:disabled):not([aria-pressed="true"]) {
  color: var(--bb-ink);
  background: var(--bb-hover);
}
.dtr-benchmark-board button.dtr-bb-scope-btn[aria-pressed="true"] {
  background: var(--bb-brand);
  color: var(--bb-on-brand);
  font-weight: 640;
}
.dtr-bb-scope-count {
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}

/* Preview hero card */
.dtr-bb-hero {
  display: grid;
  gap: 11px;
  padding-block: 12px;
  border-block: 1px solid var(--bb-border-soft);
  min-inline-size: 0;
}
.dtr-bb-hero-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  min-inline-size: 0;
}
.dtr-bb-hero-title {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 0.8125rem;
  font-weight: 640;
  color: var(--bb-muted);
}
.dtr-bb-hero-title strong {
  color: var(--bb-ink);
  font-size: 0.875rem;
}
.dtr-bb-coverage {
  font-variant-numeric: tabular-nums;
  white-space: normal;
  overflow-wrap: anywhere;
}
.dtr-bb-blocked {
  display: grid;
  gap: 3px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--bb-error) 44%, var(--bb-border-soft));
  background: color-mix(in srgb, var(--bb-error) 7%, var(--bb-base));
  overflow-wrap: anywhere;
}
.dtr-bb-blocked strong {
  font-size: 0.8125rem;
  color: var(--bb-error);
}
.dtr-bb-blocked span {
  font-size: 0.8125rem;
  color: var(--bb-ink);
}
.dtr-bb-picks {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr);
  gap: 10px;
  min-inline-size: 0;
}
.dtr-bb-pick {
  display: grid;
  align-content: start;
  gap: 6px;
  padding: 11px 13px;
  border-radius: 10px;
  border: 1px solid var(--bb-border-soft);
  background: var(--bb-base);
  min-inline-size: 0;
  overflow-wrap: anywhere;
}
.dtr-bb-pick-primary {
  border-color: color-mix(in srgb, var(--bb-brand) 42%, var(--bb-border));
  background: color-mix(in srgb, var(--bb-brand) 7%, var(--bb-raised));
  box-shadow: inset 3px 0 0 var(--bb-brand);
}
.dtr-bb-pick-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 5px 8px;
}
.dtr-bb-pick-name {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 6px;
  min-inline-size: 0;
}
.dtr-bb-pick-channel {
  font-size: 0.8125rem;
  font-weight: 620;
  color: var(--bb-muted);
}
.dtr-bb-pick-model {
  font-size: 1.0625rem;
  font-weight: 680;
  letter-spacing: -0.01em;
  color: var(--bb-ink);
  overflow-wrap: anywhere;
}
.dtr-bb-pick-score {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 3px 8px;
  font-size: 0.8125rem;
  color: var(--bb-muted);
  font-variant-numeric: tabular-nums;
}
.dtr-bb-pick-score strong {
  font-size: 1.375rem;
  font-weight: 700;
  line-height: 1.15;
  color: var(--bb-ink);
}
.dtr-bb-hero-foot {
  display: grid;
  gap: 6px;
  padding-block-start: 9px;
  border-block-start: 1px solid var(--bb-border-soft);
  min-inline-size: 0;
}
.dtr-bb-basis-line {
  font-size: 0.8125rem;
  color: var(--bb-ink);
  overflow-wrap: anywhere;
}
.dtr-bb-comparison {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 3px 8px;
  padding: 6px 9px;
  border-radius: 7px;
  background: var(--bb-subtle);
  font-size: 0.8125rem;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dtr-bb-comparison-label {
  font-weight: 620;
  color: var(--bb-muted);
}
.dtr-bb-comparison-value {
  color: var(--bb-ink);
}
.dtr-bb-assumptions {
  font-size: 0.8125rem;
  line-height: 1.4;
  color: var(--bb-muted);
  overflow-wrap: anywhere;
}
.dtr-bb-all-banner {
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid var(--bb-border-soft);
  background: var(--bb-subtle);
  color: var(--bb-muted);
  font-size: 0.8125rem;
}

/* View bar & compact comparison table */
.dtr-bb-view-bar {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
  padding: 0 2px;
  min-inline-size: 0;
}
.dtr-bb-view-bar[data-scope="public"] {
  padding: 7px 11px;
  border-radius: 8px;
  border: 1px dashed var(--bb-border);
  background: var(--bb-subtle);
}
.dtr-bb-view-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.8125rem;
  font-weight: 640;
  color: var(--bb-ink);
}
.dtr-bb-view-note {
  font-size: 0.8125rem;
  color: var(--bb-muted);
  overflow-wrap: anywhere;
}

.dtr-bb-table-wrap {
  border: 1px solid var(--bb-border-soft);
  border-radius: 11px;
  background: var(--bb-surface);
  overflow: hidden;
  min-inline-size: 0;
}
.dtr-bb-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 0.8125rem;
}
.dtr-bb-col-combo { width: 36%; }
.dtr-bb-col-suite { width: 32%; }
.dtr-bb-table thead th {
  padding: 8px 12px;
  text-align: start;
  font-size: 0.8125rem;
  font-weight: 630;
  color: var(--bb-muted);
  background: var(--bb-subtle);
  border-block-end: 1px solid var(--bb-border-soft);
  vertical-align: middle;
  overflow-wrap: anywhere;
}
.dtr-bb-th-inner {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}
.dtr-bb-table thead th[data-active="true"] {
  color: var(--bb-ink);
}
.dtr-bb-table tbody tr {
  border-block-end: 1px solid var(--bb-border-soft);
}
.dtr-bb-table tbody tr:last-child {
  border-block-end: 0;
}
.dtr-bb-table tbody tr[data-role="primary"] {
  background: color-mix(in srgb, var(--bb-brand) 6%, var(--bb-surface));
}
.dtr-bb-table tbody tr[data-role="primary"] > th {
  box-shadow: inset 3px 0 0 var(--bb-brand);
}
.dtr-bb-table tbody tr[data-role="fallback"] > th {
  box-shadow: inset 3px 0 0 var(--bb-border);
}
.dtr-bb-table tbody th, .dtr-bb-table tbody td {
  padding: 10px 12px;
  text-align: start;
  vertical-align: top;
  font-weight: 400;
  min-inline-size: 0;
  overflow-wrap: anywhere;
}
.dtr-bb-combo {
  display: grid;
  gap: 4px;
  min-inline-size: 0;
}
.dtr-bb-combo-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 6px;
}
.dtr-bb-combo-model {
  font-size: 0.875rem;
  font-weight: 650;
  color: var(--bb-ink);
  overflow-wrap: anywhere;
}
.dtr-bb-combo-sub {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  font-size: 0.8125rem;
  color: var(--bb-muted);
}
.dtr-bb-cell-label {
  display: none;
  font-size: 0.8125rem;
  font-weight: 620;
  color: var(--bb-muted);
  margin-block-end: 3px;
}

/* Score cell & slim aligned meter */
.dtr-bb-metric {
  display: grid;
  gap: 3px;
  min-inline-size: 0;
}
.dtr-bb-score-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 8px;
}
.dtr-bb-score-val {
  font-size: 0.875rem;
  font-weight: 680;
  font-variant-numeric: tabular-nums;
  min-inline-size: 3.4em;
  color: var(--bb-ink);
}
.dtr-bb-metric meter {
  display: block;
  inline-size: 100%;
  block-size: 6px;
  border: 0;
  border-radius: 999px;
  overflow: hidden;
  background: color-mix(in srgb, var(--bb-ink) 11%, transparent);
  accent-color: var(--bb-brand);
}
.dtr-bb-metric[data-secondary="true"] meter {
  accent-color: color-mix(in srgb, var(--bb-ink) 52%, var(--bb-brand));
}
.dtr-bb-metric meter::-webkit-meter-bar {
  background: color-mix(in srgb, var(--bb-ink) 11%, transparent);
  border: 0;
  border-radius: 999px;
}
.dtr-bb-metric meter::-webkit-meter-optimum-value {
  background: var(--bb-brand);
  border-radius: 999px;
}
.dtr-bb-metric[data-secondary="true"] meter::-webkit-meter-optimum-value {
  background: color-mix(in srgb, var(--bb-ink) 45%, var(--bb-brand));
}
.dtr-bb-metric meter::-moz-meter-bar {
  background: var(--bb-brand);
  border-radius: 999px;
}
.dtr-bb-metric[data-secondary="true"] meter::-moz-meter-bar {
  background: color-mix(in srgb, var(--bb-ink) 45%, var(--bb-brand));
}
.dtr-bb-metric-meta {
  font-size: 0.8125rem;
  line-height: 1.4;
  color: var(--bb-muted);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dtr-bb-metric-meta a {
  color: inherit;
  text-decoration: underline dotted;
  text-underline-offset: 0.2em;
}
.dtr-bb-metric-meta a:hover {
  text-decoration: underline;
}
.dtr-bb-empty-cell {
  display: grid;
  gap: 4px;
  align-content: start;
  font-size: 0.8125rem;
  line-height: 1.4;
  color: var(--bb-muted);
  font-variant-numeric: tabular-nums;
}
.dtr-bb-empty-cell[data-kind="error"] {
  color: var(--bb-error);
}
.dtr-bb-missing-lead {
  color: var(--bb-muted);
}
.dtr-bb-missing-alt {
  color: var(--bb-ink);
  opacity: 0.82;
}
.dtr-benchmark-board button.dtr-bb-inline-toggle {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-block-size: 22px;
  padding: 1px 7px;
  border-radius: 6px;
  border: 1px solid var(--bb-border-soft);
  background: var(--bb-subtle);
  color: var(--bb-muted);
  font-size: 0.8125rem;
  font-weight: 560;
}
.dtr-benchmark-board button.dtr-bb-inline-toggle:hover:not(:disabled) {
  color: var(--bb-ink);
  border-color: var(--bb-border);
  background: var(--bb-hover);
}
.dtr-bb-alt-list {
  display: grid;
  gap: 6px;
  margin-block-start: 2px;
  padding: 7px 8px;
  border-radius: 7px;
  border: 1px solid var(--bb-border-soft);
  background: var(--bb-base);
}
.dtr-bb-alt-item {
  display: grid;
  gap: 2px;
  padding-block-end: 5px;
  border-block-end: 1px solid var(--bb-border-soft);
}
.dtr-bb-alt-item:last-child {
  padding-block-end: 0;
  border-block-end: 0;
}
.dtr-bb-alt-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
}
.dtr-bb-alt-head strong {
  color: var(--bb-ink);
  font-weight: 640;
}
.dtr-bb-empty-state {
  padding: 16px 14px;
  border: 1px dashed var(--bb-border);
  border-radius: 10px;
  background: var(--bb-surface);
  color: var(--bb-muted);
  font-size: 0.8125rem;
  text-align: center;
}

/* Folded secondary drawers */
.dtr-bb-drawer {
  border: 1px solid var(--bb-border-soft);
  border-radius: 10px;
  background: var(--bb-surface);
  overflow: hidden;
  min-inline-size: 0;
}
.dtr-benchmark-board button.dtr-bb-drawer-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-block-size: 38px;
  padding: 8px 12px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--bb-ink);
  text-align: start;
}
.dtr-benchmark-board button.dtr-bb-drawer-btn:hover:not(:disabled) {
  background: var(--bb-hover);
}
.dtr-bb-drawer-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 8px;
  min-inline-size: 0;
  font-size: 0.8125rem;
  font-weight: 620;
}
.dtr-bb-drawer-note {
  font-size: 0.8125rem;
  font-weight: 400;
  color: var(--bb-muted);
  overflow-wrap: anywhere;
}
.dtr-bb-drawer-body {
  border-block-start: 1px solid var(--bb-border-soft);
}
.dtr-bb-drawer-body .dtr-bb-table-wrap {
  border: 0;
  border-radius: 0;
}
.dtr-benchmark-board :focus-visible {
  outline: 2px solid var(--bb-accent);
  outline-offset: 2px;
}

/* Responsive stacking */
@container dtr-bb (max-width: 44rem) {
  .dtr-bb-sources, .dtr-bb-picks {
    grid-template-columns: minmax(0, 1fr);
  }
  .dtr-bb-scenario {
    max-inline-size: none;
    flex-basis: 100%;
  }
  .dtr-bb-scope-toggle {
    inline-size: 100%;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .dtr-benchmark-board button.dtr-bb-scope-btn {
    white-space: normal;
    text-align: center;
  }
  .dtr-bb-table, .dtr-bb-table tbody, .dtr-bb-table tr, .dtr-bb-table th, .dtr-bb-table td {
    display: block;
    width: 100%;
  }
  .dtr-bb-table thead {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .dtr-bb-table tbody tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
    padding: 11px 12px;
  }
  .dtr-bb-table tbody th, .dtr-bb-table tbody td {
    padding: 0;
  }
  .dtr-bb-table tbody tr[data-role="primary"] > th,
  .dtr-bb-table tbody tr[data-role="fallback"] > th {
    box-shadow: none;
  }
  .dtr-bb-table tbody tr[data-role="primary"] {
    box-shadow: inset 3px 0 0 var(--bb-brand);
  }
  .dtr-bb-table tbody tr[data-role="fallback"] {
    box-shadow: inset 3px 0 0 var(--bb-border);
  }
  .dtr-bb-table tbody td {
    padding-block-start: 7px;
    border-block-start: 1px solid var(--bb-border-soft);
  }
  .dtr-bb-cell-label {
    display: flex;
    align-items: center;
    gap: 5px;
  }
}
@media (max-width: 680px) {
  .dtr-bb-sources, .dtr-bb-picks {
    grid-template-columns: minmax(0, 1fr);
  }
}
`;
