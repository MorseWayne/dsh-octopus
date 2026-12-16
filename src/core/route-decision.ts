import { z } from 'zod';
import type { LocalAgentSelectionResult, LocalAgentWritePolicy, TaskConstraints } from './local-agents.ts';
import { shellWorkspaceOperations } from './local-task-capabilities.ts';
import { workloads, type Scenario } from './reviewed-routing.ts';
import { scenarioDifficulty, type Difficulty, type RouteEndpoint, type ScenarioRouteRule } from './scenario-routing.ts';

const pins = ['agent', 'model', 'accountId', 'effort', 'fast'] as const;
const capabilities = [
  'requiresWorktree', 'requiresResume', 'requiresStrictReadOnly', 'requiresShell', 'requiresDirectoryListing',
  'requiresWorkspaceSearch', 'requiresImage', 'requiresImageAttachment', 'requiresAdditionalReadRoots',
  'requiresMcpBridge', 'requireFreeOpenCode', 'requireAutomaticNativeOpenCode',
] as const satisfies readonly (keyof TaskConstraints)[];
const id = z.string().min(1).max(512);
const accountRef = z.int().positive().optional();
const endpoint = z.object({ agent: id, model: id, accountRef });
const maxExclusions = 24;

// Run creation evidence only. Never use this projection as authority for another turn.
// accountRef numbers are local to one decision. Never copy labels, raw account IDs,
// free-form diagnostics, configuration JSON, paths or prompt content into this record.
const schema = z.object({
  version: z.literal(1),
  source: z.enum(['coordinator', 'standard', 'workbench', 'handoff', 'maintenance']),
  selectionMode: z.enum(['requested-once', 'scenario-primary', 'scenario-fallback', 'exception-category',
    'exception-agent', 'auto-ranked', 'fallback-default']),
  requested: z.array(z.enum(pins)).max(pins.length),
  configDigest: z.string().regex(/^[0-9a-f]{64}$/),
  category: id,
  // Direct grants may bypass scenario evaluation. Do not invent its inputs.
  workload: z.enum(workloads).optional(),
  depth: z.enum(['routine', 'complex']).optional(),
  difficulty: z.enum(['light', 'standard', 'heavy']).optional(),
  constraints: z.array(z.enum(capabilities)).max(capabilities.length),
  writeBoundary: z.enum(['read-only', 'worktree', 'workspace-write']),
  scenario: z.object({
    primary: endpoint.optional(), fallback: endpoint.optional(), effort: id.optional(), needsLocalTarget: z.literal(true).optional(),
  }),
  basis: z.enum(['uncovered', 'no-data', 'insufficient', 'close', 'benchmark', 'configured', 'preset', 'dsh']).optional(),
  chosen: endpoint.extend({ effort: id.optional(), unavailableEffort: id.optional(), accountPinned: z.boolean() }),
  excluded: z.array(z.object({
    agent: id, model: id.optional(), accountRef,
    missingOperations: z.array(z.enum(shellWorkspaceOperations)).max(shellWorkspaceOperations.length).optional(),
    reason: z.enum(['disabled', 'unavailable', 'missing-capability', 'account-mismatch', 'account-exhausted',
      'quota-avoided', 'model-mismatch', 'account-unsupported']),
  })).max(maxExclusions),
  excludedOmitted: z.int().nonnegative(),
});

export type RouteDecision = z.infer<typeof schema>;

export function readRouteDecision(value: unknown): RouteDecision | undefined {
  return schema.safeParse(value).data;
}

export function captureRouteDecision(input: {
  source: RouteDecision['source'];
  configDigest: string;
  category: string;
  rule: ScenarioRouteRule | undefined;
  scenario: Partial<Pick<Scenario, 'workload' | 'depth'>>;
  difficulty?: Difficulty | undefined;
  constraints?: TaskConstraints;
  writeBoundary: LocalAgentWritePolicy;
  request: Partial<Record<typeof pins[number], unknown>>;
} & ({ selection: LocalAgentSelectionResult; direct?: never } |
  { direct: { agent: string; model: string }; selection?: LocalAgentSelectionResult })): RouteDecision {
  const { source, configDigest, rule, category, scenario: { workload, depth }, selection, writeBoundary } = input;
  const requested = pins.filter(key => input.request[key] !== undefined);
  const refs = new Map<string, number>();
  function account(row: { agent: string; accountId?: string }) {
    if (!row.accountId) return {};
    const key = JSON.stringify([row.agent, row.accountId]);
    if (!refs.has(key)) refs.set(key, refs.size + 1);
    return { accountRef: refs.get(key)! };
  }
  function target(row?: RouteEndpoint) {
    if (row?.channel === 'local') return { agent: row.agent, model: row.model, ...account(row) };
  }
  const primary = target(rule?.primary), fallback = target(rule?.fallback);
  const chosen: Pick<LocalAgentSelectionResult['explanation']['chosen'], 'agent' | 'model' | 'effort' | 'accountId' | 'unavailableEffort'> =
    input.direct ?? input.selection.explanation.chosen;
  const excluded = selection?.explanation.excluded ?? [];
  const difficulty = input.difficulty ?? (!input.direct && depth && scenarioDifficulty(category, depth));
  return {
    version: 1, source, configDigest, category, writeBoundary,
    ...(workload && { workload }), ...(depth && { depth }), ...(difficulty && { difficulty }),
    constraints: capabilities.filter(key => input.constraints?.[key] === true),
    selectionMode: input.direct || requested.length ? 'requested-once' : input.selection.selectionMode, requested,
    scenario: { ...(primary && { primary }), ...(fallback && { fallback }), ...(rule?.effort && { effort: rule.effort }),
      ...(rule?.needsLocalTarget && { needsLocalTarget: true }) },
    ...(selection?.basis && { basis: selection.basis }),
    chosen: { agent: chosen.agent, model: chosen.model, ...account(chosen), accountPinned: !!selection?.accountPinned,
      ...(chosen.effort && { effort: chosen.effort }), ...(chosen.unavailableEffort && { unavailableEffort: chosen.unavailableEffort }) },
    excluded: excluded.slice(0, maxExclusions).map(row => ({
      agent: row.agent, ...(row.model && { model: row.model }), ...account(row), reason: row.reason,
      ...(row.reason === 'missing-capability' && row.missingOperations?.length && { missingOperations: [...row.missingOperations] }),
    })),
    excludedOmitted: Math.max(0, excluded.length - maxExclusions),
  };
}
