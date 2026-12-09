let state = { activeTab: 'tasks' };
let layout;
const listeners = new Set();
export const workbenchNavigation = {
    subscribe(listener) {
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    },
    snapshot: () => state,
};
export function bindOctopusLayout(service) {
    layout = service;
    return () => {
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
export function openWorkbench(tab = 'tasks', runId) {
    if (!layout)
        return;
    state = { ...state, activeTab: tab, ...(runId ? { selectedRunId: runId } : {}) };
    for (const listener of listeners)
        listener();
    layout.selectPanel('octopus');
}
export function selectWorkbenchRun(runId) {
    state = { activeTab: state.activeTab, ...(runId ? { selectedRunId: runId } : {}) };
    for (const listener of listeners)
        listener();
}
//# sourceMappingURL=octopus-navigation.js.map