import { PreparationRefused } from "./dispatch-receipt.js";
/** Canonical ID allocated by the native Team board (local to one Lead). */
export function isTeamTaskId(value) {
    return typeof value === 'string' && /^task-[1-9]\d{0,15}$/u.test(value) && Number.isSafeInteger(Number(value.slice(5)));
}
export function validateTaskId(value) {
    if (!isTeamTaskId(value))
        throw new PreparationRefused('Expected a native Team taskId such as task-1');
}
export function scopesOverlap(left, right) {
    // Host writeScopes are normalized workspace-relative path components, not globs.
    return left.some(a => right.some(b => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
}
//# sourceMappingURL=team-task.js.map