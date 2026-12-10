import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { routingEditorMode, stageRoutingMode, stageSmartReviewer } from "./activation-draft.js";
import { possibleReviewer } from "./activation-request.js";
import { OctopusSelect } from "./OctopusSelect.js";
const reviewerKey = ({ provider, model }) => JSON.stringify([provider, model]);
const PREFERENCE_COPY = {
    balanced: { short: 'smartPrefBalancedShort', desc: 'smartPrefBalancedDesc' },
    quality: { short: 'smartPrefQualityShort', desc: 'smartPrefQualityDesc' },
    speed: { short: 'smartPrefSpeedShort', desc: 'smartPrefSpeedDesc' },
    cost: { short: 'smartPrefCostShort', desc: 'smartPrefCostDesc' },
};
export function SmartControls({ t, draft, catalog, catalogReady, catalogBusy, formBlock, reviewerInvalid = false, reviewerIssueId, registerField, onEdit, onStaged, onUndoStaging, children, }) {
    const mode = routingEditorMode(draft);
    const legacy = mode === 'legacy-reviewed';
    const smart = draft.smart;
    const isSmart = mode === 'smart';
    const priority = draft.reviewed?.priority ?? draft.preference ?? 'balanced';
    const disabled = formBlock !== undefined;
    const panel = React.useId();
    const [editingLegacy, setEditingLegacy] = React.useState(false);
    const [pendingMode, setPendingMode] = React.useState();
    const lastReviewer = React.useRef(smart?.reviewer);
    const disclosure = React.useRef(null);
    const toggleButton = React.useRef(null);
    const modeInputs = React.useRef({});
    React.useEffect(() => {
        if (smart?.reviewer) {
            lastReviewer.current = { provider: smart.reviewer.provider, model: smart.reviewer.model };
        }
    }, [smart?.reviewer]);
    const registerReviewer = React.useCallback((node) => {
        registerField?.('default', 'reviewer', node);
    }, [registerField]);
    const reviewerGroups = React.useMemo(() => {
        if (!catalogReady)
            return [];
        return [...catalog.values()]
            .filter(p => !p.failed && possibleReviewer(p.id) && p.models.size > 0)
            .map(p => ({
            providerId: p.id,
            providerName: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id,
            options: [...p.models.values()].map(m => ({
                provider: p.id,
                model: m.model.id,
                label: m.model.name || m.model.id,
                detail: m.model.name && m.model.name !== m.model.id ? m.model.id : undefined,
                key: reviewerKey({ provider: p.id, model: m.model.id }),
            })),
        }));
    }, [catalog, catalogReady]);
    const allReviewers = React.useMemo(() => reviewerGroups.flatMap(g => g.options), [reviewerGroups]);
    const currentReviewer = smart?.reviewer;
    const currentReviewerKey = currentReviewer ? reviewerKey(currentReviewer) : '';
    const currentInCatalog = currentReviewer ? allReviewers.some(r => r.key === currentReviewerKey) : false;
    const reviewerOptions = React.useMemo(() => [
        { value: '', label: t('reviewOff') },
        ...(currentReviewer && !currentInCatalog
            ? [{
                    value: currentReviewerKey,
                    label: `${currentReviewer.provider} / ${currentReviewer.model}${catalogReady ? ` (${t('unavailableOption', { name: '' }).replace(/[()（）\s]/g, '')})` : ''}`,
                }]
            : []),
        ...reviewerGroups.flatMap(group => group.options.map(option => ({
            value: option.key,
            label: option.label,
            detail: option.detail,
            group: group.providerName,
        }))),
    ], [catalogReady, currentInCatalog, currentReviewer, currentReviewerKey, reviewerGroups, t]);
    const reviewerNotice = catalogBusy
        ? 'smartReviewerCatalogLoading'
        : !catalogReady
            ? 'smartReviewerCatalogUnavailable'
            : !allReviewers.length
                ? 'smartReviewerNoOptions'
                : !currentReviewer
                    ? 'smartReviewerRequired'
                    : undefined;
    const showDisclosure = legacy && pendingMode !== undefined && !disabled;
    React.useLayoutEffect(() => { if (showDisclosure)
        disclosure.current?.focus(); }, [showDisclosure]);
    function changeMode(nextMode, confirmedLegacy = false) {
        if (disabled)
            return;
        if (legacy && !confirmedLegacy) {
            setPendingMode(nextMode);
            return;
        }
        const remembered = nextMode === 'smart' && !legacy ? lastReviewer.current : undefined;
        const next = stageRoutingMode(draft, nextMode, confirmedLegacy, remembered);
        if (!next)
            return;
        setPendingMode(undefined);
        onEdit(next);
        onStaged?.(draft, next);
    }
    function cancelModeConfirmation() {
        if (pendingMode) {
            (modeInputs.current[pendingMode] ?? toggleButton.current)?.focus();
        }
        setPendingMode(undefined);
    }
    function handleReviewerSelect(nextKey) {
        if (disabled || !smart)
            return;
        if (!nextKey) {
            lastReviewer.current = undefined;
            const next = stageSmartReviewer(draft, undefined, true);
            if (next)
                onEdit(next);
            return;
        }
        const picked = allReviewers.find(r => r.key === nextKey);
        const route = picked
            ? { provider: picked.provider, model: picked.model }
            : currentReviewer && nextKey === currentReviewerKey
                ? { provider: currentReviewer.provider, model: currentReviewer.model }
                : undefined;
        if (!route)
            return;
        lastReviewer.current = route;
        const next = stageSmartReviewer(draft, route, true);
        if (next)
            onEdit(next);
    }
    const priorityOptions = ['balanced', 'quality', 'speed', ...(priority === 'cost' ? ['cost'] : [])];
    return (_jsxs("section", { className: `dtr-card dtr-smart-card${isSmart ? ' dtr-smart-card-active' : ''}`, "aria-labelledby": `${panel}-title`, children: [_jsxs("div", { className: "dtr-smart-header", children: [_jsxs("div", { className: "dtr-smart-header-copy", children: [_jsxs("div", { className: "dtr-inline dtr-smart-title-row", children: [_jsx("h3", { id: `${panel}-title`, children: t('routingModeLegend') }), isSmart && (_jsx("span", { className: `dtr-pill ${currentReviewer ? 'dtr-pill-success' : 'dtr-pill-warn'}`, children: currentReviewer ? t('smartReviewerConfigured') : t('smartReviewerNotConfigured') })), legacy && _jsx("span", { className: "dtr-pill dtr-pill-warn", children: t('legacyMode') })] }), _jsx("p", { className: "dtr-muted", children: legacy
                                    ? t('legacyStrictPolicy')
                                    : isSmart
                                        ? t('routingModeSmartHint')
                                        : t('routingModeFixedHint') })] }), !legacy ? (_jsxs("div", { className: "dtr-smart-toggle-wrap", children: [_jsx("span", { children: t('smartToggleLabel') }), _jsx("button", { ref: toggleButton, type: "button", role: "switch", "aria-checked": isSmart, "aria-label": t('smartToggleLabel'), className: "dtr-switch dtr-switch-lg", disabled: disabled, onClick: () => changeMode(isSmart ? 'fixed' : 'smart') })] })) : (!editingLegacy && (_jsx("button", { type: "button", disabled: disabled, onClick: () => setEditingLegacy(true), children: t('changeLegacyMode') })))] }), legacy && (_jsx("div", { className: "dtr-smart-legacy-bar", hidden: !editingLegacy, children: _jsx("fieldset", { disabled: disabled || !editingLegacy, "aria-label": t('routingModeLegend'), children: _jsx("div", { className: "dtr-inline", children: ['fixed', 'smart'].map(option => (_jsxs("label", { className: "dtr-check-line", children: [_jsx("input", { type: "radio", name: `${panel}-mode`, value: option, checked: (pendingMode ?? mode) === option, ref: element => { modeInputs.current[option] = element; }, onChange: () => changeMode(option) }), _jsx("span", { children: _jsx("strong", { children: t(option === 'fixed' ? 'routingModeFixed' : 'routingModeSmart') }) })] }, option))) }) }) })), showDisclosure && (_jsxs("section", { className: "dtr-dialog", "aria-labelledby": `${panel}-confirmation`, tabIndex: -1, ref: disclosure, onKeyDown: event => {
                    if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        event.stopPropagation();
                        cancelModeConfirmation();
                    }
                }, children: [_jsx("h4", { id: `${panel}-confirmation`, children: t('legacySwitchTitle') }), _jsx("p", { children: t(pendingMode === 'fixed' ? 'legacySwitchFixed' : 'legacySwitchSmart') }), _jsxs("div", { className: "dtr-inline", children: [_jsx("button", { type: "button", onClick: cancelModeConfirmation, children: t('cancel') }), _jsx("button", { type: "button", className: "dtr-primary", onClick: () => changeMode(pendingMode, true), children: t('legacySwitchConfirm') })] })] })), formBlock && _jsx("p", { role: "status", className: "dtr-muted dtr-smart-block-note", children: t(formBlock) }), onUndoStaging && (_jsx("div", { className: "dtr-inline", children: _jsx("button", { type: "button", disabled: disabled, onClick: () => { setPendingMode(undefined); onUndoStaging(); }, children: t('activationUndoStaging') }) })), legacy && draft.reviewed && (_jsxs("div", { className: "dtr-smart-body", children: [_jsxs("div", { className: "dtr-smart-controls-grid", children: [_jsxs("div", { className: "dtr-smart-field-block", children: [_jsx("span", { className: "dtr-smart-label", children: t('reviewSelect') }), _jsxs("p", { className: "dtr-smart-static-val", children: [draft.reviewed.reviewer.provider, " / ", draft.reviewed.reviewer.model] })] }), _jsxs("div", { className: "dtr-smart-field-block", children: [_jsx("span", { className: "dtr-smart-label", children: t('preferenceTitle') }), _jsx("p", { className: "dtr-muted", children: t('legacyPreferenceLocked') })] })] }), children] })), !isSmart && !legacy && _jsxs("div", { className: "dtr-smart-field-block dtr-quick-preference", children: [_jsx("span", { id: `${panel}-fixed-pref-label`, className: "dtr-smart-label", children: t('preferenceTitle') }), _jsx("div", { className: "dtr-segmented", role: "radiogroup", "aria-labelledby": `${panel}-fixed-pref-label`, children: priorityOptions.map(value => _jsx("button", { type: "button", role: "radio", "aria-checked": priority === value, disabled: disabled, className: "dtr-seg-btn", onClick: () => onEdit({ ...draft, preference: value }), children: t(PREFERENCE_COPY[value].short) }, value)) })] }), isSmart && smart && (_jsxs("div", { className: "dtr-smart-body", children: [_jsxs("div", { className: "dtr-smart-controls-grid", children: [_jsxs("div", { className: "dtr-smart-field-block", children: [_jsxs("label", { className: "dtr-smart-label", htmlFor: `${panel}-reviewer`, children: [_jsx("span", { children: t('smartReviewerTitle') }), _jsx("span", { className: "dtr-required-mark", "aria-hidden": "true", children: "*" })] }), _jsx(OctopusSelect, { triggerRef: registerReviewer, id: `${panel}-reviewer`, className: `dtr-reviewer-select${!currentReviewer || reviewerInvalid ? ' dtr-field-attention' : ''}`, disabled: disabled || (!catalogReady && !currentReviewer), "aria-required": "true", "aria-invalid": reviewerInvalid || undefined, "aria-describedby": reviewerIssueId ? `${reviewerIssueId} ${panel}-reviewer-hint` : `${panel}-reviewer-hint`, searchPlaceholder: t('searchModels'), emptyText: t('noModels'), minMenuWidth: 280, showDetailInTrigger: true, value: currentReviewerKey, onChange: handleReviewerSelect, options: reviewerOptions }), _jsxs("p", { id: `${panel}-reviewer-hint`, className: `dtr-smart-micro${!currentReviewer ? ' dtr-text-warn' : ' dtr-muted'}`, children: [reviewerNotice && _jsxs(_Fragment, { children: [t(reviewerNotice), " "] }), t('smartReviewerHint')] }), catalogReady && catalog.has('openai-codex') && (_jsx("p", { className: "dtr-smart-micro dtr-muted", children: t('codexReviewerUnavailable') }))] }), _jsxs("div", { className: "dtr-smart-field-block", children: [_jsx("span", { id: `${panel}-pref-label`, className: "dtr-smart-label", children: t('preferenceTitle') }), _jsx("div", { className: "dtr-segmented", role: "radiogroup", "aria-labelledby": `${panel}-pref-label`, children: priorityOptions.map(value => {
                                            const active = priority === value;
                                            return (_jsx("button", { type: "button", role: "radio", "aria-checked": active, disabled: disabled, className: "dtr-seg-btn", onClick: () => onEdit({ ...draft, preference: value }), children: t(PREFERENCE_COPY[value].short) }, value));
                                        }) }), _jsx("p", { className: "dtr-smart-micro dtr-muted", children: t(PREFERENCE_COPY[priority].desc) })] })] }), children] }))] }));
}
//# sourceMappingURL=SmartControls.js.map