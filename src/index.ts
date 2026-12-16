// Cordis plugin entry. Keep this file a thin re-export: host-specific wiring lives
// in adapter/dsh, host-agnostic routing in core, settings UI in ui.
export * from './adapter/dsh/runtime.ts';
export { DELEGATION_MODES, isDelegationMode } from './core/routing-policy.ts';
export type { DelegationMode } from './core/routing-policy.ts';
export * from './core/agent-adapter.ts';
export { AgentAdapterRegistry } from './adapter/agents/registry.ts';
export type { AgentAdapter, LocalAgentExecutionRequest, LocalAgentExecutionResult } from './adapter/agents/types.ts';
export { createOpenCodeAdapter } from './adapter/agents/opencode-adapter.ts';
export { createCodexAdapter } from './adapter/agents/codex-adapter.ts';
export { createEmbeddedAgyAdapter } from './adapter/agents/agy-adapter.ts';
export { createGenericAcpAdapter } from './adapter/agents/generic-acp-adapter.ts';
export { GENERIC_ACP_TEMPLATES, parseGenericAcpAgents, type GenericAcpAgentConfig, type GenericAcpTemplate } from './core/generic-acp.ts';
