import { createHash } from 'node:crypto';
import { PROMPT_LIMIT } from '../../core/delegation.ts';
import { redactDelegatedText } from '../../core/delegation-context.ts';
import type { TaskConstraints } from '../../core/local-agents.ts';
import type { LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import type { PinnedMaterials } from './delegation-context.ts';

const MAX_RECOVERY_CHARS = PROMPT_LIMIT;
const MAX_RECENT_RECEIPTS = 32;
export const MAX_QUEUE_CHARS = 64 * 1024;
export const UNKNOWN_DELIVERY = 'Delivery unknown. Queue paused. Check the original session before sending more input.';

export interface InputContent {
  prompt?: string;
  context?: string;
  constraints?: TaskConstraints;
  materials?: PinnedMaterials;
}

export interface DeliveryInput extends InputContent {
  id: string;
  turn: number;
  kind: 'original' | 'followup' | 'steer';
  status: 'prepared' | 'sending' | 'accepted' | 'unknown' | 'not_sent';
  queuedItemId?: string;
  incomplete?: true;
  sourceRunId?: string;
  mounted?: boolean;
  missingMaterials?: true;
}

export interface RunDelivery {
  // Admission order, independent of acknowledgement order and transcript retention.
  inputs: DeliveryInput[];
  nativeOnly?: true;
  blocked?: true;
  mounted?: boolean;
  // After overflow keep only the effective requirements for subsequent native turns.
  requirements?: TaskConstraints;
  version?: number;
  checksum?: string;
}

export function recoveryInputs(state: RunDelivery) {
  return state.inputs.filter(item => item.kind === 'original' || item.status === 'accepted');
}

function size(input: InputContent) {
  return Math.max(1, (input.prompt?.length ?? 0) + (input.context?.length ?? 0) +
    (input.materials ? JSON.stringify(input.materials).length : 0) +
    (input.constraints && Object.keys(input.constraints).length ? JSON.stringify(input.constraints).length : 0));
}

export function deliveryRequirements(state: RunDelivery, current?: TaskConstraints) {
  const result = { ...state.requirements };
  for (const constraints of [...recoveryInputs(state).map(item => item.constraints), current]) {
    for (const [key, value] of Object.entries(constraints ?? {})) {
      if (value) Object.assign(result, { [key]: value });
    }
  }
  return result;
}

export function addInput(state: RunDelivery, identity: Pick<DeliveryInput, 'id' | 'turn' | 'kind'>,
  content: InputContent, queuedItemId?: string) {
  const safe: InputContent = {
    prompt: redactDelegatedText(content.prompt ?? ''),
    ...(content.context && { context: redactDelegatedText(content.context.trim()) }),
    ...(content.constraints && { constraints: structuredClone(content.constraints) }),
    ...(content.materials && { materials: structuredClone(content.materials) }),
  };
  const used = state.inputs.reduce((n, item) => n + size(item), 0);
  const overflow = state.nativeOnly || used + size(safe) > MAX_RECOVERY_CHARS;
  const input: DeliveryInput = {
    ...identity, status: 'prepared', ...(queuedItemId && { queuedItemId }),
    ...safe,
  };
  if (overflow) {
    input.incomplete = true;
    delete input.prompt;
    delete input.context;
    if (input.materials && used + size(input) > MAX_RECOVERY_CHARS) {
      input.missingMaterials = true;
      delete input.materials;
    }
    if (identity.kind === 'original') state.nativeOnly = true;
  }
  state.inputs.push(input);
  return input;
}

export function acceptInput(state: RunDelivery, input: DeliveryInput, snapshot: LocalAgentRunSnapshot) {
  input.status = 'accepted';
  if (input.mounted !== undefined) {
    state.mounted = input.mounted;
    delete input.mounted;
  }
  if (input.incomplete || state.nativeOnly) {
    state.nativeOnly = true;
    state.requirements = deliveryRequirements(state);
    if (input.missingMaterials) state.blocked = true;
    // Tool replay looks up these local IDs even after the queue entry has been consumed.
    // Keep admission order when acknowledgements arrive out of order.
    const receipts = state.inputs.filter(item => !item.sourceRunId && item.status === 'accepted' &&
      (item.kind === 'steer' || item.queuedItemId)).slice(-MAX_RECENT_RECEIPTS);
    state.inputs = state.inputs.filter(item => item.status === 'prepared' || item.status === 'sending' ||
      item.status === 'unknown' || item.materials || receipts.includes(item));
    for (const item of state.inputs) {
      if (item.status !== 'accepted') continue;
      delete item.prompt;
      delete item.context;
      delete item.constraints;
      item.incomplete = true;
    }
  }
  if (input.queuedItemId && snapshot.queuedPrompts) {
    snapshot.queuedPrompts = snapshot.queuedPrompts.filter(item => item.id !== input.queuedItemId);
    if (!snapshot.queuedPrompts.length) delete snapshot.queuedPrompts;
  }
}

export function endInput(state: RunDelivery, input: DeliveryInput, snapshot: LocalAgentRunSnapshot) {
  if (input.status === 'sending') {
    input.status = 'unknown';
    snapshot.queuePaused = true;
  } else if (input.status === 'prepared') {
    if (input.kind === 'original') input.status = 'not_sent';
    else state.inputs = state.inputs.filter(item => item !== input);
    if (input.queuedItemId) snapshot.queuePaused = true;
  }
}

// Detect missing inputs or altered bindings, including a valid-looking partial JSON record.
// Authorization of individual references is independently checked at dispatch.
function checksum(state: RunDelivery, snapshot: LocalAgentRunSnapshot) {
  return createHash('sha256').update(JSON.stringify([snapshot.runId, snapshot.sessionId, snapshot.turns,
    snapshot.threadId, snapshot.agent, snapshot.accountId, state.inputs, state.nativeOnly,
    state.blocked, state.mounted, state.requirements])).digest('hex');
}

export function encodeDelivery(state: RunDelivery, snapshot: LocalAgentRunSnapshot): RunDelivery {
  const stored = structuredClone(state);
  // Keep unresolved attempts identifiable without persisting rejected or never-submitted corrections.
  for (const input of stored.inputs) {
    if (input.status !== 'unknown' && !(input.status === 'prepared' && input.kind !== 'original')) continue;
    if (input.materials) input.missingMaterials = true;
    delete input.prompt;
    delete input.context;
    delete input.materials;
    delete input.constraints;
    input.incomplete = true;
  }
  return { ...stored, version: 1, checksum: checksum(stored, snapshot) };
}

// A legacy summary cannot renew a file grant. Only recognized background or inline
// metadata, already delivered on the native thread, can be used without reauthorization.
function legacyContextIsSelfContained(summary: LocalAgentRunSnapshot['delegatedContext']) {
  if (summary === undefined) return true;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return false;
  return Object.entries(summary).every(([key, value]) => {
    switch (key) {
      case 'inlineBytes':
      case 'contextBytes': return Number.isSafeInteger(value) && value >= 0;
      case 'contextExcerpt': return typeof value === 'string';
      case 'focusFiles': return Array.isArray(value) && value.every(file => typeof file === 'string');
      case 'briefs':
      case 'fromRuns': return Array.isArray(value) && !value.length;
      case 'parentSessionMounted': return typeof value === 'boolean';
      case 'directoryMounted': return value === false;
      default: return false;
    }
  });
}

export function restoreDelivery(stored: RunDelivery | undefined, saved: LocalAgentRunSnapshot,
  snapshot: LocalAgentRunSnapshot, completed = false): RunDelivery {
  const degrade = (): RunDelivery => {
    snapshot.queuePaused = true;
    // Only a settled legacy success with a known native thread can continue safely.
    if (stored === undefined && saved.phase === 'completed' && typeof saved.threadId === 'string' &&
        saved.threadId.trim() && !saved.inspectsRunId && legacyContextIsSelfContained(saved.delegatedContext))
      return { inputs: [], nativeOnly: true };
    return { inputs: [], nativeOnly: true, blocked: true };
  };
  try {
    if (stored?.version !== 1 || !Array.isArray(stored.inputs) ||
        stored.checksum !== checksum(stored, saved) ||
        (!stored.nativeOnly && stored.inputs[0]?.kind !== 'original')) return degrade();
    const { version: _version, checksum: _checksum, ...state } = stored;
    for (const input of state.inputs) {
      if (!input || typeof input.id !== 'string' || !Number.isSafeInteger(input.turn) ||
          !['original', 'followup', 'steer'].includes(input.kind) ||
          !['prepared', 'sending', 'accepted', 'unknown', 'not_sent'].includes(input.status) ||
          (!input.incomplete && typeof input.prompt !== 'string')) return degrade();
      if (completed && (input.status === 'prepared' || input.status === 'sending') &&
          input.kind !== 'steer' && input.turn === snapshot.turns && !input.sourceRunId)
        acceptInput(state, input, snapshot);
      else endInput(state, input, snapshot);
      if (input.status === 'unknown') snapshot.queuePaused = true;
    }
    return state;
  } catch { return degrade(); }
}
