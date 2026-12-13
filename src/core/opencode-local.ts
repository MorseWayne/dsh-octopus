import { OPEN_CODE_LOCAL_ISSUES, type OpenCodeLocalPreview, type OpenCodeLocalProvider } from './local-agent-accounts.ts';

const reserved = /^(?:opencode|constructor|prototype|__proto__)$/i;
const token = /(?:^|[./:_-])(?:sk|ghp|github_pat|bearer)[-_]/i;
export const localProviderId = (value: string) =>
  /^[a-z][a-z0-9_-]{0,47}$/.test(value) && !reserved.test(value) && !token.test(value);

export function localModelId(value: string) {
  // Some OpenAI-compatible catalogs namespace IDs as org/model:variant.
  // They remain a JSON field, never a URL path or command argument.
  const parts = value.split('/');
  return value.length <= 128 && parts.length <= 3 && !token.test(value) && parts.every(part =>
    /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(part) && !reserved.test(part));
}

export function localModelRef(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 177) return false;
  const slash = value.indexOf('/');
  return slash > 0 && localProviderId(value.slice(0, slash)) && localModelId(value.slice(slash + 1));
}

/** Require literal ASCII DNS and one of the static API roots. Never normalize
 * userinfo, port numbers, dot segments, query strings or escaped paths away. */
export function localBaseURL(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 280 || token.test(value)) return false;
  const match = /^https:\/\/([a-z0-9.-]+)(?:\/(?:api\/|openai\/|compatible-mode\/)?v1)?$/.exec(value);
  if (!match || !URL.canParse(value)) return false;
  const host = match[1]!;
  return host === new URL(value).hostname && host.length <= 253 &&
    host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) && !label.startsWith('xn--')) &&
    /\.[a-z]{2,}$/.test(host) && !/\.(?:local|localhost|lan|home|internal|arpa|onion)$/.test(host);
}

export function validLocalProvider(scope: OpenCodeLocalProvider) {
  return typeof scope.provider === 'string' && localProviderId(scope.provider) && localBaseURL(scope.baseURL) &&
    (scope.source === 'config' || scope.source === 'login') &&
    Array.isArray(scope.models) && scope.models.length > 0 && scope.models.length <= 64 &&
    new Set(scope.models).size === scope.models.length &&
    scope.models.every(id => typeof id === 'string' && id.startsWith(scope.provider + '/') &&
      localModelId(id.slice(scope.provider.length + 1)));
}

// Project at both ends of the owner route. Never spread a raw credential
// service record, a config entry, a parser error or a response object.
export function publicProvider({ provider, baseURL, models, source }: OpenCodeLocalProvider): OpenCodeLocalProvider {
  const scope = { provider, baseURL, models, source };
  if (!validLocalProvider(scope)) throw new Error('Invalid OpenCode provider');
  return scope;
}

export function publicPreview(result: OpenCodeLocalPreview): OpenCodeLocalPreview {
  if (!Array.isArray(result?.providers) || result.providers.length > 32 || !Array.isArray(result.issues))
    throw new Error('Invalid OpenCode preview');
  return {
    providers: result.providers.map(row => {
      if (typeof row?.token !== 'string' || !/^[a-f0-9]{48}$/.test(row.token)) throw new Error('Invalid OpenCode preview');
      return { ...publicProvider(row), token: row.token };
    }),
    issues: OPEN_CODE_LOCAL_ISSUES.filter(issue => result.issues.includes(issue)),
  };
}
