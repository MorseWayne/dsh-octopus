import { redactDelegatedText } from '../../../core/delegation-context.ts';
import { truncateRunText, visibleInSession, type LocalAgentRunSnapshot as Run, type LocalAgentTranscriptItem } from '../../../core/local-agent-runs.ts';
import { sameReviewTree } from '../../worktree-state.ts';

// Keep previews bounded and plain text. Never project tool input or thinking.
export function preview(value: unknown, limit = 360): string {
  if (typeof value !== 'string' || value.length > 65536) return '';
  const safe = redactDelegatedText(value)
    .replace(/(--(?:api[-_]?key|auth[-_]?token|token|secret|password|passwd|credential)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]')
    .replace(/(^|[\s"'=(])(?:\/(?:home|root|Users|tmp|private|var|etc|opt|mnt)\/|[A-Za-z]:[\\/])[^\s"']+/g, '$1…')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, '[REDACTED]')
    .trim();
  return truncateRunText(safe, limit);
}

export function sameTask(summary: Run, detail: Run): boolean {
  const id = summary.sessionId;
  return !!id && !!summary.turns && summary.runId === detail.runId && summary.turns === detail.turns &&
    summary.startedAt === detail.startedAt && !detail.resumeBlocked && !summary.resumeBlocked && !detail.worktree?.handedOffToRunId && !detail.worktree?.directoryRemovedAt &&
    visibleInSession(summary, id) && visibleInSession(detail, id) && !summary.sessionArchived && !detail.sessionArchived &&
    ((!summary.worktree && !detail.worktree) || sameReviewTree(summary.worktree, detail.worktree));
}

type Command = Extract<LocalAgentTranscriptItem, { kind: 'tool' }>;
export function currentCommands(run: Run) {
  const entries = run.transcript ?? [];
  const turn = run.turns;
  if (!turn) return [];
  // The tracker inserts user-turn-N synchronously on resume. A truncated
  // transcript with no marker cannot prove which turn a command belongs to.
  const marker = entries.findLastIndex(item => item.kind === 'user' && item.id === 'user-turn-' + turn && item.turn === turn);
  if (turn > 1 && marker < 0) return [];
  const boundary = entries[marker];
  const start = boundary?.kind === 'user' ? boundary.at : run.startedAt;
  const commands: Command[] = [];
  for (let i = entries.length - 1; i > marker && commands.length < 3; i--) {
    const item = entries[i]!;
    if (item.kind === 'tool' && item.startedAt >= start && item.command && item.command.length <= 4096) commands.push(item);
  }
  return commands;
}
