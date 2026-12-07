export function getDshJobRegistry(ctx) {
    const raw = ctx.get?.('jobs');
    if (!raw || typeof raw !== 'object')
        return undefined;
    const candidate = raw;
    if (typeof candidate.start === 'function'
        && typeof candidate.wait === 'function'
        && typeof candidate.kill === 'function'
        && typeof candidate.remove === 'function') {
        return candidate;
    }
    return undefined;
}
//# sourceMappingURL=local-agent-jobs.js.map