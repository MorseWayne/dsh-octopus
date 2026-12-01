import { jsx as _jsx } from "react/jsx-runtime";
import * as React from 'react';
const ATLAS_CSS = `
.dtr-atlas {
  --atlas-ink: var(--dtr-ink, var(--dsw-alias-label-primary));
  --atlas-muted: var(--dtr-muted, var(--dsw-alias-label-secondary));
  --atlas-base: var(--dtr-base, var(--dsw-alias-bg-base));
  --atlas-surface: var(--dtr-surface, var(--dsw-alias-bg-layer-1));
  --atlas-raised: var(--dtr-raised, var(--dsw-alias-bg-layer-2, var(--atlas-surface)));
  --atlas-subtle: var(--dtr-subtle, var(--dsw-alias-bg-module-platform, var(--dsw-alias-interactive-bg-hover)));
  --atlas-border: var(--dtr-border, var(--dsw-alias-border-l3));
  --atlas-outline: var(--dtr-outline, var(--dsw-alias-border-selected, var(--atlas-border)));
  --atlas-brand: var(--dtr-brand, var(--dsw-alias-brand-primary));
  --atlas-on-brand: var(--dtr-on-brand, var(--dsw-alias-label-primary-foreground, var(--atlas-base)));
  --atlas-accent: var(--dtr-accent, var(--dsw-alias-state-business-primary, var(--atlas-brand)));
  --atlas-tint: var(--dtr-tint, color-mix(in srgb, var(--atlas-accent) 9%, var(--atlas-surface)));
  --atlas-success: var(--dtr-success, var(--dsw-alias-state-success-primary));
  --atlas-warn: var(--dtr-warn, var(--dsw-alias-state-warn-primary));
  --atlas-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--atlas-ink) 6%, transparent));
  --atlas-gpt: var(--atlas-brand);
  --atlas-gemini: color-mix(in srgb, var(--atlas-success) 62%, var(--atlas-accent));

  container: dtr-atlas / inline-size;
  display: grid;
  gap: 14px;
  min-inline-size: 0;
  color: var(--atlas-ink);
  font-size: 13px;
  line-height: 1.45;
}
.dtr-atlas * { box-sizing: border-box; }
.dtr-atlas :is(h3, h4, h5, p, ul, dl, dd) { margin: 0; }
.dtr-atlas a { color: var(--atlas-accent); text-decoration: underline; text-underline-offset: 2px; }
.dtr-atlas a:hover { color: var(--atlas-brand); }
.dtr-atlas :focus-visible { outline: 2px solid var(--atlas-accent); outline-offset: 2px; }

.dtr-atlas-head {
  display: grid;
  gap: 8px;
  min-inline-size: 0;
  padding: 12px 14px;
  border: 1px solid var(--atlas-border);
  border-inline-start: 3px solid var(--atlas-brand);
  border-radius: 10px;
  background: var(--atlas-surface);
}
.dtr-atlas-head-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
}
.dtr-atlas-title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 10px;
}
.dtr-atlas-title-group h3 {
  font-size: 17px;
  line-height: 1.3;
  font-weight: 650;
}
.dtr-atlas-readonly-tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid var(--atlas-border);
  border-radius: 999px;
  background: var(--atlas-subtle);
  color: var(--atlas-muted);
  font-size: 11px;
  font-weight: 550;
}
.dtr-atlas-notice {
  color: var(--atlas-muted);
  font-size: 12.5px;
  max-inline-size: 76ch;
}
.dtr-atlas-summary-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--atlas-muted);
}
.dtr-atlas-summary-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.dtr-atlas-banner {
  padding: 7px 10px;
  border-inline-start: 2px solid var(--atlas-warn);
  border-radius: 0 6px 6px 0;
  background: color-mix(in srgb, var(--atlas-warn) 8%, var(--atlas-base));
  color: var(--atlas-ink);
  font-size: 12px;
}

.dtr-atlas-dot {
  display: inline-block;
  flex: none;
  inline-size: 8px;
  block-size: 8px;
  border-radius: 50%;
}
.dtr-atlas-dot[data-status="connected"] {
  background: var(--atlas-success);
}
.dtr-atlas-dot[data-status="unverified"] {
  background: var(--atlas-warn);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--atlas-warn) 22%, transparent);
}
.dtr-atlas-dot[data-status="notConnected"] {
  background: transparent;
  border: 1.5px solid var(--atlas-muted);
}

.dtr-atlas-filters {
  display: grid;
  gap: 10px;
  min-inline-size: 0;
  padding: 12px 14px;
  border: 1px solid var(--atlas-border);
  border-radius: 12px;
  background: var(--atlas-surface);
}
.dtr-atlas-filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
}
.dtr-atlas-filter-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
}
.dtr-atlas-filter-label {
  color: var(--atlas-muted);
  font-size: 12px;
  font-weight: 600;
  margin-inline-end: 2px;
}
.dtr-atlas .dtr-atlas-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 3px 10px;
  border: 1px solid var(--atlas-border);
  border-radius: 999px;
  background: var(--atlas-base);
  color: var(--atlas-ink);
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.dtr-atlas .dtr-atlas-chip:hover {
  background: var(--atlas-hover);
}
.dtr-atlas .dtr-atlas-chip[aria-pressed="true"] {
  border-color: var(--atlas-accent);
  background: var(--atlas-tint);
  color: var(--atlas-ink);
  font-weight: 600;
}
.dtr-atlas .dtr-atlas-chip[data-empty="true"]:not([aria-pressed="true"]) {
  opacity: 0.62;
}
.dtr-atlas-chip-count {
  color: var(--atlas-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.dtr-atlas-image-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-block-size: 28px;
  padding: 3px 10px;
  border: 1px solid var(--atlas-border);
  border-radius: 8px;
  background: var(--atlas-base);
  font-size: 12px;
  cursor: pointer;
  user-select: none;
}
.dtr-atlas-image-toggle[data-active="true"] {
  border-color: var(--atlas-accent);
  background: var(--atlas-tint);
  font-weight: 600;
}
.dtr-atlas-image-toggle input {
  margin: 0;
  accent-color: var(--atlas-brand);
}
.dtr-atlas .dtr-atlas-reset {
  min-block-size: 28px;
  padding: 3px 10px;
  border: 1px solid var(--atlas-border);
  border-radius: 8px;
  background: transparent;
  color: var(--atlas-muted);
  font-size: 12px;
  cursor: pointer;
}
.dtr-atlas .dtr-atlas-reset:hover {
  background: var(--atlas-hover);
  color: var(--atlas-ink);
}

.dtr-atlas-empty {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 18px 16px;
  border: 1px dashed var(--atlas-border);
  border-radius: 12px;
  background: var(--atlas-surface);
}
.dtr-atlas-empty p { color: var(--atlas-muted); }

.dtr-atlas-compare {
  display: grid;
  gap: 10px;
  min-inline-size: 0;
  padding: 14px 16px;
  border: 1px solid var(--atlas-border);
  border-radius: 12px;
  background: var(--atlas-surface);
}
.dtr-atlas-compare-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.dtr-atlas-compare-head h4 {
  font-size: 14px;
  font-weight: 650;
}
.dtr-atlas-suite-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.dtr-atlas-scale {
  color: var(--atlas-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.dtr-atlas-rule {
  color: var(--atlas-muted);
  font-size: 12px;
  max-inline-size: 78ch;
}
.dtr-atlas-bars {
  display: grid;
  gap: 4px;
  min-inline-size: 0;
  list-style: none;
  padding: 0;
}
.dtr-atlas-bars > li {
  min-inline-size: 0;
}
.dtr-atlas .dtr-atlas-bar-btn {
  display: grid;
  grid-template-columns: minmax(10rem, 14.5rem) minmax(0, 1fr) 3.8rem auto;
  align-items: center;
  gap: 8px 12px;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 36px;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  text-align: start;
  cursor: pointer;
}
.dtr-atlas .dtr-atlas-bar-btn:hover {
  background: var(--atlas-hover);
}
.dtr-atlas .dtr-atlas-bar-btn[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--atlas-accent) 45%, var(--atlas-border));
  background: var(--atlas-tint);
}
.dtr-atlas-bar-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 6px;
  min-inline-size: 0;
}
.dtr-atlas-bar-name {
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dtr-atlas-effort-pill {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--atlas-subtle);
  color: var(--atlas-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.dtr-atlas-effort-product {
  border: 1px solid var(--atlas-border);
  background: var(--atlas-base);
  color: var(--atlas-ink);
  font-weight: 550;
}
.dtr-atlas-effort-bench {
  border: 1px dashed var(--atlas-border);
  background: var(--atlas-subtle);
  color: var(--atlas-muted);
}
.dtr-atlas-effort-wrap {
  display: grid;
  gap: 4px;
}
.dtr-atlas-spec-sub {
  color: var(--atlas-muted);
  font-size: 11.5px;
  line-height: 1.35;
}
.dtr-atlas-track {
  display: block;
  position: relative;
  min-inline-size: 0;
  block-size: 11px;
  border-radius: 999px;
  background:
    repeating-linear-gradient(
      to right,
      transparent 0,
      transparent calc(25% - 1px),
      color-mix(in srgb, var(--atlas-border) 65%, transparent) calc(25% - 1px),
      color-mix(in srgb, var(--atlas-border) 65%, transparent) 25%
    ),
    var(--atlas-subtle);
  overflow: hidden;
}
.dtr-atlas-fill {
  display: block;
  block-size: 100%;
  border-radius: 999px;
  transition: inline-size 180ms ease;
}
.dtr-atlas-fill[data-family="GPT"] {
  background: var(--atlas-gpt);
}
.dtr-atlas-fill[data-family="Gemini"] {
  background: repeating-linear-gradient(
    -45deg,
    var(--atlas-gemini),
    var(--atlas-gemini) 5px,
    color-mix(in srgb, var(--atlas-gemini) 78%, var(--atlas-base)) 5px,
    color-mix(in srgb, var(--atlas-gemini) 78%, var(--atlas-base)) 8px
  );
}
.dtr-atlas-score {
  text-align: end;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  font-size: 13px;
}
.dtr-atlas-unmeasured {
  display: grid;
  gap: 6px;
  padding-block-start: 10px;
  border-block-start: 1px dashed var(--atlas-border);
}
.dtr-atlas-unmeasured-title {
  color: var(--atlas-muted);
  font-size: 12px;
  font-weight: 600;
}
.dtr-atlas-unmeasured-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dtr-atlas .dtr-atlas-unmeasured-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-block-size: 26px;
  padding: 2px 8px;
  border: 1px dashed var(--atlas-border);
  border-radius: 7px;
  background: var(--atlas-base);
  color: var(--atlas-muted);
  font-size: 12px;
  cursor: pointer;
}
.dtr-atlas .dtr-atlas-unmeasured-chip:hover {
  background: var(--atlas-hover);
  color: var(--atlas-ink);
}
.dtr-atlas .dtr-atlas-unmeasured-chip[aria-pressed="true"] {
  border-style: solid;
  border-color: var(--atlas-accent);
  background: var(--atlas-tint);
  color: var(--atlas-ink);
}

.dtr-atlas-workbench {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  align-items: start;
  min-inline-size: 0;
}

.dtr-atlas-ledger {
  display: grid;
  border: 1px solid var(--atlas-border);
  border-radius: 12px;
  background: var(--atlas-surface);
  overflow: hidden;
  min-inline-size: 0;
}
.dtr-atlas-ledger-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-block-end: 1px solid var(--atlas-border);
}
.dtr-atlas-ledger-bar h4 {
  font-size: 14px;
  font-weight: 650;
}
.dtr-atlas-ledger-body {
  display: block;
  min-inline-size: 0;
  max-block-size: 25rem;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.dtr-atlas-ledger-head {
  position: sticky;
  inset-block-start: 0;
  z-index: 1;
  display: grid;
  grid-template-columns: minmax(7.8rem, 1.4fr) minmax(4.6rem, 0.78fr) minmax(3.6rem, 0.6fr) minmax(4.7rem, 0.82fr) minmax(6.2rem, 1.15fr) minmax(5.5rem, 0.95fr);
  gap: 8px;
  padding: 7px 12px;
  border-block-end: 1px solid var(--atlas-border);
  background-color: var(--atlas-surface);
  background-image: linear-gradient(var(--atlas-subtle), var(--atlas-subtle));
  color: var(--atlas-muted);
  font-size: 11.5px;
  font-weight: 600;
}
.dtr-atlas-ledger-head > span {
  min-inline-size: 0;
}
.dtr-atlas-ledger-rows {
  display: grid;
  min-inline-size: 0;
}
.dtr-atlas .dtr-atlas-row {
  display: grid;
  grid-template-columns: minmax(7.8rem, 1.4fr) minmax(4.6rem, 0.78fr) minmax(3.6rem, 0.6fr) minmax(4.7rem, 0.82fr) minmax(6.2rem, 1.15fr) minmax(5.5rem, 0.95fr);
  align-items: center;
  gap: 8px;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 44px;
  padding: 9px 12px;
  border: 0;
  border-block-end: 1px solid var(--atlas-border);
  border-radius: 0;
  background: transparent;
  color: inherit;
  text-align: start;
  cursor: pointer;
}
.dtr-atlas .dtr-atlas-row:last-child {
  border-block-end: 0;
}
.dtr-atlas .dtr-atlas-row:hover {
  background: var(--atlas-hover);
}
.dtr-atlas .dtr-atlas-row[aria-pressed="true"] {
  background: var(--atlas-tint);
  box-shadow: inset 3px 0 0 var(--atlas-accent);
}
.dtr-atlas-cell-model {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
}
.dtr-atlas-model-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dtr-atlas-family {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 650;
  line-height: 1.35;
}
.dtr-atlas-family[data-family="GPT"] {
  color: var(--atlas-gpt);
  background: color-mix(in srgb, var(--atlas-gpt) 12%, transparent);
}
.dtr-atlas-family[data-family="Gemini"] {
  color: var(--atlas-gemini);
  background: color-mix(in srgb, var(--atlas-gemini) 14%, transparent);
}
.dtr-atlas-cell {
  min-inline-size: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dtr-atlas-cell-reasoning {
  display: grid;
  gap: 2px;
  line-height: 1.3;
}
.dtr-atlas-reasoning-sub {
  color: var(--atlas-muted);
  font-size: 11px;
  line-height: 1.3;
}
.dtr-atlas-mobile-k {
  display: none;
}
.dtr-atlas-cell-muted {
  color: var(--atlas-muted);
}
.dtr-atlas-cell-host {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  font-size: 12px;
  line-height: 1.3;
}
.dtr-atlas-cell-host > span:last-child {
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.dtr-atlas-stage {
  display: inline-block;
  max-inline-size: 100%;
  padding: 1px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 550;
  line-height: 1.4;
  border: 1px solid var(--atlas-border);
  background: var(--atlas-base);
  color: var(--atlas-ink);
}
.dtr-atlas-stage[data-stage="preview"] {
  border-color: color-mix(in srgb, var(--atlas-warn) 50%, var(--atlas-border));
  background: color-mix(in srgb, var(--atlas-warn) 10%, var(--atlas-surface));
}
.dtr-atlas-stage[data-stage="documented"] {
  border-style: dashed;
  color: var(--atlas-muted);
}
.dtr-atlas-stage[data-stage="historical"] {
  border-style: dashed;
  background: var(--atlas-subtle);
  color: var(--atlas-muted);
}

.dtr-atlas-dossier {
  position: static;
  display: grid;
  gap: 14px;
  padding: 14px 16px;
  border: 1px solid var(--atlas-border);
  border-radius: 12px;
  background: var(--atlas-raised);
  min-inline-size: 0;
}
.dtr-atlas-dossier-head {
  display: grid;
  gap: 6px;
  padding-block-end: 10px;
  border-block-end: 1px solid var(--atlas-border);
}
.dtr-atlas-dossier-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}
.dtr-atlas-dossier-title h4 {
  font-size: 16px;
  font-weight: 650;
}
.dtr-atlas-model-id {
  color: var(--atlas-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dtr-atlas-status-box {
  display: grid;
  gap: 4px;
  min-inline-size: 0;
  padding: 9px 11px;
  border: 1px solid var(--atlas-border);
  border-radius: 9px;
  background: var(--atlas-base);
  font-size: 12px;
}
.dtr-atlas-status-box[data-status="connected"] {
  border-color: color-mix(in srgb, var(--atlas-success) 42%, var(--atlas-border));
  background: color-mix(in srgb, var(--atlas-success) 7%, var(--atlas-base));
}
.dtr-atlas-status-box[data-status="unverified"] {
  border-color: color-mix(in srgb, var(--atlas-warn) 45%, var(--atlas-border));
  background: color-mix(in srgb, var(--atlas-warn) 8%, var(--atlas-base));
}
.dtr-atlas-status-line {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 600;
}
.dtr-atlas-status-hint {
  color: var(--atlas-muted);
  font-size: 12px;
}

.dtr-atlas-block {
  display: grid;
  gap: 6px;
  min-inline-size: 0;
}
.dtr-atlas-block h5 {
  font-size: 12px;
  font-weight: 650;
  color: var(--atlas-muted);
}
.dtr-atlas-spec-grid {
  display: grid;
  grid-template-columns: minmax(7rem, 10.5rem) minmax(0, 1fr);
  gap: 6px 14px;
  font-size: 12.5px;
}
.dtr-atlas-spec-grid dt {
  color: var(--atlas-muted);
}
.dtr-atlas-spec-grid dd {
  color: var(--atlas-ink);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.dtr-atlas-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.dtr-atlas-tag {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--atlas-subtle);
  color: var(--atlas-ink);
  font-size: 12px;
}
.dtr-atlas-suite-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
  gap: 8px;
}
.dtr-atlas-suite-card {
  display: grid;
  gap: 5px;
  min-inline-size: 0;
  padding: 8px 10px;
  border: 1px solid var(--atlas-border);
  border-radius: 8px;
  background: var(--atlas-base);
}
.dtr-atlas-suite-card-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
}
.dtr-atlas-suite-entries {
  display: grid;
  gap: 4px;
  list-style: none;
  padding: 0;
}
.dtr-atlas-suite-entries li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.dtr-atlas-route-list {
  display: grid;
  gap: 6px;
  list-style: none;
  padding: 0;
}
.dtr-atlas-route-item {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
  padding: 7px 9px;
  border: 1px solid var(--atlas-border);
  border-radius: 8px;
  background: var(--atlas-base);
  font-size: 12px;
}
.dtr-atlas-route-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
}
.dtr-atlas-route-pair {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dtr-atlas-route-detail {
  color: var(--atlas-muted);
  font-size: 11.5px;
  padding-inline-start: 14px;
  overflow-wrap: anywhere;
}
.dtr-atlas-notes {
  padding: 8px 10px;
  border-inline-start: 2px solid var(--atlas-border);
  background: var(--atlas-subtle);
  border-radius: 0 6px 6px 0;
  color: var(--atlas-ink);
  font-size: 12.5px;
}

.dtr-atlas-row-mobile-specs {
  display: contents;
}

@container dtr-atlas (min-width: 64rem) {
  .dtr-atlas-workbench {
    grid-template-columns: minmax(0, 1.55fr) minmax(19rem, 0.95fr);
  }
  .dtr-atlas-ledger-body {
    max-block-size: none;
    overflow-y: visible;
  }
  .dtr-atlas-ledger-head {
    position: static;
  }
  .dtr-atlas-dossier {
    position: sticky;
    inset-block-start: 12px;
  }
  .dtr-atlas-suite-list {
    grid-template-columns: minmax(0, 1fr);
  }
}

@container dtr-atlas (max-width: 39.99rem) {
  .dtr-atlas-ledger-head {
    display: none;
  }
  .dtr-atlas-ledger-body {
    max-block-size: 23rem;
  }
  .dtr-atlas .dtr-atlas-row {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 5px 10px;
    padding: 10px 12px;
  }
  .dtr-atlas-cell-model {
    grid-column: 1 / 2;
  }
  .dtr-atlas-cell-host {
    grid-column: 2 / 3;
    grid-row: 1 / 2;
    justify-self: end;
  }
  .dtr-atlas-row-mobile-specs {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 10px;
  }
  .dtr-atlas-mobile-k {
    display: inline;
    color: var(--atlas-muted);
    margin-inline-end: 4px;
  }
  .dtr-atlas-cell-reasoning {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 8px;
  }
}

@container dtr-atlas (max-width: 38rem) {
  .dtr-atlas .dtr-atlas-bar-btn {
    grid-template-columns: minmax(0, 1fr) auto auto;
    gap: 6px 8px;
  }
  .dtr-atlas-bar-meta {
    grid-column: 1 / 2;
  }
  .dtr-atlas-score {
    grid-column: 2 / 3;
  }
  .dtr-atlas-bar-status {
    grid-column: 3 / 4;
  }
  .dtr-atlas-track {
    grid-column: 1 / -1;
  }
}

@container dtr-atlas (max-width: 24rem) {
  .dtr-atlas-spec-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
  .dtr-atlas-spec-grid dd {
    margin-block-end: 6px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dtr-atlas *, .dtr-atlas-fill {
    transition: none !important;
  }
}
`;
export const atlasStyles = _jsx("style", { children: ATLAS_CSS });
//# sourceMappingURL=capability-atlas-styles.js.map