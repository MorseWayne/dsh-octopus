import { CleanupSummary } from './DeliveryHistory.tsx';
import { FailureNotice, useRetryNotice } from './dsh-primitives.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { LocalAgentRunSnapshot as Run } from '../core/local-agent-runs.ts';
import { observeLocalAgentRunsList } from './local-agent-runs-client.ts';
import { pendingFor, pendingMerges, subscribePending } from './pending-merge.ts';
import { cleanupPreference, ManualFlow, mergeError, type DeliveryReview } from './manual-merge-client.ts';
import { getActiveWorktreeAction, manualMember, releaseWorktreeAction, revision, subscribeWorktreeAction, tryAcquireWorktreeAction } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

const manualStyles = `
.oct-merge {
  --mm-bg: var(--dsw-alias-bg-base, Canvas);
  --mm-surface: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.05));
  --mm-surface-raised: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
  --mm-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  --mm-border: var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  --mm-border-strong: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  --mm-ink: var(--dsw-alias-label-primary, CanvasText);
  --mm-muted: var(--dsw-alias-label-secondary, GrayText);
  --mm-accent: var(--dsw-alias-brand-primary, #3b82f6);
  --mm-primary-bg: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #3b82f6));
  --mm-primary-hover: var(--dsw-alias-button-primary-hover, var(--mm-primary-bg));
  --mm-primary-fg: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-color, #ffffff));
  --mm-success: var(--dsw-alias-state-success-primary, #2e9b60);
  --mm-warn: var(--dsw-alias-state-warn-label, #c68616);
  --mm-danger: var(--dsw-alias-state-error-primary, #d94848);
  --mm-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  --mm-ease: cubic-bezier(0.22, 1, 0.36, 1);
  width: min(750px, calc(100vw - 24px));
  max-width: none;
  min-width: 0;
  max-height: min(760px, calc(100dvh - 32px));
  padding: 0;
  margin: auto;
  color: var(--mm-ink);
  background: var(--mm-bg);
  border: 1px solid var(--mm-border-strong);
  border-radius: 14px;
  box-shadow: 0 22px 60px rgba(0, 0, 0, 0.28), 0 4px 16px rgba(0, 0, 0, 0.12);
  overflow: hidden;
  font: 13px/1.5 var(--ds-font-family-sans, var(--dsw-font-family, system-ui)), sans-serif;
  overflow-wrap: anywhere;
  scrollbar-color: var(--mm-border-strong) transparent;
  font-variant-numeric: tabular-nums;
}
.oct-merge[open] {
  display: flex;
  flex-direction: column;
}
.oct-merge, .oct-merge * { box-sizing: border-box; min-width: 0; }
.oct-merge::backdrop {
  background: var(--dsw-alias-bg-mask-1, rgba(15, 20, 28, 0.54));
  backdrop-filter: blur(2px);
}
.oct-merge-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--mm-border);
  background: var(--mm-bg);
}
.oct-merge-head-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 auto;
}
.oct-merge-icon-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 8px;
  background: color-mix(in srgb, var(--mm-accent) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--mm-accent) 24%, transparent);
  color: var(--mm-accent);
}
.oct-merge-icon-badge[data-tone="ok"] {
  background: color-mix(in srgb, var(--mm-success) 13%, transparent);
  border-color: color-mix(in srgb, var(--mm-success) 28%, transparent);
  color: var(--mm-success);
}
.oct-merge-icon-badge[data-tone="warn"] {
  background: color-mix(in srgb, var(--mm-warn) 14%, transparent);
  border-color: color-mix(in srgb, var(--mm-warn) 32%, transparent);
  color: var(--mm-warn);
}
.oct-merge h2 {
  margin: 0;
  font-size: 15px;
  line-height: 1.35;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--mm-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oct-merge h2:focus { outline: none; }
.oct-merge-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 22px;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--mm-surface-raised);
  border: 1px solid var(--mm-border);
  color: var(--mm-muted);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.oct-merge .oct-merge-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  min-height: 28px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--mm-muted);
  cursor: pointer;
  transition: background-color 150ms var(--mm-ease), color 150ms var(--mm-ease);
}
.oct-merge .oct-merge-close:enabled:hover {
  background: var(--mm-hover);
  color: var(--mm-ink);
}
.oct-merge p { margin: 0; }
.oct-merge main {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  scrollbar-width: thin;
  scrollbar-color: var(--mm-border-strong) transparent;
}
.oct-merge-scope-desc {
  font-size: 12.5px;
  color: var(--mm-muted);
  line-height: 1.5;
}
.oct-merge-scope-card {
  background: var(--mm-surface);
  border: 1px solid var(--mm-border);
  border-radius: 10px;
  overflow: hidden;
}
.oct-merge ul {
  padding: 0;
  margin: 0;
  list-style: none;
  max-height: 24dvh;
  overflow: auto;
  scrollbar-width: thin;
}
.oct-merge-scope-card li {
  padding: 9px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.oct-merge-scope-card li + li {
  border-top: 1px solid var(--mm-border);
}
.oct-merge-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.oct-merge-item-title {
  font-size: 13px;
  font-weight: 560;
  color: var(--mm-ink);
  min-width: 0;
  flex: 1 1 auto;
}
.oct-merge-branch-pill {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--mm-surface-raised);
  border: 1px solid var(--mm-border);
  font-family: var(--mm-mono);
  font-size: 11.5px;
  line-height: 18px;
  color: var(--mm-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.oct-merge-item-meta {
  display: block;
  font-size: 11.5px;
  color: var(--mm-muted);
  overflow-wrap: anywhere;
}
.oct-merge-receipt {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--mm-success) 10%, var(--mm-surface));
  border: 1px solid color-mix(in srgb, var(--mm-success) 28%, transparent);
}
.oct-merge-receipt-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--mm-success);
}
.oct-merge-oid {
  font-family: var(--mm-mono);
  font-size: 12px;
  color: var(--mm-ink);
  overflow-wrap: anywhere;
}
.oct-merge-pending-card {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--mm-surface-raised);
  border: 1px solid var(--mm-border);
}
.oct-merge small, .oct-merge code {
  font-size: 12px;
  color: var(--mm-muted);
}
.oct-merge code {
  font-family: var(--mm-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.oct-merge-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oct-merge-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12.5px;
  font-weight: 550;
  color: var(--mm-ink);
}
.oct-merge .oct-merge-input {
  width: 100%;
  min-height: 36px;
  padding: 7px 10px;
  border: 1px solid var(--mm-border-strong);
  border-radius: 8px;
  background: var(--mm-surface-raised);
  color: var(--mm-ink);
  font: inherit;
  font-size: 13px;
  font-weight: 400;
  caret-color: var(--mm-accent);
  transition: border-color 150ms var(--mm-ease), box-shadow 150ms var(--mm-ease), background-color 150ms var(--mm-ease);
}
.oct-merge .oct-merge-input:focus {
  outline: none;
  border-color: var(--mm-accent);
  box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--mm-accent) 18%, transparent);
  background: var(--mm-bg);
}
.oct-merge .oct-merge-status {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--mm-surface);
  border: 1px solid var(--mm-border);
  font-size: 12.5px;
  color: var(--mm-muted);
}
.oct-merge .oct-merge-status:empty {
  display: none;
}
.oct-merge .oct-merge-status[data-tone="ok"] {
  background: color-mix(in srgb, var(--mm-success) 10%, var(--mm-surface));
  border-color: color-mix(in srgb, var(--mm-success) 30%, transparent);
  color: var(--mm-ink);
}
.oct-merge .oct-merge-status[data-tone="accent"] {
  background: color-mix(in srgb, var(--mm-accent) 9%, var(--mm-surface));
  border-color: color-mix(in srgb, var(--mm-accent) 26%, transparent);
  color: var(--mm-ink);
}
.oct-merge-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--mm-muted);
}
.oct-merge-spinner {
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 50%;
  border: 1.75px solid var(--mm-border-strong);
  border-top-color: var(--mm-accent);
  animation: oct-merge-spin 720ms linear infinite;
}
@keyframes oct-merge-spin {
  to { transform: rotate(360deg); }
}
.oct-merge-ready-head {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.oct-merge-status-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--mm-success);
}
.oct-merge-target-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--mm-surface-raised);
  border: 1px solid var(--mm-border);
  color: var(--mm-ink);
  font-size: 11.5px;
}
.oct-merge-files > summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 0;
  font-size: 12.5px;
  font-weight: 550;
  color: var(--mm-ink);
  cursor: pointer;
  user-select: none;
}
.oct-merge-files > summary::-webkit-details-marker { display: none; }
.oct-merge-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--mm-muted);
  transition: transform 160ms var(--mm-ease);
}
.oct-merge-files[open] > summary > .oct-merge-chev {
  transform: rotate(90deg);
}
.oct-merge-files > ul {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--mm-bg);
  border: 1px solid var(--mm-border);
  max-height: 20dvh;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.oct-merge-files li {
  padding: 2px 0;
  border: 0;
}
.oct-merge-files li code {
  display: block;
  font-size: 11.5px;
  color: var(--mm-ink);
}
.oct-merge-auto-note {
  display: block;
  font-size: 12px;
  color: var(--mm-muted);
}
.oct-merge-opt-wrap {
  padding: 2px 12px;
  border-radius: 10px;
  background: var(--mm-surface);
  border: 1px solid var(--mm-border);
}
.oct-merge .oct-merge-opt {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 40px;
  font-size: 12.5px;
  font-weight: 450;
  color: var(--mm-ink);
  cursor: pointer;
}
.oct-merge input[type=checkbox] {
  accent-color: var(--mm-accent);
  flex: none;
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
}
.oct-merge .oct-merge-alert {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--mm-danger) 11%, transparent);
  border: 1px solid color-mix(in srgb, var(--mm-danger) 30%, transparent);
  color: var(--mm-danger);
  font-size: 12.5px;
  line-height: 1.5;
}
.oct-merge-alert-head {
  display: flex;
  align-items: flex-start;
  gap: 7px;
}
.oct-merge-alert-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  margin-top: 2px;
}
.oct-merge .oct-merge-alert ul {
  padding: 6px 8px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--mm-bg) 70%, transparent);
  border: 1px solid color-mix(in srgb, var(--mm-danger) 22%, transparent);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.oct-merge .oct-merge-alert li {
  padding: 2px 0;
  color: var(--mm-ink);
  font-size: 12px;
}
.oct-merge .oct-merge-alert li code {
  display: block;
  color: var(--mm-ink);
  font-size: 11.5px;
}
.oct-merge .oct-merge-alert li small {
  display: block;
  color: var(--mm-muted);
}
.oct-merge footer {
  flex: none;
  position: sticky;
  bottom: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  background: var(--mm-surface);
  border-top: 1px solid var(--mm-border);
}
.oct-merge footer button,
.oct-merge .oct-merge-alert button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  max-width: 100%;
  padding: 6px 14px;
  border-radius: 8px;
  border: 1px solid var(--mm-border-strong);
  background: var(--mm-bg);
  color: var(--mm-ink);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  white-space: normal;
  overflow-wrap: anywhere;
  cursor: pointer;
  transition: background-color 150ms var(--mm-ease), border-color 150ms var(--mm-ease), opacity 150ms var(--mm-ease), transform 120ms var(--mm-ease);
}
.oct-merge footer button:enabled:hover,
.oct-merge .oct-merge-alert button:enabled:hover {
  background: var(--mm-hover);
}
.oct-merge footer button:enabled:active {
  transform: translateY(0.5px);
}
.oct-merge footer button.primary {
  background: var(--mm-primary-bg);
  border-color: var(--mm-primary-bg);
  color: var(--mm-primary-fg);
  font-weight: 550;
}
.oct-merge footer button.primary:enabled:hover {
  background: var(--mm-primary-hover);
  border-color: var(--mm-primary-hover);
  filter: brightness(0.95);
}
.oct-merge :disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.oct-merge :is(input, button, summary):focus-visible {
  outline: 2px solid var(--mm-accent);
  outline-offset: 2px;
}
@media (max-width: 530px), (pointer: coarse) {
  .oct-merge-head { padding: 12px 16px; }
  .oct-merge main { padding: 14px 16px; gap: 12px; }
  .oct-merge footer { padding: 12px 16px; }
  .oct-merge footer button,
  .oct-merge .oct-merge-close,
  .oct-merge button.oct-sel-trigger,
  .oct-merge .oct-merge-input,
  .oct-merge .oct-merge-opt,
  .oct-merge summary {
    min-height: 44px;
  }
  .oct-merge .oct-merge-close { width: 44px; }
}
@media (prefers-reduced-motion: no-preference) {
  .oct-merge[open] {
    animation: oct-merge-enter 180ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  @keyframes oct-merge-enter {
    from { opacity: 0; transform: translateY(6px) scale(0.985); }
    to { opacity: 1; transform: none; }
  }
}
@media (prefers-reduced-motion: reduce) {
  .oct-merge-spinner { animation: none; border-top-color: var(--mm-border-strong); }
  .oct-merge .oct-merge-close,
  .oct-merge .oct-merge-input,
  .oct-merge-chev,
  .oct-merge footer button { transition: none; }
}
`;

