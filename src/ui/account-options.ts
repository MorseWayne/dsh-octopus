import { availableModelEfforts, openCodeAnonymous, type AgentAccountStatus, type LocalAgentStatus } from '../core/local-agents.ts';
import { nativeLoginModel } from '../core/opencode-login.ts';
import type { ScenarioRouteRule } from '../core/scenario-routing.ts';

export function isNamed(account: AgentAccountStatus) {
  return !account.implicit && typeof account.accountId === 'string' && !!account.accountId.trim();
}

/** Readiness for the executor is not evidence that the local CLI signed in. */
export function codexReadyChannel(status: LocalAgentStatus | undefined) {
  if (status?.id !== 'codex' || !status.enabled || !status.available || !status.models.length) return;
  if (!status.accounts?.length) return status.signedIn === true ? 'local' : undefined;
  const local = status.accounts.find(a => a.implicit) ?? status.accounts.find(a => !a.accountId);
  const usable = (a: AgentAccountStatus) => a.signedIn === true &&
    (a.quotaState ?? a.quota?.status) !== 'exhausted' && (!a.modelsComplete || !!a.models?.length);
  if (local && usable(local)) return 'local';
  if (status.accounts.some(a => isNamed(a) && usable(a))) return 'managed';
}

export function displayAccount(accountId: string, accounts: readonly AgentAccountStatus[] | undefined, fallback: string) {
  const label = accounts?.find(row => row.accountId === accountId)?.label?.trim();
  const opaque = /^(?:(?:cx|oc)-)?[0-9a-f]{32}$|^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  return label && !opaque.test(label) ? label : opaque.test(accountId) ? fallback : accountId;
}

export function namedOptions(status: LocalAgentStatus, zh: boolean, modelId?: string) {
  if (!status.enabled || !status.available) return [];
  const rows = status.accounts?.filter(account => {
    if (!isNamed(account)) return false;
    if (status.id === 'opencode') return status.models.some(model =>
      !nativeLoginModel(model) &&
      (modelId ? model.id === modelId : model.openCode?.price === 'free' || openCodeAnonymous(model)) &&
      availableModelEfforts(status, model, account.accountId) !== undefined);
    if (account.signedIn !== true && !(account.explicitOnly && account.signedIn === undefined)) return false;
    if ((account.quotaState ?? account.quota?.status) === 'exhausted' && status.manifest?.quotaGranularity !== 'model-group') return false;
    if (!modelId) return true;
    return status.models.some(m => m.id === modelId) && !account.unsupportedModels?.includes(modelId) &&
      (!account.modelsComplete || account.models?.includes(modelId));
  }) ?? [];
  const labels = rows.map(row => displayAccount(row.accountId, rows, zh ? '账号' : 'Account'));
  return rows.map((row, index) => {
    const name = labels[index]!;
    const label = labels.indexOf(name) !== labels.lastIndexOf(name) ? name + ' (' + (index + 1) + ')' : name;
    const detail = status.id === 'opencode'
      ? (zh ? '旧绑定，仅点名使用，可能计费' : 'Legacy binding. Explicit selection only. Charges may apply.')
      : row.explicitOnly ? (zh ? '仅点名使用，可能计费' : 'Explicit selection only. Charges may apply.')
      : undefined;
    return { value: row.accountId, label, detail };
  });
}

export function affectedRules(agent: string, accountId: string, ...sources: (Record<string, ScenarioRouteRule> | undefined)[]) {
  return [...new Set(sources.flatMap(routes => Object.entries(routes ?? {})
    .filter(([, rule]) => [rule.primary, rule.fallback].some(e => e?.channel === 'local' && e.agent === agent && e.accountId === accountId))
    .map(([id]) => id)))];
}
