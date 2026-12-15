import { isCoordinatorTool } from '../../../../core/coordinator.ts'
import { resolveEffectiveMcpToolPolicy, type EffectiveMcpToolPolicy } from '../../../../core/agy-mcp-tool-policy.ts'

// The shared allowlist is applied to the current DSH step, never the global registry.
const coordinatorPolicy: EffectiveMcpToolPolicy = {
  ...resolveEffectiveMcpToolPolicy(),
  coordinatorTool: isCoordinatorTool,
}

export function sessionMcpPolicy(standard: EffectiveMcpToolPolicy, coordinator?: boolean): EffectiveMcpToolPolicy {
  return coordinator ? coordinatorPolicy : standard
}
