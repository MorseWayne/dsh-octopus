import * as React from 'react';
import {
  formatRunDuration,
  isLocalAgentRunLive,
  summarizeRunTokens,
  type LocalAgentDiffResponse,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
  type LocalAgentWorktreeInfo,
} from '../core/local-agent-runs.ts';
import { LOCAL_AGENT_LABELS } from '../core/local-agents.ts';
import {
  discardLocalAgentWorktree,
  fetchLocalAgentDiff,
  mergeLocalAgentWorktree,
  parseLocalAgentRunAddress,
  useLocalAgentRunDetail,
} from './local-agent-runs-client.ts';
import { SimpleMarkdown } from './SimpleMarkdown.tsx';
import type { Translate } from './settings-copy.ts';

const SESSION_VIEW_STYLES = `
.dtr-sv {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: var(--dsh-content-font-size-body, 14px);
}
.dtr-sv-header {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 16px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-surface, transparent);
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
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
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
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 45%, transparent);
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-sv-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dtr-sv-btn:disabled { opacity: 0.5; cursor: default; }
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
  background: var(--dsw-alias-bg-subtle, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
  line-height: 16px;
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
}
.dtr-sv-user-bubble {
  max-width: min(88%, 680px);
  padding: 10px 14px;
  border-radius: 14px;
  background: var(--dsw-alias-bg-user-bubble, var(--dsw-alias-bg-subtle, rgba(128,128,128,.14)));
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
.dtr-sv-row-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 26px;
  padding: 2px 4px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 22px;
  text-align: left;
  cursor: pointer;
}
.dtr-sv-row-btn:hover {
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08));
}
.dtr-sv-row-title {
  color: var(--dsw-alias-label-secondary, inherit);
  flex: none;
  font-weight: 450;
}
.dtr-sv-row-sep {
  flex: none;
  width: 2px;
  height: 2px;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption, currentColor);
  margin: 0 2px;
}
.dtr-sv-row-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-row-meta {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #888);
  font-variant-numeric: tabular-nums;
}
.dtr-sv-exit {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 11px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  background: var(--dsw-alias-bg-subtle, rgba(128,128,128,.14));
}
.dtr-sv-exit[data-err="1"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 14%, transparent);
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
.dtr-sv-cursor {
  display: inline-block;
  width: 6px;
  height: 14px;
  margin-left: 3px;
  vertical-align: -2px;
  border-radius: 1px;
  background: var(--dsw-alias-brand-primary, #58a6ff);
  animation: dtr-sv-blink 1s ease-in-out infinite;
}
@keyframes dtr-sv-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.2; }
}
.dtr-sv-footer {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 16px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-surface, transparent);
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
  background: var(--dsw-alias-brand-primary, #58a6ff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 25%, transparent);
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
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 5%, transparent);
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
  color: var(--dsw-alias-brand-primary, #58a6ff);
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
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 50%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #58a6ff);
}
.dtr-sv-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 22%, transparent);
}
.dtr-sv-wt-msg {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-sv-wt-msg[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-wt-msg[data-tone="success"] { color: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-sv-diff-panel {
  max-height: 320px;
  overflow: auto;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-markdown-code-block, rgba(128,128,128,.08));
}
.dtr-sv-diff-files {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18));
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
}
.dtr-sv-diff-code {
  margin: 0;
  padding: 6px 0;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  line-height: 1.45;
}
.dtr-sv-diff-line {
  padding: 0 10px;
  white-space: pre;
}
.dtr-sv-diff-line[data-kind="add"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 14%, transparent);
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.dtr-sv-diff-line[data-kind="del"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 14%, transparent);
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-sv-diff-line[data-kind="hunk"] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 12%, transparent);
  color: var(--dsw-alias-brand-primary, #58a6ff);
}
.dtr-sv-diff-line[data-kind="meta"] {
  color: var(--dsw-alias-label-tertiary, #888);
  font-weight: 600;
}
.dtr-sv-composer {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-surface, transparent);
}
.dtr-sv-composer-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.dtr-sv-textarea {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 36px;
  max-height: 120px;
  padding: 7px 10px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13px;
  line-height: 1.45;
  resize: vertical;
}
.dtr-sv-textarea:focus {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: -1px;
}
`;

