import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import { searchCatalog } from "./catalog-index.js";
import { buildChipViewModels, buildPickerGroups, checkPoolEditLimit, computePickerPlacement, describePoolCatalog, flattenPickerOptions, moveActiveIndex, resolveFocusAfterChipRemove, resolveFocusAfterConvertToAll, } from "./pool-panel-feedback.js";
import { poolPickerStyles } from "./PoolPickerStyles.js";
import { convertModelToAllEfforts, explicitPool, removeModel, selectedModelPairs, selectionMode, toggleModel, } from "./pool-selection.js";
const PAGE_SIZE = 48;
function PickerIcon({ name }) {
    const path = name === 'search'
        ? 'M21 21l-4.35-4.35M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16Z'
        : name === 'chevron'
            ? 'm6 9 6 6 6-6'
            : name === 'check'
                ? 'm5 12 4 4L19 6'
                : 'M18 6 6 18M6 6l12 12';
    return (_jsx("svg", { "aria-hidden": "true", focusable: "false", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round", children: _jsx("path", { d: path }) }));
}
export function CandidatePoolPanel({ t, catalog, ready, busy, onRetry, grants, selection, disabled, onChange, }) {
    const instanceId = React.useId();
    const [open, setOpen] = React.useState(false);
    const [query, setQuery] = React.useState('');
    const [page, setPage] = React.useState({ filter: '', limit: PAGE_SIZE });
    const [activeIndex, setActiveIndex] = React.useState(-1);
    const [limitNotice, setLimitNotice] = React.useState();
    const [announcement, setAnnouncement] = React.useState('');
    const rootRef = React.useRef(null);
    const triggerRef = React.useRef(null);
    const popupRef = React.useRef(null);
    const searchInputRef = React.useRef(null);
    const optionNodesRef = React.useRef(new Map());
    const chipRemoveNodesRef = React.useRef(new Map());
    const pendingFocusRef = React.useRef(undefined);
    const pendingOpenNavRef = React.useRef(undefined);
    const prevQueryRef = React.useRef('');
    const mode = selectionMode(selection);
    const pool = explicitPool(selection);
    const deferredQuery = React.useDeferredValue(query);
    const normalizedQuery = deferredQuery.trim().toLowerCase();
    const limit = page.filter === normalizedQuery ? page.limit : PAGE_SIZE;
    const { groups, hasMore } = React.useMemo(() => searchCatalog(catalog, normalizedQuery, limit), [catalog, normalizedQuery, limit]);
    const catalogView = describePoolCatalog(catalog, ready, busy, normalizedQuery, groups.length);
    const chips = React.useMemo(() => buildChipViewModels(pool, catalog, ready, busy, grants), [pool, catalog, ready, busy, grants]);
    const pickerGroups = React.useMemo(() => buildPickerGroups(groups, pool, catalog, grants), [groups, pool, catalog, grants]);
    const flatOptions = React.useMemo(() => flattenPickerOptions(pickerGroups), [pickerGroups]);
    const canOpenPicker = !disabled && catalogView.showSearch;
    const visible = open && canOpenPicker;
    const closePicker = React.useCallback((restoreFocus = true) => {
        setOpen(false);
        setActiveIndex(-1);
        if (restoreFocus)
            triggerRef.current?.focus({ preventScroll: true });
    }, []);
    const openPicker = React.useCallback((initialNav) => {
        if (!canOpenPicker)
            return;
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
        if (!target)
            return;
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
            if (prev >= 0 && prev < flatOptions.length && !flatOptions[prev]?.disabled)
                return prev;
            return -1;
        });
    }, [visible, normalizedQuery, flatOptions]);
    const activeOption = activeIndex >= 0 ? flatOptions[activeIndex] : undefined;
    const optionDomId = (index) => `${instanceId}-opt-${index}`;
    const activeOptionId = visible && activeOption ? optionDomId(activeIndex) : undefined;
    React.useLayoutEffect(() => {
        if (!visible || !activeOption)
            return;
        optionNodesRef.current.get(activeOption.key)?.scrollIntoView({ block: 'nearest' });
    }, [visible, activeOption]);
    React.useLayoutEffect(() => {
        if (!visible)
            return;
        const panel = popupRef.current;
        const anchor = triggerRef.current;
        if (!panel || !anchor)
            return;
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
            }
            catch {
                usingPopover = false;
                panel.removeAttribute('popover');
            }
        }
        searchInputRef.current?.focus({ preventScroll: true });
        let frame = 0;
        const schedulePlace = (event) => {
            if (frame || (event?.target instanceof Node && panel.contains(event.target)))
                return;
            frame = requestAnimationFrame(() => { frame = 0; place(); });
        };
        const onOutside = (event) => {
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
        if (editor)
            resizeObserver?.observe(editor);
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
                try {
                    panel.hidePopover();
                }
                catch { /* ignore */ }
            }
        };
    }, [visible]);
    const applyEdit = (next, edited, focusTarget, message) => {
        const notice = checkPoolEditLimit(pool, next, edited);
        setLimitNotice(notice);
        if (notice) {
            pendingFocusRef.current = undefined;
            return false;
        }
        if (focusTarget)
            pendingFocusRef.current = focusTarget;
        if (message !== undefined)
            setAnnouncement(message);
        onChange(next);
        return true;
    };
    const handleToggleOption = (option) => {
        if (disabled || option.disabled)
            return;
        const next = toggleModel(pool, option.provider, option.model);
        const count = selectedModelPairs(next).length;
        const message = option.selected
            ? t('poolAnnounceRemoved', { route: option.routeLabel, count })
            : t('poolAnnounceAdded', { route: option.routeLabel, count });
        applyEdit(next, { provider: option.provider, model: option.model }, undefined, message);
    };
    const handleRemoveChip = (chip) => {
        if (disabled)
            return;
        const next = removeModel(pool, chip.provider, chip.model);
        const count = selectedModelPairs(next).length;
        applyEdit(next, { provider: chip.provider, model: chip.model }, resolveFocusAfterChipRemove(chips, chip.key), t('poolAnnounceRemoved', { route: chip.routeLabel, count }));
    };
    const handleConvertToAll = (chip) => {
        if (disabled || !chip.canConvertToAll)
            return;
        const next = convertModelToAllEfforts(pool, chip.provider, chip.model);
        applyEdit(next, { provider: chip.provider, model: chip.model }, resolveFocusAfterConvertToAll(chip.key), t('poolAnnounceConverted', { route: chip.routeLabel }));
    };
    const handleClear = () => {
        if (disabled || mode === 'empty')
            return;
        applyEdit([], undefined, { kind: 'trigger' }, t('poolAnnounceCleared'));
    };
    const handlePickerKeyDown = (event) => {
        if (disabled || event.nativeEvent.isComposing)
            return;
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
        const navKeys = ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'];
        if (!navKeys.includes(event.key))
            return;
        const navKey = event.key;
        if ((navKey === 'Home' || navKey === 'End') && event.target === searchInputRef.current && query.length > 0)
            return;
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
    return (_jsxs("section", { className: "dtr-section dtr-pool", "aria-labelledby": titleId, children: [poolPickerStyles, _jsx("h3", { id: titleId, children: t('poolTitle') }), _jsx("p", { id: hintId, className: "dtr-muted", children: t('poolHint') }), _jsxs("div", { className: "dtr-pool-head", children: [_jsxs("div", { className: "dtr-pool-head-meta", children: [_jsx("b", { children: t(mode === 'unset' ? 'poolUnset' : 'poolCustom') }), _jsx("span", { className: "dtr-count", children: t('poolCount', { count: chips.length }) })] }), _jsx("div", { className: "dtr-pool-actions", children: _jsx("button", { type: "button", disabled: disabled || mode === 'empty', onClick: handleClear, children: t(mode === 'unset' ? 'poolClearToEmpty' : 'poolClear') }) })] }), mode === 'selected' && _jsx("small", { className: "dtr-muted", children: t('poolClearHint') }), mode === 'unset' && _jsx("p", { role: "status", className: "dtr-muted", children: t('poolUnsetHint') }), mode === 'empty' && _jsx("p", { role: "status", className: "dtr-warning", children: t('poolEmpty') }), limitMessage && _jsx("p", { role: "alert", className: "dtr-warning", children: limitMessage }), _jsxs("div", { id: statusId, children: [catalogView.state === 'loading' && _jsx("p", { role: "status", className: "dtr-muted", children: t('poolCatalogLoading') }), catalogView.state === 'failed' && _jsxs("div", { className: "dtr-inline dtr-catalog-status", children: [_jsx("p", { role: "status", className: "dtr-warning", children: t('poolCatalogFailed') }), _jsx("button", { type: "button", disabled: busy, onClick: onRetry, children: t('retry') })] }), catalogView.state === 'allFailed' && _jsxs("div", { className: "dtr-inline dtr-catalog-status", children: [_jsx("p", { role: "status", className: "dtr-warning", children: t('poolAllProvidersFailed', { providers: catalogView.failedProviders.join(', ') }) }), _jsx("button", { type: "button", disabled: busy, onClick: onRetry, children: t('retry') })] }), catalogView.state === 'partial' && _jsxs("div", { className: "dtr-inline dtr-catalog-status", children: [_jsx("p", { role: "status", className: "dtr-warning", children: t('poolPartialProviders', { providers: catalogView.failedProviders.join(', ') }) }), _jsx("button", { type: "button", disabled: busy, onClick: onRetry, children: t('retry') })] }), catalogView.emptyResult === 'noCatalog' && _jsx("p", { role: "status", className: "dtr-muted", children: t('poolNoCatalog') })] }), _jsxs("div", { className: "dtr-pool-picker", ref: rootRef, onKeyDown: handlePickerKeyDown, children: [_jsxs("button", { ref: triggerRef, type: "button", className: "dtr-pool-trigger", disabled: !canOpenPicker, "aria-label": t('poolPickerLabel'), "aria-expanded": visible, "aria-controls": visible ? popupId : undefined, "aria-describedby": !catalogView.showSearch ? statusId : hintId, onClick: () => { if (visible)
                            closePicker(true);
                        else
                            openPicker(); }, children: [_jsxs("span", { className: "dtr-pool-trigger-main", children: [_jsx("span", { className: "dtr-pool-trigger-icon", children: _jsx(PickerIcon, { name: "search" }) }), _jsx("span", { className: "dtr-pool-trigger-label", children: chips.length > 0 ? t('poolPickerTriggerCount', { count: chips.length }) : t('poolPickerTrigger') })] }), _jsx("span", { className: "dtr-pool-trigger-icon", children: _jsx(PickerIcon, { name: "chevron" }) })] }), visible && _jsxs("div", { className: "dtr-pool-menu", id: popupId, ref: popupRef, role: "region", "aria-label": t('poolPickerLabel'), children: [_jsxs("div", { className: "dtr-pool-search-bar", children: [_jsx("span", { id: keysHintId, className: "dtr-sr-only", children: t('poolSearchKeys') }), _jsx("div", { className: "dtr-pool-search-wrap", children: _jsx("input", { ref: searchInputRef, type: "search", className: "dtr-pool-search-input", role: "combobox", "aria-autocomplete": "list", "aria-expanded": visible, "aria-controls": listboxId, "aria-activedescendant": activeOptionId, "aria-label": t('poolSearch'), "aria-describedby": keysHintId, placeholder: t('poolSearch'), value: query, onChange: event => {
                                                setQuery(event.currentTarget.value);
                                                setPage({ filter: event.currentTarget.value.trim().toLowerCase(), limit: PAGE_SIZE });
                                            } }) }), query.length > 0 && (_jsx("button", { type: "button", className: "dtr-pool-clear-query", onClick: () => {
                                            setQuery('');
                                            setPage({ filter: '', limit: PAGE_SIZE });
                                            searchInputRef.current?.focus({ preventScroll: true });
                                        }, children: t('poolPickerClearQuery') })), _jsx("button", { type: "button", className: "dtr-pool-done", onClick: () => closePicker(true), children: t('poolPickerDone') })] }), limitMessage && _jsx("div", { className: "dtr-pool-menu-alert", role: "alert", children: limitMessage }), _jsxs("div", { id: listboxId, className: "dtr-pool-listbox", role: "listbox", "aria-multiselectable": "true", "aria-label": t('poolPickerLabel'), children: [pickerGroups.map((group, groupIndex) => {
                                        const groupLabelId = `${instanceId}-grp-${groupIndex}`;
                                        return (_jsxs("div", { className: "dtr-pool-group", role: "group", "aria-labelledby": groupLabelId, children: [_jsxs("div", { id: groupLabelId, className: "dtr-pool-group-label", children: [_jsx("span", { children: group.providerLabel }), group.showProviderId && _jsxs("span", { className: "dtr-pool-group-id", children: ["(", group.providerId, ")"] }), group.failed && _jsxs("span", { className: "dtr-pool-group-failed", children: ["\u00B7 ", t('poolProviderFailedTag')] })] }), group.options.map(option => {
                                                    const index = optionCursor++;
                                                    const isActive = index === activeIndex;
                                                    return (_jsxs("div", { ref: node => {
                                                            if (node)
                                                                optionNodesRef.current.set(option.key, node);
                                                            else
                                                                optionNodesRef.current.delete(option.key);
                                                        }, id: optionDomId(index), role: "option", className: "dtr-pool-option", "aria-selected": option.selected, "aria-disabled": option.disabled || undefined, "data-active": isActive || undefined, onMouseDown: event => event.preventDefault(), onMouseEnter: () => { if (!option.disabled)
                                                            setActiveIndex(index); }, onClick: () => {
                                                            if (option.disabled)
                                                                return;
                                                            setActiveIndex(index);
                                                            handleToggleOption(option);
                                                        }, children: [_jsx("span", { className: "dtr-pool-checkbox", "aria-hidden": "true", children: option.selected && _jsx(PickerIcon, { name: "check" }) }), _jsxs("span", { className: "dtr-pool-option-body", children: [_jsxs("span", { className: "dtr-pool-option-title", children: [_jsx("span", { className: "dtr-pool-option-name", children: option.modelLabel }), option.showModelId && _jsx("span", { className: "dtr-pool-option-id", children: option.model })] }), _jsxs("span", { className: "dtr-pool-option-meta", children: [!option.recorded && _jsx("span", { className: "dtr-pool-option-warn", children: t('poolUnrecordedBadge') }), option.legacyEfforts.length > 0 && _jsx("span", { children: t('poolOptionLegacyHint', { efforts: option.legacyEfforts.join(' / ') }) }), option.grantStatus === 'profileMissing' && _jsx("span", { className: "dtr-pool-option-warn", children: t('poolNotGranted') }), option.grantStatus === 'grantUnknown' && _jsx("span", { children: t('poolGrantUnknown') })] })] })] }, option.key));
                                                })] }, group.providerId));
                                    }), catalogView.emptyResult === 'noModels' && (_jsx("div", { className: "dtr-pool-empty-menu", role: "status", children: _jsx("span", { className: "dtr-muted", children: t('noModels') }) })), catalogView.emptyResult === 'failedProvider' && (_jsxs("div", { className: "dtr-pool-empty-menu", role: "status", children: [_jsx("p", { className: "dtr-warning", children: t('poolSearchFailedProvider', { providers: catalogView.matchedFailedProviders.join(', ') }) }), _jsx("div", { children: _jsx("button", { type: "button", disabled: busy, onClick: onRetry, children: t('retry') }) })] }))] }), _jsxs("div", { className: "dtr-pool-menu-footer", children: [_jsxs("div", { className: "dtr-pool-menu-footer-row", children: [_jsx("span", { className: "dtr-count", children: t('poolCount', { count: chips.length }) }), hasMore && (_jsx("button", { type: "button", className: "dtr-pool-more", onClick: () => {
                                                    setPage({ filter: normalizedQuery, limit: limit + PAGE_SIZE });
                                                    searchInputRef.current?.focus({ preventScroll: true });
                                                }, children: t('moreModels') }))] }), _jsx("span", { children: t('poolPickerFooterNote') })] })] })] }), chips.length > 0 && (_jsx("ul", { className: "dtr-pool-chips", "aria-label": t('poolSelectedRegion'), children: chips.map(chip => {
                    const chipState = chip.catalogStatus === 'unavailable'
                        ? 'unavailable'
                        : chip.catalogStatus === 'catalogUnverified' || chip.catalogStatus === 'providerUnverified'
                            ? 'unverified'
                            : 'listed';
                    const showMeta = chip.effortMode === 'legacy'
                        || chip.catalogStatus !== 'listed'
                        || !chip.recorded
                        || !chip.hasEffortEvidenceMatch
                        || chip.grantStatus !== 'profileListed';
                    return (_jsxs("li", { className: "dtr-pool-chip", "data-state": chipState, children: [_jsxs("div", { className: "dtr-pool-chip-top", children: [_jsxs("div", { className: "dtr-pool-chip-title", title: `${chip.provider} / ${chip.model}`, children: [_jsxs("span", { className: "dtr-pool-chip-provider", children: [chip.providerLabel, chip.showProviderId && ` (${chip.provider})`] }), _jsx("span", { className: "dtr-pool-chip-name", children: chip.modelLabel }), chip.showModelId && _jsx("span", { className: "dtr-pool-chip-id", children: chip.model })] }), _jsxs("div", { className: "dtr-pool-chip-actions", children: [chip.canConvertToAll && (_jsx("button", { type: "button", className: "dtr-pool-chip-convert", disabled: disabled, "aria-label": t('poolConvertAllEffortsAria', { route: chip.routeLabel }), onClick: () => handleConvertToAll(chip), children: t('poolConvertAllEfforts') })), _jsx("button", { ref: node => {
                                                    if (node)
                                                        chipRemoveNodesRef.current.set(chip.key, node);
                                                    else
                                                        chipRemoveNodesRef.current.delete(chip.key);
                                                }, type: "button", className: "dtr-pool-chip-remove", disabled: disabled, "aria-label": t('poolRemoveRoute', { route: chip.routeLabel }), title: t('poolRemoveRoute', { route: chip.routeLabel }), onClick: () => handleRemoveChip(chip), children: _jsx(PickerIcon, { name: "close" }) })] })] }), showMeta && (_jsxs("div", { className: "dtr-pool-chip-meta", children: [chip.effortMode === 'legacy' && (_jsx("span", { className: "dtr-pool-tag dtr-pool-tag-legacy", children: t('poolLegacyEffortsBadge', {
                                            efforts: chip.legacyEfforts
                                                .map(effort => effort.verified ? effort.id : t('poolUnverifiedEffort', { effort: effort.id }))
                                                .join(' / '),
                                        }) })), chip.catalogStatus === 'catalogUnverified' && (_jsx("span", { className: "dtr-pool-tag", children: t('poolChipCatalogUnverified') })), chip.catalogStatus === 'providerUnverified' && (_jsx("span", { className: "dtr-pool-tag dtr-pool-tag-warn", children: t('poolChipProviderUnverified') })), chip.catalogStatus === 'unavailable' && (_jsx("span", { className: "dtr-pool-tag dtr-pool-tag-warn", children: t('poolChipUnavailable') })), !chip.recorded && (_jsx("span", { className: "dtr-pool-tag dtr-pool-tag-warn", children: t('poolUnrecordedBadge') })), chip.recorded && !chip.hasEffortEvidenceMatch && (_jsx("span", { className: "dtr-pool-tag dtr-pool-tag-warn", children: t('poolNoEffortMatch') })), chip.grantStatus === 'profileMissing' && (_jsx("span", { className: "dtr-pool-tag dtr-pool-tag-warn", children: t('poolNotGranted') })), chip.grantStatus === 'grantUnknown' && (_jsx("span", { className: "dtr-pool-tag", children: t('poolGrantUnknown') }))] }))] }, chip.key));
                }) })), _jsx("span", { className: "dtr-sr-only", "aria-live": "polite", "aria-atomic": "true", children: announcement })] }));
}
//# sourceMappingURL=CandidatePoolPanel.js.map