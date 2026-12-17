import { isValidAgentId } from '../../core/agent-adapter.ts';
import { createCodexAdapter } from './codex-adapter.ts';
import type { AgentAdapter } from './types.ts';

export class AgentAdapterRegistry {
  private readonly listeners = new Set<() => void>();
  private readonly entries = new Map<string, AgentAdapter>();

  constructor(adapters: readonly AgentAdapter[] = [createCodexAdapter()]) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: AgentAdapter): void {
    const id = adapter.manifest.id;
    if (!isValidAgentId(id)) throw new TypeError(`Invalid adapter ID: ${id}`);
    if (this.entries.has(id)) throw new TypeError(`Duplicate adapter: ${id}`);
    this.entries.set(id, adapter);
    for (const listener of this.listeners) listener();
  }

  unregister(id: string): boolean {
    if (!this.entries.delete(id)) return false;
    for (const listener of this.listeners) listener();
    return true;
  }

  /**
   * Atomically synchronizes a managed set of dynamic adapters (e.g. user-configured
   * Generic ACP CLIs) without disturbing built-in or externally registered adapters.
   */
  syncManaged(managedIds: Set<string>, nextAdapters: readonly AgentAdapter[]): boolean {
    let changed = false;
    const nextIds = new Set(nextAdapters.map(a => a.manifest.id));
    for (const oldId of [...managedIds]) {
      if (!nextIds.has(oldId)) {
        if (this.entries.delete(oldId)) changed = true;
        managedIds.delete(oldId);
      }
    }
    for (const adapter of nextAdapters) {
      const id = adapter.manifest.id;
      if (!isValidAgentId(id)) throw new TypeError(`Invalid adapter ID: ${id}`);
      if (this.entries.has(id) && !managedIds.has(id)) {
        // Never overwrite a built-in or externally registered adapter.
        continue;
      }
      if (this.entries.get(id) === adapter) {
        managedIds.add(id);
        continue;
      }
      this.entries.set(id, adapter);
      managedIds.add(id);
      changed = true;
    }
    if (changed) {
      for (const listener of this.listeners) listener();
    }
    return changed;
  }

  onRegister(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  ids(): string[] { return [...this.entries.keys()]; }

  manifest(id: string) {
    const adapter = this.entries.get(id);
    const manifest = adapter?.manifest;
    // Older account-backed AGY registrations indicate the child-session contract through requiresParent.
    if (manifest && id === 'agy' && !manifest.executionBoundary && adapter.requiresParent)
      return { ...manifest, executionBoundary: 'confined' as const };
    return manifest;
  }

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
