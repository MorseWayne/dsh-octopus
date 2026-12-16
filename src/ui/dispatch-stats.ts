import type { LocalAgentRunSnapshot, RouteDecision } from '../core/local-agent-runs.ts';
import type { WorkspaceRequirement } from '../core/local-task-capabilities.ts';

type Reason = RouteDecision['excluded'][number]['reason'] | 'unknown';
function counters() {
  return { fresh: 0, automatic: 0, requested: 0, unknown: 0, completed: 0 };
}

function increment<K>(counts: Map<K, number>, key: K) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

// A fallback's own account exclusions are not evidence against the primary.
// Count a reason once per affected run, even when multiple accounts failed.
function primaryReasons(decision: RouteDecision) {
  const primary = decision.scenario.primary!;
  const reasons = new Set<Reason>();
  for (const row of decision.excluded) {
    if (row.agent !== primary.agent || row.model !== primary.model || row.reason === 'quota-avoided') continue;
    if (primary.accountRef && row.accountRef && primary.accountRef !== row.accountRef) continue;
    if (decision.scenario.fallback?.agent === primary.agent && decision.scenario.fallback.model === primary.model &&
        (!row.accountRef || row.accountRef === decision.scenario.fallback.accountRef)) continue;
    reasons.add(row.reason);
  }
  if (!reasons.size) reasons.add('unknown');
  return reasons;
}

/** Only the latest phase is available. Do not infer first-turn success or acceptance. */
export function dispatchStats(runs: readonly LocalAgentRunSnapshot[]) {
  const latest = new Map<string, LocalAgentRunSnapshot>();
  for (const run of runs) {
    const previous = latest.get(run.runId);
    const turnDelta = (run.turns ?? 1) - (previous?.turns ?? 1);
    if (!previous || turnDelta > 0 || (!turnDelta && run.updatedAt >= previous.updatedAt)) latest.set(run.runId, run);
  }
  const total = counters();
  const agents = new Map<string, ReturnType<typeof counters>>();
  const fallbackReasons = new Map<Reason, number>();
  const missingOperations = new Map<WorkspaceRequirement, number>();
  let resumes = 0, handoffs = 0, withPrimary = 0, primaryHits = 0, fallbacks = 0, missing = 0;
  let running = 0, failed = 0, stopped = 0;
  let incompleteRuns = 0, incompleteFallbacks = 0;
  for (const run of latest.values()) {
    const decision = run.routeDecision?.version === 1 ? run.routeDecision : undefined;
    if (run.sessionArchived || decision?.source === 'maintenance') continue;
    resumes += Math.max(0, (run.turns ?? 1) - 1);
    if (run.handoffFromRunId || decision?.source === 'handoff') { handoffs++; continue; }

    const agent = decision?.chosen.agent ?? run.agent ?? '';
    const row = agents.get(agent) ?? counters();
    agents.set(agent, row);
    const method = !decision ? 'unknown' : decision.selectionMode === 'requested-once' || decision.requested.length
      ? 'requested' : 'automatic';
    for (const counter of [total, row]) {
      counter.fresh++;
      counter[method]++;
      if (run.phase === 'completed') counter.completed++;
    }
    if (run.phase === 'failed') failed++;
    else if (run.phase === 'killed') stopped++;
    else if (run.phase !== 'completed') running++;

    if (!decision || method !== 'automatic') continue;
    // The selected endpoint survives truncation. Only exclusion-derived counts are partial.
    if (decision.excludedOmitted > 0) incompleteRuns++;
    if (decision.scenario.primary) {
      withPrimary++;
      if (decision.selectionMode === 'scenario-primary') primaryHits++;
      if (decision.selectionMode === 'scenario-fallback') {
        fallbacks++;
        if (decision.excludedOmitted > 0) incompleteFallbacks++;
        for (const reason of primaryReasons(decision)) increment(fallbackReasons, reason);
      }
    }
    const gaps = decision.excluded.filter(row => row.reason === 'missing-capability');
    if (gaps.length) missing++;
    for (const operation of new Set(gaps.flatMap(row => row.missingOperations ?? []))) increment(missingOperations, operation);
  }
  return { total, agents: [...agents].sort(([a], [b]) => a.localeCompare(b)), resumes, handoffs,
    running, failed, stopped, withPrimary, primaryHits, fallbacks, fallbackReasons, missing, missingOperations,
    incompleteRuns, incompleteFallbacks };
}
