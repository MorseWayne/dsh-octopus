import { types } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { LazyToolRegistry } from './lazy-tool-registry.ts';
import { CoordinatorRegistry } from './coordinator-preset.ts';
import type { ToolDefinition, ToolStep } from '@deepseek-ai/dsh-tools';

import { hostPackageSources, isCompatibleDshVersion, selectedRoot } from './host-tool-probes.ts';
export { VERIFIED_DSH, isCompatibleDshVersion } from './host-tool-probes.ts';

export interface VerifiedPtcRoot {
  declaredBy(step: ToolStep): boolean;
  bindings(scope?: Agent, toolStep?: ToolStep): readonly ToolDefinition[];
}
export type AuditedRoot = { kind: 'native'; root: object } | { kind: 'ptc'; root: VerifiedPtcRoot };

export interface HostToolCoverage {
  auditedRoot?(agent: Agent): AuditedRoot | undefined;
}
export function hostToolCoverage(ctx: Context): HostToolCoverage {
  const sources = hostPackageSources(ctx);
  function prototypes(pkg: string, key: string): Set<object> {
    const result = new Set<object>();
    for (const req of sources) try {
      if (!isCompatibleDshVersion(req(`${pkg}/package.json`).version)) continue;
      const proto = req(pkg)[key]?.prototype;
      if (proto) result.add(proto);
    } catch { /* optional host package, incompatible version, or distinct module graph */ }
    return result;
  }
  let known: { native: Set<object>; ptc: Set<object> } | undefined;
  function load() {
    return known ??= {
      native: prototypes('@deepseek-ai/dsh-tool-registry-native', 'NativeToolRegistry').add(CoordinatorRegistry.prototype).add(LazyToolRegistry.prototype),
      ptc: prototypes('@deepseek-ai/dsh-tool-registry-ptc', 'PtcToolRegistry'),
    };
  }
  function directInstance(instance: object | undefined, audited: Set<object>): boolean {
    if (!instance || types.isProxy(instance)) return false;
    const proto = Object.getPrototypeOf(instance);
    return audited.has(proto) && !Reflect.ownKeys(instance).some(key => key in proto);
  }
  function auditedRoot(agent: Agent): AuditedRoot | undefined {
    const root = selectedRoot(ctx, agent);
    if (!root) return;
    if (directInstance(root, load().native)) return { kind: 'native', root };
    if (directInstance(root, load().ptc)) return { kind: 'ptc', root: root as VerifiedPtcRoot };
    return undefined;
  }
  return {auditedRoot};
}
