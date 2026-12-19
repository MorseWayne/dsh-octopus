import type { TaskConstraints } from '../../core/local-agents.ts';
import type { LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';

const MAX_RECOVERY_CHARS = 200_000;
export const MAX_QUEUE_CHARS = 64 * 1024;
export const UNKNOWN_DELIVERY = 'Delivery unknown. Queue paused. Check the original session before sending more input.';

export interface InputContent {
  prompt?: string;
  context?: string;
  constraints?: TaskConstraints;
}

export interface DeliveryInput extends InputContent {
  id: string;
  turn: number;
  kind: 'original' | 'followup' | 'steer';
  status: 'prepared' | 'sending' | 'accepted' | 'unknown' | 'not_sent';
  queuedItemId?: string;
  incomplete?: true;
  sourceRunId?: string;
}

export interface RunDelivery {
  // Admission order, independent of acknowledgement order and transcript retention.
  inputs: DeliveryInput[];
  nativeOnly?: true;
}

function size(input: InputContent) {
  return (input.prompt?.length ?? 0) + (input.context?.length ?? 0);
}

export function addInput(state: RunDelivery, identity: Pick<DeliveryInput, 'id' | 'turn' | 'kind'>,
  content: InputContent, queuedItemId?: string) {
  const overflow = state.inputs.reduce((n, item) => n + size(item), size(content)) > MAX_RECOVERY_CHARS;
  const input: DeliveryInput = {
    ...identity, status: 'prepared', ...(queuedItemId && { queuedItemId }),
    ...(overflow ? { incomplete: true } : {
      prompt: content.prompt ?? '',
      ...(content.context && { context: content.context }),
      ...(content.constraints && { constraints: structuredClone(content.constraints) }),
    }),
  };
  if (overflow && identity.kind === 'original') state.nativeOnly = true;
  state.inputs.push(input);
  return input;
}

export function acceptInput(state: RunDelivery, input: DeliveryInput, snapshot: LocalAgentRunSnapshot) {
  input.status = 'accepted';
  if (input.incomplete) state.nativeOnly = true;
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

// Reuse the exact text already in this same atomic shard. When the transcript
// rolls over or is clipped/normalized, the private record carries its own copy.
function snapshotTexts(snapshot: LocalAgentRunSnapshot) {
  const texts = new Map<string, string>();
  for (const item of snapshot.transcript ?? []) if (item.kind === 'user') texts.set(item.id, item.text);
  if (snapshot.prompt !== undefined) texts.set('user-turn-1', snapshot.prompt);
  return texts;
}

export function encodeDelivery(state: RunDelivery, snapshot: LocalAgentRunSnapshot): RunDelivery {
  const texts = snapshotTexts(snapshot);
  const stored = structuredClone(state);
  for (const input of stored.inputs) {
    if (!input.sourceRunId && input.prompt === texts.get(input.id)) delete input.prompt;
  }
  return stored;
}

export function restoreDelivery(stored: RunDelivery | undefined, saved: LocalAgentRunSnapshot,
  snapshot: LocalAgentRunSnapshot, completed = false): RunDelivery {
  const texts = snapshotTexts(saved);
  if (!stored) {
    // Older shards have no reliable proof for attempted follow-ups.
    const state: RunDelivery = { inputs: [] };
    const original = addInput(state, { id: 'user-turn-1', turn: 1, kind: 'original' },
      { prompt: texts.get('user-turn-1') ?? '' });
    original.status = saved.turns === 1 && snapshot.phase === 'completed' ? 'accepted' : 'not_sent';
    return state;
  }
  for (const input of stored.inputs) {
    if (input.prompt === undefined && !input.incomplete) {
      const text = texts.get(input.id);
      if (text === undefined || input.sourceRunId) stored.nativeOnly = true;
      else input.prompt = text;
    }
    if (completed && input.kind !== 'steer' && input.turn === snapshot.turns && !input.sourceRunId)
      acceptInput(stored, input, snapshot);
    else endInput(stored, input, snapshot);
    if (input.status === 'unknown') snapshot.queuePaused = true;
  }
  return stored;
}
