import { isValidAgentId } from "../../core/agent-adapter.js";
import { createLegacyAgyAdapter } from "./agy-adapter.js";
import { createCodexAdapter } from "./codex-adapter.js";
export class AgentAdapterRegistry {
    listeners = new Set();
    entries = new Map();
    constructor(adapters = [createCodexAdapter(), createLegacyAgyAdapter()]) {
        for (const adapter of adapters)
            this.register(adapter);
    }
    register(adapter) {
        const id = adapter.manifest.id;
        if (!isValidAgentId(id))
            throw new TypeError(`Invalid adapter ID: ${id}`);
        if (this.entries.has(id))
            throw new TypeError(`Duplicate adapter: ${id}`);
        this.entries.set(id, adapter);
        for (const listener of this.listeners)
            listener();
    }
    onRegister(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
    ids() { return [...this.entries.keys()]; }
    get(id) {
        const adapter = this.entries.get(id);
        if (!adapter)
            throw new TypeError(`Unknown adapter: ${id}`);
        return adapter;
    }
}
export function resolveAdapterRegistry(options) {
    const registry = options?.adapterRegistry ?? new AgentAdapterRegistry();
    for (const adapter of options?.adapters ?? [])
        registry.register(adapter);
    return registry;
}
//# sourceMappingURL=registry.js.map