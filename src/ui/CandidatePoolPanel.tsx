import * as React from 'react';
import { searchCatalog, type CatalogIndex } from './catalog-index.ts';
import type { GrantSnapshot } from './preview-evidence.ts';
import {
  buildChipViewModels, buildPickerGroups, checkPoolEditLimit, computePickerPlacement,
  describePoolCatalog, flattenPickerOptions, moveActiveIndex, resolveFocusAfterChipRemove,
  resolveFocusAfterConvertToAll, type ChipFocusTarget, type PickerNavKey, type PickerOptionGroup,
  type PickerOptionItem, type PoolLimitFeedback, type SelectedModelChip,
} from './pool-panel-feedback.ts';
import { poolPickerStyles } from './PoolPickerStyles.tsx';
import {
  convertModelToAllEfforts, explicitPool, removeModel, removeProviderModels,
  selectedModelPairs, selectionMode, selectModels, toggleModel, type Pool,
} from './pool-selection.ts';
import type { Translate } from './settings-copy.ts';

const PAGE_SIZE = 48;

function PickerIcon({ name }: { name: 'search' | 'chevron' | 'check' | 'close' }) {
  const path = name === 'search'
    ? 'M21 21l-4.35-4.35M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16Z'
    : name === 'chevron'
      ? 'm6 9 6 6 6-6'
      : name === 'check'
        ? 'm5 12 4 4L19 6'
        : 'M18 6 6 18M6 6l12 12';
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} />
    </svg>
  );
}

export interface CandidatePoolPanelProps {
  t: Translate;
  catalog: CatalogIndex;
  ready: boolean;
  busy: boolean;
  onRetry(): void;
  grants: GrantSnapshot;
  selection: Pool | undefined;
  disabled: boolean;
  onChange(value: Pool | undefined): void;
}

function chipHealth(chip: SelectedModelChip): { tone: 'ok' | 'warn' | 'error' | 'muted'; hasAttention: boolean; notes: string[] } {
  const notes: string[] = [];
  if (chip.catalogStatus === 'unavailable') notes.push('unavailable');
  else if (chip.catalogStatus === 'providerUnverified') notes.push('providerUnverified');
  else if (chip.catalogStatus === 'catalogUnverified') notes.push('catalogUnverified');
  if (chip.grantStatus === 'profileMissing') notes.push('notGranted');
  else if (chip.grantStatus === 'grantUnknown') notes.push('grantUnknown');
  if (!chip.recorded) notes.push('unrecorded');
  else if (!chip.hasEffortEvidenceMatch) notes.push('noEffortMatch');

  if (chip.catalogStatus === 'unavailable') return { tone: 'error', hasAttention: true, notes };
  if (chip.grantStatus === 'profileMissing' || !chip.recorded || !chip.hasEffortEvidenceMatch || chip.catalogStatus === 'providerUnverified') {
    return { tone: 'warn', hasAttention: true, notes };
  }
  if (chip.catalogStatus === 'catalogUnverified' || chip.grantStatus === 'grantUnknown') {
    return { tone: 'muted', hasAttention: false, notes };
  }
  return { tone: 'ok', hasAttention: false, notes };
}

function chipTooltip(chip: SelectedModelChip, t: Translate, unavailableLabel: 'poolChipUnavailable' | 'poolProviderMissing'): string {
  const lines: string[] = [`${chip.provider} / ${chip.model}`];
  if (chip.effortMode === 'legacy') {
    lines.push(t('poolLegacyEffortsBadge', {
      efforts: chip.legacyEfforts
        .map(effort => effort.verified ? effort.id : t('poolUnverifiedEffort', { effort: effort.id }))
        .join(' / '),
    }));
  }
  if (chip.catalogStatus === 'catalogUnverified') lines.push(t('poolChipCatalogUnverified'));
  if (chip.catalogStatus === 'providerUnverified') lines.push(t('poolChipProviderUnverified'));
  if (chip.catalogStatus === 'unavailable') lines.push(t(unavailableLabel));
  if (!chip.recorded) lines.push(t('poolUnrecordedBadge'));
  if (chip.recorded && !chip.hasEffortEvidenceMatch) lines.push(t('poolNoEffortMatch'));
  if (chip.grantStatus === 'profileMissing') lines.push(t('poolNotGranted'));
  if (chip.grantStatus === 'grantUnknown') lines.push(t('poolGrantUnknown'));
  if (lines.length === 1) lines.push(t('poolChipReadyTip'));
  return lines.join('\n');
}

