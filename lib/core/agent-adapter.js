export const DELEGATED_APPROVAL_POLICIES = ['auto', 'review', 'file-only'];
export function isDelegatedApprovalPolicy(value) {
    return DELEGATED_APPROVAL_POLICIES.some(policy => policy === value);
}
export const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
export function isValidAgentId(value) {
    return typeof value === 'string' && AGENT_ID_PATTERN.test(value)
        && value !== 'constructor' && value !== 'prototype' && value !== '__proto__';
}
export const BUILTIN_AGENT_MANIFESTS = {
    codex: {
        id: 'codex', label: 'Codex CLI', atlasProvider: 'openai-codex', multiAccount: false,
        quotaGranularity: 'account', supportsStrictReadOnly: true, supportsWorktreeConfinement: true,
        supportsNativeResume: true, supportsLiveSteer: true, supportsMcpBridge: ['stdio'],
    },
    agy: {
        id: 'agy', label: 'Antigravity (AGY)', atlasProvider: 'antigravity-acp', multiAccount: true,
        quotaGranularity: 'model-group', supportsStrictReadOnly: true, supportsWorktreeConfinement: true,
        supportsNativeResume: true, supportsLiveSteer: false, supportsMcpBridge: ['http', 'stdio'],
    },
};
export function inferModelQuotaGroup(modelId) {
    return /^(gemini|claude)(?:[-\s]|$)/i.exec(modelId)?.[1]?.toLowerCase();
}
//# sourceMappingURL=agent-adapter.js.map