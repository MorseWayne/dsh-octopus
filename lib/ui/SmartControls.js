import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { BUILTINS, isBuiltinId } from "../core/categories.js";
import { possibleReviewer } from "./activation-request.js";
import { boundRows, reviewPlanId, stageAutomatic } from "./activation-draft.js";
export function SmartControls({ t, draft, catalog, blocked, disabled, onEdit, onStaged }) {
    const policy = draft.reviewed, priority = policy?.priority ?? draft.preference ?? 'balanced';
    const [choice, setChoice] = React.useState(policy ? JSON.stringify([policy.reviewer.provider, policy.reviewer.model]) : '');
    const [consent, setConsent] = React.useState(false);
    const [plan, setPlan] = React.useState();
    const previewButton = React.useRef(null);
    const reviewers = [...catalog.values()].filter(p => !p.failed && possibleReviewer(p.id)).flatMap(p => [...p.models.keys()].map(model => ({ provider: p.id, model, key: JSON.stringify([p.id, model]) })));
    const selected = reviewers.find(r => r.key === choice), locks = boundRows(draft), fingerprint = reviewPlanId(draft, choice);
    const ok = !blocked && !disabled && Boolean(selected) && consent;
    const lang = t('language') === 'zh' ? 'zh' : 'en';
    function stage() {
        const next = stageAutomatic(draft, selected, plan, ok);
        if (!next)
            return;
        onEdit(next);
        setPlan(undefined);
        setConsent(false);
        onStaged();
    }
    return _jsxs(_Fragment, { children: [_jsxs("section", { className: "dtr-section", children: [_jsx("h3", { children: t('preferenceTitle') }), _jsx("p", { className: "dtr-muted", children: t('preferenceHint') }), _jsxs("label", { className: "dtr-field", children: [t('reviewPolicy'), _jsx("select", { disabled: disabled, value: priority, onChange: e => { const v = e.currentTarget.value; onEdit({ ...draft, preference: v, ...(policy ? { reviewed: { ...policy, priority: v } } : {}) }); }, children: ['balanced', 'speed', 'quality', ...(priority === 'cost' ? ['cost'] : [])].map(v => _jsx("option", { value: v, children: t(v === 'speed' ? 'reviewSpeed' : v === 'quality' ? 'reviewQuality' : v === 'cost' ? 'reviewCost' : 'reviewBalanced') }, v)) })] })] }), _jsxs("section", { className: "dtr-section", children: [_jsx("h3", { children: t('smartSetup') }), _jsx("p", { children: t('setupHint') }), _jsx("p", { className: "dtr-muted", children: t('reviewerRoles') }), catalog.has('openai-codex') && !possibleReviewer('openai-codex') && _jsx("p", { className: "dtr-muted", children: t('codexReviewerUnavailable') }), policy && _jsxs("div", { className: "dtr-inline", children: [_jsxs("span", { children: [t('reviewSelect'), ": ", policy.reviewer.provider, " / ", policy.reviewer.model] }), _jsx("button", { type: "button", disabled: disabled, onClick: () => { const { reviewed, ...rest } = draft; onEdit({ ...rest, preference: priority }); setPlan(undefined); setConsent(false); }, children: t('restoreRules') })] }), blocked ? _jsx("p", { role: "status", className: "dtr-warning", children: t('profileRisk') }) : _jsxs("fieldset", { disabled: disabled, children: [_jsxs("label", { className: "dtr-field", children: [t('reviewSelect'), _jsxs("select", { value: choice, onChange: e => { setChoice(e.currentTarget.value); setConsent(false); setPlan(undefined); }, children: [_jsx("option", { value: "", children: t('reviewOff') }), reviewers.map(r => _jsxs("option", { value: r.key, children: [r.provider, " / ", r.model] }, r.key))] })] }), _jsxs("label", { className: "dtr-inline", children: [_jsx("input", { type: "checkbox", checked: consent, disabled: !selected, onChange: e => { setConsent(e.currentTarget.checked); setPlan(undefined); } }), t('reviewerConsent')] })] }), _jsx("div", { children: _jsx("button", { type: "button", ref: previewButton, disabled: !ok, onClick: () => setPlan(fingerprint), children: t('reviewMigration') }) }), plan === fingerprint && ok && _jsxs("div", { className: "dtr-dialog", children: [_jsx("h4", { children: t('migrationTitle') }), _jsx("p", { children: locks.length ? t('perCategory', { count: locks.length }) : t('noLocks') }), _jsx("ul", { children: locks.map(r => _jsxs("li", { children: [isBuiltinId(r.id) ? BUILTINS[r.id][lang].name : r.name, ": ", r.target.mode === 'inherit' ? t('inherit') : `${r.target.provider} / ${r.target.model} · ${r.target.reasoningEffort ?? t('modelDefault')}`, " \u2192 ", t('toAuto')] }, r.id)) }), _jsx("p", { children: t('keepOld') }), _jsxs("div", { className: "dtr-inline", children: [_jsx("button", { type: "button", onClick: () => { setPlan(undefined); previewButton.current?.focus(); }, children: t('cancel') }), _jsx("button", { type: "button", onClick: stage, children: t('confirmEnable') })] })] })] }), _jsxs("details", { className: "dtr-section dtr-fold", children: [_jsx("summary", { children: t('singleTitle') }), _jsx("p", { children: t('singleHint') })] })] });
}
//# sourceMappingURL=SmartControls.js.map