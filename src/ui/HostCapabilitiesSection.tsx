import { AgentIcon, agentName } from './design/AgentIcon.tsx';
import * as React from 'react';
import {
  classifyShareableHostTool,
  effectiveHostCapabilitiesConfig,
  HOST_TOOL_NAME_RE,
  isMnemonReadOnlyTool,
  isPresetHostTool,
  isUnshareableHostTool,
  MAX_ALLOWED_HOST_TOOLS,
  MNEMON_READ_ONLY_TOOLS,
  type HostToolCatalogItem,
  type HostToolLocalizedText,
  type HostToolPresetGroup,
  type LocalAgentHostCapabilitiesConfig,
} from '../core/host-tool-policy.ts';
import { fetchHostTools } from './host-tools-client.ts';
import { acknowledgeFocusRequest, hasWorkbench, isPendingFocusRequest, workbenchNavigation } from './octopus-navigation.ts';
import type { Translate } from './settings-copy.ts';
import {
  formatAgentSharedToolsBadge,
  formatAgentSharedToolsDetail,
  sharedToolsBadgeClass,
  type AgentSharedToolsView,
} from './shared-tools-status.ts';

interface Props {
  config: LocalAgentHostCapabilitiesConfig | undefined;
  onChange: (next: LocalAgentHostCapabilitiesConfig) => void;
  disabled: boolean;
  t: Translate;
  locale?: 'en' | 'zh';
  initialCatalog?: readonly HostToolCatalogItem[];
  agents?: readonly AgentSharedToolsView[];
  focusToken?: number;
  hasUnsavedChanges?: boolean;
  /** Listen to global workbenchNavigation shared-tools focus requests (set false for inline settings when workbench exists). */
  listenGlobalFocus?: boolean;
}

const PRESET_CARDS = [
  { key: 'skills', titleKey: 'hostSkills', descKey: 'hostSkillsDesc' },
  { key: 'readOnlyHelpers', titleKey: 'hostReadOnlyHelpers', descKey: 'hostReadOnlyHelpersDesc' },
] as const;

export function sharedToolsSummary(cfg: LocalAgentHostCapabilitiesConfig, t: Translate, extra = cfg.allowedTools.length) {
  const presets = PRESET_CARDS.filter(({ key }) => cfg[key]).length;
  return {
    text: !cfg.enabled ? t('hostCapabilitiesStatusOff') : extra
      ? t('hostCapabilitiesStatusPresetsAndExtra', { presets, extra }) : t('hostCapabilitiesStatusPresets', { presets }),
    className: cfg.enabled && (presets || extra) ? 'dtr-pill dtr-pill-brand' : 'dtr-pill dtr-pill-muted',
  };
}

interface LiveBucket {
  packageName?: string;
  serverName?: string;
  groupTitles?: HostToolLocalizedText;
  groupDescriptions?: HostToolLocalizedText;
  rows: Array<Pick<HostToolCatalogItem, 'name' | 'description'>>;
}

interface DisplayGroup {
  id: string;
  title: string;
  description: string;
  badge: string;
  badgeClass: string;
  rows: Array<Pick<HostToolCatalogItem, 'name' | 'description'>>;
}

