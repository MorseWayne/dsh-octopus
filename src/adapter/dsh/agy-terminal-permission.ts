import { classifyAgyTerminal, type TerminalPolicyReason } from './agy-terminal-policy.ts';

type Dict = Record<string, unknown>;
export type PermissionDecision = { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } };
type Reason = TerminalPolicyReason | 'validation script not permitted in read-only turn' | 'no unambiguous single-use option' |
  'permission review disabled' | 'executor confinement unverified' | 'review refused or stale';
export interface TerminalReply { decision: PermissionDecision; denied?: Reason }
export type TerminalState = { cwd: string; allowWrite: boolean; reviewEnabled: boolean; active: boolean };
export type LiveTerminalPolicy = () => Omit<TerminalState, 'cwd'>;
const cancelled: PermissionDecision = { outcome: { outcome: 'cancelled' } };
function oneChoice(frame: Dict, kind: string): PermissionDecision {
  if (!Array.isArray(frame.options) || frame.options.length > 16) return cancelled;
  const options = frame.options as Dict[];
  const ids = new Set<string>();
  for (const o of options) {
    if (!o || typeof o.optionId !== 'string' || !o.optionId || o.optionId.length > 256 || ids.has(o.optionId)) return cancelled;
    ids.add(o.optionId);
  }
  const matches = options.filter(o => o.kind === kind);
  return matches.length === 1 ? { outcome: { outcome: 'selected', optionId: matches[0]!.optionId as string } } : cancelled;
}
const refused = (frame: Dict, denied: Reason): TerminalReply => ({ decision: oneChoice(frame, 'reject_once'), denied });
export function staticTerminalReply(frame: Dict, state: TerminalState): TerminalReply {
  if (!state.active) return refused(frame, 'review refused or stale');
  const v = classifyAgyTerminal(frame.toolCall as Dict, state.cwd, state.allowWrite);
  if (v.kind === 'allow') {
    const decision = oneChoice(frame, 'allow_once');
    return decision.outcome.outcome === 'selected' ? { decision } : refused(frame, 'no unambiguous single-use option');
  }
  if (v.kind === 'deny') return refused(frame, v.reason ?? 'unsupported command, pipeline or arguments');
  if (!state.allowWrite) return refused(frame, 'validation script not permitted in read-only turn');
  return refused(frame, state.reviewEnabled ? 'executor confinement unverified' : 'permission review disabled');
}
