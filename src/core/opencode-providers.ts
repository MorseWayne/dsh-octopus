import { nativeTextModel, nativeNonce, resemblesNativeSecret } from './opencode-native-text.ts';

// A one-shot display result. Deliberately neither a LocalAgentStatus nor a list
// of LocalAgentModelEntry objects. There is no target, account or grant here.
export const OPENCODE_PROVIDERS_PATH = 'api/octopus/opencode/providers';
export const providerLimit = 512;
export const modelLimit = 8192;
export const connectionLimit = 256;

// OpenCode reports these for its own Console workspace, not for arbitrary
// signed-in providers. Do not turn this summary into per-model eligibility.
export const goWindows = ['rolling', 'weekly', 'monthly'] as const;
export interface ConsoleUsage {
  budgets: number;
  reached: number;
  go?: Record<typeof goWindows[number], { percent: number; limited: boolean; resetsAt: number }>;
}

export function publicUsage(value: ConsoleUsage | null): ConsoleUsage | null {
  if (value === null) return null;
  const { budgets, reached, go } = value;
  check(Number.isSafeInteger(budgets) && budgets >= 0 && budgets <= 1024 &&
    Number.isSafeInteger(reached) && reached >= 0 && reached <= budgets);
  const result: ConsoleUsage = { budgets, reached };
  if (go !== undefined) {
    const meter = (key: typeof goWindows[number]) => {
      const { percent, limited, resetsAt } = go[key];
      check(Number.isFinite(percent) && percent >= 0 && percent <= 100 && typeof limited === 'boolean' &&
        Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8.64e15);
      return { percent, limited, resetsAt };
    };
    result.go = { rolling: meter('rolling'), weekly: meter('weekly'), monthly: meter('monthly') };
  }
  return result;
}

export interface ProviderSnapshot {
  partial: boolean;
  /** The saved Host switch gates text only. Discovery remains independent. */
  textEnabled?: boolean;
  sources: {
    integration: string;
    oauth: number;
    keys: number;
    env: number;
    needsAuth?: number;
    providers: string[];
    models: {
      ref: string;
      /** Opaque reference for requesting a text review. Cannot authorize sending. */
      textOffer?: string;
      enabled: boolean;
      text: boolean;
      image: boolean;
      tools: boolean;
      reasoning: boolean;
    }[];
  }[];
}

// Only catalog identifiers are displayable. Never fall back to display names,
// upstream model mappings, connection labels or settings.
const sensitive = /(?:^|[./:_-])(?:sk|gh[pousr]|github_pat|bearer|token|secret|password|api[_-]?key|oauth2?)[_-]|(?:^|\/)(?:AIza|AKIA|eyJ)[a-zA-Z0-9_-]{12,}|[a-zA-Z0-9]{40,}/i;
export function catalogId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value) && !sensitive.test(value) && !resemblesNativeSecret(value);
}
export function catalogModel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 192 && !sensitive.test(value) && !resemblesNativeSecret(value) &&
    value.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9_.:+-]{0,127}$/.test(part));
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid provider snapshot');
}

// Whitelist again at the client boundary. A response from an incompatible
// host cannot add fields or present a model under a different provider.
export type OpenCodeIntegrationMethod =
  | { type: 'key'; label?: string }
  | { type: 'oauth'; id: string; label: string }
  | { type: 'env'; names: string[] };

export interface OpenCodeIntegrationSummary {
  id: string;
  name: string;
  methods: OpenCodeIntegrationMethod[];
  connected: number;
}

export interface OpenCodeCredentialSummary {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  type: 'oauth' | 'key' | 'external';
}

export interface OpenCodeOAuthAttempt {
  attemptID: string;
  url: string;
  instructions: string;
  mode: 'auto' | 'code';
  paste?: boolean;
  expiresAt?: number;
}

export interface OpenCodeOAuthStatus {
  status: 'pending' | 'complete' | 'failed' | 'expired';
  message?: string;
}

export type OpenCodeAuthAction =
  | { action: 'listIntegrations' }
  | { action: 'connectKey'; integrationID: string; key: string; label?: string }
  | { action: 'oauthStart'; integrationID: string; methodID: string; label?: string }
  | { action: 'oauthStatus'; integrationID: string; attemptID: string }
  | { action: 'oauthComplete'; integrationID: string; attemptID: string; code: string }
  | { action: 'oauthCancel'; integrationID: string; attemptID: string }
  | { action: 'listCredentials' }
  | { action: 'activateCredential'; credentialID: string }
  | { action: 'removeCredential'; credentialID: string };

export function publicSnapshot(value: ProviderSnapshot): ProviderSnapshot {
  check(typeof value?.partial === 'boolean' && Array.isArray(value.sources) && value.sources.length <= providerLimit);
  const integrations = new Set<string>(), providers = new Set<string>(), models = new Set<string>();
  const sources = value.sources.map(({ integration, oauth, keys, env, needsAuth = 0, providers: ids, models: rows }) => {
    check(catalogId(integration) && !integrations.has(integration));
    integrations.add(integration);
    check([oauth, keys, env, needsAuth].every(n => Number.isSafeInteger(n) && n >= 0) &&
      oauth + keys + env + needsAuth <= connectionLimit);
    check(Array.isArray(ids) && providers.size + ids.length <= providerLimit);
    for (const id of ids) {
      check(catalogId(id) && !providers.has(id));
      providers.add(id);
    }
    check(Array.isArray(rows) && models.size + rows.length <= modelLimit);
    return { integration, oauth, keys, env, ...(needsAuth && { needsAuth }), providers: ids.slice(), models: rows.map(({ ref, enabled, text, image, tools, reasoning, textOffer }) => {
      check(typeof ref === 'string' && !models.has(ref) && ids.includes(ref.split('/', 1)[0]!) &&
        ref.includes('/') && catalogModel(ref.slice(ref.indexOf('/') + 1)));
      check([enabled, text, image, tools, reasoning].every(flag => typeof flag === 'boolean'));
      models.add(ref);
      const reviewable = value.textEnabled === true && nativeTextModel(ref)?.provider.id === integration &&
        keys > 0 && !oauth && !env && !needsAuth && enabled && text && typeof textOffer === 'string' && nativeNonce.test(textOffer);
      return { ref, enabled, text, image, tools, reasoning, ...(reviewable && { textOffer }) };
    }) };
  });
  return { partial: value.partial, sources,
    ...(typeof value.textEnabled === 'boolean' && { textEnabled: value.textEnabled }) };
}
