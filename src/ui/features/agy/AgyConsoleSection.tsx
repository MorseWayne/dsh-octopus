import * as React from 'react';
import type { StatusSnapshot } from '../../../core/agy-types.ts';
import {
  NoticeBanner,
  SegmentedTabs,
  StatusDot,
  formatShortTime,
  useDesignSystem,
} from '../../design/primitives.tsx';
import { snapshotNotice } from '../../store/agy/snapshot-state.ts';
import { getSharedStatusStore } from '../../store/agy/status-store.ts';
import { AgyAccountsTab } from './AgyAccountsTab.tsx';
import { AgyConfigTab, AgyModelRoutingTab, AgySessionsTab } from './AgyConfigTab.tsx';

export type AgySectionId = 'accounts' | 'config' | 'routing' | 'sessions';

export interface AgyEntryTarget {
  section: 'env' | 'accounts' | 'config' | 'routing' | 'sessions';
  focus?: 'install' | 'check' | 'agy-bin' | 'add-personal' | 'accounts' | undefined;
}

export interface AgyUnsavedGuard {
  hasUnsaved?(): boolean;
  requestLeave(proceed: () => void): void;
}

export function leaveAgy(guard: AgyUnsavedGuard | null | undefined, proceed: () => void): void {
  if (!guard || (guard.hasUnsaved && !guard.hasUnsaved())) {
    proceed();
    return;
  }
  guard.requestLeave(proceed);
}

export interface AgyAcpSettingsSectionProps {
  embedded?: boolean | undefined;
  locale?: 'zh' | 'en' | undefined;
  initialPanel?: AgySectionId | undefined;
  inModal?: boolean | undefined;
  /** Optional explicit snapshot override (useful for SSR / unit tests). */
  statusOverride?: StatusSnapshot | null | undefined;
  guardRef?: React.MutableRefObject<AgyUnsavedGuard | null> | undefined;
  pendingTarget?: { seq: number; target: AgyEntryTarget } | undefined;
  onTargetHandled?: ((seq: number) => void) | undefined;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  onOpenDelegationSharedTools?: (() => void) | undefined;
  onAccountsChanged?: (() => void) | undefined;
}

export function AgyAcpSettingsSection({
  locale = 'zh',
  initialPanel = 'accounts',
  statusOverride,
  guardRef,
  pendingTarget,
  onTargetHandled,
  onDirtyChange,
  onOpenDelegationSharedTools,
  onAccountsChanged,
}: AgyAcpSettingsSectionProps) {
  useDesignSystem();
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);

  const store = getSharedStatusStore();
  const snap = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [tab, setTab] = React.useState<AgySectionId>(initialPanel);
  const [dirty, setDirty] = React.useState(false);
  const [focusHint, setFocusHint] = React.useState<'accounts' | 'add-personal' | 'env-check' | 'install' | undefined>();
  const [focusBin, setFocusBin] = React.useState(false);

  const handleDirtyChange = React.useCallback((next: boolean) => {
    setDirty(next);
    onDirtyChange?.(next);
  }, [onDirtyChange]);

  const requestLeave = React.useCallback((proceed: () => void) => {
    if (dirty && typeof window !== 'undefined' && !window.confirm(zh
      ? 'AGY 引擎配置尚未保存，确定离开吗？'
      : 'AGY engine settings have unsaved changes. Leave anyway?')) return;
    if (dirty) handleDirtyChange(false);
    proceed();
  }, [dirty, handleDirtyChange, zh]);

  React.useEffect(() => {
    if (!guardRef) return;
    guardRef.current = { hasUnsaved: () => dirty, requestLeave };
    return () => { guardRef.current = null; };
  }, [dirty, guardRef, requestLeave]);

  React.useEffect(() => {
    if (!pendingTarget) return;
    const { seq, target } = pendingTarget;
    if (target.section === 'config') {
      setTab('config');
      setFocusBin(target.focus === 'agy-bin');
    } else if (target.section === 'routing') {
      setTab('routing');
    } else if (target.section === 'sessions') {
      setTab('sessions');
    } else {
      setTab('accounts');
      setFocusHint(
        target.focus === 'install'
          ? 'install'
          : target.focus === 'check'
            ? 'env-check'
            : target.focus === 'add-personal'
              ? 'add-personal'
              : 'accounts',
      );
    }
    onTargetHandled?.(seq);
  }, [pendingTarget?.seq]);

  const status = statusOverride !== undefined ? statusOverride : snap.status;
  const notice = statusOverride !== undefined ? null : snapshotNotice(snap);
  const routingRuleCount =
    Object.keys(status?.config.modelAccountRouting?.families ?? {}).length +
    Object.keys(status?.config.modelAccountRouting?.models ?? {}).length;

  return (
    <div className="oct-ds-root">
      <div className="oct-ds-row">
        <SegmentedTabs<AgySectionId>
          ariaLabel={t('AGY 控制台分组', 'AGY Console sections')}
          value={tab}
          onChange={next => {
            if (next !== tab) requestLeave(() => {
              setFocusBin(false);
              setFocusHint(undefined);
              setTab(next);
            });
          }}
          items={[
            { id: 'accounts', label: t('账号与额度', 'Accounts'), count: status?.accounts.length },
            { id: 'config', label: t('桥接与引擎', 'Engine & Bridge') },
            { id: 'routing', label: t('模型分流', 'Model Routing'), count: routingRuleCount },
            { id: 'sessions', label: t('活跃会话', 'Sessions'), count: status?.sessions.length },
          ]}
        />
        <div className="oct-ds-inline">
          <StatusDot tone={snap.stream === 'live' || snap.stream === 'polling' ? 'ok' : snap.failed ? 'danger' : 'warn'} />
          <span className="oct-ds-hint oct-ds-num">
            {status ? `${t('已同步', 'Synced')} ${formatShortTime(status.updatedAt)}` : notice ?? t('连接中…', 'Connecting…')}
          </span>
        </div>
      </div>

      {status?.serverPlatform === 'win32' ? (
        <NoticeBanner tone="warn">
          {t(
            '当前运行在 Windows 平台：原生 Windows 支持尚不完整，建议优先使用 WSL2 / Linux 环境以获得完整的沙箱与 ACP 稳定性。',
            'Running on Windows: native Windows support is still incomplete. Prefer WSL2 / Linux for full sandbox and ACP reliability.',
          )}
        </NoticeBanner>
      ) : null}

      {notice && !status ? <NoticeBanner tone="warn">{notice}</NoticeBanner> : null}

      {tab === 'accounts' ? (
        <AgyAccountsTab
          status={status}
          locale={locale}
          focusHint={focusHint}
          onStatusUpdate={next => store.applyStatus(next)}
          onAccountsChanged={onAccountsChanged}
        />
      ) : null}

      {tab === 'config' ? (
        <AgyConfigTab
          status={status}
          locale={locale}
          focusBin={focusBin}
          onStatusUpdate={next => store.applyStatus(next)}
          onDirtyChange={handleDirtyChange}
          onOpenDelegationSharedTools={onOpenDelegationSharedTools}
        />
      ) : null}

      {tab === 'routing' ? (
        <AgyModelRoutingTab
          status={status}
          locale={locale}
          onStatusUpdate={next => store.applyStatus(next)}
        />
      ) : null}

      {tab === 'sessions' ? (
        <AgySessionsTab
          status={status}
          locale={locale}
          onStatusUpdate={next => store.applyStatus(next)}
          onOpenDelegationSharedTools={onOpenDelegationSharedTools}
        />
      ) : null}
    </div>
  );
}