function MergeHeaderIcon({ result, unknown }: { result: boolean; unknown: boolean }) {
  if (result) {
    return (
      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.25 8.5 6.5 11.75 12.75 4.75" />
      </svg>
    );
  }
  if (unknown) {
    return (
      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="5.75" />
        <path d="M8 5.25v3.25M8 10.75h.01" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.75" r="1.5" />
      <circle cx="4.5" cy="12.25" r="1.5" />
      <circle cx="11.5" cy="8" r="1.5" />
      <path d="M4.5 5.25v5.5M4.5 5.25c0 2.1 1.65 2.75 5.5 2.75" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.25 8.5 6.5 11.75 12.75 4.75" />
    </svg>
  );
}

function AlertIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 5.25v3.25M8 10.75h.01" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <span className="oct-merge-chev" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 3.75 10.25 8 6 12.25" />
      </svg>
    </span>
  );
}

export function ManualCleanupSetting({ t, disabled, compact }: { t: Translate; disabled?: boolean; compact?: boolean }) {
  const id = React.useId();
  const state = React.useSyncExternalStore(cleanupPreference.subscribe, cleanupPreference.get, cleanupPreference.get);
  React.useEffect(() => {
    const refresh = () => void cleanupPreference.update();
    refresh();
    if (typeof window === 'undefined') return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const locked = disabled || !!state.pending || state.value === undefined;
  const change = () => void cleanupPreference.update(!state.value);
  const retry = useRetryNotice(
    state.error ? t('mmSettingsError') : undefined,
    state.pending === 'read',
    () => void cleanupPreference.update(),
  );
  return <>
    {compact ? <div className="oct-merge-opt-wrap">
      <label className="oct-merge-opt">
        <input type="checkbox" checked={state.value === true} disabled={locked} onChange={change}/>
        <span>{t('mmAuto')}</span>
      </label>
    </div> : <div className="dtr-toggle-row">
      <div className="dtr-toggle-copy"><strong id={id}>{t('mmAuto')}</strong><span className="dtr-muted" id={id + '-desc'}>{t('mmSetting')}</span></div>
      <button type="button" className="dtr-switch dtr-switch-sm" role="switch" aria-checked={state.value === true}
        aria-labelledby={id} aria-describedby={id + '-desc'} disabled={locked} onClick={change}/>
    </div>}
    {state.pending && <small role="status">{t(state.pending === 'write' ? 'mmSaving' : 'localAgentsRefreshing')}</small>}
    {retry.message && <FailureNotice className="oct-merge-alert" message={retry.message}
      retryLabel={t('mmReload')} retryBusy={retry.retryBusy} retryFailed={retry.retryFailed} onRetry={retry.onRetry}/>}
  </>;
}

export function MergeDialog({ flow, t, close }: { flow: ManualFlow; t: Translate; close: () => void }) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const mainRef = React.useRef<HTMLElement>(null);
  const title = React.useRef<HTMLHeadingElement>(null);
  const s = React.useSyncExternalStore(flow.subscribe, flow.get, flow.get);
  const { phase, failure, result, remaining, ready } = s;
  const setting = React.useSyncExternalStore(cleanupPreference.subscribe, cleanupPreference.get, cleanupPreference.get);
  const busy = phase === 'committing' || phase === 'cleaning' || phase === 'refreshing' || (phase === 'ask' && setting.pending === 'write');
  const unknown = phase === 'unknown' || phase === 'refreshing';
  const stale = failure?.error === 'selection_stale';
  const failureMessage = (phase === 'error' || unknown) && failure ? mergeError(failure.error, t) : undefined;
  const retryFailure = useRetryNotice(
    phase === 'error' && !stale ? failureMessage : undefined,
    phase === 'targets' || phase === 'checking',
    () => void flow.load(),
  );
  const branch = s.targetRef.slice('refs/heads/'.length);
  const loadingText = phase === 'targets' ? t('wtReadingTarget')
    : phase === 'checking' ? t('mmChecking')
    : phase === 'committing' ? t('wtMerging')
    : phase === 'refreshing' ? t('localAgentsRefreshing')
    : phase === 'cleaning' ? t('mmCleaning') : '';
  const statusTone = ready || phase === 'cleaned' ? 'ok' : phase === 'ask' ? 'accent' : 'neutral';
  React.useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const list = observeLocalAgentRunsList();
    const update = () => {
      const { runs, loading, error } = list.getSnapshot();
      if (error) flow.disconnect();
      else if (!loading) flow.observe(runs);
    };
    const stop = list.subscribe(update);
    void flow.load();
    const offline = () => flow.disconnect();
    window.addEventListener('offline', offline);
    return () => { window.removeEventListener('offline', offline); stop(); element?.close(); };
  }, [flow]);
  React.useEffect(() => {
    title.current?.focus();
    dialog.current?.scrollTo(0, 0);
    mainRef.current?.scrollTo(0, 0);
  }, [phase === 'ask', phase === 'retained', phase === 'cleaned', unknown]);
  return <dialog className="oct-merge" ref={dialog} aria-labelledby="oct-merge-title"
    onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <style>{manualStyles}</style>
    <header className="oct-merge-head">
      <div className="oct-merge-head-main">
        <span className="oct-merge-icon-badge" data-tone={result ? 'ok' : unknown ? 'warn' : 'accent'}>
          <MergeHeaderIcon result={!!result} unknown={unknown} />
        </span>
        <h2 ref={title} tabIndex={-1} id="oct-merge-title">{result ? t('mmResult', { branch }) : t(unknown ? 'mmVerify' : 'mmTitle')}</h2>
        {!result && <span className="oct-merge-count">{flow.members.length}</span>}
      </div>
      <button type="button" className="oct-merge-close" aria-label={t('octopusClose')} disabled={busy} onClick={close}>
        <CloseIcon />
      </button>
    </header>
    <main ref={mainRef}>
      {result ? <div className="oct-merge-receipt">
        <span className="oct-merge-receipt-dot" aria-hidden="true" />
        <code className="oct-merge-oid">{result.commit}</code>
      </div> : <>
        <p className="oct-merge-scope-desc">{t('mmScope', { count: flow.members.length })}</p>
        <div className="oct-merge-scope-card">
          <ul>{flow.members.map((member, i) => {
            const r = flow.runs.find(row => row.runId === member.runId && row.turns === member.turn && row.sessionId === member.sessionId);
            const memberBranch = s.pending?.members[i]?.branch ?? r?.worktree?.branch;
            return <li key={member.runId}>
              <div className="oct-merge-item-top">
                <strong className="oct-merge-item-title">{r?.description || member.runId}</strong>
                {memberBranch && <code className="oct-merge-branch-pill">{memberBranch}</code>}
              </div>
              <small className="oct-merge-item-meta">{r?.worktree?.repoRoot ?? member.sessionId} · {t('mmTurn', { turn: member.turn })}</small>
            </li>;
          })}</ul>
        </div>
        {s.pending && <div className="oct-merge-pending-card"><code>{s.targetRef} · {s.pending.targetCommit}
          {s.pending.batchId && <>{'\n'}{s.pending.batchId}{'\n'}{s.pending.plannedCommit}</>}</code></div>}
      </>}
      {!result && !unknown && phase !== 'targets' && !!s.refs.length && <div className="oct-merge-form">
        <div className="oct-merge-field">
          <span>{t('wtChooseTarget')}</span>
          <OctopusSelect menuClassName="oct-merge-branches" className="oct-merge-branch" value={s.targetRef} disabled={busy || stale} aria-label={t('wtChooseTarget')} placeholder={t('wtChooseBranch')}
            options={s.refs.map(value => ({ value, label: value.slice(11) }))} onChange={value => void flow.edit(value, s.message)}/>
        </div>
        <label className="oct-merge-field">
          <span>{t('mmMessage')}</span>
          <input className="oct-merge-input" maxLength={500} value={s.message} disabled={busy || stale}
            onChange={e => void flow.edit(s.targetRef, e.currentTarget.value, true)}/>
        </label>
      </div>}
      <div className="oct-merge-status" data-tone={statusTone} role="status" aria-live="polite">
        {loadingText && <div className="oct-merge-loading"><span className="oct-merge-spinner" aria-hidden="true" /><span>{loadingText}</span></div>}
        {phase === 'choose' && <span>{t(s.refs.length ? 'wtChooseBranch' : 'wtNoBranches')}</span>}
        {result?.checks?.length ? <CleanupSummary checks={result.checks} total={flow.members.length}
          removed={flow.members.length - (remaining?.length ?? 0) - (s.partial?.length ?? 0)} t={t}/> : null}
        {phase === 'cleaned' && !result?.checks?.length && <div className="oct-merge-ready-head"><span className="oct-merge-status-icon"><CheckIcon /></span><span>{t('mmCleaned')}</span></div>}
        {phase === 'ask' && <strong>{t('mmCleanAsk')}</strong>}
        {ready && <>
          <div className="oct-merge-ready-head">
            <span className="oct-merge-status-icon"><CheckIcon /></span>
            <code className="oct-merge-target-chip">{ready.plan.targetRef} · {ready.plan.targetCommit.slice(0, 12)}</code>
          </div>
          <details className="oct-merge-files">
            <summary><ChevronRightIcon /><span>{t('mmReady', { count: ready.paths.length })}</span></summary>
            <ul>{ready.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          </details>
          {flow.delivery && <p role="status">{t(
            flow.delivery.ref !== ready.plan.targetRef || flow.delivery.head !== ready.plan.targetCommit ||
            flow.delivery.tree !== ready.candidateTree ? 'dlChanged' : flow.delivery.reported ? 'dlReported' : 'dlNoReport'
          )}</p>}
          {ready.diff && <details className="oct-merge-files" open>
            <summary><ChevronRightIcon />{t('wtCombinedDiff')}</summary>
            <pre style={{ margin: 0, maxHeight: '36dvh', overflow: 'auto', font: '13px/1.6 var(--mm-mono)' }}>
              {ready.diff.split('\n').map((line, i) => <span key={i} style={{ display: 'block',
                color: line.startsWith('+') ? 'var(--mm-success)' : line.startsWith('-') ? 'var(--mm-danger)' : undefined }}>{line || ' '}</span>)}
            </pre>
          </details>}
          {ready.diffOmitted && <p role="status">{t('wtDiffOmitted')}</p>}
          {ready.autoCleanup && <small className="oct-merge-auto-note">{t('mmAuto')}</small>}
        </>}
      </div>
      {phase === 'ask' && <ManualCleanupSetting t={t} compact/>}
      {phase === 'retained' && <div className="oct-merge-alert" role="alert">
        <div className="oct-merge-alert-head"><span className="oct-merge-alert-icon"><AlertIcon /></span><p>{t(failure ? 'mmCleanUnknown' : 'mmFailedClean')}</p></div>
        <ul>{[...(s.partial ?? []), ...(remaining ?? [])].map(item => <li key={item.runId}>
          <strong>{flow.runs.find(r => r.runId === item.runId)?.description || item.runId}</strong>
          <small>{t(item.status === 'partial' ? 'mmPartialCleanup' : 'mmRetained')}</small>
          {item.reason && <small>{mergeError(item.reason, t)}</small>}
        </li>)}</ul>
      </div>}
      {phase === 'unknown' && <div className="oct-merge-alert" role="alert">
        <div className="oct-merge-alert-head"><span className="oct-merge-alert-icon"><AlertIcon /></span><p>{t(s.canRecheck ? 'mmRetryHint' : 'mmUnknown')}</p></div>
      </div>}
      {(failureMessage || retryFailure.message) && <div className="oct-merge-alert">
        <FailureNotice message={failureMessage ?? retryFailure.message!} retryFailed={retryFailure.retryFailed}/>
        {failure?.affectedRuns?.map(id => <div key={id}>{flow.runs.find(r => r.runId === id)?.description ?? id}</div>)}
        {!!failure?.paths?.length && <ul>{failure.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>}
      </div>}
    </main>
    <footer>
      <button type="button" disabled={busy} onClick={close}>{t(phase === 'ask' ? 'mmKeep' : result || unknown ? 'mmDone' : 'localAgentsWorktreeCancel')}</button>
      {phase === 'unknown' && <button type="button" className="primary" onClick={() => void flow.refresh()}>{t('mmReload')}</button>}
      {phase === 'unknown' && s.canRecheck && <button type="button" onClick={() => void flow.recheck()}>{t('mmRecheck')}</button>}
      {phase === 'error' && !stale && <button type="button" aria-busy={retryFailure.retryBusy} disabled={retryFailure.retryBusy}
        onClick={retryFailure.onRetry}>{t('mmRecheck')}</button>}
      {!unknown && !result && phase !== 'error' && <button className="primary" type="button" disabled={!ready}
        onClick={() => void flow.commit(ready)}>{branch && branch.length <= 36 ? t('mmConfirm', { branch }) : t('wtMerge')}</button>}
      {(phase === 'ask' || (phase === 'retained' && !!remaining?.length)) && <button className="primary" type="button" disabled={busy} onClick={() => void flow.clean()}>
        {phase === 'ask' ? t('mmClean') : t('mmRetryClean', { count: remaining?.length ?? 0 })}</button>}
    </footer>
  </dialog>;
}

// The origin row can disappear as soon as SSE reports publication. The dialog
// owns its lifetime and focus until the user has seen the cleanup result.
let active: { flow: ManualFlow; close(): void } | undefined;
export function closeManualMerge() { active?.close(); }
export function openManualMerge(runs: Run[], t: Translate, targetRef = '', onChange?: () => void,
    pending = runs.map(pendingFor).find(Boolean), delivery?: DeliveryReview) {
  if (active || (pending ? !pendingMerges().includes(pending) : !runs.length || runs.some(r => !manualMember(r)))) return;
  const flow = new ManualFlow(runs, targetRef, pending, delivery);
  if (flow.members.some(m => getActiveWorktreeAction(m.runId))) return;
  const trigger = document.activeElement;
  const fallback = trigger?.closest('.oct-storage, .wt-tray, .wt-dock-shell, .wt-task-panel, .oct-session, .oct-dv, .oct-sessions, .dtr-tv')
    ?.querySelector<HTMLElement>('summary, button:not(:disabled, [data-manual-merge])');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const close = () => {
    if (active?.flow !== flow) return;
    active = undefined;
    flow.dispose();
    root.unmount();
    host.remove();
    flow.members.forEach(r => releaseWorktreeAction(r.runId));
    if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    else fallback?.focus();
    if (flow.get().result || flow.get().phase === 'unknown') onChange?.();
  };
  active = { flow, close };
  flow.members.forEach(r => tryAcquireWorktreeAction(r.runId, 'merge'));
  root.render(<MergeDialog flow={flow} t={t} close={close}/>);
  return flow;
}

export function ManualMergeButton({ run, t, className, disabled, onChange, icon }: {
  run: Run | undefined; t: Translate; className: string; disabled?: boolean; onChange?: () => void; icon?: React.ReactNode;
}) {
  const current = React.useRef<ManualFlow | undefined>(undefined);
  const version = run && revision(run);
  React.useEffect(() => () => current.current?.invalidate(), [version]);
  const read = () => !!run && !!getActiveWorktreeAction(run.runId);
  const busy = React.useSyncExternalStore(subscribeWorktreeAction, read, read);
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const pending = pendingFor(run);
  if (!run || (!pending && !manualMember(run))) return null;
  return <button type="button" className={className} data-manual-merge={run.runId} disabled={busy || (!!disabled && !pending)}
    aria-haspopup="dialog" onClick={() => { current.current = openManualMerge([run], t, '', onChange); }}>
    {icon}<span>{t(pending ? 'mmVerify' : 'wtMerge')}</span>
  </button>;
}

export function PendingMergeChecks({ runs, t, onChange }: {
  runs: readonly Run[]; t: Translate; onChange?: (() => void) | undefined;
}) {
  const pending = React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  if (!pending.length) return null;
  return <div className="oct-storage-actions">{pending.map(p =>
    <button type="button" key={p.members[0]!.runId + p.members[0]!.snapshot} aria-haspopup="dialog"
      onClick={() => openManualMerge(runs.filter(r => pendingFor(r) === p), t, p.targetRef, onChange, p)}>
      {t('mmVerify')} · {p.targetRef.slice(11)} · {p.members[0]!.runId} ({p.members.length})
    </button>)}</div>;
}
