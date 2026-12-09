// Cordis plugin entry. Keep this file a thin re-export: host-specific wiring lives
// in adapter/dsh, host-agnostic routing in core, settings UI in ui.
export * from "./adapter/dsh/runtime.js";
export { DELEGATION_MODES, isDelegationMode } from "./core/routing-policy.js";
export * from "./core/agent-adapter.js";
export { AgentAdapterRegistry } from "./adapter/agents/registry.js";
export { createCodexAdapter } from "./adapter/agents/codex-adapter.js";
export { createLegacyAgyAdapter, createEmbeddedAgyAdapter } from "./adapter/agents/agy-adapter.js";
//# sourceMappingURL=index.js.map