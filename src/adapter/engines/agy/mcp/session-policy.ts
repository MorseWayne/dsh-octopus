import { isCoordinatorTool } from '../../../../core/coordinator.ts'
import { resolveEffectiveMcpToolPolicy, type EffectiveMcpToolPolicy } from '../../../../core/agy-mcp-tool-policy.ts'

// Coordinator eligibility comes from the current DSH step. Regular AGY routing stays separate.
const coordinatorPolicy: EffectiveMcpToolPolicy = {
  ...resolveEffectiveMcpToolPolicy(),
  coordinatorTool: isCoordinatorTool,
}

export function coordinatorMcpPolicy(display: NonNullable<EffectiveMcpToolPolicy['coordinatorDisplay']>) {
  return { ...coordinatorPolicy, coordinatorDisplay: display }
}

export function sessionMcpPolicy(standard: EffectiveMcpToolPolicy, coordinator?: boolean): EffectiveMcpToolPolicy {
  return coordinator ? coordinatorPolicy : standard
}
