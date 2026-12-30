import type { ActiveCategory } from './active-registry.ts';
import { HANDOFF } from './handoff.ts';
import { CATEGORY_METADATA_BOUNDARY, CUSTOM_EXPECTED_EVIDENCE, promptString } from './prompt-metadata.ts';
import { PreparationRefused } from './dispatch-receipt.ts';
import { roleProfilePrompt, type RoleProfile } from './role-profiles.ts';

export interface DelegateArgs { category: string; prompt?: string; description?: string; }
export const DELEGATE_FIELDS: readonly string[] = ['category', 'prompt', 'description'];
export const PROMPT_LIMIT = 200_000;
export const DESCRIPTION_LIMIT = 200;

export function deriveDelegateDescription(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map(line => line.replace(/^[\s#>*`-]+/, '').trim())
    .find(Boolean);
  if (!firstLine) return 'Delegated task';
  const normalized = firstLine.replace(/\s+/g, ' ');
  return normalized.length <= 120 ? normalized : `${normalized.slice(0, 119)}…`;
}

export function standaloneBrief({prompt, description}: DelegateArgs) {
  if (!prompt?.trim() || !description?.trim()) throw new PreparationRefused('Delegation requires a task prompt and description');
  return {prompt, description};
}

/** Reject unknown, empty or oversized fields before any host side effect. */
export function validateDelegateArgs(args: DelegateArgs): void {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new PreparationRefused('Expected delegation arguments');
  for (const [key, value] of Object.entries(args)) {
    if (!DELEGATE_FIELDS.includes(key)) throw new PreparationRefused(`Unknown delegation field: ${/^[a-zA-Z_]\w{0,40}$/u.test(key) ? key : '(unrecognized key)'}`);
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) throw new PreparationRefused(`Delegation ${key} must be a non-empty string`);
  }
  standaloneBrief(args);
  if ((args.prompt?.length ?? 0) > PROMPT_LIMIT || (args.description?.length ?? 0) > DESCRIPTION_LIMIT) throw new PreparationRefused('Task prompt or description exceeds the routing limit');
}

export interface BuildCategoryPromptOptions {
  readonly contextGuidance?: string;
  readonly roleProfile?: RoleProfile;
}

export function buildCategoryPrompt(
  category: ActiveCategory,
  prompt: string,
  options?: BuildCategoryPromptOptions,
): string {
  const purpose = category.origin === 'custom'
    ? `Deliverable metadata (JSON): {"purpose":${promptString(category.purposeEn)}${category.avoidEn === undefined ? '' : `,"avoid":${promptString(category.avoidEn)}`}}`
    : `Deliverable: ${category.purposeEn}`;
  const evidence = category.origin === 'custom' ? CUSTOM_EXPECTED_EVIDENCE : category.deliverableCheckEn ?? CUSTOM_EXPECTED_EVIDENCE;
  const contextGuidance = options?.contextGuidance?.trim();
  const roleGuidance = options?.roleProfile ? roleProfilePrompt(options.roleProfile) : undefined;
  return [
    `[Task category: ${category.id}]`, purpose,
    `Expected evidence: ${evidence}`,
    ...(roleGuidance ? [roleGuidance] : []),
    ...(category.id === 'scout' && category.avoidEn ? [`Avoid (not for): ${category.avoidEn}`] : []),
    'Hand-back: stay within scope; if prerequisites, interfaces, or constraints contradict the brief, stop and report the blocker with evidence instead of expanding scope.',
    ...(contextGuidance ? [contextGuidance] : []),
    HANDOFF, CATEGORY_METADATA_BOUNDARY,
    '', prompt,
  ].join('\n');
}
