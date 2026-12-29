import * as React from 'react';

type DraftAction = 'send' | 'steer';
type SendResult = { ok: true } | { ok: false; error: string };
interface Draft {
  readonly text: string;
  readonly turn?: number;
  readonly pending?: DraftAction;
  readonly error?: string;
}

// Open editors keep their full input. Only recently used drafts survive unmount.
const MAX_INACTIVE_DRAFTS = 40;
const MAX_INACTIVE_CHARS = 1024 * 1024;

export class RunDraftStore {
  private readonly drafts = new Map<string, Draft>();
  private readonly listeners = new Map<string, Set<() => void>>();

  read(runId: string) { return this.drafts.get(runId); }

  subscribe(runId: string, listener: () => void) {
    const listeners = this.listeners.get(runId) ?? new Set<() => void>();
    this.listeners.set(runId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      this.listeners.delete(runId);
      const draft = this.read(runId);
      if (draft) {
        this.drafts.delete(runId);
        this.drafts.set(runId, draft);
        this.trimInactive();
      }
    };
  }

  set(runId: string, text: string, turn?: number) {
    this.update(runId, text ? { text, ...(turn && { turn }) } : undefined);
  }

  private update(runId: string, draft: Draft | undefined) {
    if (draft) this.drafts.set(runId, draft);
    else this.drafts.delete(runId);
    const listeners = this.listeners.get(runId);
    if (listeners) {
      for (const listener of listeners) listener();
    } else {
      this.trimInactive();
    }
  }

  async send(runId: string, submitted: Draft | undefined, action: DraftAction, request: () => Promise<SendResult>) {
    if (submitted?.pending || this.read(runId) !== submitted) return;
    const pending = { text: submitted?.text ?? '', ...(submitted?.turn && { turn: submitted.turn }), pending: action };
    this.update(runId, pending);
    let result: SendResult;
    try {
      result = await request();
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : 'request_failed' };
    }
    // A late reply only settles the revision that was actually submitted.
    if (this.read(runId) === pending) {
      this.update(runId, result.ok ? undefined : { ...submitted, text: pending.text, error: result.error });
    }
    return result;
  }

  private trimInactive() {
    let chars = 0;
    let count = 0;
    for (const [runId, draft] of [...this.drafts].reverse()) {
      if (this.listeners.has(runId)) continue;
      const size = draft.text.length + (draft.error?.length ?? 0);
      if (count >= MAX_INACTIVE_DRAFTS || chars + size > MAX_INACTIVE_CHARS) {
        this.drafts.delete(runId);
      } else {
        chars += size;
        count++;
      }
    }
  }
}

const drafts = new RunDraftStore();

export function useRunDraft(runId: string, turn: number) {
  const subscribe = React.useCallback((listener: () => void) => drafts.subscribe(runId, listener), [runId]);
  const snapshot = React.useSyncExternalStore(subscribe, () => drafts.read(runId), () => undefined);
  return {
    draft: snapshot?.text ?? '',
    pending: snapshot?.pending,
    error: snapshot?.error,
    stale: !!snapshot?.turn && snapshot.turn !== turn && !snapshot.pending,
    setDraft: (text: string) => drafts.set(runId, text, turn),
    sendDraft: (action: DraftAction, request: () => Promise<SendResult>) => drafts.send(runId, snapshot, action, request),
  };
}
