export type OctopusTab = 'tasks' | 'sessions' | 'worktrees' | 'analytics' | 'basics' | 'agents' | 'routing';
export type OctopusFocusTarget = 'shared-tools';
export interface OctopusFocusRequest {
  target: OctopusFocusTarget;
  seq: number;
}
export interface OctopusLayout {
  panelInfo?: { getSnapshot(): { activePanelId: string | null }; subscribe(listener: () => void): () => void };
  selectPanel(panel: string | null): void;
}
interface NavigationState {
  activeTab: OctopusTab;
  selectedRunId?: string;
  sessionId?: string;
  focusRequest?: OctopusFocusRequest;
  worktreeRunId?: string;
}
let state: NavigationState = { activeTab: 'tasks' };
type LeaveAgents = (proceed: () => void) => void;
let layout: { service: OctopusLayout; leaveAgents: LeaveAgents | undefined } | undefined;
let settings: { open(target: { section: string }): void } | undefined;
export function bindSettingsNavigation(service: NonNullable<typeof settings>) {
  settings = service;
  return () => { if (settings === service) settings = undefined; };
}
let focusSeq = 0;
let consumedFocusSeq = 0;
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

export function bindOctopusLayout(service: OctopusLayout, leaveAgents?: LeaveAgents) {
  const binding = { service, leaveAgents };
  layout = binding;
  const panel = service.panelInfo;
  const unsubscribe = panel?.subscribe(() => {
    if (panel.getSnapshot().activePanelId !== 'octopus') selectWorkbenchRun();
  });
  return () => {
    unsubscribe?.();
    if (layout === binding) {
      layout = undefined;
      state = { activeTab: 'tasks' };
    }
  };
}
export function hasWorkbench() {
  return !!layout;
}
// Only intercept Octopus actions. The host still owns its global navigation.
function navigate(target: OctopusTab | null, apply: (service: OctopusLayout) => void) {
  const binding = layout;
  if (!binding) return;
  const proceed = () => {
    if (binding === layout) apply(binding.service);
  };
  if (state.activeTab === 'agents' && target !== 'agents' && binding.leaveAgents) binding.leaveAgents(proceed);
  else proceed();
}

export function backToChat() {
  navigate(null, service => service.selectPanel(null));
}

export function openWorkbench(tab: OctopusTab = 'tasks', runId?: string, sessionId?: string) {
  navigate(tab, service => {
    const { focusRequest: _prevFocus, worktreeRunId: _prevTree, ...rest } = state;
    state = runId ? { activeTab: tab, selectedRunId: runId, ...(tab === 'worktrees' && { worktreeRunId: runId }), ...(sessionId ? { sessionId } : {}) } : { ...rest, activeTab: tab };
    for (const listener of listeners) listener();
    service.selectPanel('octopus');
  });
}

export function openSharedToolsSettings(): boolean {
  const focusRequest: OctopusFocusRequest = { target: 'shared-tools', seq: ++focusSeq };
  state = {
    ...state,
    activeTab: 'agents',
    focusRequest,
  };
  if (layout) layout.service.selectPanel('octopus');
  else if (settings && !hasInlineTools()) settings.open({ section: 'octopus' });
  for (const listener of listeners) listener();
  return canNavigateToSharedTools();
}

export function isPendingFocusRequest(request: OctopusFocusRequest | undefined, target: OctopusFocusTarget): request is OctopusFocusRequest {
  return Boolean(request && request.target === target && request.seq > consumedFocusSeq);
}

export function acknowledgeFocusRequest(seq: number): void {
  if (seq > consumedFocusSeq) consumedFocusSeq = seq;
}

export function canNavigateToSharedTools(): boolean {
  return !!layout || !!settings || hasInlineTools();
}

function hasInlineTools() {
  return typeof document !== 'undefined' && Boolean(document.querySelector('[data-octopus-section="shared-tools"], [data-octopus-agents-panel]'));
}

export function selectWorkbenchRun(runId?: string) {
  state = { activeTab: state.activeTab, ...(runId ? { selectedRunId: runId } : {}) };
  for (const listener of listeners) listener();
}
