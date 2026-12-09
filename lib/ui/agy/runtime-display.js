import { activeCooldowns, lowQuotaWarnings } from "./account-display.js";
/** These values describe observations, never capability or configuration guesses. */
export function sessionRecovery(s) {
    if (s.resumedVia === 'load' || s.resumedVia === 'resume')
        return `session/${s.resumedVia} 已恢复`;
    return s.resumed ? '已恢复（方式未上报）' : '';
}
export function actualTransport(value) {
    switch (value) {
        case 'http': return 'HTTP';
        case 'stdio': return 'stdio';
        case 'mixed': return 'HTTP + stdio';
        case 'none': return '未挂载';
        default: return '未上报';
    }
}
export function capabilityLabel(v) {
    return v === true ? '支持' : v === false ? '不支持' : '未上报';
}
export function recoveryCapability(caps) {
    return `session/resume：${capabilityLabel(caps?.resumeSession)} · session/load：${capabilityLabel(caps?.loadSession)}`;
}
export function accountAttention(account, at, mode = 'block') {
    if (!account.enabled)
        return '';
    if (account.tosBlocked)
        return '风控隔离';
    if (account.verificationRequired) {
        return account.verificationKind === 'license_required' ? '无有效许可' : '需验证账号';
    }
    if (mode !== 'off' && account.egress?.status === 'unsupported')
        return '上次检测出口受限';
    if (mode !== 'off' && (account.egress?.status === 'error' || account.egress?.status === 'unknown'))
        return '出口待核查';
    if (activeCooldowns(account.families, at).length)
        return '本地冷却';
    if (lowQuotaWarnings(account.quota, at).length)
        return '配额偏低';
    return account.lastError ? '最近请求异常' : '';
}
//# sourceMappingURL=runtime-display.js.map