export function CandidatePoolPanel({
  t, catalog, ready, busy, onRetry, grants, selection, disabled, onChange,
}: CandidatePoolPanelProps) {
  const instanceId = React.useId();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [page, setPage] = React.useState({ filter: '', limit: PAGE_SIZE });
  const [activeIndex, setActiveIndex] = React.useState(-1);
  const [limitNotice, setLimitNotice] = React.useState<PoolLimitFeedback>();
  const [announcement, setAnnouncement] = React.useState('');
  const [chipFilter, setChipFilter] = React.useState<'all' | 'attention'>('all');

  const rootRef = React.useRef<HTMLDivElement>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const popupRef = React.useRef<HTMLDivElement>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const optionNodesRef = React.useRef(new Map<string, HTMLDivElement>());
  const chipRemoveNodesRef = React.useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = React.useRef<ChipFocusTarget | undefined>(undefined);
  const pendingOpenNavRef = React.useRef<'first' | 'last' | undefined>(undefined);
  const prevQueryRef = React.useRef('');

  const mode = selectionMode(selection);
  const pool = explicitPool(selection);
  const deferredQuery = React.useDeferredValue(query);
  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const limit = page.filter === normalizedQuery ? page.limit : PAGE_SIZE;

  const { groups, hasMore } = React.useMemo(
    () => searchCatalog(catalog, normalizedQuery, limit),
    [catalog, normalizedQuery, limit],
  );
  const catalogView = describePoolCatalog(catalog, ready, busy, normalizedQuery, groups.length);
  const chips = React.useMemo(
    () => buildChipViewModels(pool, catalog, ready, busy, grants),
    [pool, catalog, ready, busy, grants],
  );
  const pickerGroups = React.useMemo(
    () => buildPickerGroups(groups, pool, catalog, grants),
    [groups, pool, catalog, grants],
  );
  const flatOptions = React.useMemo(() => flattenPickerOptions(pickerGroups), [pickerGroups]);

  const stats = React.useMemo(() => {
    let notGranted = 0;
    let unrecorded = 0;
    let unavailable = 0;
    let unverified = 0;
    let attention = 0;
    for (const chip of chips) {
      if (chip.grantStatus === 'profileMissing') notGranted++;
      if (!chip.recorded || !chip.hasEffortEvidenceMatch) unrecorded++;
      if (chip.catalogStatus === 'unavailable') unavailable++;
      if (chip.catalogStatus === 'providerUnverified') unverified++;
      if (chipHealth(chip).hasAttention) attention++;
    }
    return { notGranted, unrecorded, unavailable, unverified, attention };
  }, [chips]);

  React.useEffect(() => {
    if (stats.attention === 0 && chipFilter === 'attention') setChipFilter('all');
  }, [stats.attention, chipFilter]);

  const visibleChips = React.useMemo(
    () => chipFilter === 'attention' ? chips.filter(chip => chipHealth(chip).hasAttention) : chips,
    [chips, chipFilter],
  );

  const groupedChips = React.useMemo(() => {
    const map = new Map<string, { provider: string; label: string; showId: boolean; items: SelectedModelChip[] }>();
    for (const chip of visibleChips) {
      let bucket = map.get(chip.provider);
      if (!bucket) {
        bucket = { provider: chip.provider, label: chip.providerLabel, showId: chip.showProviderId, items: [] };
        map.set(chip.provider, bucket);
      }
      bucket.items.push(chip);
    }
    return [...map.values()];
  }, [visibleChips]);

  const canOpenPicker = !disabled && catalogView.showSearch;
  const visible = open && canOpenPicker;

  const closePicker = React.useCallback((restoreFocus = true) => {
    setOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const openPicker = React.useCallback((initialNav?: 'first' | 'last') => {
    if (!canOpenPicker) return;
    pendingOpenNavRef.current = initialNav;
    setQuery('');
    setPage({ filter: '', limit: PAGE_SIZE });
    setOpen(true);
  }, [canOpenPicker]);

  React.useEffect(() => {
    setLimitNotice(undefined);
  }, [selection]);

  React.useLayoutEffect(() => {
    if (!canOpenPicker && open) {
      setOpen(false);
      setActiveIndex(-1);
    }
  }, [canOpenPicker, open]);

  React.useLayoutEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = undefined;
    if (target.kind === 'chip') {
      const node = chipRemoveNodesRef.current.get(target.key);
      if (node && !node.disabled) {
        node.focus({ preventScroll: true });
        return;
      }
    }
    triggerRef.current?.focus({ preventScroll: true });
  }, [pool]);

  React.useLayoutEffect(() => {
    if (!visible) {
      prevQueryRef.current = '';
      return;
    }
    const requested = pendingOpenNavRef.current;
    pendingOpenNavRef.current = undefined;
    const queryChanged = prevQueryRef.current !== normalizedQuery;
    prevQueryRef.current = normalizedQuery;
    if (requested === 'last') {
      setActiveIndex(moveActiveIndex(flatOptions, -1, 'End'));
      return;
    }
    if (requested === 'first' || (queryChanged && normalizedQuery.length > 0)) {
      setActiveIndex(moveActiveIndex(flatOptions, -1, 'Home'));
      return;
    }
    if (queryChanged) {
      setActiveIndex(-1);
      return;
    }
    setActiveIndex(prev => {
      if (prev >= 0 && prev < flatOptions.length && !flatOptions[prev]?.disabled) return prev;
      return -1;
    });
  }, [visible, normalizedQuery, flatOptions]);

  const activeOption = activeIndex >= 0 ? flatOptions[activeIndex] : undefined;
  const optionDomId = (index: number) => `${instanceId}-opt-${index}`;
  const activeOptionId = visible && activeOption ? optionDomId(activeIndex) : undefined;

  React.useLayoutEffect(() => {
    if (!visible || !activeOption) return;
    optionNodesRef.current.get(activeOption.key)?.scrollIntoView({ block: 'nearest' });
  }, [visible, activeOption]);

  React.useLayoutEffect(() => {
    if (!visible) return;
    const panel = popupRef.current;
    const anchor = triggerRef.current;
    if (!panel || !anchor) return;
    const topLayer = typeof panel.showPopover === 'function';
    const rtl = getComputedStyle(anchor).direction === 'rtl';
    const visualViewport = window.visualViewport;
    let usingPopover = topLayer;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
      const placement = computePickerPlacement(rect, {
        width: visualViewport?.width ?? (document.documentElement.clientWidth || window.innerWidth),
        height: visualViewport?.height ?? layoutHeight,
        layoutHeight,
        offsetLeft: visualViewport?.offsetLeft ?? 0,
        offsetTop: visualViewport?.offsetTop ?? 0,
        rtl,
      });
      panel.dataset.up = String(placement.up);
      panel.style.setProperty('--dtr-pool-menu-available', `${placement.availableHeight}px`);
      if (usingPopover) {
        panel.style.setProperty('--dtr-pool-menu-width', `${placement.width}px`);
        panel.style.setProperty('--dtr-pool-menu-left', `${placement.left}px`);
        panel.style.setProperty('--dtr-pool-menu-edge', `${placement.edge}px`);
      }
    };
    place();
    if (topLayer) {
      panel.popover = 'manual';
      try {
        panel.showPopover();
      } catch {
        usingPopover = false;
        panel.removeAttribute('popover');
      }
    }
    searchInputRef.current?.focus({ preventScroll: true });
    let frame = 0;
    const schedulePlace = (event?: Event) => {
      if (frame || (event?.target instanceof Node && panel.contains(event.target))) return;
      frame = requestAnimationFrame(() => { frame = 0; place(); });
    };
    const onOutside = (event: Event) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      if (entries.some(entry => !entry.isIntersecting)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    }) : undefined;
    observer?.observe(anchor);
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedulePlace()) : undefined;
    resizeObserver?.observe(anchor);
    const editor = anchor.closest('.dtr-editor');
    if (editor) resizeObserver?.observe(editor);
    visualViewport?.addEventListener('resize', schedulePlace);
    visualViewport?.addEventListener('scroll', schedulePlace, { passive: true });
    window.addEventListener('resize', schedulePlace);
    window.addEventListener('scroll', schedulePlace, { capture: true, passive: true });
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('focusin', onOutside);
    return () => {
      observer?.disconnect();
      resizeObserver?.disconnect();
      cancelAnimationFrame(frame);
      visualViewport?.removeEventListener('resize', schedulePlace);
      visualViewport?.removeEventListener('scroll', schedulePlace);
      window.removeEventListener('resize', schedulePlace);
      window.removeEventListener('scroll', schedulePlace, true);
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('focusin', onOutside);
      if (usingPopover && panel.matches(':popover-open')) {
        try { panel.hidePopover(); } catch { /* ignore */ }
      }
    };
  }, [visible]);

  const applyEdit = (
    next: Pool,
    edited?: { readonly provider: string; readonly model: string },
    focusTarget?: ChipFocusTarget,
    message?: string,
  ): boolean => {
    const notice = checkPoolEditLimit(pool, next, edited);
    setLimitNotice(notice);
    if (notice) {
      pendingFocusRef.current = undefined;
      return false;
    }
    if (focusTarget) pendingFocusRef.current = focusTarget;
    if (message !== undefined) setAnnouncement(message);
    onChange(next);
    return true;
  };

  const handleToggleOption = (option: PickerOptionItem) => {
    if (disabled || option.disabled) return;
    const next = toggleModel(pool, option.provider, option.model);
    const count = selectedModelPairs(next).length;
    const message = option.selected
      ? t('poolAnnounceRemoved', { route: option.routeLabel, count })
      : t('poolAnnounceAdded', { route: option.routeLabel, count });
    applyEdit(next, { provider: option.provider, model: option.model }, undefined, message);
  };

  const handleSelectPickerGroup = (group: PickerOptionGroup) => {
    if (disabled) return;
    const selectable = group.options.filter(opt => !opt.disabled);
    if (!selectable.length) return;
    const allSelected = selectable.every(opt => opt.selected);
    const next = allSelected
      ? selectable.reduce((acc, opt) => removeModel(acc, opt.provider, opt.model), pool)
      : selectModels(pool, selectable.map(opt => ({ provider: opt.provider, model: opt.model })));
    applyEdit(next);
  };

  const handleRemoveGroup = (provider: string) => {
    if (disabled) return;
    const next = removeProviderModels(pool, provider);
    applyEdit(next, undefined, { kind: 'trigger' });
  };

  const handleRemoveChip = (chip: SelectedModelChip) => {
    if (disabled) return;
    const next = removeModel(pool, chip.provider, chip.model);
    const count = selectedModelPairs(next).length;
    applyEdit(
      next,
      { provider: chip.provider, model: chip.model },
      resolveFocusAfterChipRemove(chips, chip.key),
      t('poolAnnounceRemoved', { route: chip.routeLabel, count }),
    );
  };

  const handleConvertToAll = (chip: SelectedModelChip) => {
    if (disabled || !chip.canConvertToAll) return;
    const next = convertModelToAllEfforts(pool, chip.provider, chip.model);
    applyEdit(
      next,
      { provider: chip.provider, model: chip.model },
      resolveFocusAfterConvertToAll(chip.key),
      t('poolAnnounceConverted', { route: chip.routeLabel }),
    );
  };

  const handleClear = () => {
    if (disabled || mode === 'empty') return;
    applyEdit([], undefined, { kind: 'trigger' }, t('poolAnnounceCleared'));
  };

  const handlePickerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || event.nativeEvent.isComposing) return;
    if (!visible) {
      if (event.target === triggerRef.current && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        openPicker(event.key === 'ArrowUp' ? 'last' : 'first');
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePicker(true);
      return;
    }
    if (event.key === 'Enter' && event.target === searchInputRef.current) {
      if (activeOption && !activeOption.disabled) {
        event.preventDefault();
        handleToggleOption(activeOption);
      }
      return;
    }
    const navKeys: readonly PickerNavKey[] = ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'];
    if (!navKeys.includes(event.key as PickerNavKey)) return;
    const navKey = event.key as PickerNavKey;
    if ((navKey === 'Home' || navKey === 'End') && event.target === searchInputRef.current && query.length > 0) return;
    event.preventDefault();
    setActiveIndex(prev => moveActiveIndex(flatOptions, prev, navKey));
  };

  const titleId = `${instanceId}-title`;
  const hintId = `${instanceId}-hint`;
  const popupId = `${instanceId}-popup`;
  const listboxId = `${instanceId}-listbox`;
  const keysHintId = `${instanceId}-keys`;
  const statusId = `${instanceId}-status`;
  const limitMessage = limitNotice
    ? limitNotice.kind === 'expandLimit'
      ? t('poolExpandLimit', { efforts: limitNotice.efforts, needed: limitNotice.needed, max: limitNotice.max, remove: limitNotice.remove })
      : t('poolLimit', { count: limitNotice.max })
    : undefined;

  let optionCursor = 0;

  return (
    <section className="dtr-pool" aria-labelledby={titleId}>
      {poolPickerStyles}
      <div className="dtr-pool-head">
        <div className="dtr-pool-head-meta">
          <h4 id={titleId}>{t('poolTitle')}</h4>
          <span className="dtr-pill dtr-pill-brand">{t('poolCount', { count: chips.length })}</span>
        </div>
        <div className="dtr-pool-actions">
          {chips.length > 0 && (
            <button type="button" className="dtr-ghost-btn" disabled={disabled || mode === 'empty'} onClick={handleClear}>
              {t(mode === 'unset' ? 'poolClearToEmpty' : 'poolClear')}
            </button>
          )}
        </div>
      </div>

      <p id={hintId} className="dtr-smart-micro dtr-muted">{t('poolHint')}</p>

      {mode === 'unset' && <p role="status" className="dtr-smart-micro dtr-muted">{t('poolUnsetHint')}</p>}
      {mode === 'empty' && <p role="status" className="dtr-pool-empty-banner">{t('poolEmpty')}</p>}
      {limitMessage && <p role="alert" className="dtr-warning">{limitMessage}</p>}

      <div id={statusId}>
        {catalogView.state === 'loading' && <p role="status" className="dtr-muted">{t('poolCatalogLoading')}</p>}
        {catalogView.state === 'failed' && <div className="dtr-inline dtr-catalog-status">
          <p role="status" className="dtr-warning">{t('poolCatalogFailed')}</p>
          <button type="button" disabled={busy} onClick={onRetry}>{t('retry')}</button>
        </div>}
        {catalogView.state === 'allFailed' && <div className="dtr-inline dtr-catalog-status">
          <p role="status" className="dtr-warning">{t('poolAllProvidersFailed', { providers: catalogView.failedProviders.join(', ') })}</p>
          <button type="button" disabled={busy} onClick={onRetry}>{t('retry')}</button>
        </div>}
        {catalogView.state === 'partial' && <div className="dtr-inline dtr-catalog-status">
          <p role="status" className="dtr-warning">{t('poolPartialProviders', { providers: catalogView.failedProviders.join(', ') })}</p>
          <button type="button" disabled={busy} onClick={onRetry}>{t('retry')}</button>
        </div>}
        {catalogView.emptyResult === 'noCatalog' && <p role="status" className="dtr-muted">{t('poolNoCatalog')}</p>}
      </div>

      <div className="dtr-pool-picker" ref={rootRef} onKeyDown={handlePickerKeyDown}>
        <button
          ref={triggerRef}
          type="button"
          className="dtr-pool-trigger"
          disabled={!canOpenPicker}
          aria-label={t('poolPickerLabel')}
          aria-expanded={visible}
          aria-controls={visible ? popupId : undefined}
          aria-describedby={!catalogView.showSearch ? statusId : hintId}
          onClick={() => { if (visible) closePicker(true); else openPicker(); }}
        >
          <span className="dtr-pool-trigger-main">
            <span className="dtr-pool-trigger-icon"><PickerIcon name="search" /></span>
            <span className="dtr-pool-trigger-label">
              {chips.length > 0 ? t('poolPickerTriggerCount', { count: chips.length }) : t('poolPickerTrigger')}
            </span>
          </span>
          <span className="dtr-pool-trigger-icon"><PickerIcon name="chevron" /></span>
        </button>

        {visible && <div className="dtr-pool-menu" id={popupId} ref={popupRef} role="region" aria-label={t('poolPickerLabel')}>
          <div className="dtr-pool-search-bar">
            <span id={keysHintId} className="dtr-sr-only">{t('poolSearchKeys')}</span>
            <div className="dtr-pool-search-wrap">
              <input
                ref={searchInputRef}
                type="search"
                className="dtr-pool-search-input"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={visible}
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                aria-label={t('poolSearch')}
                aria-describedby={keysHintId}
                placeholder={t('poolSearch')}
                value={query}
                onChange={event => {
                  setQuery(event.currentTarget.value);
                  setPage({ filter: event.currentTarget.value.trim().toLowerCase(), limit: PAGE_SIZE });
                }}
              />
            </div>
            {query.length > 0 && (
              <button
                type="button"
                className="dtr-pool-clear-query"
                onClick={() => {
                  setQuery('');
                  setPage({ filter: '', limit: PAGE_SIZE });
                  searchInputRef.current?.focus({ preventScroll: true });
                }}
              >
                {t('poolPickerClearQuery')}
              </button>
            )}
            <button type="button" className="dtr-pool-done dtr-primary" onClick={() => closePicker(true)}>
              {t('poolPickerDone')}
            </button>
          </div>

          {limitMessage && <div className="dtr-pool-menu-alert" role="alert">{limitMessage}</div>}

          <div
            id={listboxId}
            className="dtr-pool-listbox"
            role="listbox"
            aria-multiselectable="true"
            aria-label={t('poolPickerLabel')}
          >
            {pickerGroups.map((group, groupIndex) => {
              const groupLabelId = `${instanceId}-grp-${groupIndex}`;
              const selectable = group.options.filter(opt => !opt.disabled);
              const allSelected = selectable.length > 0 && selectable.every(opt => opt.selected);
              return (
                <div key={group.providerId} className="dtr-pool-group" role="group" aria-labelledby={groupLabelId}>
                  <div className="dtr-pool-group-header">
                    <div id={groupLabelId} className="dtr-pool-group-label">
                      <span>{group.providerLabel}</span>
                      {group.showProviderId && <span className="dtr-pool-group-id">({group.providerId})</span>}
                      {group.failed && <span className="dtr-pool-group-failed">· {t('poolProviderFailedTag')}</span>}
                    </div>
                    {selectable.length > 1 && (
                      <button
                        type="button"
                        className="dtr-pool-group-action"
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => handleSelectPickerGroup(group)}
                      >
                        {allSelected ? t('poolGroupClear') : t('poolGroupSelectAll')}
                      </button>
                    )}
                  </div>
                  {group.options.map(option => {
                    const index = optionCursor++;
                    const isActive = index === activeIndex;
                    return (
                      <div
                        key={option.key}
                        ref={node => {
                          if (node) optionNodesRef.current.set(option.key, node);
                          else optionNodesRef.current.delete(option.key);
                        }}
                        id={optionDomId(index)}
                        role="option"
                        className="dtr-pool-option"
                        aria-selected={option.selected}
                        aria-disabled={option.disabled || undefined}
                        data-active={isActive || undefined}
                        onMouseDown={event => event.preventDefault()}
                        onMouseEnter={() => { if (!option.disabled) setActiveIndex(index); }}
                        onClick={() => {
                          if (option.disabled) return;
                          setActiveIndex(index);
                          handleToggleOption(option);
                        }}
                      >
                        <span className="dtr-pool-checkbox" aria-hidden="true">
                          {option.selected && <PickerIcon name="check" />}
                        </span>
                        <span className="dtr-pool-option-body">
                          <span className="dtr-pool-option-title">
                            <span className="dtr-pool-option-name">{option.modelLabel}</span>
                            {option.showModelId && <span className="dtr-pool-option-id">{option.model}</span>}
                          </span>
                          {(option.legacyEfforts.length > 0 || !option.recorded || option.grantStatus !== 'profileListed') && (
                            <span className="dtr-pool-option-meta">
                              {!option.recorded && <span className="dtr-pool-option-warn">{t('poolUnrecordedBadge')}</span>}
                              {option.legacyEfforts.length > 0 && <span>{t('poolOptionLegacyHint', { efforts: option.legacyEfforts.join(' / ') })}</span>}
                              {option.grantStatus === 'profileMissing' && <span className="dtr-pool-option-warn">{t('poolNotGranted')}</span>}
                              {option.grantStatus === 'grantUnknown' && <span>{t('poolGrantUnknown')}</span>}
                            </span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })}

            {catalogView.emptyResult === 'noModels' && (
              <div className="dtr-pool-empty-menu" role="status">
                <span className="dtr-muted">{t('noModels')}</span>
              </div>
            )}
            {catalogView.emptyResult === 'failedProvider' && (
              <div className="dtr-pool-empty-menu" role="status">
                <p className="dtr-warning">{t('poolSearchFailedProvider', { providers: catalogView.matchedFailedProviders.join(', ') })}</p>
                <div>
                  <button type="button" disabled={busy} onClick={onRetry}>{t('retry')}</button>
                </div>
              </div>
            )}
          </div>

          <div className="dtr-pool-menu-footer">
            <div className="dtr-pool-menu-footer-row">
              <span className="dtr-count">{t('poolCount', { count: chips.length })}</span>
              {hasMore && (
                <button
                  type="button"
                  className="dtr-pool-more"
                  onClick={() => {
                    setPage({ filter: normalizedQuery, limit: limit + PAGE_SIZE });
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  {t('moreModels')}
                </button>
              )}
            </div>
            <span>{t('poolPickerFooterNote')}</span>
          </div>
        </div>}
      </div>

      {chips.length > 0 && (
        <div className="dtr-pool-roster">
          {stats.attention > 0 && (
            <div className="dtr-pool-summary-bar" role="status">
              <div className="dtr-pool-summary-stats">
                <span className="dtr-pool-dot" data-tone="warn" aria-hidden="true" />
                {stats.notGranted > 0 && <span>{t('poolSummaryNotGranted', { count: stats.notGranted })}</span>}
                {stats.unrecorded > 0 && <span>{t('poolSummaryUnrecorded', { count: stats.unrecorded })}</span>}
                {stats.unavailable > 0 && <span>{t('poolSummaryUnavailable', { count: stats.unavailable })}</span>}
                {stats.unverified > 0 && <span>{t('poolSummaryUnverified', { count: stats.unverified })}</span>}
              </div>
              <div className="dtr-pool-summary-filter" role="group">
                <button
                  type="button"
                  className="dtr-pool-filter-pill"
                  aria-pressed={chipFilter === 'all'}
                  onClick={() => setChipFilter('all')}
                >
                  {t('poolFilterAll', { count: chips.length })}
                </button>
                <button
                  type="button"
                  className="dtr-pool-filter-pill"
                  aria-pressed={chipFilter === 'attention'}
                  onClick={() => setChipFilter(chipFilter === 'attention' ? 'all' : 'attention')}
                >
                  {t('poolFilterIssues', { count: stats.attention })}
                </button>
              </div>
            </div>
          )}

          <div className="dtr-pool-groups" role="region" aria-label={t('poolSelectedRegion')}>
            {groupedChips.map(group => (
              <div key={group.provider} className="dtr-pool-provider-box">
                <div className="dtr-pool-provider-head">
                  <span className="dtr-pool-provider-name">
                    {group.label}{group.showId ? ` (${group.provider})` : ''}
                    <span className="dtr-count">{group.items.length}</span>
                  </span>
                  {groupedChips.length > 1 && (
                    <button
                      type="button"
                      className="dtr-pool-provider-clear"
                      disabled={disabled}
                      onClick={() => handleRemoveGroup(group.provider)}
                    >
                      {t('poolGroupClear')}
                    </button>
                  )}
                </div>
                <ul className="dtr-pool-chips">
                  {group.items.map(chip => {
                    const health = chipHealth(chip);
                    const chipState = chip.catalogStatus === 'unavailable'
                      ? 'unavailable'
                      : chip.catalogStatus === 'catalogUnverified' || chip.catalogStatus === 'providerUnverified'
                        ? 'unverified'
                        : 'listed';
                    const unavailableLabel = catalog.has(chip.provider) ? 'poolChipUnavailable' : 'poolProviderMissing';
                    const tooltip = chipTooltip(chip, t, unavailableLabel);
                    return (
                      <li
                        key={chip.key}
                        className="dtr-pool-chip"
                        data-state={chipState}
                        data-tone={health.tone}
                        title={tooltip}
                      >
                        <span className="dtr-pool-dot" data-tone={health.tone} aria-hidden="true" />
                        <span className="dtr-pool-chip-label">
                          <span className="dtr-sr-only">{chip.providerLabel} / </span>
                          <span className="dtr-pool-chip-name">{chip.modelLabel}</span>
                          {chip.showModelId && <span className="dtr-pool-chip-id">{chip.model}</span>}
                          {chip.catalogStatus === 'unavailable' && <span className="dtr-pool-chip-id">{t(unavailableLabel)}</span>}
                          {chip.catalogStatus === 'providerUnverified' && <span className="dtr-pool-chip-id">{t('poolChipProviderUnverified')}</span>}
                          {chip.grantStatus === 'profileMissing' && <span className="dtr-pool-chip-id">{t('poolNotGranted')}</span>}
                        </span>
                        {chip.effortMode === 'legacy' && (
                          <span className="dtr-pool-chip-effort">
                            {chip.legacyEfforts.map(e => e.id).join('/')}
                          </span>
                        )}
                        {chip.canConvertToAll && (
                          <button
                            type="button"
                            className="dtr-pool-chip-convert"
                            disabled={disabled}
                            aria-label={t('poolConvertAllEffortsAria', { route: chip.routeLabel })}
                            onClick={() => handleConvertToAll(chip)}
                          >
                            {t('poolConvertAllEfforts')}
                          </button>
                        )}
                        <button
                          ref={node => {
                            if (node) chipRemoveNodesRef.current.set(chip.key, node);
                            else chipRemoveNodesRef.current.delete(chip.key);
                          }}
                          type="button"
                          className="dtr-pool-chip-remove"
                          disabled={disabled}
                          aria-label={t('poolRemoveRoute', { route: chip.routeLabel })}
                          title={t('poolRemoveRoute', { route: chip.routeLabel })}
                          onClick={() => handleRemoveChip(chip)}
                        >
                          <PickerIcon name="close" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}

      <span className="dtr-sr-only" aria-live="polite" aria-atomic="true">{announcement}</span>
    </section>
  );
}