function dotStateForRun(phase?: LocalAgentRunSnapshot['phase']): 'ongoing' | 'done' | 'error' | 'warning' {
  if (!phase || isLocalAgentRunLive(phase)) return 'ongoing';
  if (phase === 'completed') return 'done';
  if (phase === 'killed') return 'warning';
  return 'error';
}

function ChevronSvg({ open }: { open: boolean }) {
  return (
    <span className="dtr-sv-chev" data-open={open ? '1' : '0'} aria-hidden>
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
        <path d="M4.5 2.5L8 6L4.5 9.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function ThinkingRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'thinking' }>; t: Translate }) {
  const hasBody = item.text.trim().length > 0;
  const [open, setOpen] = React.useState(Boolean(item.streaming && hasBody));

  React.useEffect(() => {
    if (!item.streaming) return;
    if (hasBody) setOpen(true);
  }, [item.streaming, hasBody]);

  const title = item.title
    ?? (item.streaming ? t('localAgentsThinkingLive') : t('localAgentsThinkingDone'));
  const duration = item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined;
  const preview = !open && hasBody ? item.text.split('\n')[0]?.slice(0, 90) : undefined;

  return (
    <div className="dtr-sv-row">
      <button
        type="button"
        className="dtr-sv-row-btn"
        aria-expanded={hasBody ? open : undefined}
        onClick={() => { if (hasBody) setOpen(prev => !prev); }}
        style={{ cursor: hasBody ? 'pointer' : 'default' }}
      >
        {hasBody ? <ChevronSvg open={open} /> : <span className="dtr-sv-dot" data-state={item.streaming ? 'ongoing' : 'done'} />}
        <span className="dtr-sv-row-title">{title}</span>
        {preview && <>
          <span className="dtr-sv-row-sep" aria-hidden />
          <span className="dtr-sv-row-summary">{preview}</span>
        </>}
        {duration && <span className="dtr-sv-row-meta">{duration}</span>}
      </button>
      {open && hasBody && (
        <div className="dtr-sv-think-body">{item.text}</div>
      )}
    </div>
  );
}

function ToolItemRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'tool' }>; t: Translate }) {
  const expandable = Boolean(item.command || item.input || item.output);
  const [open, setOpen] = React.useState(item.status === 'failed');

  const dotState = item.status === 'running' ? 'ongoing' : item.status === 'failed' ? 'error' : 'done';
  const duration = item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined;

  return (
    <div className="dtr-sv-row">
      <button
        type="button"
        className="dtr-sv-row-btn"
        aria-expanded={expandable ? open : undefined}
        onClick={() => { if (expandable) setOpen(prev => !prev); }}
        style={{ cursor: expandable ? 'pointer' : 'default' }}
      >
        {expandable ? <ChevronSvg open={open} /> : <span style={{ width: 14, flex: 'none' }} />}
        <span className="dtr-sv-dot" data-state={dotState} />
        <span className="dtr-sv-row-title">{item.title}</span>
        {item.summary && <>
          <span className="dtr-sv-row-sep" aria-hidden />
          <span className="dtr-sv-row-summary">{item.summary}</span>
        </>}
        {item.exitCode !== undefined && (
          <span className="dtr-sv-exit" data-err={item.exitCode !== 0 ? '1' : '0'}>
            exit {item.exitCode}
          </span>
        )}
        {duration && <span className="dtr-sv-row-meta">{duration}</span>}
      </button>
      {open && expandable && (
        <div className="dtr-sv-iocard">
          {(item.command || item.input) && (
            <div className="dtr-sv-iosec">
              <span className="dtr-sv-iolabel">{item.command ? t('localAgentsToolCommand') : t('localAgentsToolInput')}</span>
              <span className="dtr-sv-iotext">{item.command ?? item.input}</span>
            </div>
          )}
          {item.output && (
            <div className="dtr-sv-iosec">
              <span className="dtr-sv-iolabel">{t('localAgentsToolOutput')}</span>
              <span className="dtr-sv-iotext">{item.output}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PromptBubble({ prompt, t }: { prompt: string; t: Translate }) {
  const isLong = prompt.length > 320 || prompt.split('\n').length > 5;
  const [expanded, setExpanded] = React.useState(!isLong);
  const shown = expanded ? prompt : `${prompt.slice(0, 320).trimEnd()}…`;
  return (
    <div className="dtr-sv-user-row">
      <div className="dtr-sv-user-bubble">
        <div>{shown}</div>
        {isLong && (
          <button type="button" className="dtr-sv-user-toggle" onClick={() => setExpanded(v => !v)}>
            {expanded ? t('localAgentsCollapsePrompt') : t('localAgentsExpandPrompt')}
          </button>
        )}
      </div>
    </div>
  );
}

export interface LocalAgentSidebarTabProps {
  t: Translate;
  useTabInfo: () => { tab: { contentId: string } };
}

export function LocalAgentSessionTabTitle({ t, useTabInfo }: LocalAgentSidebarTabProps) {
  const { tab } = useTabInfo();
  const runId = parseLocalAgentRunAddress(tab.contentId);
  const { run } = useLocalAgentRunDetail(runId);
  const label = run?.description
    || (run?.agent ? LOCAL_AGENT_LABELS[run.agent] : t('localAgentsPanelSectionTitle'));
  return (
    <span className="dtr-sv-tabtitle">
      <span className="dtr-sv-dot" data-state={dotStateForRun(run?.phase)} />
      <span className="dtr-sv-tabtitle-text">{label}</span>
    </span>
  );
}

function WorktreePanel({
  runId,
  worktree,
  live,
  t,
  onMutated,
}: {
  runId: string;
  worktree: LocalAgentWorktreeInfo;
  live: boolean;
  t: Translate;
  onMutated: () => void;
}) {
  const [diffOpen, setDiffOpen] = React.useState(false);
  const [diffData, setDiffData] = React.useState<LocalAgentDiffResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = React.useState(false);
  const [confirmAction, setConfirmAction] = React.useState<'merge' | 'discard' | null>(null);
  const [busyAction, setBusyAction] = React.useState<'merge' | 'discard' | null>(null);
  const [feedback, setFeedback] = React.useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);

  const loadDiff = React.useCallback(async () => {
    if (worktree.status !== 'active') return;
    setLoadingDiff(true);
    const res = await fetchLocalAgentDiff(runId);
    setLoadingDiff(false);
    if (res.ok) {
      setDiffData(res.diff);
    } else if (res.error !== 'aborted') {
      setFeedback({ tone: 'error', text: res.error });
    }
  }, [runId, worktree.status]);

  React.useEffect(() => {
    if (!live && worktree.status === 'active') {
      void loadDiff();
    }
  }, [live, worktree.status, loadDiff]);

  const totalAdd = diffData ? diffData.files.reduce((sum, f) => sum + f.additions, 0) : 0;
  const totalDel = diffData ? diffData.files.reduce((sum, f) => sum + f.deletions, 0) : 0;

  const statusLabel = worktree.status === 'merged'
    ? t('localAgentsWorktreeMerged')
    : worktree.status === 'discarded'
      ? t('localAgentsWorktreeDiscarded')
      : t('localAgentsWorktreeActive');

  const handleMerge = async () => {
    setBusyAction('merge');
    setFeedback(null);
    const res = await mergeLocalAgentWorktree(runId);
    setBusyAction(null);
    setConfirmAction(null);
    if (res.ok) {
      setFeedback({ tone: 'success', text: res.message });
      setDiffOpen(false);
      onMutated();
    } else {
      setFeedback({ tone: 'error', text: res.error });
    }
  };

  const handleDiscard = async () => {
    setBusyAction('discard');
    setFeedback(null);
    const res = await discardLocalAgentWorktree(runId);
    setBusyAction(null);
    setConfirmAction(null);
    if (res.ok) {
      setFeedback({ tone: 'info', text: `${t('localAgentsWorktreeDiscarded')}: ${worktree.branch}` });
      setDiffOpen(false);
      onMutated();
    } else {
      setFeedback({ tone: 'error', text: res.error });
    }
  };

  return (
    <div className="dtr-sv-wt-bar">
      <div className="dtr-sv-wt-row">
        <span className="dtr-sv-pill">{statusLabel}</span>
        <span className="dtr-sv-wt-branch" title={worktree.path}>{worktree.branch}</span>
        {worktree.status === 'active' && diffData && (
          <span className="dtr-sv-wt-stats">
            <span>{diffData.hasChanges ? t('localAgentsWorktreeFilesCount', { count: diffData.files.length }) : t('localAgentsWorktreeNoChanges')}</span>
            {totalAdd > 0 && <span className="dtr-sv-add">+{totalAdd}</span>}
            {totalDel > 0 && <span className="dtr-sv-del">-{totalDel}</span>}
          </span>
        )}
        {worktree.status === 'active' && (
          <div className="dtr-sv-wt-actions">
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={loadingDiff}
              onClick={() => {
                if (!diffOpen) void loadDiff();
                setDiffOpen(v => !v);
              }}
            >
              {loadingDiff
                ? t('localAgentsWorktreeLoadingDiff')
                : diffOpen
                  ? t('localAgentsWorktreeHideDiff')
                  : t('localAgentsWorktreeShowDiff')}
            </button>
            {!live && confirmAction === 'merge' ? (
              <>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  disabled={busyAction !== null}
                  onClick={() => { void handleMerge(); }}
                >
                  {t('localAgentsWorktreeConfirmMerge')}
                </button>
                <button
                  type="button"
                  className="dtr-sv-btn"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmAction(null)}
                >
                  {t('localAgentsWorktreeCancel')}
                </button>
              </>
            ) : !live && confirmAction === 'discard' ? (
              <>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-danger"
                  disabled={busyAction !== null}
                  onClick={() => { void handleDiscard(); }}
                >
                  {t('localAgentsWorktreeConfirmDiscard')}
                </button>
                <button
                  type="button"
                  className="dtr-sv-btn"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmAction(null)}
                >
                  {t('localAgentsWorktreeCancel')}
                </button>
              </>
            ) : !live ? (
              <>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  disabled={busyAction !== null || (diffData !== null && !diffData.hasChanges)}
                  onClick={() => setConfirmAction('merge')}
                >
                  {t('localAgentsWorktreeMerge')}
                </button>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-danger"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmAction('discard')}
                >
                  {t('localAgentsWorktreeDiscard')}
                </button>
              </>
            ) : null}
          </div>
        )}
      </div>

      {feedback && (
        <div className="dtr-sv-wt-msg" data-tone={feedback.tone}>{feedback.text}</div>
      )}

      {diffOpen && diffData && (
        <div className="dtr-sv-diff-panel">
          {diffData.files.length > 0 && (
            <div className="dtr-sv-diff-files">
              {diffData.files.map(file => (
                <span key={file.path}>
                  <strong>[{file.status[0]?.toUpperCase()}]</strong> {file.path}{' '}
                  {file.additions > 0 && <span className="dtr-sv-add">+{file.additions}</span>}
                  {file.deletions > 0 && <span className="dtr-sv-del"> -{file.deletions}</span>}
                </span>
              ))}
            </div>
          )}
          {diffData.diff ? (
            <pre className="dtr-sv-diff-code">
              {diffData.diff.split('\n').map((line, idx) => {
                const kind = line.startsWith('@@')
                  ? 'hunk'
                  : line.startsWith('diff --git') || line.startsWith('--- ') || line.startsWith('+++ ')
                    ? 'meta'
                    : line.startsWith('+')
                      ? 'add'
                      : line.startsWith('-')
                        ? 'del'
                        : 'ctx';
                return (
                  <div key={idx} className="dtr-sv-diff-line" data-kind={kind}>
                    {line || ' '}
                  </div>
                );
              })}
            </pre>
          ) : (
            <div className="dtr-sv-wt-msg" style={{ padding: '8px 10px' }}>{t('localAgentsWorktreeNoChanges')}</div>
          )}
        </div>
      )}
    </div>
  );
}

export function LocalAgentSessionView({ t, useTabInfo }: LocalAgentSidebarTabProps) {
  const { tab } = useTabInfo();
  const runId = parseLocalAgentRunAddress(tab.contentId);
  if (!runId) {
    return (
      <div className="dtr-sv">
        <style>{SESSION_VIEW_STYLES}</style>
        <div className="dtr-sv-empty">{t('localAgentsSessionNotFound')}</div>
      </div>
    );
  }
  // Key by runId so tab reuse never leaks scroll pin, stopping, composer, or diff state across runs.
  return <LocalAgentSessionInner key={runId} runId={runId} t={t} />;
}

function LocalAgentSessionInner({ runId, t }: { runId: string; t: Translate }) {
  const { run, loading, notFound, error, refresh, cancel, resume } = useLocalAgentRunDetail(runId);
  const [now, setNow] = React.useState(() => Date.now());
  const [stopping, setStopping] = React.useState(false);
  const [draft, setDraft] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [resumeError, setResumeError] = React.useState<string | null>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const pinnedRef = React.useRef(true);

  const live = run ? isLocalAgentRunLive(run.phase) : false;

  React.useEffect(() => {
    if (!live) {
      setStopping(false);
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);

  const transcriptCount = run?.transcript?.length ?? 0;
  const lastUpdatedAt = run?.updatedAt ?? 0;

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [transcriptCount, lastUpdatedAt, run?.response]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedRef.current = distance < 64;
  };

  const handleSendFollowUp = async () => {
    const text = draft.trim();
    if (!text || sending || !run?.canResume) return;
    setSending(true);
    setResumeError(null);
    pinnedRef.current = true;
    const res = await resume(text);
    setSending(false);
    if (res.ok) {
      setDraft('');
    } else {
      setResumeError(res.error);
    }
  };

  if (loading && !run) {
    return (
      <div className="dtr-sv">
        <style>{SESSION_VIEW_STYLES}</style>
        <div className="dtr-sv-empty">{t('localAgentsSessionLoading')}</div>
      </div>
    );
  }

  if (notFound || !run) {
    return (
      <div className="dtr-sv">
        <style>{SESSION_VIEW_STYLES}</style>
        <div className="dtr-sv-empty">{error ? `${t('localAgentsSessionNotFound')} (${error})` : t('localAgentsSessionNotFound')}</div>
      </div>
    );
  }

  const agentName = run.agentLabel ?? (run.agent ? LOCAL_AGENT_LABELS[run.agent] : t('localAgentsPanelSectionTitle'));
  const modelSpec = run.model ? `${run.model}${run.effort ? ` · ${run.effort}` : ''}` : undefined;
  const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? now) - run.startedAt);
  const tokens = summarizeRunTokens(run.usage);
  const reviewVerdict = run.review?.status === 'reviewed'
    ? (typeof (run.review.decision as { decision?: unknown } | undefined)?.decision === 'string'
      ? String((run.review.decision as { decision: string }).decision)
      : 'approve')
    : undefined;
  const transcript = run.transcript ?? [];
  const hasUserItemInTranscript = transcript.some(item => item.kind === 'user');
  const hasMessageInTranscript = transcript.some(item => item.kind === 'message');

  return (
    <div className="dtr-sv">
      <style>{SESSION_VIEW_STYLES}</style>

      <div className="dtr-sv-header">
        <div className="dtr-sv-top">
          <span className="dtr-sv-dot" data-state={dotStateForRun(run.phase)} />
          <span className="dtr-sv-title" title={run.description}>{run.description}</span>
          <div className="dtr-sv-actions">
            {live && run.canCancel && (
              <button
                type="button"
                className="dtr-sv-btn dtr-sv-btn-danger"
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  void cancel().then(ok => {
                    if (!ok) setStopping(false);
                  });
                }}
              >
                {stopping ? t('localAgentsStopping') : t('localAgentsStop')}
              </button>
            )}
            <button type="button" className="dtr-sv-btn" onClick={refresh}>
              {t('localAgentsRefresh')}
            </button>
          </div>
        </div>
        <div className="dtr-sv-meta">
          <span className="dtr-sv-pill">{agentName}</span>
          {modelSpec && <span className="dtr-sv-pill">{modelSpec}</span>}
          <span className="dtr-sv-pill">{run.category}</span>
          <span className="dtr-sv-pill">
            {run.worktree ? t('localAgentsWorktreeTag') : run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag')}
          </span>
          {run.background && <span className="dtr-sv-pill">{t('localAgentsBackgroundTag')}</span>}
          <span>{formatRunDuration(elapsedMs)}</span>
          {tokens && <span>{tokens}</span>}
          {run.review?.status === 'reviewed' && (
            <span>✓ {reviewVerdict}{run.review.reviewer ? ` (${run.review.reviewer})` : ''}</span>
          )}
        </div>
      </div>

      {run.worktree && (
        <WorktreePanel
          runId={run.runId}
          worktree={run.worktree}
          live={live}
          t={t}
          onMutated={refresh}
        />
      )}

      <div ref={scrollRef} className="dtr-sv-scroll" onScroll={handleScroll}>
        {run.prompt && !hasUserItemInTranscript && <PromptBubble prompt={run.prompt} t={t} />}

        <div className="dtr-sv-stream">
          {transcript.map(item => {
            if (item.kind === 'user') {
              return <PromptBubble key={item.id} prompt={item.text} t={t} />;
            }
            if (item.kind === 'status') {
              return (
                <div key={item.id} className="dtr-sv-status" data-tone={item.tone ?? 'neutral'}>
                  <span>▸ {item.title}</span>
                  {item.detail && <span className="dtr-sv-status-detail">{item.detail}</span>}
                </div>
              );
            }
            if (item.kind === 'thinking') {
              return <ThinkingRow key={item.id} item={item} t={t} />;
            }
            if (item.kind === 'tool') {
              return <ToolItemRow key={item.id} item={item} t={t} />;
            }
            return (
              <div key={item.id} className="dtr-sv-msg">
                <SimpleMarkdown text={item.text} />
                {item.streaming && live && <span className="dtr-sv-cursor" aria-hidden />}
              </div>
            );
          })}

          {!hasMessageInTranscript && (run.response ?? run.responsePreview) && (
            <div className="dtr-sv-msg">
              <SimpleMarkdown text={run.response ?? run.responsePreview ?? ''} />
            </div>
          )}

          {live && (
            <div className="dtr-sv-status" data-tone="info">
              <span className="dtr-sv-dot" data-state="ongoing" />
              <span>{run.phaseDetail ?? t('localAgentsPhaseRunning')}</span>
            </div>
          )}
        </div>
      </div>

      {run.canResume ? (
        <div className="dtr-sv-composer">
          {resumeError && <div className="dtr-sv-wt-msg" data-tone="error">{resumeError}</div>}
          <div className="dtr-sv-composer-row">
            <textarea
              className="dtr-sv-textarea"
              rows={2}
              value={draft}
              disabled={sending}
              placeholder={t('localAgentsResumePlaceholder')}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSendFollowUp();
                }
              }}
            />
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={sending || !draft.trim()}
              onClick={() => { void handleSendFollowUp(); }}
            >
              {sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend')}
            </button>
          </div>
        </div>
      ) : (
        <div className="dtr-sv-footer">
          <span>
            {live
              ? t('localAgentsFooterRunning', { agent: agentName })
              : run.phase === 'completed'
                ? t('localAgentsFooterCompleted', { duration: formatRunDuration(elapsedMs) })
                : run.phase === 'killed'
                  ? t('localAgentsFooterKilled')
                  : t('localAgentsFooterFailed')}
          </span>
          {run.threadId && (
            <span className="dtr-sv-status-detail" title={run.threadId}>
              {run.threadId.length > 18 ? `${run.threadId.slice(0, 18)}…` : run.threadId}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
