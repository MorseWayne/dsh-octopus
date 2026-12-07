import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import { isAgyBundleDisabled } from "./grant-diagnostics.js";
import { selectedModelPairs } from "./pool-selection.js";
function affectedProviders(draft, catalog) {
    const groups = new Map();
    function count(provider, model, use) {
        const group = catalog.get(provider);
        if (group && !group.failed && group.models.has(model))
            return;
        const counts = groups.get(provider) ?? { candidates: 0, fixed: 0 };
        counts[use]++;
        groups.set(provider, counts);
    }
    if (draft.smart || draft.reviewed) {
        for (const row of selectedModelPairs(draft.candidatePool ?? []))
            count(row.provider, row.model, 'candidates');
    }
    if (!draft.reviewed?.useAutomaticPool) {
        const countFixed = (binding) => {
            if (binding.mode === 'explicit')
                count(binding.provider, binding.model, 'fixed');
        };
        if (!draft.smart)
            countFixed(draft.defaultTarget);
        for (const category of [...Object.values(draft.builtins), ...draft.custom]) {
            if (category.enabled)
                countFixed(category.binding);
        }
    }
    return groups;
}
export function ProviderAvailability({ draft, catalog, reader, t }) {
    const groups = React.useMemo(() => affectedProviders(draft, catalog), [draft, catalog]);
    const checkAgy = groups.has('antigravity-acp') && !catalog.has('antigravity-acp');
    const [evidence, setEvidence] = React.useState();
    React.useEffect(() => {
        let current = true;
        setEvidence(undefined);
        if (checkAgy && reader) {
            void isAgyBundleDisabled(reader).then(disabled => {
                if (current && disabled)
                    setEvidence({ catalog, reader });
            });
        }
        return () => { current = false; };
    }, [checkAgy, catalog, reader]);
    if (!groups.size)
        return null;
    return _jsx("ul", { className: "dtr-muted dtr-warning", "aria-label": t('affectedRoutes'), children: [...groups].map(([provider, counts]) => {
            const disabled = provider === 'antigravity-acp' && checkAgy && evidence?.catalog === catalog && evidence.reader === reader;
            const reason = disabled ? t('agyDisabled') : catalog.get(provider)?.failed ? t('providerCatalogFailed') : t('modelsNotListed');
            const affected = [
                counts.candidates > 0 && t('affectedCandidates', { count: counts.candidates }),
                counts.fixed > 0 && t('affectedFixed', { count: counts.fixed }),
            ].filter(Boolean).join(' · ');
            return _jsxs("li", { children: [_jsx("strong", { children: provider }), " \u2014 ", reason, " (", affected, ")"] }, provider);
        }) });
}
//# sourceMappingURL=ProviderAvailability.js.map