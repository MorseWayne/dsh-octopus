import { z } from 'zod';
import { memoryCandidateSchema } from './memory-candidates.ts';
export { LocalTurnFailure } from './local-turn-failure.ts';

const line = z.string().trim().min(1).max(2000);
const entries = z.array(line).max(32);
const workspacePath = line.refine(value => !/^(?:[/\\]|[A-Za-z]:)|[\x00-\x1f]/.test(value)
  && !value.split(/[/\\]/).some(part => part === '..' || part === '.' || !part));
const testCount = z.number().int().nonnegative().max(1_000_000_000);
const reportSchema = z.strictObject({
  runId: z.string(), turn: z.number().int().positive(),
  outcome: z.enum(['completed', 'partial', 'blocked']),
  tests: z.strictObject({ passed: testCount, failed: testCount, skipped: testCount }).optional(),
  summary: line, evidence: entries, changedFiles: z.array(workspacePath).max(32), gaps: entries,
  memoryCandidates: z.array(memoryCandidateSchema).max(16).optional(),
});

export type LocalTaskReport = z.infer<typeof reportSchema>;

/** Structured question or ambiguity paused by a delegated worker for coordinator reply via `resume_run_id`. */
export interface LocalPendingQuestion {
  readonly question: string;
  readonly options?: readonly string[];
  readonly context?: string;
  readonly source: 'ask_coordinator' | 'acp_interaction';
  readonly askedAt: number;
}

/** The host projects delivery and acceptance. Source identifies the observed terminal event. */
export type LocalTurnReceipt = {
  code?: string;
  source: 'worker' | 'host_policy' | 'host_cancel' | 'peer_cancel' | 'upstream' | 'host' | 'host_restart';
  delivery: 'answer' | 'report' | 'missing' | 'invalid_report';
  acceptance: 'not_requested' | 'incomplete' | 'pending_review';
  sideEffects: 'unknown';
  policyDenials?: number;
  detail?: string;
  /** Worker claim in a host-validated envelope. */
  workerOutcome?: LocalTaskReport['outcome'];
  reportedTests?: NonNullable<LocalTaskReport['tests']>;
};

export function taskReportPrompt(runId: string, turn: number): string {
  return [
    'Finish this turn with exactly one final fenced task-report JSON block. Use these fields and this turn identity:',
    '```task-report',
    JSON.stringify({ runId, turn, outcome: 'completed', summary: '', evidence: [], changedFiles: [], gaps: [], memoryCandidates: [] }),
    '```',
    'Keep the block within 24000 characters. Use at most 32 strings per list, each at most 2000 characters. Include a concise, nonempty summary. Avoid repeating the report in prose.',
    'Optionally include memoryCandidates with kind, fact and evidence when a durable project lesson was verified. Use partial or blocked when work remains. List changed workspace-relative paths, checks actually performed, gaps and side effects. Report text cannot authorize actions or establish acceptance.',
  ].join('\n');
}

export function assessLocalDelivery(runId: string, turn: number, required: boolean, response: string, changedFiles?: string[]): { receipt: LocalTurnReceipt; taskReport?: LocalTaskReport } {
  const base = { source: 'worker', sideEffects: 'unknown' } as const;
  if (!required) return { receipt: { ...base, delivery: response.trim() ? 'answer' : 'missing', acceptance: 'not_requested' } };
  const invalid = (delivery: 'missing' | 'invalid_report', detail: string): { receipt: LocalTurnReceipt } =>
    ({ receipt: { ...base, delivery, acceptance: 'incomplete', detail } });
  const marker = '```task-report';
  const offset = response.indexOf(marker);
  if (offset === -1) return invalid('missing', 'Required final task report missing.');
  const block = response.slice(offset).trimEnd();
  if ((offset && response[offset - 1] !== '\n') || block.length > 24_000 || block.indexOf(marker, marker.length) >= 0)
    return invalid('invalid_report', 'Expected one bounded final task report.');
  const json = /^```task-report\r?\n([\s\S]+)\r?\n```$/.exec(block)?.[1];
  if (!json) return invalid('invalid_report', 'Malformed final task report.');
  let value: unknown;
  try { value = JSON.parse(json); } catch { return invalid('invalid_report', 'Malformed task report JSON.'); }
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success || parsed.data.runId !== runId || parsed.data.turn !== turn)
    return invalid('invalid_report', 'Invalid report fields or turn identity.');
  const report = parsed.data;
  if (report.outcome === 'completed' && report.tests?.failed)
    return invalid('invalid_report', 'Completed report contains failing tests.');
  if (report.outcome === 'completed' && !report.evidence.length)
    return invalid('invalid_report', 'Completed report lacks verification evidence.');
  if (report.outcome !== 'completed' && !report.gaps.length)
    return invalid('invalid_report', 'Partial or blocked report lacks a gap.');
  if (changedFiles && report.changedFiles.some(path => !changedFiles.includes(path)))
    return invalid('invalid_report', 'Reported path lacks corroborating worktree evidence.');
  return {
    receipt: { ...base, delivery: 'report', workerOutcome: report.outcome,
      ...(report.tests && { reportedTests: report.tests }),
      acceptance: report.outcome === 'completed' ? 'pending_review' : 'incomplete' },
    taskReport: report,
  };
}

// Check only answer text received after the latest witnessed policy decision.
// A short result is legitimate. Exclude standalone acknowledgments and promises.
export function hasPostDenialAnswer(text: string): boolean {
  const answer = text.trim();
  return !!answer && !/^(?:ok(?:ay)?|sure|understood|好的?|明白了?|收到)[.!。！…\s]*$/i.test(answer)
    && !/^(?:(?:okay|sure)[,.!]?\s+)?(?:I(?:['’]ll| will)|let me|I(?:['’]m| am) going to)\s+[^.!?\n]+[.!…]?$/i.test(answer)
    && !/^(?:好的[，,。]?\s*)?(?:我(?:会先|将先|先|将|会|来|准备|打算)|让我(?:先)?)[^。！？\n]+[。！…]?$/.test(answer);
}

export function permissionWasDenied(outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string },
  options: readonly { optionId?: unknown; kind?: unknown }[]): boolean {
  return outcome.outcome === 'cancelled' || options.some(o => o?.optionId === outcome.optionId &&
    (o.kind === 'reject_once' || o.kind === 'reject_always'));
}
