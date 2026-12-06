/** Canonical ID allocated by the native Team board (local to one Lead). */
export declare function isTeamTaskId(value: unknown): value is string;
export declare function validateTaskId(value: unknown): asserts value is string;
export declare function scopesOverlap(left: readonly string[], right: readonly string[]): boolean;
