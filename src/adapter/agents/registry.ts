import { isValidAgentId } from '../../core/agent-adapter.ts';
import { createLegacyAgyAdapter } from './agy-adapter.ts';
import { createCodexAdapter } from './codex-adapter.ts';
import type { AgentAdapter } from './types.ts';

export class AgentAdapterRegistry {
  private readonly listeners = new Set<() => void>();
  private readonly entries = new Map<string, AgentAdapter>();

  constructor(adapters: readonly AgentAdapter[] = [createCodexAdapter(), createLegacyAgyAdapter()]) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: AgentAdapter): void {
    const id = adapter.manifest.id;
    if (!isValidAgentId(id)) throw new TypeError(`Invalid adapter ID: ${id}`);
    if (this.entries.has(id)) throw new TypeError(`Duplicate adapter: ${id}`);
    this.entries.set(id, adapter);
    for (const listener of this.listeners) listener();
  }

  onRegister(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  ids(): string[] { return [...this.entries.keys()]; }

  get(id: string): AgentAdapter {
    const adapter = this.entries.get(id);
    if (!adapter) throw new TypeError(`Unknown adapter: ${id}`);
    return adapter;
  }
}

export interface AdapterOptions {
  adapterRegistry?: AgentAdapterRegistry;
  adapters?: readonly AgentAdapter[];
}

export function resolveAdapterRegistry(options?: AdapterOptions): AgentAdapterRegistry {
  const registry = options?.adapterRegistry ?? new AgentAdapterRegistry();
  for (const adapter of options?.adapters ?? []) registry.register(adapter);
  return registry;
}
