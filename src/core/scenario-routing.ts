import { PreparationRefused } from './dispatch-receipt.ts';
import type { BuiltinId } from './categories.ts';

export type RouteEndpoint =
  | { channel: 'local'; agent: string; model: string; accountId?: string }
  | { channel: 'dsh'; provider: string; model: string };
export interface ScenarioRouteRule {
  primary?: RouteEndpoint;
  fallback?: RouteEndpoint;
  effort?: string;
  /** Stable role profile selected with the scenario route. */
  profile?: string;
  /** The user must choose or confirm a replacement before automatic routing. */
  needsLocalTarget?: true;
}
export type Difficulty = 'light' | 'standard' | 'heavy';
export interface EffortProfile { preset: 'balanced' | 'fast' | 'custom'; light?: string; standard?: string; heavy?: string }
export const DEFAULT_EFFORT_PROFILE = Object.freeze({ preset: 'balanced' } as const);

function group(id: string, zh: string, en: string, categories: BuiltinId[]) {
  return { id, zh, en, categories };
}
export const SCENARIO_GROUPS = [
  group('frontend-visual', '前端与视觉', 'Frontend & visual', ['visual-engineering', 'frontend-engineering']),
  group('engineering', '开发与重构', 'Development & refactoring', ['backend-data', 'deep']),
  group('code-review', '代码审查', 'Code review', ['code-review']),
  group('debugging-qa', '排错与测试', 'Debugging & testing', ['debugging', 'verification-automation']),
  group('architecture', '深度架构', 'Architecture', ['ultrabrain']),
  group('writing-creative', '写作与创意', 'Writing & creative', ['writing', 'artistry']),
  group('scout-quick', '侦察与小活', 'Scouting & quick tasks', ['scout', 'quick', 'unspecified']),
];
export function scenarioGroup(category: string) {
  return SCENARIO_GROUPS.find(g => g.id === category || g.categories.some(id => id === category));
}
export function scenarioRule(routes: Record<string, ScenarioRouteRule> | undefined, category: string) {
  const group = scenarioGroup(category);
  const rules = [routes?.[category], group && routes?.[group.id], routes?.['*']];
  const endpoints = rules.find(rule => rule?.needsLocalTarget || rule?.primary || rule?.fallback);
  const effort = rules.find(rule => rule?.effort)?.effort;
  const profile = rules.find(rule => rule?.profile)?.profile;
  // A paused migration row shadows broader rules. Its saved suggestion is UI-only.
  if (endpoints?.needsLocalTarget) return { needsLocalTarget: true as const, ...(effort && { effort }), ...(profile && { profile }) } as ScenarioRouteRule;
  return endpoints || effort || profile ? {...endpoints,...(effort && {effort}), ...(profile && { profile })} : undefined;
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
