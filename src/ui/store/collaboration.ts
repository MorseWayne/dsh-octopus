import { isEmptyCleanedWorktree, isLocalAgentRunInWorkingSet, visibleInSession,
  type LocalAgentRunSnapshot as Run } from '../../core/local-agent-runs.ts';

type PromptSource = {
  getSnapshot(): { lastPromptAt: number | null } | undefined;
  subscribe(listener: () => void): () => void;
};
export type CollaborationBinding = {
  session?: { projections: { faceOf(key: 'sessionListMetadata'): PromptSource } };
};
const noPrompt: PromptSource = { getSnapshot: () => undefined, subscribe: () => () => {} };

// Acknowledgement ends coordinator work, not the user's opportunity to read the result.
// Compare the finish time: a resumed run retains the start time of its first turn.
export function collaborationTasks(all: readonly Run[], sessionId: string, lastPromptAt: number | null | undefined,
  hiddenThrough = 0) {
  const current: Run[] = [], recent: Run[] = [];
  let latest = 0;
  for (const run of all) {
    if (!visibleInSession(run, sessionId) || run.sessionArchived) continue;
    if (isLocalAgentRunInWorkingSet(run)) {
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
  expanded: boolean;
  review: boolean;
  selected: string | undefined;
  target: Surface | undefined;
  visible: boolean;
};
const initial: View = { hiddenThrough: 0, expanded: false, review: false, selected: undefined, target: undefined, visible: false };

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

  constructor(sessionId: string, instance: number, current: () => boolean, openTab: () => boolean, prompt = noPrompt) {
    this.prompt = prompt;
    this.sessionId = sessionId;
    this.instance = instance;
    this.current = current;
    this.openTab = openTab;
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
  dismiss = (latest: number) => this.update({ ...initial, hiddenThrough: latest });
  toggle = () => this.update({ expanded: !this.view.expanded, review: false });
  review = () => this.update({ expanded: true, review: !this.view.review });
  close = () => this.update({ target: undefined, selected: undefined, visible: false });
  reset = () => {
    if (this.view.expanded || this.view.review || this.view.target) this.update({ ...initial, hiddenThrough: this.view.hiddenThrough });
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

// DSH may reuse a session id. Each new binding gets a fresh selection and tab token.
export function collaborationStores(binding: (id: string) => CollaborationBinding | undefined,
  open: (sessionId: string, instance: number) => boolean) {
  const states = new WeakMap<object, Collaboration>();
  let sequence = 0;
  return (sessionId: string) => {
    const key = binding(sessionId);
    if (!key) return;
    let state = states.get(key);
    if (!state) {
      const instance = ++sequence;
      state = new Collaboration(sessionId, instance, () => binding(sessionId) === key,
        () => open(sessionId, instance), key.session?.projections.faceOf('sessionListMetadata'));
      states.set(key, state);
    }
    return state;
  };
}
