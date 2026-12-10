import { endpointRank, resolveScenarioEffort } from "./scenario-routing.js";
import { z } from 'zod';
import { isBuiltinId } from "./categories.js";
export const workloads = ['general', 'repository-code', 'terminal', 'visual', 'prose'];
export const focuses = ['none', 'interaction', 'creative-direction', 'explanation', 'debugging', 'cross-module', 'verification', 'data-contract', 'discovery'];
const focusPrior = { none: '', interaction: 'visual-engineering', 'creative-direction': 'artistry', explanation: 'writing', debugging: 'debugging', 'cross-module': 'deep', verification: 'verification-automation', 'data-contract': 'backend-data', discovery: 'scout' };
export const scenarioSchema = z.strictObject({
    focus: z.enum(focuses).default('none'),
    workload: z.enum(workloads), depth: z.enum(['routine', 'complex']),
    image: z.boolean().default(false), minContextTokens: z.number().int().min(0).max(10_000_000).default(0),
});
// Exact opaque ids, never a prefix, wildcard, alternate spelling or caller-authored consent.
const exactId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9./:_-]{0,127}$/);
export const requestedTargetSchema = z.strictObject({ provider: exactId, model: exactId, reasoningEffort: exactId.max(48) });
export function tupleKey(card) {
    return JSON.stringify([card.provider, card.model, card.effort]);
}
const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
/** Legacy evidence previews use the same model order and difficulty mapping as dispatch. */
export function rankCandidates(cards, capabilities, policy, category, scenario) {
    const pairs = new Map();
    for (const card of cards) {
        const cap = capabilities.get(tupleKey(card));
        if (!cap || card.retired || !cap.efforts.includes(card.effort)
            || (scenario.image && (!cap.image || card.imageInput === false))
            || scenario.minContextTokens > Math.min(cap.contextTokens ?? 0, card.contextTokens ?? Infinity))
            continue;
        const key = JSON.stringify([card.provider, card.model]);
        const pair = pairs.get(key) ?? [];
        pair.push(card);
        pairs.set(key, pair);
    }
    const results = [...pairs.values()].flatMap(pair => {
        const effort = resolveScenarioEffort(pair.map(c => c.effort), category, scenario.depth);
        const card = pair.find(c => c.effort === effort);
        return card ? [card] : [];
    });
    const order = (card) => endpointRank(category, { channel: 'dsh', provider: card.provider, model: card.model });
    return results.sort((a, b) => order(a) - order(b) || tupleKey(a).localeCompare(tupleKey(b))).map((card, i) => ({ card, priority: policy.priority, fit: 0, token: 'c' + (i + 1), cost: null, seconds: null }));
}
export function reviewerPayload(ranked, category, scenario, priority) {
    // Caller passes only built-in category IDs or 'custom', never custom labels/purpose, the task, code, identifiers, or paths.
    const safe = scenarioSchema.parse({ workload: scenario.workload, depth: scenario.depth, image: scenario.image, focus: scenario.focus, minContextTokens: scenario.minContextTokens });
    return JSON.stringify({ category: isBuiltinId(category) ? category : 'custom', workload: safe.workload, depth: safe.depth, focus: safe.focus, image: safe.image,
        minContextTokens: safe.minContextTokens, priority, nomination: ranked[0]?.token,
        candidates: ranked.map(({ card, token }) => ({ id: token, evidence: card.evidence, summary: card.summary.slice(0, 280),
            capabilities: card.strengths, effort: card.effort, estimatedTaskUsd: card.costUsdPerTask, estimatedTaskSeconds: card.durationSeconds,
            externalBenchmarkNotAccountData: card.benchmark === undefined ? null : { index: card.benchmark.index, coding: card.benchmark.codingPct,
                terminal: card.benchmark.terminalPct, minutes: card.benchmark.minutesPerTask, usd: card.benchmark.usdPerTask } })) });
}
const verdictSchema = z.discriminatedUnion('decision', [z.strictObject({ decision: z.literal('approve') }),
    z.strictObject({ decision: z.literal('switch'), id: z.string().regex(/^c[1-9][0-9]?$/), reason: z.enum(['task-fit', 'speed', 'cost', 'quality']) }),
    z.strictObject({ decision: z.literal('abstain') })]);
export function applyVerdict(text, candidates, category, scenario) {
    if (!candidates.length)
        throw new Error('No qualified candidates; no delegation was started');
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        throw new Error('Invalid reviewer JSON; no delegation was started');
    }
    const result = verdictSchema.safeParse(raw);
    if (!result.success)
        throw new Error('Invalid reviewer response; no delegation was started');
    const verdict = result.data;
    if (verdict.decision === 'abstain')
        throw new Error('Reviewer abstained; no delegation was started');
    const candidate = verdict.decision === 'approve' ? candidates[0] : candidates.find(x => x.token === verdict.id);
    if (!candidate || (verdict.decision === 'switch' && candidate === candidates[0]))
        throw new Error('Reviewer did not select a valid alternative; no delegation was started');
    if (verdict.decision === 'switch')
        throw new Error('The diagnostic probe accepts no alternate route.');
    return { candidate, verdict };
}
//# sourceMappingURL=reviewed-routing.js.map