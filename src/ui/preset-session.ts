import type { Context } from '@deepseek-ai/cordis';
import { isMode } from './preset-default.ts';

type Session = {
  id: string;
  blank: boolean;
  running: boolean;
  origin?: string;
  retainedBy: { mainView?: number };
  projectionValues?: { agentPreset?: string; agentPresetSelectable?: boolean;
    modelSelection?: { next?: { provider?: string; model?: string } | null } };
};
type Reply = { ok: true; value: string | null } | { ok: false; error: { code: string; message: string } };
type Host = {
  on(event: string, listener: () => void): () => void;
  sessions: {
    list: {
      getSnapshot(): { phase: string; byId: Record<string, Session> };
      subscribe(listener: () => void): () => void;
    };
    binding(id: string): object | undefined;
  };
  remote: { agentPresets: {
    composed(sessionId: string): Promise<Reply>;
    select(sessionId: string, preset: string): Promise<Reply>;
  } };
};
type Navigation = {
  uiWorkspace: { openSession?(id: string): void; startSession(workspace: string | undefined, options: { agentPreset: string; clearPreviousDraft: false }): void };
  workspaces: { list: { getSnapshot(): { phase: string; items: readonly { workspaceId: string; sessionIds: readonly string[] }[] } } };
};
type Seat = { id: string; blank: boolean; activity?: string; preset?: string; binding?: object };
type State = {
  seat?: Seat;
  canStart: boolean;
  switching?: boolean;
  error?: 'locked' | 'changed' | 'refused' | 'workspace';
};

// Only the main conversation is a target. A selected workbench run or a
// recently used session is never authority to change that session's preset.
function current(host: Host): Seat | undefined {
  const active = Object.values(host.sessions.list.getSnapshot().byId).filter(s => (s.retainedBy?.mainView ?? 0) > 0);
  const row = active.length === 1 ? active[0] : undefined;
  if (!row || row.origin === 'subagent') return;
  const binding = host.sessions.binding(row.id);
  const preset = row.projectionValues?.agentPreset;
  const next = row.projectionValues?.modelSelection?.next;
  return { id: row.id, activity: JSON.stringify([row.running, next?.provider, next?.model]), ...(binding && { binding }), ...(preset && { preset }),
    blank: row.blank === true && !row.running && row.projectionValues?.agentPresetSelectable !== false };
}

/** Live conversation state is independent of the persisted new-session default. */
export function createPresetSession(ctx: Context) {
  let host: Host | undefined, navigation: Navigation | undefined;
  let state: State = { canStart: false };
  let version = 0;
  const listeners = new Set<() => void>();
  const publish = (next: State) => {
    state = next;
    for (const listener of listeners) listener();
  };
  let projection: string | undefined;
  function sync(force = false) {
    const seat = host && current(host);
    const previous = state.seat;
    const same = previous?.id === seat?.id && previous?.binding === seat?.binding;
    // A newer Host lock takes precedence over a lagging blank summary.
    if (same && seat && state.error === 'locked') seat.blank = false;
    if (!force && same && previous?.blank === seat?.blank && previous?.activity === seat?.activity && projection === seat?.preset) return;
    const token = ++version;
    projection = seat?.preset;
    publish({ canStart: !!navigation, ...(seat && { seat }) });
    // A fresh blank can have a composed preset but no log entry yet.
    if (host && seat?.binding && !seat.preset && listeners.size) {
      void host.remote.agentPresets.composed(seat.id).then(reply => {
        if (token === version && reply.ok && reply.value) publish({ ...state, seat: { ...seat, preset: reply.value } });
      }).catch(() => { /* Do not substitute the global default for an unknown session. */ });
    }
  }
  ctx.inject(['sessions', 'remote:agentPresets'], child => {
    const bound = child as unknown as Host;
    if (!bound.sessions?.binding || !bound.remote?.agentPresets?.select) return;
    host = bound;
    const stop = bound.sessions.list.subscribe(() => { if (listeners.size) sync(); });
    sync(true);
    const stopReset = bound.on('connection/reset', () => sync(true));
    child.effect(() => () => {
      stop();
      stopReset();
      if (host === bound) { host = undefined; sync(true); }
    }, 'octopus: preset session');
  });
  ctx.inject(['uiWorkspace', 'workspaces'], child => {
    navigation = child as unknown as Navigation;
    publish({ ...state, canStart: true });
    child.effect(() => () => { navigation = undefined; publish({ ...state, canStart: false }); }, 'octopus: preset navigation');
  });
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) sync(true);
      return () => { listeners.delete(listener); };
    },
    async switchBlank(expected: Seat, id: string) {
      if (!host || state.switching || state.error === 'locked' || !isMode(id) || id === expected.preset) return;
      const seat = current(host);
      if (!expected.blank || !expected.binding || !seat?.blank || seat.id !== expected.id ||
          seat.binding !== expected.binding || (seat.preset && seat.preset !== expected.preset)) {
        sync(true);
        publish({ ...state, error: 'changed' });
        return;
      }
      const token = ++version;
      publish({ ...state, switching: true });
      try {
        const result = await host.remote.agentPresets.select(seat.id, id);
        if (token !== version) return;
        const live = current(host);
        if (live?.id !== seat.id || live.binding !== seat.binding || !live.blank) return sync(true);
        if (!result.ok && result.error.code === 'agent-preset/locked') {
          publish({ canStart: !!navigation, seat: { ...expected, blank: false }, error: 'locked' });
        } else if (result.ok && result.value === id) {
          publish({ canStart: !!navigation, seat: { ...seat, preset: id } });
        } else publish({ canStart: !!navigation, seat: expected, error: 'refused' });
      } catch {
        if (token === version) publish({ canStart: !!navigation, seat: expected, error: 'refused' });
      }
    },
    canOpen(id: string) {
      const list = navigation?.workspaces.list.getSnapshot();
      return !!navigation?.uiWorkspace.openSession && list?.phase === 'ready'
        && list.items.some(item => item.sessionIds.includes(state.seat?.id ?? '') && item.sessionIds.includes(id));
    },
    open(id: string) {
      if (!this.canOpen(id) || !host || current(host)?.id !== state.seat?.id) return false;
      navigation!.uiWorkspace.openSession!(id);
      return true;
    },
    start(id: string) {
      if (!navigation || !isMode(id)) return false;
      const list = navigation.workspaces.list.getSnapshot();
      const target = host && current(host);
      const workspace = target && list.items.find(row => row.sessionIds.includes(target.id));
      // startSession clears the main view when it cannot resolve a workspace.
      // Keep the settings page open instead; never fall back to a different project.
      if (list.phase !== 'ready' || !list.items.length || host?.sessions.list.getSnapshot().phase !== 'ready' ||
          (target && !workspace) || target?.id !== state.seat?.id) {
        publish({ ...state, error: 'workspace' });
        return false;
      }
      navigation.uiWorkspace.startSession(workspace?.workspaceId, { agentPreset: id, clearPreviousDraft: false });
      return true;
    },
  };
}
