import { catalogId, catalogModel } from './opencode-providers.ts';
import type { LocalAgentModelEntry, LocalAgentStatus } from './local-agents.ts';
import type { ScenarioRouteRule } from './scenario-routing.ts';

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
    !meta.nativeChat && !row.imageInput && !row.efforts.length &&
    row.cliModel === undefined && !row.cliModelByEffort && loginModel(row.id);
}

export interface NativeLoginStatus {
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

// Shared by the Host and owner UI. A native catalog cannot override a Zen
// model, a legacy binding or a failed CLI handshake.
export function withLoginModels(base: LocalAgentStatus, ids: Iterable<string>,
  register?: (row: LocalAgentModelEntry) => void): LocalAgentStatus {
  const taken = new Set([...base.models.map(row => row.id), ...(base.accounts ?? []).flatMap(a => a.models ?? [])]);
  const models = base.models.slice();
  for (const id of ids) {
    if (taken.has(id) || !loginModel(id)) continue;
    taken.add(id);
    const row: LocalAgentModelEntry = { id, label: id, efforts: [], imageInput: false, isDefault: false,
      openCode: { origin: 'native', anonymous: false, price: 'unknown' } };
    register?.(row);
    models.push(row);
  }
  if (models.length === base.models.length) return base;
  const { code, error, declared, ...status } = base;
  return { ...status, ...(declared && { declared: base.available ? declared : {
    loadSession: declared.loadSession, resume: false, fork: false, httpMcp: false, image: false,
  } }), available: true, models };
}
