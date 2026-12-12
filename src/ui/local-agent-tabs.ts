import type { ExecutorDiagnosticSummary } from '../core/executor-diagnostics.ts';
import type { LocalAgentHostCapabilitiesConfig, LocalAgentId, LocalAgentStatus } from '../core/local-agents.ts';
import { sharedToolsSummary } from './HostCapabilitiesSection.tsx';
import type { Translate } from './settings-copy.ts';
import { formatSharedToolsAgentLabel } from './shared-tools-status.ts';

export type AgentToolTabId = 'codex' | 'agy' | 'opencode' | 'shared' | (string & {});
export type AgentTabTone = 'ready' | 'warn' | 'err' | 'muted';

export interface AgentToolTabItem {
  id: AgentToolTabId;
  kind: 'agent' | 'shared';
  title: string;
  statusText: string;
  tone: AgentTabTone;
  dirty: boolean;
  summary?: ExecutorDiagnosticSummary;
}

const PREFERRED_AGENT_ORDER: readonly LocalAgentId[] = ['codex', 'agy', 'opencode'];

export function orderedAgentTabIds(agentIds: readonly LocalAgentId[]): LocalAgentId[] {
  const present = new Set(agentIds);
  const ordered: LocalAgentId[] = [];
  for (const id of PREFERRED_AGENT_ORDER) {
    if (present.has(id)) ordered.push(id);
  }
  for (const id of agentIds) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}

export function deriveAgentTabTitle(id: LocalAgentId, status: LocalAgentStatus | undefined, t: Translate): string {
  switch (id) {
    case 'codex': return t('localAgentsTabShortCodex');
    case 'agy': return t('localAgentsTabShortAgy');
    case 'opencode': return t('localAgentsTabShortOpenCode');
    default: return formatSharedToolsAgentLabel(id, status);
  }
}

export function deriveExecutorTabSummary(
  summary: ExecutorDiagnosticSummary,
  t: Translate,
  options: { agyBridgeDirty?: boolean } = {},
): { statusText: string; tone: AgentTabTone; dirty: boolean } {
  const dirty = Boolean(
    summary.hasDraftEnableChange
    || summary.commandPath.hasDraftPathChange
    || (summary.id === 'agy' && options.agyBridgeDirty),
  );
  const { total, usable } = summary.accountSummary;
  const isAgyWithAccounts = summary.id === 'agy' && total > 0;

  let statusText: string;
  let tone: AgentTabTone;

  switch (summary.state) {
    case 'disabled':
      tone = 'muted';
      statusText = summary.detailKind === 'disabled-agy-plugin'
        ? t('localAgentsTabPluginDisabled')
        : t('localAgentsStatusDisabled');
      break;
    case 'checking':
      tone = 'muted';
      statusText = t('localAgentsStateChecking');
      break;
    case 'missing-executable':
      tone = 'muted';
      statusText = t('localAgentsStateMissingCli');
      break;
    case 'probe-failed':
      tone = 'warn';
      statusText = t('localAgentsStateProbeFailed');
      break;
    case 'conflict':
      tone = 'err';
      statusText = t('localAgentsStateConflict');
      break;
    case 'invalid-path':
      tone = 'err';
      statusText = t('localAgentsStateInvalidPath');
      break;
    case 'confinement-unavailable':
      tone = 'err';
      statusText = t('localAgentsStateConfinement');
      break;
    case 'no-account':
      tone = 'warn';
      statusText = t('localAgentsStateNoAccount');
      break;
    case 'signed-out':
      tone = 'warn';
      if (isAgyWithAccounts) {
        statusText = summary.detailKind === 'agy-all-accounts-disabled'
          ? t('localAgentsTabNoneDisabled', { total })
          : summary.detailKind === 'agy-accounts-blocked'
            ? t('localAgentsTabNoneBlocked', { total })
            : t('localAgentsTabNoneSignedOut', { total });
      } else {
        statusText = t('localAgentsStateSignedOut');
      }
      break;
    case 'identity-unknown':
      tone = 'warn';
      statusText = isAgyWithAccounts
        ? t('localAgentsTabUsableUnknown', { usable, total })
        : t('localAgentsStateIdentityUnknown');
      break;
    case 'empty-catalog':
      tone = 'warn';
      statusText = isAgyWithAccounts
        ? t('localAgentsTabUsableNoModels', { usable, total })
        : t('localAgentsStateEmptyCatalog');
      break;
    case 'quota-exhausted':
      tone = 'err';
      statusText = isAgyWithAccounts
        ? t('localAgentsTabUsableExhausted', { usable, total })
        : t('localAgentsQuotaExhausted');
      break;
    case 'quota-warning':
      tone = 'warn';
      if (isAgyWithAccounts) {
        statusText = t('localAgentsTabUsableTight', { usable, total });
      } else if (summary.quota?.tightestUsedPercent !== undefined) {
        statusText = t('localAgentsTabQuotaTightPct', { used: summary.quota.tightestUsedPercent });
      } else {
        statusText = t('localAgentsStateQuotaTight');
      }
      break;
    case 'ready':
      if (summary.freshness === 'failed' || summary.freshness === 'expired') {
        tone = 'warn';
        const base = isAgyWithAccounts
          ? t('localAgentsTabUsableCount', { usable, total })
          : t('localAgentsStatusReady');
        statusText = t('localAgentsTabStaleSaved', { status: base });
      } else {
        tone = 'ready';
        statusText = isAgyWithAccounts
          ? t('localAgentsTabUsableCount', { usable, total })
          : t('localAgentsStatusReady');
      }
      break;
  }

  return { statusText, tone, dirty };
}

export function deriveSharedToolsTabSummary(
  savedHost: LocalAgentHostCapabilitiesConfig,
  hasUnsavedHostChanges: boolean,
  t: Translate,
): { statusText: string; tone: AgentTabTone; dirty: boolean } {
  const summary = sharedToolsSummary(savedHost, t);
  const hasActiveShare = savedHost.enabled
    && (savedHost.skills || savedHost.readOnlyHelpers || savedHost.allowedTools.length > 0);
  return {
    statusText: summary.text,
    tone: hasActiveShare ? 'ready' : 'muted',
    dirty: hasUnsavedHostChanges,
  };
}

export function resolveNextTabKey(
  key: string,
  tabIds: readonly AgentToolTabId[],
  currentId: AgentToolTabId,
  rtl = false,
): AgentToolTabId | undefined {
  if (tabIds.length === 0) return undefined;
  const currentIndex = Math.max(0, tabIds.indexOf(currentId));
  if (key === 'Home') return tabIds[0];
  if (key === 'End') return tabIds[tabIds.length - 1];
  const step = key === (rtl ? 'ArrowLeft' : 'ArrowRight') ? 1
    : key === (rtl ? 'ArrowRight' : 'ArrowLeft') ? -1 : 0;
  if (!step) return undefined;
  return tabIds[(currentIndex + step + tabIds.length) % tabIds.length];
}
