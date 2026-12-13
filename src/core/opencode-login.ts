import { catalogId, catalogModel } from './opencode-providers.ts';
import type { LocalAgentModelEntry } from './local-agents.ts';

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
    typeof meta.automatic === 'boolean' && !meta.nativeChat && !row.imageInput && !row.efforts.length &&
    row.cliModel === undefined && !row.cliModelByEffort && loginModel(row.id);
}

export interface NativeLoginStatus {
  enabled: boolean;
  providers: string[];
  automaticProvider?: string;
  models: string[];
}
