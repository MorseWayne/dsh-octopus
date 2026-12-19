import { createHash } from 'node:crypto'
import type { CoordinatorBridgePlan } from '../../../../core/agy-mcp-step.ts'
import {
  buildLazyToolCatalogGuidance, DEFAULT_MAX_EAGER_SCHEMA_BYTES,
  type EffectiveMcpToolPolicy,
} from '../../../../core/agy-mcp-tool-policy.ts'
import type { BridgeDisplay } from '../../../../core/lazy-tool-policy.ts'
import type { ToolExposureConfig } from '../../../../core/routing-policy.ts'
import { prepareMcpDeclarations, SchemaBudgetExceeded, type BridgeToolSchema } from './server.ts'
import { coordinatorMcpPolicy } from './session-policy.ts'

type Prepared = ReturnType<typeof prepareMcpDeclarations>
type Overrides = NonNullable<ToolExposureConfig['overrides']>

/** Hash only what tools/list publishes. A change to the lazy index travels in
 * the existing prompt update and does not require replacing the ACP connection. */
export function declarationSignature(prepared: Prepared): string {
  const tools = [...prepared.budgeted.tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex')
}

export function bridgeSummary({ eager, lazy, budgeted }: Prepared, policy: EffectiveMcpToolPolicy): BridgeDisplay {
  const direct = eager.map(t => t.name)
  const published = new Map(budgeted.tools.map(t => [t.name, t]))
  return {
    direct, deferred: lazy.map(t => t.name),
    gateways: budgeted.tools.filter(t => !direct.includes(t.name)).map(t => t.name),
    compressed: eager.filter(t => JSON.stringify(t) !== JSON.stringify(published.get(t.name))).map(t => t.name),
    originalBytes: budgeted.originalEstimatedBytes, estimatedBytes: budgeted.finalEstimatedBytes,
    budget: DEFAULT_MAX_EAGER_SCHEMA_BYTES,
    catalogBytes: Buffer.byteLength(buildLazyToolCatalogGuidance(lazy, undefined, policy) ?? ''),
    conflicts: [],
  }
}

/** Only display preferences prefiltered against the owning registry reach this
 * adapter. A later plugin upgrade may make previously valid pins too large. */
export function planCoordinatorBridge(tools: readonly BridgeToolSchema[], overrides: Overrides = {}):
  CoordinatorBridgePlan & { display: BridgeDisplay } {
  const attempt = (coordinatorDisplay: Overrides) => {
    const policy = coordinatorMcpPolicy(coordinatorDisplay)
    const prepared = prepareMcpDeclarations(tools, policy)
    return { policy, signature: declarationSignature(prepared), display: bridgeSummary(prepared, policy) }
  }
  try { return attempt(overrides) }
  catch (error) {
    if (!(error instanceof SchemaBudgetExceeded)) throw error
    const requested = tools.filter(t => overrides[t.name] === 'direct').map(t => t.name)
    if (!requested.length) throw error
    const fallback = attempt(Object.fromEntries(Object.entries(overrides).filter(([, mode]) => mode === 'deferred')))
    fallback.display.conflicts = requested.filter(name => !fallback.display.direct.includes(name))
    return fallback
  }
}

/** The settings page remains available even if baseline declarations exceed
 * the bridge's hard limit. Live launches keep the strict preflight above. */
export function previewCoordinatorBridge(tools: readonly BridgeToolSchema[], overrides?: Overrides) {
  try { return planCoordinatorBridge(tools, overrides) }
  catch (error) {
    if (!(error instanceof SchemaBudgetExceeded)) throw error
    const display: BridgeDisplay = { direct: [], deferred: [], gateways: [], compressed: [], conflicts: [],
      budget: error.limit, estimatedBytes: error.bytes, originalBytes: error.originalBytes, catalogBytes: 0, unavailable: true }
    return { signature: '', display }
  }
}
