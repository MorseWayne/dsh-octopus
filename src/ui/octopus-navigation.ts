export type OctopusTab = 'tasks' | 'worktrees' | 'basics' | 'agents' | 'routing';
export interface OctopusLayout {
  panelInfo?: { getSnapshot(): { activePanelId: string | null }; subscribe(listener: () => void): () => void };
  selectPanel(panel: string | null): void;
}
interface NavigationState {
  activeTab: OctopusTab;
  selectedRunId?: string;
  sessionId?: string;
}
let state: NavigationState = { activeTab: 'tasks' };
let layout: OctopusLayout | undefined;
const listeners = new Set<() => void>();

export const workbenchNavigation = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  snapshot: () => state,
};

export function bindOctopusLayout(service: OctopusLayout) {
  layout = service;
  const panel = service.panelInfo;
  const unsubscribe = panel?.subscribe(() => {
    if (panel.getSnapshot().activePanelId !== 'octopus') selectWorkbenchRun();
  });
  return () => {
    unsubscribe?.();
    if (layout === service) {
      layout = undefined;
      state = { activeTab: 'tasks' };
    }
  };
}
export function hasWorkbench() {
  return !!layout;
}
export function backToChat() {
  layout?.selectPanel(null);
}
export function openWorkbench(tab: OctopusTab = 'tasks', runId?: string, sessionId?: string) {
  if (!layout) return;
  state = runId ? { activeTab: tab, selectedRunId: runId, ...(sessionId ? { sessionId } : {}) } : { ...state, activeTab: tab };
  for (const listener of listeners) listener();
  layout.selectPanel('octopus');
}

export function selectWorkbenchRun(runId?: string) {
  state = { activeTab: state.activeTab, ...(runId ? { selectedRunId: runId } : {}) };
  for (const listener of listeners) listener();
}
