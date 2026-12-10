import type { ActiveCategory } from './active-registry.ts';
import type { ExecutionRecord } from './execution-store.ts';
import { HANDOFF } from './handoff.ts';
import { CATEGORY_METADATA_BOUNDARY, CUSTOM_EXPECTED_EVIDENCE, promptString } from './prompt-metadata.ts';
import { validateTaskId } from './team-task.ts';
import { PreparationRefused } from './dispatch-receipt.ts';

export interface DelegateArgs { category: string; prompt?: string; description?: string; name?: string; taskId?: string }
const DELEGATE_FIELDS = ['category', 'prompt', 'description', 'name', 'taskId'];
export const PROMPT_LIMIT = 200_000;
export const DESCRIPTION_LIMIT = 200;

export function standaloneBrief({prompt, description}: DelegateArgs) {
  if (!prompt?.trim() || !description?.trim()) throw new PreparationRefused('Delegation without taskId requires a task prompt and description');
  return {prompt, description};
}

/** Reject unknown, empty or oversized fields before any host side effect. */
export function validateDelegateArgs(args: DelegateArgs): void {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new PreparationRefused('Expected delegation arguments');
  for (const [key, value] of Object.entries(args)) {
    if (!DELEGATE_FIELDS.includes(key)) throw new PreparationRefused(`Unknown delegation field: ${/^[a-zA-Z_]\w{0,40}$/u.test(key) ? key : '(unrecognized key)'}`);
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) throw new PreparationRefused(`Delegation ${key} must be a non-empty string`);
  }
  if (args.taskId === undefined) standaloneBrief(args);
  else validateTaskId(args.taskId);
  if ((args.prompt?.length ?? 0) > PROMPT_LIMIT || (args.description?.length ?? 0) > DESCRIPTION_LIMIT) throw new PreparationRefused('Task prompt or description exceeds the routing limit');
}

export function buildCategoryPrompt(category: ActiveCategory, prompt: string): string {
  const purpose = category.origin === 'custom'
    ? `Deliverable metadata (JSON): {"purpose":${promptString(category.purposeEn)}${category.avoidEn === undefined ? '' : `,"avoid":${promptString(category.avoidEn)}`}}`
    : `Deliverable: ${category.purposeEn}`;
  const evidence = category.origin === 'custom' ? CUSTOM_EXPECTED_EVIDENCE : category.deliverableCheckEn ?? CUSTOM_EXPECTED_EVIDENCE;
  return [
    `[Task category: ${category.id}]`, purpose,
    `Expected evidence: ${evidence}`,
    ...(category.id === 'scout' && category.avoidEn ? [`Avoid (not for): ${category.avoidEn}`] : []),
    'Hand-back: stay within scope; if prerequisites, interfaces, or constraints contradict the brief, stop and report the blocker with evidence instead of expanding scope.',
    HANDOFF, CATEGORY_METADATA_BOUNDARY,
    '', prompt,
  ].join('\n');
}

export function outcomeState(stopReason: string): ExecutionRecord['state'] {
  return stopReason === 'completed' ? 'completed' : stopReason === 'aborted' ? 'cancelled' : 'failed';
}
export const DIAGNOSTICS = Object.freeze({
  uncertainStartup: 'Startup did not return a confirmed activation. Admission, partial effects and cleanup may be uncertain. Inspect native children before retrying; no automatic replay was attempted.',
  unknownOutcome: 'Managed execution outcome is unknown. No automatic replay was attempted.',
});
