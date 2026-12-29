/** Advice for a coordinator's read-only worker. Never overrides a requested deliverable. */
export const ANALYSIS_HANDOFF = [
  'Begin at the supplied anchors. Search for symbols first, then read only relevant ranges (about 60–120 lines).',
  'Aim for at most 2,000 output tokens combined per tool step. Limit matches and avoid dumping files or batching large reads to meet a step count.',
  'If output is cut off, narrow the query or page the missing range before drawing conclusions.',
  'Return a self-contained final answer for direct synthesis. Aim for 1,200 characters unless the task needs more.',
  'For reviews give severity, trigger, path:line evidence, impact and fix per finding. Include counterevidence and gaps.',
  'End with a compact Risk matrix. Each row must contain claim, severity P0/P1/P2/P3, source evidence, conflict yes/no, evidence gap, and recheck yes/no. Mark recheck yes only for a conflict, a P0/P1 risk, a cross-boundary dependency, or missing evidence.',
  'Preserve all material findings and requested details. Skip progress recaps and repeated background.',
].join(' ');

// Reporting guidance for the assignment, not a limit on the child's output.
export const HANDOFF = 'Brief handoff: result/evidence/gaps; then changes only. Keep failures/blockers/side effects and full requested output.';
