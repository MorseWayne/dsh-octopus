import {
  hasCheckoutBackups, isEmptyCleanedWorktree, isLocalAgentRunInWorkingSet, pendingPublication, visibleInSession,
  type LocalAgentRunSnapshot as Run,
} from '../../core/local-agent-runs.ts';
import { deliveryOpen } from '../../core/delivery.ts';

type PromptSource = {
  getSnapshot(): { lastPromptAt: number | null } | undefined;
  subscribe(listener: () => void): () => void;
};
export type CollaborationBinding = {
  session?: { projections: { faceOf(key: 'sessionListMetadata'): PromptSource } };
};
const noPrompt: PromptSource = { getSnapshot: () => undefined, subscribe: () => () => {} };

const DISMISSED_FAILED_KEY = 'dtr:local-agent-dismissed-failed:v1';
const MAX_DISMISSED_FAILED = 120;
export type FailedDismissalStorage = Pick<Storage, 'getItem' | 'setItem'>;

function safeLocalStorage(): FailedDismissalStorage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch { return null; }
}
const runTurn = (run: Run) =>
  typeof run.turns === 'number' && Number.isSafeInteger(run.turns) && run.turns >= 1 ? run.turns : 1;
const runFinishedAt = (run: Run) =>
  typeof run.finishedAt === 'number' && Number.isFinite(run.finishedAt) && run.finishedAt > 0 ? run.finishedAt : 0;
const failedKey = (sessionId: string, run: Run) =>
  JSON.stringify([sessionId, run.runId, runTurn(run), runFinishedAt(run)]);

