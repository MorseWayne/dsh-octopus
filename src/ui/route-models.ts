import * as React from 'react';
import { availableModelEfforts, hasAutomaticOpenCodeModel, isBuiltinLocalAgentId, participatesInRoute,
  openCodeAnonymous, openCodeWriteAllowed, openCodeWorktreeSetupBlocked, type LocalAgentModelEntry,
  type LocalAgentsConfig, type LocalAgentStatus, type LocalAgentWritePolicy } from '../core/local-agents.ts';
import { nativeLoginModel } from '../core/opencode-login.ts';
import { isOpenCodeCode, liveZenGrant, openCodeMessage, openCodeReady } from '../core/opencode.ts';
import type { RouteEndpoint, ScenarioRouteRule } from '../core/scenario-routing.ts';
import type { OctopusSelectOption } from './OctopusSelect.tsx';
import type { Translate } from './settings-copy.ts';

/** Only preselect a participant. The manual picker still lists all enabled agents. */
export function suggestedHandoffTarget(statuses: readonly LocalAgentStatus[], current: string) {
  const eligible = statuses.filter(s => {
    if (!s.enabled || !s.available || !s.models.length) return false;
    if (!isBuiltinLocalAgentId(s.id)) return participatesInRoute(s.id, s.manifest, {});
    if (s.id === 'opencode') return s.autoParticipate === true && hasAutomaticOpenCodeModel(s);
    return s.autoParticipate !== false && participatesInRoute(s.id, s.manifest, {});
  });
  return (eligible.find(s => s.id !== current) ?? eligible[0])?.id ?? '';
}

export function modelOnly(e: RouteEndpoint): RouteEndpoint {
  return e.channel === 'local' ? { channel: e.channel, agent: e.agent, model: e.model }
    : { channel: e.channel, provider: e.provider, model: e.model };
}

type OpenCodeModelInfo = Pick<LocalAgentModelEntry, 'id' | 'openCode'>;

function supportsOpenCodeWrite(m: OpenCodeModelInfo) {
  return openCodeAnonymous(m) && m.openCode?.nativeChat === true;
}

export function openCodeModelDetail(m: OpenCodeModelInfo, t: Translate, named = false) {
  const price = m.openCode?.price;
  const native = !named && m.openCode?.origin === 'native';
  const originLabel = named ? t('routeLegacyBinding')
    : native ? t('routeNativeLogin')
    : openCodeAnonymous(m) ? t('routeAnonymous')
    : t('routeAccountOnly');
  return [
    originLabel,
    ...(native && m.openCode?.automatic ? [t('routeNativeAuto')] : []),
    t(price === 'free' ? 'routeFree' : price === 'paid' ? 'routePaid' : 'routeUnknownPrice'),
    t(!named && !native && supportsOpenCodeWrite(m) ? 'ocWriteCapable' : 'localAgentsReadOnlyTag'),
  ].join(' · ');
}

/** Explain catalog and policy constraints. Only the host can verify the owning session and checkout. */
export function openCodeWriteHint(config: LocalAgentsConfig, boundary: LocalAgentWritePolicy, t: Translate,
  status?: LocalAgentStatus, model?: LocalAgentModelEntry, named = false) {
  if (!config.agents.opencode?.enabled) return t('localAgentsStatusDisabled');
  if (boundary === 'read-only') return t('ocReadOnlyTurn');
  if (!named && model && nativeLoginModel(model)) return t('ocNativeReadOnly');
  if (named || (model && !openCodeAnonymous(model))) return t('ocNamedReadOnly');
  const direct = boundary === 'workspace-write';
  if (config.writePolicy !== boundary) return t(direct ? 'ocDirectPolicy' : 'ocTreePolicy');
  if (!openCodeWriteAllowed(config, boundary)) return t(direct ? 'ocDirectOff' : 'ocTreeOff');
  if (!direct && openCodeWorktreeSetupBlocked(config))
    return t('ocTreeSetup');
  if (!status) return t('localAgentsUnconfirmed');
  const issue = openCodeIssue(status, t);
  if (issue) return issue;
  const candidates = model ? [model] : status.models;
  if (!candidates.some(m => supportsOpenCodeWrite(m) && availableModelEfforts(status, m) !== undefined))
    return t('ocWriteModelMissing');
  return t(direct ? 'ocDirectTurn' : 'ocTreeTurn');
}

