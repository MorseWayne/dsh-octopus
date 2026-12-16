import { catalogId, catalogModel } from './opencode-providers.ts';
import type { LocalAgentModelEntry, LocalAgentStatus } from './local-agents.ts';
import type { RoutingConfig } from './routing-policy.ts';
import { scenarioGroup, scenarioRule, type ScenarioRouteRule } from './scenario-routing.ts';

export const OPENCODE_LOGIN_PATH = 'api/octopus/opencode/native-login';

// The Zen namespace already has anonymous and named routes (including a
// signed-out public fallback). A login must never change what those IDs mean.
export function loginProvider(value: unknown): value is string {
  return catalogId(value) && !/^(opencode|constructor|prototype)$/i.test(value);
}

export function loginModel(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const slash = value.indexOf('/');
  return slash > 0 && loginProvider(value.slice(0, slash)) && catalogModel(value.slice(slash + 1)) &&
    !value.split('/').some(part => /^(constructor|prototype)$/i.test(part));
}

export function nativeLoginModel(row: LocalAgentModelEntry) {
  const meta = row.openCode;
  return meta?.origin === 'native' && meta.anonymous === false && meta.price === 'unknown' &&
    !meta.nativeChat &&
    row.cliModel === undefined && !row.cliModelByEffort && loginModel(row.id);
}

export interface LoginCapabilities {
  model: string;
  image: boolean;
  efforts: string[];
}

export interface NativeLoginStatus {
  capabilities?: LoginCapabilities[];
  enabled: boolean;
  providers: string[];
  models: string[];
}

// Decide from the request, not the UI's potentially still-loading catalog.
// Eligibility and the exact login are checked separately before dispatch.
export function mayUseNativeLogin(agent: string | undefined, model: string | undefined,
  rule: ScenarioRouteRule | undefined, automatic: boolean) {
  if (agent && agent !== 'opencode') return false;
  if (model) return loginModel(model);
  const endpoints = [rule?.primary, rule?.fallback].filter(e => e?.channel === 'local' && e.agent === 'opencode');
  if (endpoints.length) return endpoints.some(e => e?.channel === 'local' && !e.accountId && loginModel(e.model));
  return automatic && (agent === 'opencode' || (!rule?.primary && !rule?.fallback));
}

// A saved endpoint and an explicitly named pair are both billed as
// 'explicit'. Only the former depends on the saved endpoint.
export function loginRouteGuard(config: RoutingConfig, category: string, model: string,
  source: 'named' | 'scenario' | 'automatic' | 'resume', writable: boolean, implicitEffort?: string) {
  const matches = (endpoint: ScenarioRouteRule['primary']) => endpoint?.channel === 'local' &&
    endpoint.agent === 'opencode' && endpoint.model === model && endpoint.accountId === undefined;
  const original = scenarioRule(config.scenarioRoutes, category);
  // Naming a model can still inherit a fixed effort, even without a saved endpoint.
  const inherited = source === 'named' && implicitEffort && implicitEffort !== 'auto' && original?.effort === implicitEffort;
  const slot = matches(original?.primary) ? 'primary' : 'fallback';
  function policy(current: RoutingConfig) {
    const local = current.localAgents;
    const entry = local?.agents.opencode;
    const routes = current.scenarioRoutes;
    const rule = scenarioRule(routes, category);
    const origin = [category, scenarioGroup(category)?.id, '*'].find(key => {
      const row = key && routes?.[key];
      return row && (row.needsLocalTarget || row.primary || row.fallback);
    });
    const endpoint = rule?.[slot];
    if (!local || !entry?.enabled || (source === 'automatic' && !entry.autoParticipate) ||
        (source === 'scenario' && (!origin || !matches(endpoint)))) return;
    // A fallback relies on the primary probe. A saved local endpoint
    // participates independently of the agent's automatic routing preference.
    const primary = source === 'scenario' && slot === 'fallback' ? rule?.primary : undefined;
    const primaryAgent = primary?.channel === 'local' ? local.agents[primary.agent] : undefined;
    return JSON.stringify([
      entry.command, current.behavior, current.custom.find(row => row.id === category),
      current.builtins[category as keyof RoutingConfig['builtins']],
      source === 'scenario' && [origin, slot, endpoint, rule?.effort, primary,
        primaryAgent?.enabled, primaryAgent?.enabled && primaryAgent.command],
      inherited && rule?.effort,
      source === 'automatic' && rule,
      source !== 'resume' && current.effortProfile,
      writable && [local.writePolicy, local.worktreeSharedDirs, local.worktreeSetupCommand, local.worktreeSyncUncommitted],
    ]);
  }
  const expected = policy(config);
  return (current: RoutingConfig) => expected !== undefined && policy(current) === expected;
}

// Shared by the Host and owner UI. A native catalog cannot override a Zen
// model, a legacy binding or a failed CLI handshake.
export function withLoginModels(base: LocalAgentStatus, ids: Iterable<string>,
  register?: (row: LocalAgentModelEntry) => void, capabilities?: readonly LoginCapabilities[], defaultModel?: string): LocalAgentStatus {
  const details = new Map(capabilities?.map(row => [row.model, row]));
  const taken = new Set([...base.models.map(row => row.id), ...(base.accounts ?? []).flatMap(a => a.models ?? [])]);
  const models = base.models.slice();
  for (const id of ids) {
    if (taken.has(id) || !loginModel(id)) continue;
    taken.add(id);
    const detail = details.get(id);
    const row: LocalAgentModelEntry = { id, label: id, efforts: detail?.efforts.slice() ?? [],
      imageInput: !!(base.declared?.image && detail?.image), isDefault: Boolean(defaultModel && id === defaultModel),
      openCode: { origin: 'native', anonymous: false, price: 'unknown',
        ...(base.declared?.httpMcp && { workspaceTool: true }) } };
    register?.(row);
    models.push(row);
  }
  if (models.length === base.models.length) return base;
  if (defaultModel) {
    models.sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
  }
  const { code, error, declared, ...status } = base;
  return { ...status, ...(declared && { declared: base.available ? declared : {
    loadSession: declared.loadSession, resume: false, fork: false, httpMcp: declared.httpMcp, image: declared.image,
  } }), available: true, models };
}
