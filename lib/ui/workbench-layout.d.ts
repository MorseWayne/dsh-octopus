/**
 * Pure persistence & keyboard helpers for the collapsible/resizable workbench rail
 * and full-page diff reviewer preferences. Safe under SSR and restricted storage.
 */
export declare const RAIL_MIN_WIDTH = 220;
export declare const RAIL_MAX_WIDTH = 420;
export declare const RAIL_DEFAULT_WIDTH = 276;
export declare const DIFF_TREE_MIN_WIDTH = 200;
export declare const DIFF_TREE_MAX_WIDTH = 420;
export declare const DIFF_TREE_DEFAULT_WIDTH = 264;
export declare const STORAGE_RAIL_COLLAPSED = "dsh-octopus:rail-collapsed";
export declare const STORAGE_RAIL_WIDTH = "dsh-octopus:rail-width";
export declare const STORAGE_DIFF_MODE = "dsh-octopus:diff-mode";
export declare const STORAGE_DIFF_WRAP = "dsh-octopus:diff-wrap";
export declare const STORAGE_DIFF_HIDE_GENERATED = "dsh-octopus:diff-hide-generated";
export declare const STORAGE_DIFF_TREE_WIDTH = "dsh-octopus:diff-tree-width";
export declare function clampWidth(value: number, min: number, max: number, fallback: number): number;
export declare function clampRailWidth(value: number): number;
export declare function clampDiffTreeWidth(value: number): number;
export interface KeyEventTargetLike {
    tagName?: string | undefined;
    isContentEditable?: boolean | undefined;
    closest?: ((selector: string) => unknown) | undefined;
}
export interface ShortcutKeyEventLike {
    key: string;
    metaKey?: boolean | undefined;
    ctrlKey?: boolean | undefined;
    altKey?: boolean | undefined;
    defaultPrevented?: boolean | undefined;
    target?: EventTarget | KeyEventTargetLike | null | undefined;
}
export declare function isEditableEventTarget(target: EventTarget | KeyEventTargetLike | null | undefined): boolean;
export declare function shouldToggleRailOnKeydown(event: ShortcutKeyEventLike, context: {
    tasksActive: boolean;
    fullDiffOpen: boolean;
    modalOpen: boolean;
}): boolean;
export declare function shouldCloseFullDiffOnKeydown(event: ShortcutKeyEventLike, context: {
    fullDiffOpen: boolean;
    editingNote: boolean;
}): boolean;
export declare function workbenchTasksGridColumns(collapsed: boolean, width: number, fullDiffOpen: boolean): string;
export declare function readStoredBoolean(key: string, fallback: boolean): boolean;
export declare function writeStoredBoolean(key: string, value: boolean): void;
export declare function readStoredNumber(key: string, min: number, max: number, fallback: number): number;
export declare function writeStoredNumber(key: string, value: number): void;
export declare function readStoredDiffMode(fallback?: 'split' | 'unified'): 'split' | 'unified';
export declare function writeStoredDiffMode(mode: 'split' | 'unified'): void;
