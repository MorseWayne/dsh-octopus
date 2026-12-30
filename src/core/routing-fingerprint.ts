import { BUILTINS, BUILTIN_IDS } from './categories.ts';
import type { ParsedRoutingConfig } from './routing-policy.ts';

export function compareCategoryIds(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Internal canonical representation of an already parsed configuration. */
export function fingerprintNormalized(config: ParsedRoutingConfig): string {
  const local = config.localAgents;
  const extraIds = local ? Object.keys(local.agents).filter(id => id !== 'codex' && id !== 'agy').sort() : [];
  const localAgents = local && extraIds.length ? { ...local, agents: Object.fromEntries(
    ['codex', 'agy', ...extraIds].map(id => [id, local.agents[id]])) } : local;
  return JSON.stringify({
    version: config.version, defaultTarget: config.defaultTarget, behavior: config.behavior,
    // A new opt-in category with no override must not change a saved V3 policy's digest.
    // Keep disabled categories with a dormant binding: editing it is still a real change.
    builtins: BUILTIN_IDS.filter(id => BUILTINS[id].defaultEnabled || config.builtins[id] !== undefined)
      .map(id => [id, config.builtins[id]?.enabled ?? BUILTINS[id].defaultEnabled, config.builtins[id]?.binding ?? { mode: 'default' }]),
    custom: [...config.custom].sort(compareCategoryIds), historyLimit: config.historyLimit,
    ...(config.reviewed === undefined ? {} : { reviewed: config.reviewed }),
    ...(config.smart === undefined ? {} : { smart: config.smart }),
    ...(config.preference === undefined ? {} : { preference: config.preference }),
    ...(config.candidatePool === undefined ? {} : { candidatePool: config.candidatePool }),
    ...(config.scenarioRoutes && { scenarioRoutes: config.scenarioRoutes }),
    ...(config.profiles && { profiles: Object.fromEntries(Object.entries(config.profiles).sort(([a], [b]) => a.localeCompare(b))) }),
    ...(config.effortProfile && { effortProfile: config.effortProfile }),
    ...(localAgents === undefined ? {} : { localAgents }),
  });
}
