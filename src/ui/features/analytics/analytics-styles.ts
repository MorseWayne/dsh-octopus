export const ANALYTICS_STYLE_ID = 'oct-analytics-styles';

export const ANALYTICS_CSS = `
.oct-ds-root.oct-an {
  --oct-an-c-primary: var(--oct-accent);
  --oct-an-c-success: var(--oct-success);
  --oct-an-c-warn: var(--oct-warn);
  --oct-an-c-danger: var(--oct-danger);
  --oct-an-c-cache: color-mix(in srgb, var(--oct-success) 68%, var(--oct-accent));
  --oct-an-c-output: color-mix(in srgb, var(--oct-accent) 56%, #7c5cff);
  --oct-an-c-muted: color-mix(in srgb, var(--oct-text-muted) 42%, transparent);
  --oct-an-c-grid: color-mix(in srgb, var(--oct-text) 12%, transparent);
  --oct-an-card-shadow: 0 1px 2px color-mix(in srgb, var(--oct-text) 4%, transparent);
  gap: 16px;
  font-variant-numeric: tabular-nums;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.oct-an,
.oct-an * {
  box-sizing: border-box;
}

/* Top control bar */
.oct-an-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 14px 16px;
  flex-wrap: wrap;
  min-width: 0;
}

.oct-an-heading {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.oct-an-title-row {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
}

.oct-an-title {
  margin: 0;
  font-size: 20px;
  font-weight: 640;
  letter-spacing: -0.025em;
  line-height: 1.2;
  color: var(--oct-text);
}

.oct-an-live-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 560;
  color: var(--oct-accent);
  background: var(--oct-accent-soft);
  border: 1px solid color-mix(in srgb, var(--oct-accent) 26%, transparent);
}

.oct-an-live-dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: var(--oct-accent);
  animation: oct-an-pulse 2s ease-in-out infinite;
}

@keyframes oct-an-pulse {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--oct-accent) 45%, transparent); }
  50% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--oct-accent) 0%, transparent); }
}

.oct-an-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--oct-text-muted);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.oct-an-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
}

.oct-an-controls .oct-ds-seg-item {
  padding-inline: 7px;
}

.oct-an-filter-select {
  min-width: 124px;
  max-width: 196px;
}

.oct-an-refresh-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 30px;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid var(--oct-border-strong);
  background: var(--oct-bg);
  color: var(--oct-text);
  font: inherit;
  font-size: 12px;
  font-weight: 520;
  cursor: pointer;
  transition: background-color 140ms var(--oct-ease), border-color 140ms var(--oct-ease);
}

.oct-an-refresh-btn:hover:not(:disabled) {
  background: var(--oct-surface-hover);
}

.oct-an-refresh-btn:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

.oct-an-refresh-btn svg {
  width: 14px;
  height: 14px;
  flex: none;
}

.oct-an-spin {
  animation: oct-an-rotate 0.85s linear infinite;
}

@keyframes oct-an-rotate {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

/* Calendar and model usage */
.oct-an-dates {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 12px;
  color: var(--oct-text-muted);
}

.oct-an-dates input {
  color: var(--oct-text);
  background: var(--oct-bg);
  border: 1px solid var(--oct-border-strong);
  border-radius: 6px;
  padding: 5px 8px;
  font: inherit;
}

.oct-an-cost {
  margin-inline-start: 6px;
  color: var(--oct-accent);
}

.oct-an-usage-scroll {
  overflow: auto;
  max-height: 340px;
}

.oct-an-usage {
  width: 100%;
  border-spacing: 0;
  color: var(--oct-text);
  white-space: nowrap;
  font-size: 12px;
  line-height: 1.45;
}

.oct-an-usage :is(th, td) {
  padding: 8px 10px;
  text-align: end;
  border-bottom: 1px solid var(--oct-border);
}

.oct-an-usage th {
  font-weight: 550;
}

.oct-an-usage th:first-child {
  text-align: start;
  position: sticky;
  inset-inline-start: 0;
  z-index: 1;
  background: var(--oct-surface);
}

.oct-an-usage :is(thead, tfoot) th:first-child {
  background: var(--oct-surface-raised);
  z-index: 2;
}

.oct-an-usage thead th,
.oct-an-usage tfoot :is(th, td) {
  position: sticky;
  background: var(--oct-surface-raised);
  font-weight: 600;
}

.oct-an-usage thead th {
  top: 0;
  color: var(--oct-text-muted);
}

.oct-an-usage tfoot :is(th, td) {
  bottom: 0;
  border-bottom: none;
}

.oct-an-usage tbody tr:hover {
  background: var(--oct-surface-hover);
}

.oct-an-usage button {
  background: none;
  border: none;
  padding: 0;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: start;
  white-space: normal;
  overflow-wrap: anywhere;
  min-width: 112px;
  max-width: 260px;
}

.oct-an-usage button:is(:hover, [aria-pressed="true"], [aria-expanded="true"]) {
  color: var(--oct-accent);
  text-decoration: underline;
}

.oct-an-usage small {
  display: block;
  font-size: 11px;
}

.oct-an-usage small,
.oct-an-usage .oct-an-subcount {
  color: var(--oct-text-muted);
}

@media (max-width: 640px) {
  .oct-an-dates {
    justify-content: flex-start;
  }
  .oct-an-usage button {
    max-width: 120px;
  }
}

/* Body refresh fade */
.oct-an-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  transition: opacity 160ms var(--oct-ease);
}

.oct-an[data-refreshing="true"] .oct-an-body {
  opacity: 0.72;
}

/* Active filter chips */
.oct-an-active-filters {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--oct-text-muted);
}

.oct-an-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--oct-accent) 32%, transparent);
  background: var(--oct-accent-soft);
  color: var(--oct-text);
  font: inherit;
  font-size: 11.5px;
  font-weight: 520;
  cursor: pointer;
}

.oct-an-filter-chip:hover {
  background: color-mix(in srgb, var(--oct-accent) 18%, transparent);
}

.oct-an-clear-link {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--oct-accent);
  font: inherit;
  font-size: 12px;
  font-weight: 520;
  padding: 2px 4px;
  cursor: pointer;
}

.oct-an-clear-link:hover {
  text-decoration: underline;
}

/* Hero KPI Strip */
.oct-an-kpi-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
  min-width: 0;
}

.oct-an-card {
  background: var(--oct-surface);
  border: 1px solid var(--oct-border);
  border-radius: var(--oct-radius-md);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  box-shadow: var(--oct-an-card-shadow);
}

.oct-an-kpi {
  padding: 15px 16px;
  gap: 10px;
  justify-content: space-between;
}

.oct-an-kpi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.oct-an-kpi-label {
  font-size: 12px;
  font-weight: 540;
  color: var(--oct-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.oct-an-delta {
  display: inline-flex;
  align-items: center;
  padding: 1.5px 6.5px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.35;
  flex: none;
  font-variant-numeric: tabular-nums;
  border: 1px solid var(--oct-border);
  background: var(--oct-surface-raised);
  color: var(--oct-text-muted);
}

.oct-an-delta[data-tone="good"] {
  color: color-mix(in srgb, var(--oct-success) 78%, var(--oct-text));
  background: var(--oct-success-soft);
  border-color: color-mix(in srgb, var(--oct-success) 26%, transparent);
}

.oct-an-delta[data-tone="bad"] {
  color: color-mix(in srgb, var(--oct-danger) 82%, var(--oct-text));
  background: var(--oct-danger-soft);
  border-color: color-mix(in srgb, var(--oct-danger) 26%, transparent);
}

.oct-an-delta[data-tone="accent"] {
  color: color-mix(in srgb, var(--oct-accent) 82%, var(--oct-text));
  background: var(--oct-accent-soft);
  border-color: color-mix(in srgb, var(--oct-accent) 26%, transparent);
}

.oct-an-kpi-main {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.oct-an-kpi-value-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.oct-an-kpi-value {
  font-size: 25px;
  font-weight: 650;
  letter-spacing: -0.03em;
  line-height: 1.1;
  color: var(--oct-text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.oct-an-kpi-highlight {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 580;
  line-height: 1.3;
  color: color-mix(in srgb, var(--oct-success) 78%, var(--oct-text));
  background: var(--oct-success-soft);
  border: 1px solid color-mix(in srgb, var(--oct-success) 24%, transparent);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.oct-an-kpi-highlight[data-tone="accent"] {
  color: color-mix(in srgb, var(--oct-accent) 82%, var(--oct-text));
  background: var(--oct-accent-soft);
  border-color: color-mix(in srgb, var(--oct-accent) 24%, transparent);
}

.oct-an-kpi-highlight[data-tone="warn"] {
  color: color-mix(in srgb, var(--oct-warn) 78%, var(--oct-text));
  background: var(--oct-warn-soft);
  border-color: color-mix(in srgb, var(--oct-warn) 26%, transparent);
}

.oct-an-kpi-foot {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--oct-border) 72%, transparent);
  font-size: 11.5px;
  color: var(--oct-text-muted);
  min-width: 0;
}

.oct-an-kpi-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.oct-an-kpi-meta strong {
  color: var(--oct-text);
  font-weight: 600;
}

.oct-an-kpi-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 2px;
}

.oct-an-link-btn {
  appearance: none;
  border: 1px solid var(--oct-border);
  background: var(--oct-bg);
  color: var(--oct-text);
  font: inherit;
  font-size: 11px;
  font-weight: 540;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: background-color 140ms var(--oct-ease), border-color 140ms var(--oct-ease);
}

.oct-an-link-btn:hover {
  background: var(--oct-surface-hover);
  border-color: var(--oct-border-strong);
}

/* Stacked bar */
.oct-an-stack-wrap {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}

.oct-an-stack-track {
  display: flex;
  width: 100%;
  border-radius: 999px;
  overflow: hidden;
  background: var(--oct-surface-hover);
  gap: 1.5px;
}

.oct-an-stack-seg {
  height: 100%;
  min-width: 2px;
  transition: width 220ms var(--oct-ease);
}

.oct-an-stack-legend {
  display: flex;
  align-items: center;
  gap: 6px 12px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--oct-text-muted);
}

.oct-an-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

.oct-an-legend-swatch {
  width: 7px;
  height: 7px;
  border-radius: 2px;
  flex: none;
}

.oct-an-legend-item strong {
  color: var(--oct-text);
  font-weight: 580;
}

/* Section Card Header */
.oct-an-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  flex-wrap: wrap;
  min-width: 0;
}

.oct-an-card-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.oct-an-card-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 620;
  letter-spacing: -0.015em;
  color: var(--oct-text);
}

.oct-an-card-sub {
  margin: 0;
  font-size: 11.5px;
  color: var(--oct-text-muted);
}

/* Main Activity Trend Card */
.oct-an-readout {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  flex-wrap: wrap;
  min-height: 30px;
  padding: 6px 10px;
  border-radius: var(--oct-radius-sm);
  background: var(--oct-surface-raised);
  border: 1px solid color-mix(in srgb, var(--oct-border) 75%, transparent);
  font-size: 12px;
  color: var(--oct-text-muted);
}

.oct-an-readout-active {
  display: flex;
  align-items: center;
  gap: 8px 14px;
  flex-wrap: wrap;
  color: var(--oct-text);
}

.oct-an-readout-time {
  font-weight: 620;
  color: var(--oct-text);
}

.oct-an-readout-stat {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--oct-text-muted);
  white-space: nowrap;
}

.oct-an-readout-stat strong {
  color: var(--oct-text);
  font-weight: 600;
}

.oct-an-chart-box {
  width: 100%;
  min-width: 0;
  position: relative;
}

.oct-an-chart-svg {
  display: block;
  width: 100%;
  height: auto;
  overflow: visible;
  user-select: none;
}

.oct-an-chart-hit {
  cursor: pointer;
  outline: none;
}

.oct-an-chart-hit:focus-visible + .oct-an-chart-focus,
.oct-an-chart-hit:focus-visible {
  outline: none;
}

/* Two-column independent stacks (avoids dead space when left/right cards differ in height) */
.oct-an-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 14px;
  min-width: 0;
}

.oct-an-col {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

/* Breakdown rows */
.oct-an-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.oct-an-row-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--oct-border) 75%, transparent);
  background: color-mix(in srgb, var(--oct-bg) 55%, var(--oct-surface));
  min-width: 0;
  transition: background-color 140ms var(--oct-ease), border-color 140ms var(--oct-ease);
}

.oct-an-row-item[data-clickable="true"] {
  cursor: pointer;
  width: 100%;
  text-align: left;
  font: inherit;
  color: inherit;
}

.oct-an-row-item[data-clickable="true"]:hover {
  background: var(--oct-surface-hover);
  border-color: var(--oct-border-strong);
}

.oct-an-row-item[data-active="true"] {
  border-color: color-mix(in srgb, var(--oct-accent) 55%, transparent);
  background: var(--oct-accent-soft);
}

.oct-an-row-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.oct-an-row-name-wrap {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.oct-an-row-name {
  font-size: 13px;
  font-weight: 580;
  color: var(--oct-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.oct-an-row-code {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  color: var(--oct-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.oct-an-row-count {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  font-size: 12px;
  color: var(--oct-text-muted);
}

.oct-an-row-count strong {
  color: var(--oct-text);
  font-weight: 620;
}

.oct-an-bar-track {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--oct-surface-hover);
  overflow: hidden;
}

.oct-an-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--oct-an-c-primary);
  transition: width 220ms var(--oct-ease);
}

.oct-an-row-stats {
  display: flex;
  align-items: center;
  gap: 6px 12px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--oct-text-muted);
}

.oct-an-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 560;
  border: 1px solid var(--oct-border);
  background: var(--oct-surface-raised);
  color: var(--oct-text-muted);
}

.oct-an-pill[data-tone="ok"] {
  color: color-mix(in srgb, var(--oct-success) 78%, var(--oct-text));
  background: var(--oct-success-soft);
  border-color: color-mix(in srgb, var(--oct-success) 25%, transparent);
}

.oct-an-pill[data-tone="warn"] {
  color: color-mix(in srgb, var(--oct-warn) 78%, var(--oct-text));
  background: var(--oct-warn-soft);
  border-color: color-mix(in srgb, var(--oct-warn) 28%, transparent);
}

.oct-an-pill[data-tone="danger"] {
  color: color-mix(in srgb, var(--oct-danger) 82%, var(--oct-text));
  background: var(--oct-danger-soft);
  border-color: color-mix(in srgb, var(--oct-danger) 28%, transparent);
}

.oct-an-pill[data-tone="accent"] {
  color: color-mix(in srgb, var(--oct-accent) 82%, var(--oct-text));
  background: var(--oct-accent-soft);
  border-color: color-mix(in srgb, var(--oct-accent) 26%, transparent);
}

/* Funnel section inside Projects & Worktree card */
.oct-an-funnel {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 11px 12px;
  border-radius: 8px;
  background: var(--oct-surface-raised);
  border: 1px solid color-mix(in srgb, var(--oct-border) 78%, transparent);
}

.oct-an-funnel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.oct-an-funnel-head strong {
  color: var(--oct-text);
  font-weight: 600;
}

/* AGY Summary strip */
.oct-an-agy-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}

.oct-an-mini-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 10px;
  border-radius: 8px;
  background: var(--oct-surface-raised);
  border: 1px solid color-mix(in srgb, var(--oct-border) 72%, transparent);
  min-width: 0;
}

.oct-an-mini-stat span {
  font-size: 11px;
  color: var(--oct-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.oct-an-mini-stat strong {
  font-size: 16px;
  font-weight: 640;
  letter-spacing: -0.02em;
  color: var(--oct-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.oct-an-mini-stat[data-tone="warn"] strong {
  color: var(--oct-warn);
}

.oct-an-mini-stat[data-tone="danger"] strong {
  color: var(--oct-danger);
}

/* Empty & Skeleton states */
.oct-an-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 8px;
  padding: 36px 20px;
  border-radius: var(--oct-radius-md);
  border: 1px dashed var(--oct-border-strong);
  background: var(--oct-surface);
  color: var(--oct-text-muted);
}

.oct-an-empty-inline {
  padding: 22px 14px;
  font-size: 12.5px;
}

.oct-an-empty h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--oct-text);
}

.oct-an-empty p {
  margin: 0;
  max-width: 44ch;
  font-size: 12.5px;
  line-height: 1.5;
}

.oct-an-skel {
  border-radius: 6px;
  background: linear-gradient(
    90deg,
    var(--oct-surface-raised) 25%,
    var(--oct-surface-hover) 50%,
    var(--oct-surface-raised) 75%
  );
  background-size: 200% 100%;
  animation: oct-an-shimmer 1.4s ease-in-out infinite;
}

@keyframes oct-an-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

/* Focus accessibility */
.oct-an :is(button, [tabindex="0"]):focus-visible {
  outline: 2px solid var(--oct-accent);
  outline-offset: 2px;
}

/* Responsive Breakpoints */
@media (max-width: 1120px) {
  .oct-an-kpi-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 960px) {
  .oct-an-two-col {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 720px) {
  .oct-an-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .oct-an-agy-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .oct-an-card {
    padding: 13px 14px;
  }
  .oct-an-controls {
    width: 100%;
  }
  .oct-an-controls .oct-ds-segmented {
    width: 100%;
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .oct-an-controls .oct-ds-seg-item {
    text-align: center;
    justify-content: center;
  }
  .oct-an-filter-select {
    flex: 1 1 130px;
    min-width: 0;
    max-width: none;
  }
  .oct-an-kpi-value {
    font-size: 22px;
  }
}

@media (max-width: 440px) {
  .oct-an-kpi-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .oct-an-live-dot,
  .oct-an-spin,
  .oct-an-skel {
    animation: none;
  }
  .oct-an-body,
  .oct-an-bar-fill,
  .oct-an-stack-seg,
  .oct-an-row-item,
  .oct-an-refresh-btn,
  .oct-an-link-btn {
    transition: none;
  }
}
`;

export function ensureAnalyticsStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(ANALYTICS_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = ANALYTICS_STYLE_ID;
  style.textContent = ANALYTICS_CSS;
  document.head.appendChild(style);
}
