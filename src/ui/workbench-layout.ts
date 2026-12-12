/**
 * Pure persistence & keyboard helpers for the collapsible/resizable workbench rail
 * and full-page diff reviewer preferences. Safe under SSR and restricted storage.
 */

export const RAIL_MIN_WIDTH = 220;
export const RAIL_MAX_WIDTH = 420;
export const RAIL_DEFAULT_WIDTH = 276;
export const DIFF_TREE_MIN_WIDTH = 200;
export const DIFF_TREE_MAX_WIDTH = 420;
export const DIFF_TREE_DEFAULT_WIDTH = 264;

export const STORAGE_RAIL_COLLAPSED = 'dsh-octopus:rail-collapsed';
export const STORAGE_RAIL_WIDTH = 'dsh-octopus:rail-width';
export const STORAGE_DIFF_MODE = 'dsh-octopus:diff-mode';
export const STORAGE_DIFF_WRAP = 'dsh-octopus:diff-wrap';
export const STORAGE_DIFF_HIDE_GENERATED = 'dsh-octopus:diff-hide-generated';
export const STORAGE_DIFF_TREE_WIDTH = 'dsh-octopus:diff-tree-width';
export const STORAGE_AGENTS_TOOL_TAB = 'dsh-octopus:agents-tool-tab';

export function clampWidth(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

export function clampRailWidth(value: number): number {
  return clampWidth(value, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH, RAIL_DEFAULT_WIDTH);
}

export function clampDiffTreeWidth(value: number): number {
  return clampWidth(value, DIFF_TREE_MIN_WIDTH, DIFF_TREE_MAX_WIDTH, DIFF_TREE_DEFAULT_WIDTH);
}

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

function asKeyEventTarget(target: EventTarget | KeyEventTargetLike | null | undefined): KeyEventTargetLike | null {
  if (!target || typeof target !== 'object') return null;
  return target as KeyEventTargetLike;
}

export function isEditableEventTarget(target: EventTarget | KeyEventTargetLike | null | undefined): boolean {
  const el = asKeyEventTarget(target);
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (typeof el.closest === 'function' && el.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}

export function shouldToggleRailOnKeydown(
  event: ShortcutKeyEventLike,
  context: { tasksActive: boolean; fullDiffOpen: boolean; modalOpen: boolean },
): boolean {
  if (!context.tasksActive || context.fullDiffOpen || context.modalOpen) return false;
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key !== '[') return false;
  const el = asKeyEventTarget(event.target);
  if (isEditableEventTarget(el)) return false;
  if (typeof el?.closest === 'function' && el.closest('[role="dialog"], [role="listbox"]')) {
    return false;
  }
  return true;
}

export function shouldCloseFullDiffOnKeydown(
  event: ShortcutKeyEventLike,
  context: { fullDiffOpen: boolean; editingNote: boolean },
): boolean {
  if (!context.fullDiffOpen || context.editingNote) return false;
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key !== 'Escape') return false;
  if (isEditableEventTarget(event.target)) return false;
  return true;
}

export function workbenchTasksGridColumns(collapsed: boolean, width: number, fullDiffOpen: boolean): string {
  if (fullDiffOpen || collapsed) return 'minmax(0, 1fr)';
  return `${clampRailWidth(width)}px minmax(0, 1fr)`;
}

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredBoolean(key: string, fallback: boolean): boolean {
  const storage = getStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

export function writeStoredBoolean(key: string, value: boolean): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(key, value ? '1' : '0');
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function readStoredNumber(key: string, min: number, max: number, fallback: number): number {
  const storage = getStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    if (raw === null) return fallback;
    return clampWidth(Number(raw), min, max, fallback);
  } catch {
    return fallback;
  }
}

export function writeStoredNumber(key: string, value: number): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(key, String(Math.round(value)));
  } catch {
    // Ignore storage errors.
  }
}

export function readStoredDiffMode(fallback: 'split' | 'unified' = 'split'): 'split' | 'unified' {
  const storage = getStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(STORAGE_DIFF_MODE);
    return raw === 'split' || raw === 'unified' ? raw : fallback;
  } catch {
    return fallback;
  }
}

export function writeStoredDiffMode(mode: 'split' | 'unified'): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_DIFF_MODE, mode);
  } catch {
    // Ignore storage errors.
  }
}

export function readStoredAgentsToolTab(validIds: readonly string[], fallback: string): string {
  const storage = getStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(STORAGE_AGENTS_TOOL_TAB);
    return raw && validIds.includes(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

export function writeStoredAgentsToolTab(tabId: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_AGENTS_TOOL_TAB, tabId);
  } catch {
    // Ignore storage errors.
  }
}
