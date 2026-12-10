export const LOCAL_AGENT_HOST_TOOLS_PATH = 'api/team-router/local-agents/host-tools';
export const MNEMON_READ_ONLY_TOOLS = Object.freeze([
    'mnemon_recall', 'mnemon_related', 'mnemon_document_search', 'mnemon_memory_bodies', 'mnemon_status',
]);
export const MNEMON_BLOCKED_WRITE_TOOLS = Object.freeze([
    'mnemon_runtime_memory', 'mnemon_remember', 'mnemon_document_create', 'mnemon_document_manage',
    'mnemon_memory_body_create', 'mnemon_memory_body_update', 'mnemon_memory_body_merge', 'mnemon_link',
    'mnemon_forget', 'mnemon_view_action', 'mnemon_subagent_result',
]);
export const SKILL_BRIDGE_TOOLS = Object.freeze(['skill']);
export const READ_ONLY_HELPER_TOOLS = Object.freeze(['web_fetch', 'read_image']);
export const MAX_ALLOWED_HOST_TOOLS = 128;
export const HOST_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export function createDefaultHostCapabilitiesConfig() {
    return { enabled: true, mnemonReadOnly: true, skills: true, readOnlyHelpers: true, allowedTools: [], allowWhitelistInReadOnly: true };
}
export function effectiveHostCapabilitiesConfig(cfg) {
    return cfg ?? createDefaultHostCapabilitiesConfig();
}
const blockedTools = new Set([
    'subagent', 'smart_subagent', 'reviewed_subagent', 'subagent_fork', 'list_agents', 'wait_agent', 'send_message',
    'list_subagent_models', 'team_route_delegate', 'team_route_status', 'team_route_cancel', 'local_agent_delegate',
    'local_agent_status', 'local_agent_result', 'local_agent_cancel', 'local_agent_worktree', 'workflow', 'ask_user_question', 'agy_acp_tool',
    'agy_read_history', 'run_code', 'create_skill', 'timeline_tree', 'timeline_tasks', 'timeline_reply', 'timeline_pull',
    'exit_plan_mode', 'team_task_create', 'team_task_update',
    'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh', 'job_list', 'job_output', 'job_kill',
    'enter_worktree', 'exit_worktree', 'create_worktree', 'working_directory', 'todo_write', 'ops_inspect_local_file',
    'ops_glob', 'ops_grep', 'ops_read_files', 'ops_write_file', 'ops_edit_file', 'ops_replace', 'ops_diff', 'ops_stat',
    'ops_copy', 'ops_move', 'ops_remove', 'ops_result', 'ops_discover_tools', ...MNEMON_BLOCKED_WRITE_TOOLS,
]);
const presets = new Map();
for (const name of SKILL_BRIDGE_TOOLS)
    presets.set(name, 'skills');
for (const name of READ_ONLY_HELPER_TOOLS)
    presets.set(name, 'readOnlyHelpers');
const MNEMON_READ_ONLY_SET = new Set(MNEMON_READ_ONLY_TOOLS);
const KNOWN_DSH_BUILTIN_TOOLS = new Set([
    'web_search',
    'present',
    'office_render',
    'office_convert',
    'office_recalculate',
    'get_goal',
    'create_goal',
    'update_goal',
    'team_task_list',
    'team_task_get',
    'plugin_manager',
    'cordis_inspect',
]);
function isKnownDshBuiltinTool(name) {
    return KNOWN_DSH_BUILTIN_TOOLS.has(name) || name.startsWith('office_') || name.startsWith('schedule_');
}
export function isHostToolGroupId(value) {
    if (typeof value !== 'string' || !value)
        return false;
    if (value === 'preset:skills' || value === 'preset:readOnlyHelpers' || value === 'dsh:builtin' || value === 'other_plugins') {
        return true;
    }
    if (value.startsWith('plugin:') && value.length > 7)
        return true;
    return value.startsWith('mcp:') && value.length > 4;
}
export function getHostToolPreset(name) {
    return presets.get(name);
}
export function isPresetHostTool(name) {
    return presets.has(name);
}
export function isMnemonReadOnlyTool(name) {
    return MNEMON_READ_ONLY_SET.has(name);
}
export function isUnshareableHostTool(name) {
    return blockedTools.has(name) || name.startsWith('terminal_') || name.startsWith('user_terminal_');
}
export function parseMcpToolServerName(name) {
    return /^mcp__(.+?)__.+$/.exec(name)?.[1] ?? /^mcp_([^_]+)_.+$/.exec(name)?.[1];
}
export function classifyShareableHostTool(name, description = '', origin) {
    if (!HOST_TOOL_NAME_RE.test(name) || isUnshareableHostTool(name))
        return undefined;
    const preset = presets.get(name);
    if (preset) {
        return {
            name,
            description,
            sourceKind: 'dsh-builtin',
            groupId: `preset:${preset}`,
            groupLabel: 'DSH Built-in',
            preset,
            readOnlySafe: true,
        };
    }
    const serverName = parseMcpToolServerName(name);
    if (serverName) {
        return {
            name,
            description,
            sourceKind: 'mcp',
            groupId: `mcp:${serverName}`,
            groupLabel: 'MCP: ' + serverName,
            serverName,
        };
    }
    if (origin?.kind === 'dsh-builtin' || (!origin && isKnownDshBuiltinTool(name))) {
        return {
            name,
            description,
            sourceKind: 'dsh-builtin',
            groupId: 'dsh:builtin',
            groupLabel: 'DSH Built-in',
        };
    }
    const isMnemonRo = MNEMON_READ_ONLY_SET.has(name);
    if (origin?.kind === 'plugin' && origin.packageName) {
        return {
            name,
            description,
            sourceKind: 'plugin',
            packageName: origin.packageName,
            groupId: `plugin:${origin.packageName}`,
            groupLabel: origin.groupTitles?.en || origin.packageName,
            ...(origin.groupTitles ? { groupTitles: origin.groupTitles } : {}),
            ...(origin.groupDescriptions ? { groupDescriptions: origin.groupDescriptions } : {}),
            ...(isMnemonRo ? { defaultRecommended: true, readOnlySafe: true } : {}),
        };
    }
    if (isMnemonRo) {
        return {
            name,
            description,
            sourceKind: 'plugin',
            packageName: 'dsh-mnemon',
            groupId: 'plugin:dsh-mnemon',
            groupLabel: 'dsh-mnemon',
            defaultRecommended: true,
            readOnlySafe: true,
        };
    }
    return {
        name,
        description,
        sourceKind: 'plugin',
        groupId: 'other_plugins',
        groupLabel: 'Other Extension Tools',
    };
}
export function resolvePermittedBridgeToolNames(availableNames, config, readOnlyRun) {
    const effective = effectiveHostCapabilitiesConfig(config);
    const result = new Set();
    if (!effective.enabled)
        return result;
    const allowed = new Set(!readOnlyRun || effective.allowWhitelistInReadOnly ? effective.allowedTools : []);
    for (const name of availableNames) {
        if (!HOST_TOOL_NAME_RE.test(name) || isUnshareableHostTool(name))
            continue;
        const preset = presets.get(name);
        if (preset && effective[preset]) {
            result.add(name);
            continue;
        }
        if (MNEMON_READ_ONLY_SET.has(name) && effective.mnemonReadOnly) {
            result.add(name);
            continue;
        }
        if (allowed.has(name))
            result.add(name);
    }
    return result;
}
//# sourceMappingURL=host-tool-policy.js.map