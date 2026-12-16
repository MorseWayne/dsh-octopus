import { PreparationRefused } from './dispatch-receipt.ts';
import type { BuiltinId } from './categories.ts';

export type RouteEndpoint =
  | { channel: 'local'; agent: string; model: string; accountId?: string }
  | { channel: 'dsh'; provider: string; model: string };
export interface ScenarioRouteRule {
  primary?: RouteEndpoint;
  fallback?: RouteEndpoint;
  effort?: string;
  /** The user must choose or confirm a replacement before automatic routing. */
  needsLocalTarget?: true;
}
export type Difficulty = 'light' | 'standard' | 'heavy';
export interface EffortProfile { preset: 'balanced' | 'fast' | 'custom'; light?: string; standard?: string; heavy?: string }
export const DEFAULT_EFFORT_PROFILE = Object.freeze({ preset: 'balanced' } as const);

const neon = 'gemini-4-neon', opus = 'claude-opus-5-5', sonnet = 'claude-sonnet-5-5';
const astra = 'gpt-6.2-astra', sol = 'gpt-6.2-sol', terra = 'gpt-6.1-terra';
function group(id: string, zh: string, en: string, categories: BuiltinId[], models: string[]) {
  return { id, zh, en, categories, models };
}
export const SCENARIO_GROUPS = [
  group('frontend-visual', '前端与视觉', 'Frontend & visual', ['visual-engineering', 'frontend-engineering'], [neon, sonnet, opus, terra, astra]),
  group('engineering', '开发与重构', 'Development & refactoring', ['backend-data', 'deep'], [astra, sol, opus, neon]),
  group('code-review', '代码审查', 'Code review', ['code-review'], [astra, sol, opus, neon]),
  group('debugging-qa', '排错与测试', 'Debugging & testing', ['debugging', 'verification-automation'], [sol, astra, sonnet, neon]),
  group('architecture', '深度架构', 'Architecture', ['ultrabrain'], [astra, opus, 'gemini-4-carbon', neon]),
  group('writing-creative', '写作与创意', 'Writing & creative', ['writing', 'artistry'], [neon, opus, sonnet, terra, sol]),
  group('scout-quick', '侦察与小活', 'Scouting & quick tasks', ['scout', 'quick', 'unspecified'], ['gemini-4-hydrogen', sol, 'gpt-6-luna', sonnet]),
];
export function scenarioGroup(category: string) {
  return SCENARIO_GROUPS.find(g => g.id === category || g.categories.some(id => id === category));
}
export function scenarioRule(routes: Record<string, ScenarioRouteRule> | undefined, category: string) {
  const group = scenarioGroup(category);
  const rules = [routes?.[category], group && routes?.[group.id], routes?.['*']];
  const endpoints = rules.find(rule => rule?.needsLocalTarget || rule?.primary || rule?.fallback);
  const effort = rules.find(rule => rule?.effort)?.effort;
  // A paused migration row shadows broader rules. Its saved suggestion is UI-only.
  if (endpoints?.needsLocalTarget) return { needsLocalTarget: true as const, ...(effort && { effort }) } as ScenarioRouteRule;
  return endpoints || effort ? {...endpoints,...(effort && {effort})} : undefined;
}
export function endpointRank(category: string, endpoint: RouteEndpoint): number {
  const models = (scenarioGroup(category) ?? scenarioGroup('engineering'))!.models;
  const pos = models.indexOf(endpoint.model);
  if (pos === -1) return 1000;
  if (endpoint.channel === 'dsh') return 100 + pos;
  return (endpoint.agent === (endpoint.model.startsWith('gpt-') ? 'codex' : 'agy') ? 0 : 200) + pos;
}
/** A tied model preset must not depend on grant or catalog insertion order. */
export function compareDshEndpoints(category:string, a:Extract<RouteEndpoint,{channel:'dsh'}>, b:Extract<RouteEndpoint,{channel:'dsh'}>) {
  return endpointRank(category,a) - endpointRank(category,b)
    || a.provider.localeCompare(b.provider,'en') || a.model.localeCompare(b.model,'en');
}
export const EFFORT_PRESETS = {
  balanced: { light: 'low', standard: 'high', heavy: 'xhigh' },
  fast: { light: 'low', standard: 'medium', heavy: 'high' },
};
const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export function scenarioDifficulty(category: string, depth: string, difficulty?: Difficulty): Difficulty {
  return difficulty ?? (depth === 'complex' ? 'heavy'
    : category === 'scout' || category === 'quick' ? 'light' : 'standard');
}

export function resolveScenarioEffort(efforts: readonly string[], category: string, depth: string,
  difficulty?: Difficulty, profile?: EffortProfile, lock?: string, explicit?: string): string | undefined {
  if (explicit) {
    if (!efforts.includes(explicit)) throw new Error('Unsupported requested effort: ' + explicit);
    return explicit;
  }
  const tier = scenarioDifficulty(category, depth, difficulty);
  const fixed = lock && lock !== 'auto' ? lock : undefined;
  const target = fixed ?? (profile?.preset === 'custom' ? profile[tier] : EFFORT_PRESETS[profile?.preset ?? DEFAULT_EFFORT_PROFILE.preset][tier])
    ?? EFFORT_PRESETS[DEFAULT_EFFORT_PROFILE.preset][tier];
  const candidates = efforts.filter(e => (e !== 'ultra' || fixed === 'ultra')
    && (fixed || profile?.preset !== 'fast' || !['xhigh', 'max'].includes(e)));
  if (candidates.includes(target)) return target;
  const index = levels.indexOf(target);
  const known = candidates.filter(e => levels.includes(e));
  const lower = known.filter(e => levels.indexOf(e) < index).sort((a,b) => levels.indexOf(b) - levels.indexOf(a));
  // Routine automatic work never promotes a missing target into an extended reasoning level.
  if (!fixed && tier === 'standard' && index >= 0 && known.length) {
    if (lower.length) return lower[0];
    return known.filter(e => levels.indexOf(e) <= levels.indexOf('high')).sort((a,b) => levels.indexOf(a)-levels.indexOf(b))[0];
  }
  return known.sort((a,b) => Math.abs(levels.indexOf(a)-index) - Math.abs(levels.indexOf(b)-index)
    || levels.indexOf(a)-levels.indexOf(b))[0] ?? candidates[0];
}

export class IncompatibleEffortProfile extends PreparationRefused {}

/** A profile can constrain effort on a ready model, but cannot nominate its replacement. */
export function selectedModelEffort(model: string, efforts: readonly string[], category: string, depth: string,
  difficulty: Difficulty | undefined, profile: EffortProfile | undefined, lock: string | undefined, explicit: string | undefined) {
  const value = resolveScenarioEffort(efforts,category,depth,difficulty,profile,lock,explicit);
  if (!value && !explicit && (!lock || lock === 'auto') && efforts.some(e => e !== 'ultra')) {
    throw new IncompatibleEffortProfile(`No compatible automatic effort on selected model "${model}" for the ${profile?.preset ?? DEFAULT_EFFORT_PROFILE.preset} profile.`);
  }
  return value;
}