function readKeys(storage: FailedDismissalStorage | null): string[] {
  if (!storage) return [];
  try {
    const parsed = JSON.parse(storage.getItem(DISMISSED_FAILED_KEY) ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
  } catch { return []; }
}

/** Only settled failed turns without live/queued/review/publish/question obligations may be hidden. */
export function canDismissFailedRun(run: Run): boolean {
  if (run.phase !== 'failed' || run.sessionArchived) return false;
  if (run.queuedPrompts?.length || run.pendingQuestion || run.returnedFromRunId) return false;
  const tree = run.worktree;
  return !tree || (!pendingPublication(tree) && !tree.handedOffToRunId && tree.status !== 'handed_off');
}

/**
 * Auto-hides a failed run only after a newer user prompt arrives in the main session AND
 * the run is positively confirmed clean with no pending obligations or recovery artifacts.
 */
export function shouldAutoHideFailedRun(run: Run, lastPromptAt: number | null | undefined): boolean {
  if (typeof lastPromptAt !== 'number' || !Number.isFinite(lastPromptAt) || lastPromptAt <= 0) return false;
  if (!canDismissFailedRun(run)) return false;
  const finishedAt = runFinishedAt(run);
  if (!finishedAt || finishedAt >= lastPromptAt) return false;
  if (run.resultPendingTurn === runTurn(run) || deliveryOpen(run) || run.receipt?.acceptance === 'pending_review') return false;
  if (run.evidence?.changedFiles?.length || run.evidence?.changedFilesTruncated) return false;
  const tree = run.worktree;
  if (tree) {
    const merge = tree.agentMerge;
    if (hasCheckoutBackups(tree) || merge?.cleanup === 'partial' || merge?.status === 'needs_attention' ||
        merge?.status === 'processing' || !!merge?.recoveryError || !!merge?.decisionToken) return false;
    if (tree.status === 'active') {
      return tree.reconcileState === 'empty' &&
        typeof tree.reconciledAt === 'number' && Number.isFinite(tree.reconciledAt) &&
        tree.reconciledAt >= finishedAt;
    }
    return isEmptyCleanedWorktree(tree);
  }
  return !!run.readOnly;
}

type FailedDismissals = {
  has(sessionId: string, run: Run): boolean;
  add(sessionId: string, runs: readonly Run[]): boolean;
};

function createFailedDismissals(storage?: FailedDismissalStorage | null): FailedDismissals {
  const store = storage === undefined ? safeLocalStorage() : storage;
  // Keep live in-memory keys uncut so a large batch dismissal never immediately reappears.
  const keys = new Set<string>(readKeys(store));
  return {
    has(sessionId: string, run: Run) {
      return visibleInSession(run, sessionId) && canDismissFailedRun(run) && keys.has(failedKey(sessionId, run));
    },
    add(sessionId: string, runs: readonly Run[]) {
      const added: string[] = [];
      for (const run of runs) {
        if (!visibleInSession(run, sessionId) || !canDismissFailedRun(run)) continue;
        const key = failedKey(sessionId, run);
        if (keys.has(key)) continue;
        keys.add(key);
        added.push(key);
      }
      if (!added.length) return false;
      if (store) {
        // Merge current storage before writing so another window's dismissals are not overwritten.
        const merged = new Set<string>(readKeys(store));
        for (const key of added) {
          merged.delete(key);
          merged.add(key);
        }
        try {
          store.setItem(DISMISSED_FAILED_KEY, JSON.stringify([...merged].slice(-MAX_DISMISSED_FAILED)));
        } catch { /* ignore restricted or full storage */ }
      }
      return true;
    },
  };
}

// Acknowledgement ends coordinator work, not the user's opportunity to read the result.
// Compare the finish time: a resumed run retains the start time of its first turn.
export function collaborationTasks(
  all: readonly Run[],
  sessionId: string,
  lastPromptAt: number | null | undefined,
  hiddenThrough = 0,
  isManuallyHiddenFailed?: (run: Run) => boolean,
) {
  const current: Run[] = [], recent: Run[] = [];
  let latest = 0;
  for (const run of all) {
    if (!visibleInSession(run, sessionId) || run.sessionArchived) continue;
    if (isLocalAgentRunInWorkingSet(run)) {
      if (isManuallyHiddenFailed?.(run) || shouldAutoHideFailedRun(run, lastPromptAt)) continue;
      current.push(run);
    } else if (lastPromptAt && run.phase === 'completed' && !run.resumeBlocked && !run.verification &&
        (!run.worktree || isEmptyCleanedWorktree(run.worktree)) && run.finishedAt &&
        run.finishedAt >= lastPromptAt && run.finishedAt > hiddenThrough) {
      recent.push(run);
      latest = Math.max(latest, run.finishedAt);
    }
  }
  return { runs: current.concat(recent), recap: !current.length && latest > 0, latest };
}

// Only UI intent belongs here. Task snapshots remain owned by the shared runs channel.
export type Surface = 'panel' | 'tab';
type View = {
  hiddenThrough: number;
  failedRevision: number;
  expanded: boolean;
  review: boolean;
  selected: string | undefined;
  target: Surface | undefined;
  visible: boolean;
};
const transientReset = { expanded: false, review: false, selected: undefined, target: undefined, visible: false } as const;
const initial: View = { hiddenThrough: 0, failedRevision: 0, ...transientReset };

export class Collaboration {
  private view = initial;
  private listeners = new Set<() => void>();
  private panels = new Set<object>();
  private tabs = new Set<object>();
  private docks = new Set<object>();
  readonly prompt: PromptSource;
  readonly sessionId: string;
  readonly instance: number;
  private openTab: () => boolean;
  readonly current: () => boolean;
  private readonly dismissals: FailedDismissals;

  constructor(
    sessionId: string,
    instance: number,
    current: () => boolean,
    openTab: () => boolean,
    prompt = noPrompt,
    dismissals = createFailedDismissals(),
  ) {
    this.prompt = prompt;
    this.sessionId = sessionId;
    this.instance = instance;
    this.current = current;
    this.openTab = openTab;
    this.dismissals = dismissals;
  }
  get = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(change: Partial<View>) {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }
  attach(surface: Surface | 'dock', token: object) {
    const mounts = surface === 'dock' ? this.docks : surface === 'panel' ? this.panels : this.tabs;
    mounts.add(token);
    if (mounts.size > 1) this.close();
    return () => {
      mounts.delete(token);
      if (this.view.target === surface && !mounts.size) this.close();
    };
  }
  collapse = () => this.update({ expanded: false, review: false });
  dismiss = (latest: number) => this.update({ ...transientReset, hiddenThrough: latest });
  dismissFailed = (runs: readonly Run[]): void => {
    if (!this.current() || !this.dismissals.add(this.sessionId, runs)) return;
    const selectedDismissed = !!this.view.selected &&
      runs.some(run => run.runId === this.view.selected && this.dismissals.has(this.sessionId, run));
    this.update({
      failedRevision: this.view.failedRevision + 1,
      ...(selectedDismissed ? { target: undefined, selected: undefined, visible: false } : {}),
    });
  };
  isHiddenFailed = (run: Run, lastPromptAt: number | null | undefined): boolean =>
    visibleInSession(run, this.sessionId) &&
    (this.dismissals.has(this.sessionId, run) || shouldAutoHideFailedRun(run, lastPromptAt));
  tasks = (all: readonly Run[], lastPromptAt: number | null | undefined) =>
    collaborationTasks(all, this.sessionId, lastPromptAt, this.view.hiddenThrough,
      run => this.dismissals.has(this.sessionId, run));
  toggle = () => this.update({ expanded: !this.view.expanded, review: false });
  review = () => this.update({ expanded: true, review: !this.view.review });
  close = () => this.update({ target: undefined, selected: undefined, visible: false });
  reset = () => {
    if (this.view.expanded || this.view.review || this.view.target) this.update(transientReset);
  };
  show(selected?: string) {
    if (!this.current() || this.docks.size > 1 || this.panels.size > 1) return false;
    const target = this.tabs.size === 1 || !this.panels.size ? 'tab' : 'panel';
    if (target === 'tab' && !this.tabs.size && !this.openTab()) return false;
    this.update({ selected, target, review: false, visible: this.view.target === target && this.view.visible });
    return true;
  }
  measure(surface: Surface, token: object, visible: boolean) {
    if (this.view.target !== surface || !(surface === 'tab' ? this.tabs : this.panels).has(token)) return;
    if (visible) {
      if (!this.view.visible) this.update({ visible });
    } else if (!this.view.visible && surface === 'panel' && this.current() && this.openTab()) {
      // An explicit request hit a section the host had already folded.
      this.update({ target: 'tab' });
    } else this.close();
  }
}

export type CollaborationStoresOptions = { storage?: FailedDismissalStorage | null };

// DSH may reuse a session id. Each new binding gets a fresh selection and tab token.
export function collaborationStores(
  binding: (id: string) => CollaborationBinding | undefined,
  open: (sessionId: string, instance: number) => boolean,
  options?: CollaborationStoresOptions,
) {
  const states = new WeakMap<object, Collaboration>();
  const dismissals = createFailedDismissals(options?.storage);
  let sequence = 0;
  return (sessionId: string) => {
    const key = binding(sessionId);
    if (!key) return;
    let state = states.get(key);
    if (!state) {
      const instance = ++sequence;
      state = new Collaboration(sessionId, instance, () => binding(sessionId) === key,
        () => open(sessionId, instance), key.session?.projections.faceOf('sessionListMetadata'), dismissals);
      states.set(key, state);
    }
    return state;
  };
}

export type RunsListSource = {
  getSnapshot(): { runs: readonly Run[] };
  subscribe(listener: () => void): () => void;
};

/**
 * Reactive session working-set projection for sidebar activity sources.
 * Recomputes only on run updates, failed-dismissal changes, prompt advances, or session rebinds.
 */
export function observeSessionWorkingSet(
  sessionId: string,
  list: RunsListSource,
  resolveStore?: Collaboration | (() => Collaboration | undefined),
  subscribeBinding?: (listener: () => void) => () => void,
) {
  const getStore = typeof resolveStore === 'function' ? resolveStore : () => resolveStore;
  let runs: readonly Run[] | undefined;
  let boundStore: Collaboration | undefined;
  let boundFailedRevision: number | undefined;
  let boundPromptAt: number | null | undefined;
  let items: Run[] = [];
  return {
    getSnapshot(): readonly Run[] {
      const next = list.getSnapshot().runs;
      const store = getStore();
      const failedRevision = store?.get().failedRevision;
      const lastPromptAt = store?.prompt.getSnapshot()?.lastPromptAt;
      if (runs !== next || boundStore !== store ||
          boundFailedRevision !== failedRevision || boundPromptAt !== lastPromptAt) {
        runs = next;
        boundStore = store;
        boundFailedRevision = failedRevision;
        boundPromptAt = lastPromptAt;
        items = next.filter(run => visibleInSession(run, sessionId) && isLocalAgentRunInWorkingSet(run) &&
          !(store ? store.isHiddenFailed(run, lastPromptAt) : shouldAutoHideFailedRun(run, lastPromptAt)));
      }
      return items;
    },
    subscribe(listener: () => void) {
      let activeStore: Collaboration | undefined;
      let stopStore = () => {};
      let stopPrompt = () => {};
      const syncStore = () => {
        const next = getStore();
        if (next === activeStore) return false;
        stopStore();
        stopPrompt();
        activeStore = next;
        if (next) {
          let seenRevision = next.get().failedRevision;
          stopStore = next.subscribe(() => {
            const rev = next.get().failedRevision;
            if (rev === seenRevision) return;
            seenRevision = rev;
            listener();
          });
          let seenPromptAt = next.prompt.getSnapshot()?.lastPromptAt;
          stopPrompt = next.prompt.subscribe(() => {
            const promptAt = next.prompt.getSnapshot()?.lastPromptAt;
            if (promptAt === seenPromptAt) return;
            seenPromptAt = promptAt;
            listener();
          });
        } else {
          stopStore = () => {};
          stopPrompt = () => {};
        }
        return true;
      };
      syncStore();
      const stopList = list.subscribe(() => { syncStore(); listener(); });
      const stopBinding = subscribeBinding?.(() => { if (syncStore()) listener(); }) ?? (() => {});
      return () => { stopList(); stopBinding(); stopStore(); stopPrompt(); };
    },
  };
}
