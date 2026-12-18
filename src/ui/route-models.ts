import {
  participatesInRoute,
  type LocalAgentStatus,
} from '../core/local-agents.ts';
import type { RouteEndpoint } from '../core/scenario-routing.ts';
import type { OctopusSelectOption } from './OctopusSelect.tsx';

/** Only preselect a participant. The manual picker still lists all enabled agents. */
export function suggestedHandoffTarget(statuses: readonly LocalAgentStatus[], current: string) {
  const eligible = statuses.filter(s => {
    if (!s.enabled || !s.available || !s.models.length) return false;
    return s.autoParticipate ?? participatesInRoute(s.id, s.manifest, {});
  });
  return (eligible.find(s => s.id !== current) ?? eligible[0])?.id ?? '';
}

export function modelOnly(e: RouteEndpoint): RouteEndpoint {
  return e.channel === 'local' ? { channel: e.channel, agent: e.agent, model: e.model }
    : { channel: e.channel, provider: e.provider, model: e.model };
}

/** Only live observations are choices. A saved endpoint is displayed separately if it disappears. */
export function localModelOptions(statuses: readonly LocalAgentStatus[]): OctopusSelectOption[] {
  return statuses.flatMap(status =>
    status.models.map(m => {
      const endpoint: RouteEndpoint = { channel: 'local', agent: status.id, model: m.id };
      return {
        value: JSON.stringify(endpoint),
        label: status.label + ' / ' + m.id,
        group: status.label,
        detail: m.label !== m.id ? m.label : '',
      };
    }),
  );
}