export function HostCapabilitiesSection({
  config,
  onChange,
  disabled,
  t,
  locale,
  initialCatalog,
  agents,
  focusToken,
  hasUnsavedChanges = false,
  listenGlobalFocus = true,
}: Props): React.ReactNode {
  const cfg = effectiveHostCapabilitiesConfig(config);
  const activeLocale: 'en' | 'zh' = locale ?? (t('language') === 'en' ? 'en' : 'zh');
  const titleId = React.useId();
  const sectionRef = React.useRef<HTMLElement>(null);
  const headingRef = React.useRef<HTMLHeadingElement>(null);
  const lastFocusTokenRef = React.useRef(0);
  const highlightTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [highlighted, setHighlighted] = React.useState(false);
  const navState = React.useSyncExternalStore(
    workbenchNavigation.subscribe,
    workbenchNavigation.snapshot,
    workbenchNavigation.snapshot,
  );
  const [catalog, setCatalog] = React.useState<HostToolCatalogItem[]>(() => (initialCatalog ? [...initialCatalog] : []));
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(!initialCatalog);
  const [resolveOrigins, setResolveOrigins] = React.useState(false);
  const [revision, setRevision] = React.useState(0);
  const [query, setQuery] = React.useState('');
  const [expandedMap, setExpandedMap] = React.useState<Record<string, boolean>>({});

  const focusSection = React.useCallback(() => {
    const sectionEl = sectionRef.current;
    if (!sectionEl || sectionEl.closest('[hidden]')) return false;
    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    sectionEl.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
    headingRef.current?.focus?.({ preventScroll: true });
    setHighlighted(true);
    if (highlightTimerRef.current !== undefined) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = undefined;
      setHighlighted(false);
    }, 1600);
    return true;
  }, []);

  React.useEffect(() => () => {
    if (highlightTimerRef.current !== undefined) clearTimeout(highlightTimerRef.current);
  }, []);

  React.useEffect(() => {
    if (!focusToken || focusToken === lastFocusTokenRef.current) return;
    lastFocusTokenRef.current = focusToken;
    focusSection();
  }, [focusToken, focusSection]);

  React.useEffect(() => {
    if (!listenGlobalFocus && hasWorkbench()) return;
    const req = navState.focusRequest;
    if (!isPendingFocusRequest(req, 'shared-tools')) return;
    if (focusSection()) {
      acknowledgeFocusRequest(req.seq);
      return;
    }
    if (typeof requestAnimationFrame !== 'function') return;
    let rafId = 0;
    let attempts = 0;
    const retry = () => {
      if (!isPendingFocusRequest(req, 'shared-tools')) return;
      if (focusSection()) {
        acknowledgeFocusRequest(req.seq);
        return;
      }
      if (++attempts < 8) rafId = requestAnimationFrame(retry);
    };
    rafId = requestAnimationFrame(retry);
    return () => cancelAnimationFrame(rafId);
  }, [listenGlobalFocus, navState.activeTab, navState.focusRequest, focusSection]);

  React.useEffect(() => {
    if (initialCatalog && revision === 0 && !resolveOrigins) return;
    const controller = new AbortController();
    setBusy(true);
    setError('');
    void fetchHostTools({ signal: controller.signal, resolveOrigins }).then(result => {
      if (controller.signal.aborted) return;
      if (result.ok) setCatalog(result.tools);
      setError(result.ok ? '' : result.error);
      setBusy(false);
    });
    return () => controller.abort();
  }, [initialCatalog, revision, resolveOrigins]);

  const trimmedQuery = query.trim();
  const needle = trimmedQuery.toLowerCase();

  const presetCounts: Record<HostToolPresetGroup, number> = {
    skills: 0,
    readOnlyHelpers: 0,
  };

  const liveByGroup = new Map<string, LiveBucket>();
  const selectable = new Set<string>();
  const liveRecommended = new Set<string>();

  for (const tool of catalog) {
    if (tool.preset) {
      presetCounts[tool.preset] += 1;
      continue;
    }
    selectable.add(tool.name);
    if (tool.defaultRecommended || isMnemonReadOnlyTool(tool.name)) {
      liveRecommended.add(tool.name);
    }
    const resolvedGroupId = tool.groupId || classifyShareableHostTool(tool.name, tool.description)?.groupId || 'other_plugins';
    const serverName = tool.serverName ?? (resolvedGroupId.startsWith('mcp:') ? resolvedGroupId.slice(4) : undefined);
    const packageName = tool.packageName ?? (resolvedGroupId.startsWith('plugin:') ? resolvedGroupId.slice(7) : undefined);
    const bucket = liveByGroup.get(resolvedGroupId);
    if (bucket) {
      bucket.rows.push({ name: tool.name, description: tool.description });
      if (!bucket.groupTitles && tool.groupTitles) bucket.groupTitles = tool.groupTitles;
      if (!bucket.groupDescriptions && tool.groupDescriptions) bucket.groupDescriptions = tool.groupDescriptions;
    } else {
      liveByGroup.set(resolvedGroupId, {
        ...(packageName ? { packageName } : {}),
        ...(serverName ? { serverName } : {}),
        ...(tool.groupTitles ? { groupTitles: tool.groupTitles } : {}),
        ...(tool.groupDescriptions ? { groupDescriptions: tool.groupDescriptions } : {}),
        rows: [{ name: tool.name, description: tool.description }],
      });
    }
  }

  const explicitSelected = new Set(cfg.allowedTools);
  const effectiveSelected = new Set(explicitSelected);
  if (cfg.mnemonReadOnly) {
    for (const name of liveRecommended) effectiveSelected.add(name);
  }

  const savedUnloadedRows: Array<Pick<HostToolCatalogItem, 'name' | 'description'>> = [];
  for (const name of explicitSelected) {
    if (!selectable.has(name)) savedUnloadedRows.push({ name, description: '' });
  }

  const filterRows = (
    groupId: string,
    title: string,
    description: string,
    rows: Array<Pick<HostToolCatalogItem, 'name' | 'description'>>,
  ) => {
    const sorted = [...rows].sort((a, b) => a.name.localeCompare(b.name, 'en'));
    if (!needle) return sorted;
    const groupMatches = [groupId, title, description].some(text => text.toLowerCase().includes(needle));
    if (groupMatches) return sorted;
    return sorted.filter(row =>
      row.name.toLowerCase().includes(needle) || row.description.toLowerCase().includes(needle),
    );
  };

  const orderedGroups: DisplayGroup[] = [];

  const builtinBucket = liveByGroup.get('dsh:builtin');
  if (builtinBucket) {
    const title = t('hostGroupDshBuiltin');
    const description = t('hostGroupDshBuiltinDesc');
    const rows = filterRows('dsh:builtin', title, description, builtinBucket.rows);
    if (rows.length > 0) {
      orderedGroups.push({
        id: 'dsh:builtin',
        title,
        description,
        badge: t('hostGroupBadgeBuiltin'),
        badgeClass: 'dtr-pill dtr-pill-muted',
        rows,
      });
    }
  }

  const pluginEntries = [...liveByGroup.entries()]
    .filter(([groupId]) => groupId.startsWith('plugin:'))
    .sort((a, b) => (a[1].packageName ?? a[0]).localeCompare(b[1].packageName ?? b[0], 'en'));

  for (const [groupId, bucket] of pluginEntries) {
    const pkg = bucket.packageName ?? groupId.slice(7);
    const localizedTitle = activeLocale === 'zh'
      ? (bucket.groupTitles?.zh?.trim() || bucket.groupTitles?.en?.trim())
      : bucket.groupTitles?.en?.trim();
    const title = localizedTitle && localizedTitle !== pkg ? `${localizedTitle} (${pkg})` : pkg;
    const localizedDesc = activeLocale === 'zh'
      ? (bucket.groupDescriptions?.zh?.trim() || bucket.groupDescriptions?.en?.trim())
      : (bucket.groupDescriptions?.en?.trim() || bucket.groupDescriptions?.zh?.trim());
    const description = localizedDesc || t('hostGroupPluginDesc', { pkg });
    const rows = filterRows(groupId, title, description, bucket.rows);
    if (rows.length > 0) {
      orderedGroups.push({
        id: groupId,
        title,
        description,
        badge: t('hostGroupBadgePlugin'),
        badgeClass: 'dtr-pill dtr-pill-accent',
        rows,
      });
    }
  }

  const mcpEntries = [...liveByGroup.entries()]
    .filter(([groupId]) => groupId.startsWith('mcp:'))
    .sort((a, b) => (a[1].serverName ?? a[0]).localeCompare(b[1].serverName ?? b[0], 'en'));

  for (const [groupId, bucket] of mcpEntries) {
    const server = bucket.serverName ?? groupId.slice(4);
    const title = t('hostGroupMcp', { server });
    const description = t('hostGroupMcpDesc', { server });
    const rows = filterRows(groupId, title, description, bucket.rows);
    if (rows.length > 0) {
      orderedGroups.push({
        id: groupId,
        title,
        description,
        badge: t('hostGroupBadgeMcp'),
        badgeClass: 'dtr-pill dtr-pill-brand',
        rows,
      });
    }
  }

  const otherBucket = liveByGroup.get('other_plugins');
  if (otherBucket) {
    const title = t('hostGroupOtherPlugins');
    const description = t('hostGroupOtherPluginsDesc');
    const rows = filterRows('other_plugins', title, description, otherBucket.rows);
    if (rows.length > 0) {
      orderedGroups.push({
        id: 'other_plugins',
        title,
        description,
        badge: t('hostGroupBadgePlugin'),
        badgeClass: 'dtr-pill dtr-pill-muted',
        rows,
      });
    }
  }

  if (savedUnloadedRows.length > 0) {
    const title = t('hostToolsSaved');
    const description = t('hostToolsSavedDesc');
    const rows = filterRows('saved_unloaded', title, description, savedUnloadedRows);
    if (rows.length > 0) {
      orderedGroups.push({
        id: 'saved_unloaded',
        title,
        description,
        badge: t('hostGroupBadgeSaved'),
        badgeClass: 'dtr-pill dtr-pill-muted',
        rows,
      });
    }
  }

  const mnemonPerToolLocked = cfg.mnemonReadOnly && !cfg.allowWhitelistInReadOnly;

  const isRecommendedMnemonTool = (name: string): boolean => liveRecommended.has(name) || isMnemonReadOnlyTool(name);

  const changeSelection = (names: string[], checked: boolean, options: { wholeMnemonGroup?: boolean } = {}) => {
    const touchesMnemon = cfg.mnemonReadOnly && !checked && names.some(isRecommendedMnemonTool);

    if (touchesMnemon) {
      if (options.wholeMnemonGroup) {
        // Explicit whole-group removal turns off mnemonReadOnly cleanly without migrating anything into allowedTools.
        const nextAllowed = new Set(explicitSelected);
        for (const name of names) nextAllowed.delete(name);
        for (const name of MNEMON_READ_ONLY_TOOLS) nextAllowed.delete(name);
        for (const name of liveRecommended) nextAllowed.delete(name);
        onChange({ ...cfg, mnemonReadOnly: false, allowedTools: [...nextAllowed].sort() });
        return;
      }

      // While allowWhitelistInReadOnly is false, converting mnemonReadOnly -> allowedTools would silently
      // drop the remaining default Mnemon tools from read-only delegations. Refuse lossy partial edits.
      if (!cfg.allowWhitelistInReadOnly) {
        return;
      }

      // When allowWhitelistInReadOnly is true, materialize ALL default Mnemon read-only tools (including
      // currently unloaded defaults) minus explicitly unchecked items so unloaded defaults are preserved.
      const nextEffective = new Set(effectiveSelected);
      for (const name of MNEMON_READ_ONLY_TOOLS) nextEffective.add(name);
      for (const name of names) nextEffective.delete(name);
      if (nextEffective.size > MAX_ALLOWED_HOST_TOOLS) return;
      onChange({ ...cfg, mnemonReadOnly: false, allowedTools: [...nextEffective].sort() });
      return;
    }

    const nextEffective = new Set(effectiveSelected);
    for (const name of names) {
      if (checked) nextEffective.add(name);
      else nextEffective.delete(name);
    }
    if (nextEffective.size > MAX_ALLOWED_HOST_TOOLS) return;

    if (cfg.mnemonReadOnly) {
      const nextExplicit = new Set(explicitSelected);
      for (const name of names) {
        if (checked) {
          if (!isRecommendedMnemonTool(name)) nextExplicit.add(name);
        } else {
          nextExplicit.delete(name);
        }
      }
      if (nextExplicit.size <= MAX_ALLOWED_HOST_TOOLS) {
        onChange({ ...cfg, allowedTools: [...nextExplicit].sort() });
      }
      return;
    }

    onChange({ ...cfg, allowedTools: [...nextEffective].sort() });
  };

  const canManualAdd = Boolean(
    trimmedQuery
    && HOST_TOOL_NAME_RE.test(trimmedQuery)
    && !isUnshareableHostTool(trimmedQuery)
    && !isPresetHostTool(trimmedQuery)
    && !effectiveSelected.has(trimmedQuery),
  );
  const manualAddDisabled = effectiveSelected.size >= MAX_ALLOWED_HOST_TOOLS;

  const isGroupExpanded = (groupId: string): boolean => {
    if (needle !== '') return true;
    if (Object.hasOwn(expandedMap, groupId)) return Boolean(expandedMap[groupId]);
    return groupId === 'saved_unloaded';
  };

  const toggleGroupExpanded = (groupId: string) => {
    setExpandedMap(prev => {
      const current = Object.hasOwn(prev, groupId) ? Boolean(prev[groupId]) : groupId === 'saved_unloaded';
      return { ...prev, [groupId]: !current };
    });
  };

  const { text: headerStatusText, className: headerStatusClass } = sharedToolsSummary(cfg, t, effectiveSelected.size);

  return <section
    ref={sectionRef}
    data-octopus-section="shared-tools"
    data-highlighted={highlighted ? 'true' : undefined}
    className="dtr-section dtr-host-card"
    aria-labelledby={titleId}
  >
    <div className="dtr-host-header">
      <div className="dtr-host-header-copy">
        <div className="dtr-inline">
          <h3 id={titleId} ref={headingRef} tabIndex={-1} className="dtr-host-heading">{t('hostCapabilitiesTitle')}</h3>
          <span className={headerStatusClass} role="status">{headerStatusText}</span>
          {hasUnsavedChanges && (
            <span className="dtr-pill dtr-pill-warn" role="status">{t('hostCapabilitiesDraftBadge')}</span>
          )}
        </div>
        <p className="dtr-muted">{t('hostCapabilitiesSubtitle')}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-labelledby={titleId}
        aria-checked={cfg.enabled}
        className="dtr-switch"
        disabled={disabled}
        onClick={() => onChange({ ...cfg, enabled: !cfg.enabled })}
      />
    </div>

    {agents && agents.length > 0 && (
      <div className="dtr-host-agents" role="region" aria-label={t('hostCapabilitiesAgentsHeading')}>
        <div className="dtr-host-sublabel">{t('hostCapabilitiesAgentsHeading')}</div>
        <ul className="dtr-host-agents-list">
          {agents.map(agent => (
            <li
              key={agent.id}
              className="dtr-host-agent-row"
              data-agent-id={agent.id}
              data-shared-state={agent.state}
            >
              <span className="dtr-host-agent-head">
                <AgentIcon id={agent.id}/><strong>{agentName(agent.id, agent.label)}</strong>
                <span className={sharedToolsBadgeClass(agent)}>{formatAgentSharedToolsBadge(agent, t)}</span>
                {agent.hasDraftChange && (
                  <span className="dtr-pill dtr-pill-warn">{t('hostCapabilitiesDraftBadge')}</span>
                )}
              </span>
              <span className="dtr-host-agent-detail">{formatAgentSharedToolsDetail(agent, t)}</span>
            </li>
          ))}
        </ul>
        <p className="dtr-host-agents-note">{t('hostCapabilitiesAgentsNote')}</p>
      </div>
    )}

    <fieldset disabled={disabled || !cfg.enabled} className="dtr-host-settings">
      <div className="dtr-host-subblock">
        <div className="dtr-host-sublabel">{t('hostCapabilitiesCoreHeading')}</div>
        <div className="dtr-local-priority-grid">
          {PRESET_CARDS.map(({ key, titleKey, descKey }) => {
            const count = presetCounts[key];
            return <label key={key} className="dtr-host-preset-card">
              <input
                type="checkbox"
                checked={cfg[key]}
                onChange={e => onChange({ ...cfg, [key]: e.currentTarget.checked })}
              />
              <span className="dtr-host-preset-body">
                <span className="dtr-host-preset-head">
                  <strong>{t(titleKey)}</strong>
                  {count > 0 && <span className="dtr-pill dtr-pill-muted">{t('hostGroupCount', { count })}</span>}
                </span>
                <span className="dtr-muted dtr-host-preset-desc">{t(descKey)}</span>
              </span>
            </label>;
          })}
        </div>
      </div>

      <div className="dtr-host-ext-panel">
        <div className="dtr-local-cards-head">
          <div className="dtr-inline">
            <h4>{t('hostWhitelist')}</h4>
            <span className="dtr-pill" role="status">
              {t('hostToolsSelected', { count: effectiveSelected.size, limit: MAX_ALLOWED_HOST_TOOLS })}
            </span>
          </div>
          <div className="dtr-inline">
            {otherBucket && !resolveOrigins && (
              <button type="button" disabled={busy} onClick={() => setResolveOrigins(true)}>
                {t('hostToolsResolveOrigins')}
              </button>
            )}
            {effectiveSelected.size > 0 && (
              <button
                type="button"
                className="dtr-ghost-btn"
                onClick={() => onChange({ ...cfg, mnemonReadOnly: false, allowedTools: [] })}
              >
                {t('hostToolsClearAll')}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => setRevision(value => value + 1)}
            >
              {t(busy ? 'hostToolsLoading' : 'hostToolsRefresh')}
            </button>
          </div>
        </div>

        <p className="dtr-muted">{t('hostWhitelistSubtitle')}</p>
        <p className="dtr-muted">{t('hostCapabilitiesGroupControlNote')}</p>

        <label className="dtr-host-readonly-toggle">
          <input
            type="checkbox"
            checked={cfg.allowWhitelistInReadOnly}
            onChange={e => onChange({ ...cfg, allowWhitelistInReadOnly: e.currentTarget.checked })}
          />
          <span className="dtr-host-readonly-copy">
            <span>{t('hostAllowInReadOnly')}</span>
            <span className="dtr-muted">{t('hostAllowInReadOnlyHint')}</span>
          </span>
        </label>

        <div className="dtr-host-search">
          <input
            type="search"
            value={query}
            aria-label={t('hostToolsSearch')}
            placeholder={t('hostToolsSearch')}
            onChange={e => setQuery(e.currentTarget.value)}
          />
          {canManualAdd && (
            <button
              type="button"
              disabled={manualAddDisabled}
              title={manualAddDisabled ? t('hostToolsLimit', { limit: MAX_ALLOWED_HOST_TOOLS }) : undefined}
              onClick={() => {
                changeSelection([trimmedQuery], true);
                setQuery('');
              }}
            >
              {t('hostToolsManualAdd', { name: trimmedQuery })}
            </button>
          )}
        </div>

        {error && <p role="status" className="dtr-warning">{t('hostToolsUnavailable', { error })}</p>}
        {!busy && !error && orderedGroups.length === 0 && (
          <p className="dtr-muted">{t(needle ? 'hostToolsNoMatches' : 'hostToolsEmpty')}</p>
        )}

        {orderedGroups.length > 0 && (
          <div className="dtr-host-groups">
            {orderedGroups.map(group => {
              const names = group.rows.map(row => row.name);
              const totalInGroup = names.length;
              const selectedInGroup = names.filter(name => effectiveSelected.has(name)).length;
              const unselectedInGroup = totalInGroup - selectedInGroup;
              const exceedsLimit = effectiveSelected.size + unselectedInGroup > MAX_ALLOWED_HOST_TOOLS;
              const expanded = isGroupExpanded(group.id);
              const groupHasLockedMnemon = mnemonPerToolLocked && names.some(isRecommendedMnemonTool);
              // Only an explicit, unfiltered group action can switch off the legacy default
              // set. A single visible/matching item is not the whole set (others may be unloaded).
              const wholeMnemonGroup = group.id !== 'saved_unloaded' && !needle && cfg.mnemonReadOnly
                && liveRecommended.size > 0 && [...liveRecommended].every(name => names.includes(name));
              const partialLockedRemove = groupHasLockedMnemon && !wholeMnemonGroup;

              return <div
                key={group.id}
                role="group"
                aria-label={group.title}
                className={'dtr-host-group-card' + (selectedInGroup > 0 ? ' dtr-host-group-card-active' : '')}
              >
                <div className="dtr-host-group-head">
                  <button
                    type="button"
                    className="dtr-host-group-toggle"
                    aria-expanded={expanded}
                    onClick={() => toggleGroupExpanded(group.id)}
                  >
                    <span className="dtr-host-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                    <span className="dtr-host-group-copy">
                      <span className="dtr-inline">
                        <strong>{group.title}</strong>
                        <span className={group.badgeClass}>{group.badge}</span>
                        {selectedInGroup > 0 ? (
                          <span className="dtr-pill dtr-pill-brand">
                            {t('hostGroupSelected', { selected: selectedInGroup, total: totalInGroup })}
                          </span>
                        ) : (
                          <span className="dtr-pill dtr-pill-muted">
                            {t('hostGroupCount', { count: totalInGroup })}
                          </span>
                        )}
                      </span>
                      <span className="dtr-muted dtr-host-group-desc">{group.description}</span>
                    </span>
                  </button>

                  <div className="dtr-host-group-actions">
                    {unselectedInGroup > 0 && (
                      <button
                        type="button"
                        className="dtr-host-group-btn"
                        disabled={exceedsLimit}
                        title={exceedsLimit ? t('hostToolsLimit', { limit: MAX_ALLOWED_HOST_TOOLS }) : undefined}
                        onClick={() => changeSelection(names, true)}
                      >
                        {t(needle ? 'hostToolsSelectMatches' : 'hostGroupAddAll')}
                      </button>
                    )}
                    {selectedInGroup > 0 && (
                      <button
                        type="button"
                        className="dtr-host-group-btn"
                        disabled={partialLockedRemove}
                        title={partialLockedRemove ? t('hostMnemonReadOnlyLockTooltip') : undefined}
                        onClick={() => changeSelection(names, false, { wholeMnemonGroup })}
                      >
                        {t(needle ? 'hostToolsClearMatches' : 'hostGroupRemoveAll')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dtr-ghost-btn dtr-host-group-btn"
                      aria-expanded={expanded}
                      onClick={() => toggleGroupExpanded(group.id)}
                    >
                      {t(expanded ? 'hostGroupCollapse' : 'hostGroupExpand')}
                    </button>
                  </div>
                </div>

                {groupHasLockedMnemon && (
                  <p className="dtr-host-group-notice dtr-warning" role="note">
                    {t('hostMnemonReadOnlyLockNotice')}
                  </p>
                )}

                {expanded && (
                  <div className="dtr-host-group-tools">
                    {group.rows.map(({ name, description }) => {
                      const lockedItem = mnemonPerToolLocked && isRecommendedMnemonTool(name);
                      return <label
                        key={name}
                        className={'dtr-host-tool' + (group.id === 'saved_unloaded' || lockedItem ? ' dtr-muted' : '')}
                        title={lockedItem ? t('hostMnemonReadOnlyLockTooltip') : undefined}
                      >
                        <input
                          type="checkbox"
                          checked={effectiveSelected.has(name)}
                          aria-label={name}
                          disabled={lockedItem || (!effectiveSelected.has(name) && effectiveSelected.size >= MAX_ALLOWED_HOST_TOOLS)}
                          onChange={e => changeSelection([name], e.currentTarget.checked)}
                        />
                        <span className="dtr-host-tool-copy">
                          <code>{name}</code>
                          {description && (
                            <span className="dtr-muted dtr-host-description" title={description}>{description}</span>
                          )}
                        </span>
                      </label>;
                    })}
                  </div>
                )}
              </div>;
            })}
          </div>
        )}
      </div>
    </fieldset>
  </section>;
}
