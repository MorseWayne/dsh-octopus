import { worktreeHistoryStyles } from "../../WorktreeMergeNotice.tsx";

const STYLE_ID = 'oct-diff-reviewer-styles';

export const diffReviewerStyles = `
.oct-dv {
  --dv-canvas: var(--dsw-alias-bg-base, Canvas);
  --dv-chrome: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 2.8%, Canvas));
  --dv-elevated: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 5%, Canvas));
  --dv-well: color-mix(in srgb, currentColor 1.8%, var(--dv-canvas));
  --dv-line: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 9%, transparent));
  --dv-line-strong: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  --dv-ink: var(--dsw-alias-label-primary, CanvasText);
  --dv-muted: var(--dsw-alias-label-secondary, GrayText);
  --dv-faint: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 48%, transparent));
  --dv-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent));
  --dv-accent: var(--dsw-alias-state-business-primary, #4b8fe2);
  --dv-add-fg: var(--dsw-alias-state-success-primary, #2da44e);
  --dv-del-fg: var(--dsw-alias-state-error-primary, #cf222e);
  --dv-add-bg: color-mix(in srgb, var(--dv-add-fg) 11%, transparent);
  --dv-add-gutter: color-mix(in srgb, var(--dv-add-fg) 16%, transparent);
  --dv-add-word: color-mix(in srgb, var(--dv-add-fg) 29%, transparent);
  --dv-del-bg: color-mix(in srgb, var(--dv-del-fg) 11%, transparent);
  --dv-del-gutter: color-mix(in srgb, var(--dv-del-fg) 16%, transparent);
  --dv-del-word: color-mix(in srgb, var(--dv-del-fg) 29%, transparent);
  --dv-hunk-bg: color-mix(in srgb, var(--dv-accent) 7.5%, var(--dv-chrome));
  --dv-hunk-fg: color-mix(in srgb, var(--dv-accent) 82%, var(--dv-muted));
  --dv-hatch: repeating-linear-gradient(
    -45deg,
    transparent,
    transparent 5px,
    color-mix(in srgb, currentColor 3%, transparent) 5px,
    color-mix(in srgb, currentColor 3%, transparent) 6px
  );

  /* Calm, adaptive syntax palette safe on both light and dark surfaces */
  --dv-tok-keyword: color-mix(in srgb, #7c5cff 76%, var(--dv-ink));
  --dv-tok-type: color-mix(in srgb, #0e9aa7 78%, var(--dv-ink));
  --dv-tok-string: color-mix(in srgb, #2e9e66 78%, var(--dv-ink));
  --dv-tok-number: color-mix(in srgb, #d4822a 82%, var(--dv-ink));
  --dv-tok-comment: var(--dv-faint);
  --dv-tok-fn: color-mix(in srgb, #3b82f6 78%, var(--dv-ink));
  --dv-tok-property: color-mix(in srgb, #2c8cc9 68%, var(--dv-ink));
  --dv-tok-tag: color-mix(in srgb, #d6546a 76%, var(--dv-ink));
  --dv-tok-attr: color-mix(in srgb, #c28530 78%, var(--dv-ink));
  --dv-tok-variable: color-mix(in srgb, #d4763c 76%, var(--dv-ink));
  --dv-tok-operator: color-mix(in srgb, var(--dv-muted) 88%, var(--dv-ink));
  --dv-tok-punctuation: color-mix(in srgb, var(--dv-muted) 76%, transparent);
  --dv-tok-heading: color-mix(in srgb, #4b8fe2 84%, var(--dv-ink));

  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--dv-canvas);
  color: var(--dv-ink);
  font-size: 12.5px;
  line-height: 1.45;
  overflow: hidden;
  container-type: inline-size;
}
.oct-dv * { box-sizing: border-box; }

@media (prefers-color-scheme: dark) {
  .oct-dv {
    --dv-add-fg: var(--dsw-alias-state-success-primary, #3fb950);
    --dv-del-fg: var(--dsw-alias-state-error-primary, #f85149);
    --dv-add-bg: color-mix(in srgb, #2ea043 13%, transparent);
    --dv-add-gutter: color-mix(in srgb, #2ea043 20%, transparent);
    --dv-add-word: color-mix(in srgb, #3fb950 32%, transparent);
    --dv-del-bg: color-mix(in srgb, #f85149 12%, transparent);
    --dv-del-gutter: color-mix(in srgb, #f85149 19%, transparent);
    --dv-del-word: color-mix(in srgb, #f85149 30%, transparent);
    --dv-tok-keyword: #c4a7ff;
    --dv-tok-type: #79d4d5;
    --dv-tok-string: #8ad8a4;
    --dv-tok-number: #f0b27a;
    --dv-tok-fn: #82b8ff;
    --dv-tok-property: #96ccf8;
    --dv-tok-tag: #f28b9a;
    --dv-tok-attr: #e5c07b;
    --dv-tok-variable: #f0a875;
    --dv-tok-heading: #82b8ff;
  }
}

/* Top IDE Toolbar */
.oct-dv-bar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-height: 46px;
  padding: 6px 14px;
  border-bottom: 1px solid var(--dv-line);
  background: var(--dv-chrome);
}
.oct-dv-bar-left,
.oct-dv-bar-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.oct-dv-sep {
  width: 1px;
  height: 16px;
  background: var(--dv-line-strong);
  margin: 0 2px;
  flex: none;
}
.oct-dv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.oct-dv-btn:hover:not(:disabled) {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.oct-dv-btn-outline {
  border-color: var(--dv-line-strong);
  background: color-mix(in srgb, var(--dv-canvas) 65%, transparent);
  color: var(--dv-ink);
}
.oct-dv-btn-icon {
  width: 28px;
  padding: 0;
}
.oct-dv-btn[aria-pressed="true"] {
  background: var(--dv-elevated);
  border-color: var(--dv-line-strong);
  color: var(--dv-ink);
}
.oct-dv-btn-back {
  color: var(--dv-ink);
  padding: 0 8px 0 6px;
  font-weight: 550;
}
.oct-dv-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--dv-ink));
  color: var(--dsw-alias-label-primary-foreground, var(--dv-canvas));
  border-color: transparent;
  font-weight: 560;
}
.oct-dv-btn-primary:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dv-ink)));
  color: var(--dsw-alias-label-primary-foreground, var(--dv-canvas));
}
.oct-dv-btn-accent {
  background: color-mix(in srgb, var(--dv-accent) 16%, transparent);
  border-color: color-mix(in srgb, var(--dv-accent) 38%, transparent);
  color: var(--dv-accent);
  font-weight: 560;
}
.oct-dv-btn-accent:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dv-accent) 24%, transparent);
  color: var(--dv-accent);
}
.oct-dv-btn-danger {
  color: var(--dv-del-fg);
  border-color: color-mix(in srgb, var(--dv-del-fg) 30%, transparent);
}
.oct-dv-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dv-del-fg) 12%, transparent);
  color: var(--dv-del-fg);
}
.oct-dv-branch {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 240px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--dv-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oct-dv-branch svg { flex: none; color: var(--dv-muted); }
.oct-dv-summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--dv-muted);
  font-variant-numeric: tabular-nums;
}
.oct-dv-add { color: var(--dv-add-fg); font-weight: 550; }
.oct-dv-del { color: var(--dv-del-fg); font-weight: 550; }
.oct-dv-progress {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 4.5%, transparent);
  font-size: 11.5px;
  color: var(--dv-muted);
  font-variant-numeric: tabular-nums;
}
.oct-dv-progress-track {
  width: 40px;
  height: 4px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 14%, transparent);
  overflow: hidden;
}
.oct-dv-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dv-add-fg);
  transition: width 160ms ease;
}
.oct-dv-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  gap: 1px;
}
.oct-dv-seg button {
  height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}
.oct-dv-seg button:hover:not([aria-pressed="true"]) {
  color: var(--dv-ink);
}
.oct-dv-seg button[aria-pressed="true"] {
  background: var(--dv-elevated);
  color: var(--dv-ink);
  font-weight: 560;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

/* Discard confirmation and status feedback */
.oct-dv-subbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--dv-line);
  background: var(--dv-elevated);
  font-size: 12px;
}
.oct-dv-subbar[data-tone="error"] {
  background: color-mix(in srgb, var(--dv-del-fg) 9%, var(--dv-chrome));
  color: var(--dv-del-fg);
}
.oct-dv-subbar[data-tone="success"] {
  background: color-mix(in srgb, var(--dv-add-fg) 9%, var(--dv-chrome));
  color: var(--dv-add-fg);
}
.oct-dv-subbar[data-tone="warning"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 10%, var(--dv-chrome));
  color: var(--dsw-alias-state-warn-label, #c48f36);
}

/* Main 2-pane layout */
.oct-dv-body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  overflow: hidden;
}
.oct-dv-tree-pane {
  position: relative;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  border-right: 1px solid var(--dv-line);
  background: var(--dv-chrome);
}
.oct-dv-tree-resizer {
  position: absolute;
  top: 0;
  right: -2px;
  bottom: 0;
  width: 5px;
  cursor: col-resize;
  z-index: 6;
}
.oct-dv-tree-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 2px;
  background: transparent;
  transition: background-color 120ms ease;
}
.oct-dv-tree-resizer:hover::after,
.oct-dv-tree-resizer[data-dragging="true"]::after {
  background: var(--dv-line-strong);
}
.oct-dv-tree-head {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-bottom: 1px solid var(--dv-line);
}
.oct-dv-tree-search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  color: var(--dv-faint);
}
.oct-dv-tree-search:focus-within {
  border-color: var(--dv-line-strong);
  color: var(--dv-muted);
}
.oct-dv-tree-search input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dv-ink);
  font: inherit;
  font-size: 12px;
  padding: 0;
}
.oct-dv-tree-search button {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
  font-size: 14px;
  line-height: 1;
}
.oct-dv-gen-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--dv-line);
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  text-align: start;
}
.oct-dv-gen-toggle:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-gen-toggle[aria-pressed="true"] {
  background: color-mix(in srgb, currentColor 5%, transparent);
  color: var(--dv-ink);
}
.oct-dv-tree-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 18%, transparent) transparent;
}
.oct-dv-tree-row {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  height: 27px;
  padding-right: 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 12px;
  text-align: start;
  cursor: pointer;
  white-space: nowrap;
}
.oct-dv-tree-row:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-tree-row[data-active="true"] {
  background: color-mix(in srgb, currentColor 9%, transparent);
  color: var(--dv-ink);
  font-weight: 540;
}
.oct-dv-tree-row[data-viewed="true"] .oct-dv-tree-label {
  opacity: 0.56;
}
.oct-dv-tree-dir {
  color: var(--dv-muted);
  font-weight: 500;
}
.oct-dv-tree-chev {
  display: inline-flex;
  width: 12px;
  height: 12px;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--dv-faint);
  transition: transform 120ms ease;
}
.oct-dv-tree-chev[data-open="true"] {
  transform: rotate(90deg);
}
.oct-dv-tree-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.oct-dv-tree-counts {
  display: inline-flex;
  gap: 3px;
  flex: none;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.oct-dv-tree-note-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dv-accent) 20%, transparent);
  color: var(--dv-accent);
  font-size: 10px;
  font-weight: 600;
  flex: none;
}
.oct-dv-status-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10px;
  font-weight: 700;
  flex: none;
}
.oct-dv-status-badge[data-status="added"],
.oct-dv-status-badge[data-status="untracked"] {
  color: var(--dv-add-fg);
  background: color-mix(in srgb, var(--dv-add-fg) 13%, transparent);
}
.oct-dv-status-badge[data-status="modified"] {
  color: var(--dv-accent);
  background: color-mix(in srgb, var(--dv-accent) 13%, transparent);
}
.oct-dv-status-badge[data-status="renamed"] {
  color: var(--dsw-alias-state-warn-label, #c7922e);
  background: color-mix(in srgb, #c7922e 14%, transparent);
}
.oct-dv-status-badge[data-status="deleted"] {
  color: var(--dv-del-fg);
  background: color-mix(in srgb, var(--dv-del-fg) 13%, transparent);
}
.oct-dv-viewed-dot {
  display: inline-flex;
  color: var(--dv-add-fg);
  flex: none;
}

/* Right Diff Code Stream */
.oct-dv-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 14px 18px 40px;
  background: var(--dv-well);
  display: flex;
  flex-direction: column;
  gap: 14px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 20%, transparent) transparent;
}
.oct-dv-empty-card {
  margin: auto;
  max-width: 420px;
  padding: 28px 24px;
  text-align: center;
  border-radius: 12px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--dv-muted);
}
.oct-dv-file {
  border: 1px solid var(--dv-line);
  border-radius: 10px;
  background: var(--dv-canvas);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
  scroll-margin-top: 12px;
}
.oct-dv-file[data-active="true"] {
  border-color: var(--dv-line-strong);
}
.oct-dv-file-head {
  position: sticky;
  top: -14px;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--dv-line);
  border-radius: 10px 10px 0 0;
  background: color-mix(in srgb, var(--dv-chrome) 95%, transparent);
  backdrop-filter: blur(10px);
}
.oct-dv-file[data-collapsed="true"] .oct-dv-file-head {
  border-bottom: 0;
  border-radius: 10px;
}
.oct-dv-file-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dv-muted);
  cursor: pointer;
  flex: none;
}
.oct-dv-file-toggle:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-file-path {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}
.oct-dv-file-dir {
  color: var(--dv-faint);
  overflow: hidden;
  text-overflow: ellipsis;
}
.oct-dv-file-base {
  color: var(--dv-ink);
  font-weight: 600;
  flex: none;
}
.oct-dv-file-rename {
  margin-left: 8px;
  font-size: 11px;
  color: var(--dv-faint);
}
.oct-dv-stat-bar {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: 2px;
}
.oct-dv-stat-pip {
  width: 6px;
  height: 6px;
  border-radius: 1.5px;
  background: color-mix(in srgb, currentColor 13%, transparent);
}
.oct-dv-stat-pip[data-kind="add"] { background: var(--dv-add-fg); }
.oct-dv-stat-pip[data-kind="del"] { background: var(--dv-del-fg); }
.oct-dv-file-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.oct-dv-viewed-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dv-line);
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.oct-dv-viewed-btn:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-viewed-btn[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--dv-add-fg) 42%, transparent);
  background: color-mix(in srgb, var(--dv-add-fg) 12%, transparent);
  color: var(--dv-add-fg);
  font-weight: 550;
}
.oct-dv-file-body {
  overflow: hidden;
  border-radius: 0 0 10px 10px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 20px;
  tab-size: 2;
}
.oct-dv-file-notice {
  padding: 18px 16px;
  text-align: center;
  font-family: var(--ds-font-family-sans, inherit);
  font-size: 12px;
  color: var(--dv-muted);
}

/* Hunk row */
.oct-dv-hunk {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 26px;
  padding: 3px 14px;
  background: var(--dv-hunk-bg);
  border-top: 1px solid var(--dv-line);
  border-bottom: 1px solid var(--dv-line);
  color: var(--dv-hunk-fg);
  font-size: 11.5px;
  user-select: none;
  scroll-margin-top: 48px;
}
.oct-dv-file-body > .oct-dv-hunk:first-child {
  border-top: 0;
}
.oct-dv-hunk[data-active-hunk="true"] {
  box-shadow: inset 3px 0 0 var(--dv-accent);
  background: color-mix(in srgb, var(--dv-accent) 14%, var(--dv-chrome));
}
.oct-dv-hunk-range {
  font-weight: 560;
  white-space: nowrap;
}
.oct-dv-hunk-ctx {
  color: var(--dv-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.85;
}
.oct-dv-eof-notice {
  padding: 2px 14px;
  font-size: 11px;
  color: var(--dv-faint);
  background: var(--dv-chrome);
}

/* Shared line cells & dual gutters */
.oct-dv-gutter-btn {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  flex: none;
  padding: 0 8px 0 4px;
  border: 0;
  background: transparent;
  color: var(--dv-faint);
  font: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  user-select: none;
  cursor: pointer;
}
.oct-dv-gutter-btn:hover {
  color: var(--dv-ink);
}
.oct-dv-plus {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  background: var(--dv-accent);
  color: #fff;
  font-family: var(--ds-font-family-sans, inherit);
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  opacity: 0;
  transform: scale(0.86);
  transition: opacity 90ms ease, transform 90ms ease;
}
.oct-dv-cell:hover .oct-dv-plus,
.oct-dv-u-row:hover .oct-dv-plus,
.oct-dv-gutter-btn:focus-visible .oct-dv-plus {
  opacity: 1;
  transform: scale(1);
}
.oct-dv-ln {
  min-width: 34px;
  text-align: right;
  display: inline-block;
}
.oct-dv-code {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0 12px 0 6px;
  white-space: pre;
  overflow-x: auto;
  scrollbar-width: none;
}
.oct-dv-code::-webkit-scrollbar { display: none; }
.oct-dv[data-wrap="true"] .oct-dv-code {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-x: visible;
}
.oct-dv-sigil {
  flex: none;
  width: 14px;
  text-align: center;
  user-select: none;
  opacity: 0.72;
}

/* Split layout */
.oct-dv-split-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}
.oct-dv-cell {
  display: flex;
  align-items: stretch;
  min-width: 0;
  min-height: 20px;
}
.oct-dv-cell-left {
  border-right: 1px solid var(--dv-line);
}
.oct-dv-cell-empty {
  background: var(--dv-hatch);
}
.oct-dv-cell[data-kind="del"] { background: var(--dv-del-bg); }
.oct-dv-cell[data-kind="del"] .oct-dv-gutter-btn { background: var(--dv-del-gutter); }
.oct-dv-cell[data-kind="del"] .oct-dv-sigil { color: var(--dv-del-fg); }
.oct-dv-cell[data-kind="add"] { background: var(--dv-add-bg); }
.oct-dv-cell[data-kind="add"] .oct-dv-gutter-btn { background: var(--dv-add-gutter); }
.oct-dv-cell[data-kind="add"] .oct-dv-sigil { color: var(--dv-add-fg); }
.oct-dv-cell[data-ws="true"],
.oct-dv-u-row[data-ws="true"] {
  background: transparent;
  opacity: 0.78;
}
.oct-dv-cell[data-ws="true"] .oct-dv-gutter-btn,
.oct-dv-u-row[data-ws="true"] .oct-dv-gutter-btn {
  background: transparent;
}

/* Unified layout */
.oct-dv-u-row {
  display: flex;
  align-items: stretch;
  min-width: 0;
  min-height: 20px;
}
.oct-dv-u-row[data-kind="del"] { background: var(--dv-del-bg); }
.oct-dv-u-row[data-kind="del"] .oct-dv-gutter-btn { background: var(--dv-del-gutter); }
.oct-dv-u-row[data-kind="del"] .oct-dv-sigil { color: var(--dv-del-fg); }
.oct-dv-u-row[data-kind="add"] { background: var(--dv-add-bg); }
.oct-dv-u-row[data-kind="add"] .oct-dv-gutter-btn { background: var(--dv-add-gutter); }
.oct-dv-u-row[data-kind="add"] .oct-dv-sigil { color: var(--dv-add-fg); }

/* Inline word-level highlight spans */
.oct-dv-chg-del {
  background: var(--dv-del-word);
  border-radius: 2.5px;
}
.oct-dv-chg-add {
  background: var(--dv-add-word);
  border-radius: 2.5px;
}

/* Syntax tokens */
.oct-dv-t-keyword { color: var(--dv-tok-keyword); }
.oct-dv-t-type { color: var(--dv-tok-type); }
.oct-dv-t-string { color: var(--dv-tok-string); }
.oct-dv-t-number { color: var(--dv-tok-number); }
.oct-dv-t-comment { color: var(--dv-tok-comment); font-style: italic; }
.oct-dv-t-fn { color: var(--dv-tok-fn); }
.oct-dv-t-property { color: var(--dv-tok-property); }
.oct-dv-t-tag { color: var(--dv-tok-tag); }
.oct-dv-t-attr { color: var(--dv-tok-attr); }
.oct-dv-t-variable { color: var(--dv-tok-variable); }
.oct-dv-t-operator { color: var(--dv-tok-operator); }
.oct-dv-t-punctuation { color: var(--dv-tok-punctuation); }
.oct-dv-t-heading { color: var(--dv-tok-heading); font-weight: 600; }

/* Inline review threads */
.oct-dv-thread-slot {
  padding: 6px 14px 8px;
  border-top: 1px solid var(--dv-line);
  border-bottom: 1px solid var(--dv-line);
  background: var(--dv-chrome);
  font-family: var(--ds-font-family-sans, inherit);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.oct-dv-note-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dv-accent) 28%, var(--dv-line));
  border-left: 3px solid var(--dv-accent);
  background: var(--dv-canvas);
}
.oct-dv-note-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.oct-dv-note-meta {
  font-size: 11px;
  color: var(--dv-muted);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.oct-dv-note-text {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dv-ink);
  white-space: pre-wrap;
  word-break: break-word;
}
.oct-dv-note-actions {
  display: inline-flex;
  gap: 4px;
  flex: none;
}
.oct-dv-note-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--dv-line-strong);
  background: var(--dv-canvas);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
}
.oct-dv-note-editor textarea {
  width: 100%;
  min-height: 60px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--dv-line);
  background: var(--dv-chrome);
  color: var(--dv-ink);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  resize: vertical;
  outline: none;
}
.oct-dv-note-editor textarea:focus {
  border-color: var(--dv-line-strong);
}
.oct-dv-note-editor-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.oct-dv-note-hint {
  font-size: 11px;
  color: var(--dv-faint);
}

@container (max-width: 760px) {
  .oct-dv-split-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .oct-dv-cell-left {
    border-right: 0;
    border-bottom: 1px dashed var(--dv-line);
  }
  .oct-dv-cell-empty {
    display: none;
  }
}
${worktreeHistoryStyles}
@media (pointer: coarse), (max-width: 530px) {
  .oct-dv [data-manual-merge], .oct-dv .oct-dv-btn-danger { min-height: 44px; }
}
`;


export function ensureDiffReviewerStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ID)) return;
  const el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = diffReviewerStyles;
  document.head.appendChild(el);
}