export function openCodeIssue(status: LocalAgentStatus | undefined, t: Translate) {
  if (!status) return t('localAgentsUnconfirmed');
  if (!status.enabled) return t('localAgentsStatusDisabled');
  if (openCodeReady(status)) return;
  if (isOpenCodeCode(status.code)) return openCodeMessage(status.code, t('language') === 'zh');
  if (status.unavailableReason === 'missing-executable') return openCodeMessage('opencode_missing', t('language') === 'zh');
  if (status.unavailableReason === 'signed-out') return t('localAgentsSignedOut');
  return t(status.available && !status.models.length ? 'localAgentsDetailEmptyCatalog' : 'localAgentsDetailProbeError');
}

// A grant can expire without a new probe. Wake only at the next live deadline,
// which also serves as a cache key for memoized options.
export function useZenGrantExpiry(status: LocalAgentStatus | undefined) {
  const [tick, refresh] = React.useState(0);
  const now = Date.now();
  let next = Infinity;
  for (const account of status?.accounts ?? []) {
    for (const [model, expiresAt] of Object.entries(account.zenPaidUntil ?? {})) {
      if (liveZenGrant({ model, expiresAt }, now)) next = Math.min(next, expiresAt);
    }
  }
  React.useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => refresh(n => n + 1), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next, tick]);
  return next;
}

// This is the isolated probe's inventory only. Keep unauthorized billing
// candidates in the legacy consent editor, out of all model pickers.
export function openCodeAccess(status: LocalAgentStatus, model: LocalAgentModelEntry) {
  if (status.id !== 'opencode') return;
  const available = availableModelEfforts(status, model) !== undefined;
  const native = available && nativeLoginModel(model);
  const keyless = available && !native;
  const legacy = status.accounts?.some(a => a.explicitOnly && !!a.accountId &&
    availableModelEfforts(status, model, a.accountId) !== undefined);
  if (keyless || legacy || native) return { keyless, legacy, native };
}

/** Only live observations are choices. A saved endpoint is displayed separately if it disappears. */
export function localModelOptions(statuses: readonly LocalAgentStatus[], t: Translate): OctopusSelectOption[] {
  return statuses.flatMap(status => {
    const openCode = status.id === 'opencode';
    return status.models.filter(m => !openCode || openCodeAccess(status, m)).map(m => {
      const endpoint: RouteEndpoint = { channel: 'local', agent: status.id, model: m.id };
      return {
        value: JSON.stringify(endpoint), label: status.label + ' / ' + m.id,
        group: openCode ? status.label + ' · ' + m.id.split('/')[0] : status.label,
        detail: [openCode && openCodeModelDetail(m, t), m.label !== m.id && m.label].filter(Boolean).join(' · '),
      };
    });
  });
}

type Rules = Record<string, ScenarioRouteRule> | undefined;

/** Do not block unrelated edits on legacy bindings that are now offline. */
export function invalidOpenCodeChange(before: Rules, after: Rules, status: LocalAgentStatus | undefined) {
  return Object.entries(after ?? {}).some(([id, rule]) => (['primary', 'fallback'] as const).some(key => {
    const endpoint = rule[key];
    if (endpoint?.channel !== 'local' || endpoint.agent !== 'opencode') return false;
    const prior = before?.[id]?.[key];
    if (prior?.channel === 'local' && prior.agent === endpoint.agent &&
      prior.model === endpoint.model && prior.accountId === endpoint.accountId) return false;
    const model = status?.models.find(m => m.id === endpoint.model);
    if (!model || !status || (nativeLoginModel(model) && endpoint.accountId !== undefined)) return true;
    return !availableModelEfforts(status, model, endpoint.accountId);
  }));
}
