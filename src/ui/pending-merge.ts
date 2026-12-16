import { isLocalMergeBranch, isMergeOid, type LocalAgentRunSnapshot as Run } from '../core/local-agent-runs.ts';
import { MAX_MANUAL_MEMBERS, type ManualSelection } from '../core/manual-merge.ts';

// A tab can be reloaded between the ref transaction and the HTTP reply. Store
// only identifiers and pins. Never persist prompts, patches or commit messages.
export interface PendingMerge {
  members: (ManualSelection & { directoryIdentity: string; branch: string; baseCommit: string })[];
  targetRef: string;
  targetCommit: string;
  repoId: string;
  autoCleanup: boolean;
  batchId?: string;
  plannedCommit?: string;
  invalidReceipt?: boolean;
  // Keep the original pins accessible even if a later turn splits a batch.
  superseded?: boolean;
}

export const validBatch = (id?: string): id is string => typeof id === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
export const validRef = (ref: string) => typeof ref === 'string' && ref.startsWith('refs/heads/') && isLocalMergeBranch(ref.slice(11));
export const validPin = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function valid(p: PendingMerge) {
  return !!p && validRef(p.targetRef) && isMergeOid(p.targetCommit) && typeof p.repoId === 'string' && !!p.repoId &&
    typeof p.autoCleanup === 'boolean' && (p.invalidReceipt === undefined || p.invalidReceipt === true) &&
    (p.superseded === undefined || p.superseded === true) && Array.isArray(p.members) && p.members.length > 0 && p.members.length <= MAX_MANUAL_MEMBERS &&
    p.members.every(m => m && [m.sessionId, m.runId, m.directoryIdentity, m.branch, m.baseCommit].every(s => typeof s === 'string' && s) &&
      m.turn > 0 && Number.isSafeInteger(m.turn) && validPin(m.snapshot)) &&
    new Set(p.members.map(m => m.runId)).size === p.members.length &&
    ((p.batchId === undefined && p.plannedCommit === undefined) ||
      (validBatch(p.batchId) && isMergeOid(p.plannedCommit) && p.plannedCommit.length === p.targetCommit.length && p.plannedCommit !== p.targetCommit));
}

function storageKey() {
  return 'octopus:pending-merge:v1:' + new URL('api/octopus/', document.baseURI).href;
}
function read(): PendingMerge[] {
  try {
    const rows = JSON.parse(window.sessionStorage.getItem(storageKey()) ?? '[]');
    return Array.isArray(rows) ? rows.filter(valid) : [];
  } catch { return []; }
}
let pending = read();
const listeners = new Set<() => void>();
export const pendingMerges = () => pending;
export function subscribePending(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function pendingFor(run?: Run) {
  return run && pending.find(p => !p.superseded && p.members.some(m =>
    m.runId === run.runId && m.sessionId === run.sessionId && m.turn === run.turns));
}

export function replacePending(old?: PendingMerge, next?: PendingMerge) {
  if (old && !pending.includes(old)) return;
  pending = pending.filter(p => p !== old);
  if (next) pending.push(next);
  try {
    if (pending.length) window.sessionStorage.setItem(storageKey(), JSON.stringify(pending));
    else window.sessionStorage.removeItem(storageKey());
  } catch { /* The in-memory record still protects every mounted surface. */ }
  listeners.forEach(fn => fn());
}
