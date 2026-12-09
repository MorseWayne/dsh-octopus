import { PROVIDER_ID } from "../../../../core/agy-types.js";
import { pruneAgyReadHistory } from "./read-history-prune.js";
// pre-step precedes request/header: the previous header is not proof of this step's tool set.
// The step captured by the host immediately before pre-step pins exact tool identities.
export function createReadHistoryGate(options, prune = pruneAgyReadHistory) {
    const declared = new WeakMap();
    const warned = new WeakSet();
    return {
        observe(c) {
            if (!c.agent)
                return;
            declared.delete(c.agent);
            if (c.scope === c.agent && c.session === c.agent.session && c.signal && !c.signal.aborted &&
                c.modelSelection?.provider === PROVIDER_ID && c.toolStep?.agent === c.agent && typeof c.toolStep.declares === 'function' &&
                c.toolStep.declares(options.mirror) && c.toolStep.declares(options.reader)) {
                declared.set(c.agent, { signal: c.signal, route: c.modelSelection });
            }
        },
        async before({ agent, signal, modelSelection }) {
            const proof = declared.get(agent);
            declared.delete(agent);
            if (!proof || signal.aborted || proof.signal !== signal || proof.route !== modelSelection)
                return;
            try {
                const previous = agent.session.requestHeader?.()?.config;
                if (previous?.provider !== PROVIDER_ID || previous.model !== modelSelection.model)
                    return;
                const bridge = options.bridge(agent, modelSelection.model);
                const meter = agent.ctx?.get('tokenMeter');
                const ready = () => !signal.aborted && !!bridge && bridge === options.bridge(agent, modelSelection.model) && options.toolsStillVisible(agent);
                if (typeof meter?.estimateMessage === 'function' && ready())
                    await prune(agent.session, meter, signal, ready);
            }
            catch {
                // Optimisation is optional: never reject a user turn because history could not be verified.
                if (!signal.aborted && !warned.has(agent)) {
                    warned.add(agent);
                    options.warn();
                }
            }
        },
    };
}
//# sourceMappingURL=read-history-gate.js.map