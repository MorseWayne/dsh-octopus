export type OctopusTab = 'tasks' | 'worktrees' | 'basics' | 'agents' | 'routing';
export interface OctopusLayout {
    selectPanel(panel: string | null): void;
}
interface NavigationState {
    activeTab: OctopusTab;
    selectedRunId?: string;
}
export declare const workbenchNavigation: {
    subscribe(listener: () => void): () => void;
    snapshot: () => NavigationState;
};
export declare function bindOctopusLayout(service: OctopusLayout): () => void;
export declare function hasWorkbench(): boolean;
export declare function backToChat(): void;
export declare function openWorkbench(tab?: OctopusTab, runId?: string): void;
export declare function selectWorkbenchRun(runId?: string): void;
export {};
