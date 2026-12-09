// Agent Client Protocol (ACP) JSON-RPC 2.0 types, verified against agy 1.5.16.
export function supportsSessionLoad(init) {
    const caps = init?.agentCapabilities;
    if (!caps)
        return false;
    if (caps.loadSession === true || caps.load_session === true)
        return true;
    if (caps.sessionCapabilities && typeof caps.sessionCapabilities === 'object' && 'load' in caps.sessionCapabilities) {
        return true;
    }
    if (caps.session_capabilities && typeof caps.session_capabilities === 'object' && 'load' in caps.session_capabilities) {
        return true;
    }
    return false;
}
export function supportsSessionResume(init) {
    const caps = init?.agentCapabilities;
    if (!caps)
        return false;
    const values = [caps.sessionCapabilities?.resume, caps.session_capabilities?.resume];
    return !values.includes(false) && values.some(value => value === true || (value !== null && typeof value === 'object' && !Array.isArray(value)));
}
export function supportsMcpHttp(init) {
    return init?.agentCapabilities?.mcpCapabilities?.http === true;
}
//# sourceMappingURL=protocol.js.map