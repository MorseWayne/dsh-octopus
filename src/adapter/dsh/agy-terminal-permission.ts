import { createHash } from 'node:crypto';
import { classifyAgyTerminal, terminalAction, type TerminalPolicyReason } from './agy-terminal-policy.ts';

type Dict = Record<string, unknown>;
export type PermissionDecision = { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } };
type Reason = TerminalPolicyReason | 'validation script not permitted in read-only turn' | 'no unambiguous single-use option' | 'previously denied' |
  'request already handled' | 'permission request limit reached' | 'permission review disabled' | 'executor confinement unverified' | 'review refused or stale';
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
const fingerprint = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Only an executor which OWNS the actual terminal action may implement this.
 * Its lease must cover the exact action, workspace-only I/O, no egress, and
 * no access to host credentials. Neither an ACP frame nor a policy flag is a lease. */
export interface ConfinedActionReviewer {
  lease(binding: string): object | undefined;
  review(data: { goal: 'validate delegated workspace'; command: string; directory: '.' }, signal: AbortSignal): Promise<unknown>;
}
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

/** Per turn, never global or shared between ACP sessions. No permit cache. */
export function agyTerminalGate(read: () => TerminalState, signal: AbortSignal, reviewer?: ConfinedActionReviewer, timeoutMs = 8000) {
  const blocked = new Set<string>();
  const spent = new Set<string>();
  const pending = new Set<string>();
  return async (frame: Dict): Promise<TerminalReply> => {
    const call = frame.toolCall as Dict;
    const key = fingerprint(terminalAction(call) ?? [call.rawInput, call.args]);
    const actionId = fingerprint(call.toolCallId ?? [call.rawInput, call.args]);
    const reject = (reason: Reason) => {
      if (blocked.size < 256) { blocked.add(key); blocked.add(actionId); }
      return refused(frame, reason);
    };
    try {
      if (signal.aborted) return reject('review refused or stale');
      if (blocked.size >= 256 || spent.size + pending.size >= 256) return reject('permission request limit reached');
      if (blocked.has(key) || blocked.has(actionId)) return reject('previously denied');
      if (spent.has(actionId) || pending.has(actionId)) return reject('request already handled');
      const state = read();
      const direct = staticTerminalReply(frame, state);
      if (!direct.denied) { spent.add(actionId); return direct; }
      if (direct.denied !== 'executor confinement unverified' || !reviewer) return reject(direct.denied);
      const allow = oneChoice(frame, 'allow_once');
      if (allow.outcome.outcome !== 'selected' || typeof call.toolCallId !== 'string' || !call.toolCallId) return reject('no unambiguous single-use option');
      // Include the original frame/options, current target identity and policy
      // in the LOCAL binding. The reviewer never receives those or a raw goal.
      const snapshot = () => {
        const live = read();
        if (!live.active || !live.allowWrite || !live.reviewEnabled || signal.aborted || blocked.has(key) || blocked.has(actionId)) return;
        const v = classifyAgyTerminal(frame.toolCall as Dict, live.cwd, live.allowWrite);
        if (v.kind === 'review') return { command: v.command, binding: fingerprint([frame, live, v.binding]) };
      };
      const before = snapshot();
      const lease = before && reviewer.lease(before.binding);
      if (!before || !lease) return reject('executor confinement unverified');
      pending.add(actionId);
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        let onAbort!: () => void;
        const stop = new Promise<false>(resolve => { onAbort = () => resolve(false); deadline.addEventListener('abort', onAbort, { once: true }); });
        try {
          if (deadline.aborted) return reject('review refused or stale');
          const verdict = await Promise.race([stop, reviewer.review({ goal: 'validate delegated workspace', command: before.command, directory: '.' }, deadline)]);
          if (verdict !== 'allow_once' || deadline.aborted || snapshot()?.binding !== before.binding || reviewer.lease(before.binding) !== lease) return reject('review refused or stale');
          spent.add(actionId);
          return { decision: allow };
        } finally { deadline.removeEventListener('abort', onAbort); }
      } finally { pending.delete(actionId); }
    } catch { return reject('review refused or stale'); }
  };
}
