import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { routingEditorMode, stageRoutingMode, stageSmartReviewer } from "./activation-draft.js";
import { possibleReviewer, sameReviewerRoute } from "./activation-request.js";
const reviewerKey = ({ provider, model }) => JSON.stringify([provider, model]);
export function SmartControls({ t, draft, catalog, catalogReady, catalogBusy, formBlock, onEdit, onStaged, onUndoStaging, children }) {
    const mode = routingEditorMode(draft);
    const legacy = mode === 'legacy-reviewed';
    const smart = draft.smart;
    const priority = draft.reviewed?.priority ?? draft.preference ?? 'balanced';
    const disabled = formBlock !== undefined;
    const panel = React.useId();
    const [editingLegacy, setEditingLegacy] = React.useState(false);
    const [pendingMode, setPendingMode] = React.useState();
    const [choice, setChoice] = React.useState(smart?.reviewer ? reviewerKey(smart.reviewer) : '');
    const [consent, setConsent] = React.useState(false);
    const disclosure = React.useRef(null);
    const modeInputs = React.useRef({});
    const reviewerSelect = React.useRef(null);
    const reviewers = catalogReady ? [...catalog.values()].filter(p => !p.failed && possibleReviewer(p.id))
        .flatMap(p => [...p.models.keys()].map(model => ({ provider: p.id, model, key: reviewerKey({ provider: p.id, model }) }))) : [];
    const selected = reviewers.find(r => r.key === choice);
    const candidateChosen = selected !== undefined && !sameReviewerRoute(selected, smart?.reviewer);
    const reviewerStatus = catalogBusy ? 'smartReviewerCatalogLoading' : !catalogReady ? 'smartReviewerCatalogUnavailable'
        : !reviewers.length ? 'smartReviewerNoOptions' : candidateChosen ? 'smartReviewerStagedPending' : undefined;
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
        const next = stageRoutingMode(draft, nextMode, confirmedLegacy);
        if (!next)
            return;
        setPendingMode(undefined);
        setChoice('');
        setConsent(false);
        onEdit(next);
        onStaged?.(draft, next);
    }
    function cancelModeConfirmation() {
        if (pendingMode)
            modeInputs.current[pendingMode]?.focus();
        setPendingMode(undefined);
    }
    function changeReviewer(reviewer) {
        if (disabled)
            return;
        const next = stageSmartReviewer(draft, reviewer, consent);
        if (!next)
            return;
        setConsent(false);
        setChoice(reviewer ? reviewerKey(reviewer) : '');
        onEdit(next);
        reviewerSelect.current?.focus();
    }
    return _jsxs(_Fragment, { children: [_jsxs("section", { className: "dtr-section", children: [_jsx("h3", { children: t('routingModeLegend') }), legacy && !editingLegacy && _jsx("button", { type: "button", disabled: disabled, onClick: () => setEditingLegacy(true), children: t('changeLegacyMode') }), _jsx("fieldset", { hidden: legacy && !editingLegacy, disabled: disabled || (legacy && !editingLegacy), "aria-label": t('routingModeLegend'), children: _jsx("div", { className: "dtr-inline", children: ['fixed', 'smart'].map(option => _jsxs("label", { className: "dtr-check-line", children: [_jsx("input", { type: "radio", name: `${panel}-mode`, value: option, checked: (pendingMode ?? mode) === option, ref: element => { modeInputs.current[option] = element; }, onChange: () => changeMode(option) }), _jsxs("span", { children: [_jsx("strong", { children: t(option === 'fixed' ? 'routingModeFixed' : 'routingModeSmart') }), _jsx("br", {}), t(option === 'fixed' ? 'routingModeFixedHint' : 'routingModeSmartHint')] })] }, option)) }) }), _jsx("p", { className: "dtr-muted", children: t('routingBindingsRetained') }), formBlock && _jsx("p", { role: "status", className: "dtr-muted", children: t(formBlock) }), legacy && _jsx("p", { role: "status", className: "dtr-warning", children: t('legacyStrictPolicy') }), showDisclosure && _jsxs("section", { className: "dtr-dialog", "aria-labelledby": `${panel}-confirmation`, tabIndex: -1, ref: disclosure, onKeyDown: event => {
                            if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                                event.preventDefault();
                                event.stopPropagation();
                                cancelModeConfirmation();
                            }
                        }, children: [_jsx("h4", { id: `${panel}-confirmation`, children: t('legacySwitchTitle') }), _jsx("p", { children: t(pendingMode === 'fixed' ? 'legacySwitchFixed' : 'legacySwitchSmart') }), _jsxs("div", { className: "dtr-inline", children: [_jsx("button", { type: "button", onClick: cancelModeConfirmation, children: t('cancel') }), _jsx("button", { type: "button", className: "dtr-primary", onClick: () => changeMode(pendingMode, true), children: t('legacySwitchConfirm') })] })] }), onUndoStaging && _jsx("button", { type: "button", disabled: disabled, onClick: () => {
                            setPendingMode(undefined);
                            setConsent(false);
                            setChoice('');
                            onUndoStaging();
                        }, children: t('activationUndoStaging') })] }), children, (smart || legacy) && _jsxs("details", { className: "dtr-section dtr-fold", children: [_jsxs("summary", { children: [t('preferenceTitle'), " \u00B7 ", t(priority === 'speed' ? 'reviewSpeed' : priority === 'quality' ? 'reviewQuality' : priority === 'cost' ? 'reviewCost' : 'reviewBalanced')] }), _jsx("p", { className: "dtr-muted", children: t(legacy ? 'legacyPreferenceLocked' : 'preferenceHint') }), _jsxs("label", { className: "dtr-field", children: [t('reviewPolicy'), _jsx("select", { disabled: disabled || legacy, value: priority, onChange: event => {
                                    onEdit({ ...draft, preference: event.currentTarget.value });
                                }, children: ['balanced', 'speed', 'quality', ...(priority === 'cost' ? ['cost'] : [])].map(value => _jsx("option", { value: value, children: t(value === 'speed' ? 'reviewSpeed' : value === 'quality' ? 'reviewQuality' : value === 'cost' ? 'reviewCost' : 'reviewBalanced') }, value)) })] })] }), legacy && draft.reviewed && _jsxs("section", { className: "dtr-section", children: [_jsx("h3", { children: t('reviewTitle') }), _jsxs("p", { children: [t('reviewSelect'), ": ", draft.reviewed.reviewer.provider, " / ", draft.reviewed.reviewer.model] })] }), smart && _jsxs("details", { className: "dtr-section dtr-fold", children: [_jsxs("summary", { children: [t('smartReviewerTitle'), " \u00B7 ", t(smart.reviewer ? 'smartReviewerConfigured' : 'smartReviewerNotConfigured')] }), _jsx("p", { children: t('smartReviewerHint') }), _jsx("p", { className: "dtr-muted", children: t('reviewerRoles') }), catalogReady && catalog.has('openai-codex') && _jsx("p", { className: "dtr-muted", children: t('codexReviewerUnavailable') }), _jsx("p", { role: "status", children: smart.reviewer ? t('smartReviewerDraft', { route: `${smart.reviewer.provider} / ${smart.reviewer.model}` }) : t('smartReviewerNone') }), _jsxs("fieldset", { disabled: disabled, children: [_jsxs("label", { className: "dtr-field", children: [t('reviewSelect'), _jsxs("select", { ref: reviewerSelect, disabled: !catalogReady || !reviewers.length, value: selected ? choice : '', "aria-describedby": reviewerStatus ? `${panel}-reviewer-status` : undefined, onChange: event => { setChoice(event.currentTarget.value); setConsent(false); }, children: [_jsx("option", { value: "", children: t('reviewOff') }), reviewers.map(reviewer => _jsxs("option", { value: reviewer.key, children: [reviewer.provider, " / ", reviewer.model] }, reviewer.key))] })] }), reviewerStatus && _jsx("p", { id: `${panel}-reviewer-status`, role: "status", className: "dtr-muted", children: t(reviewerStatus) }), candidateChosen && _jsxs("label", { className: "dtr-check-line", children: [_jsx("input", { type: "checkbox", checked: consent, onChange: event => setConsent(event.currentTarget.checked) }), _jsx("span", { children: t('smartReviewerConsent') })] }), _jsxs("div", { className: "dtr-inline", children: [candidateChosen && _jsx("button", { type: "button", disabled: !consent, onClick: () => changeReviewer(selected), children: t('smartReviewerApply') }), smart.reviewer && _jsx("button", { type: "button", onClick: () => changeReviewer(undefined), children: t('smartReviewerRemove') })] })] })] })] });
}
//# sourceMappingURL=SmartControls.js.map