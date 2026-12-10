/** Owner-only read/stream/control routes for live and recent local agent runs. */
export const LOCAL_AGENT_RUNS_PATH = 'api/team-router/local-agents/runs';
export const LOCAL_AGENT_STREAM_PATH = 'api/team-router/local-agents/runs/stream';
export const LOCAL_AGENT_CANCEL_PATH = 'api/team-router/local-agents/runs/cancel';
export const LOCAL_AGENT_DELETE_PATH = 'api/team-router/local-agents/runs/delete';
export const LOCAL_AGENT_RESUME_PATH = 'api/team-router/local-agents/runs/resume';
export const LOCAL_AGENT_DIFF_PATH = 'api/team-router/local-agents/runs/diff';
export const LOCAL_AGENT_MERGE_PATH = 'api/team-router/local-agents/runs/merge';
export const LOCAL_AGENT_DISCARD_PATH = 'api/team-router/local-agents/runs/discard';
export const LOCAL_AGENT_QUEUE_PATH = 'api/team-router/local-agents/runs/queue';
export const LOCAL_AGENT_HANDOFF_PATH = 'api/team-router/local-agents/runs/handoff';
export const LOCAL_AGENT_START_PATH = LOCAL_AGENT_RUNS_PATH + '/start';
export const LOCAL_AGENT_PREVIEW_PATH = 'api/team-router/local-agents/preview';
export const LOCAL_AGENT_WORKTREES_PATH = 'api/team-router/local-agents/worktrees';
export const LOCAL_AGENT_WORKTREES_CLEANUP_PATH = 'api/team-router/local-agents/worktrees/cleanup';
export const LOCAL_AGENT_WORKTREES_RECONCILE_PATH = 'api/team-router/local-agents/worktrees/reconcile';
export const OCTOPUS_RUNS_PATH = 'api/octopus/runs';
export const OCTOPUS_PREVIEW_PATH = 'api/octopus/routing/preview';
export const OCTOPUS_WORKTREES_PATH = 'api/octopus/worktrees';
export function octopusRunPath(legacy) {
    if (legacy.endsWith(LOCAL_AGENT_PREVIEW_PATH)) {
        return legacy.replace(LOCAL_AGENT_PREVIEW_PATH, OCTOPUS_PREVIEW_PATH);
    }
    if (legacy.includes(LOCAL_AGENT_WORKTREES_PATH)) {
        return legacy.replace(LOCAL_AGENT_WORKTREES_PATH, OCTOPUS_WORKTREES_PATH);
    }
    return legacy.replace(LOCAL_AGENT_RUNS_PATH, OCTOPUS_RUNS_PATH);
}
export function isLocalAgentRunLive(phase) {
    return phase === 'selecting' || phase === 'reviewing' || phase === 'running';
}
export function canResumeLocalAgentRun(snapshot) {
    if (isLocalAgentRunLive(snapshot.phase))
        return false;
    if (!snapshot.agent)
        return false;
    if (snapshot.worktree && snapshot.worktree.status !== 'active')
        return false;
    return true;
}
/** Slice a string without splitting a UTF-16 surrogate pair at the boundary. */
export function safeSlice(value, maxChars) {
    if (maxChars <= 0)
        return '';
    if (value.length <= maxChars)
        return value;
    const code = value.charCodeAt(maxChars - 1);
    // High surrogate (0xD800–0xDBFF) at the cut boundary would become an orphan.
    const end = code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars;
    return value.slice(0, Math.max(0, end));
}
export function truncateRunText(value, maxChars) {
    const normalized = value.replace(/\r\n/g, '\n').trim();
    if (normalized.length <= maxChars)
        return normalized;
    return `${safeSlice(normalized, Math.max(0, maxChars - 1)).trimEnd()}…`;
}
export function summarizeRunTokens(usage) {
    if (!usage)
        return undefined;
    const num = (key) => {
        const raw = usage[key];
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
    };
    const total = num('total_tokens');
    const input = num('input_tokens');
    const output = num('output_tokens');
    const sum = total ?? (input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : undefined);
    if (sum === undefined || sum <= 0)
        return undefined;
    if (sum >= 1_000_000)
        return `${(sum / 1_000_000).toFixed(1)}M tok`;
    if (sum >= 1_000)
        return `${(sum / 1_000).toFixed(1)}k tok`;
    return `${sum} tok`;
}
export function formatRunDuration(ms) {
    const safe = Math.max(0, Math.floor(ms));
    if (safe < 1_000)
        return `${safe}ms`;
    const totalSec = Math.floor(safe / 1_000);
    if (totalSec < 60)
        return `${(safe / 1_000).toFixed(safe < 10_000 ? 1 : 0)}s`;
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${minutes}m ${seconds}s`;
}
//# sourceMappingURL=local-agent-runs.js.map