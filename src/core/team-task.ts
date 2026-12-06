import { PreparationRefused } from './dispatch-receipt.ts';

/** Canonical ID allocated by the native Team board (local to one Lead). */
export function isTeamTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^task-[1-9]\d{0,15}$/u.test(value) && Number.isSafeInteger(Number(value.slice(5)));
}

export function validateTaskId(value: unknown): asserts value is string {
  if (!isTeamTaskId(value)) throw new PreparationRefused('Expected a native Team taskId such as task-1');
}

export function scopesOverlap(left: readonly string[], right: readonly string[]): boolean {
  // Host writeScopes are normalized workspace-relative path components, not globs.
  return left.some(a => right.some(b => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
}
