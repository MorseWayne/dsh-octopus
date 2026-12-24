import { MIRROR_TOOL_NAMES, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME } from './agy-types.ts';

export const LOCAL_AGENT_HOST_TOOLS_PATH = 'api/octopus/host-tools';
export const MNEMON_READ_ONLY_TOOLS = Object.freeze([
  'mnemon_recall', 'mnemon_related', 'mnemon_document_search', 'mnemon_memory_bodies', 'mnemon_status',
] as const);
export const MNEMON_BLOCKED_WRITE_TOOLS = Object.freeze([
  'mnemon_runtime_memory', 'mnemon_remember', 'mnemon_document_create', 'mnemon_document_manage',
  'mnemon_memory_body_create', 'mnemon_memory_body_update', 'mnemon_memory_body_merge', 'mnemon_link',
  'mnemon_forget', 'mnemon_view_action', 'mnemon_subagent_result',
] as const);
export const SKILL_BRIDGE_TOOLS = Object.freeze(['skill'] as const);
export const READ_ONLY_HELPER_TOOLS = Object.freeze(['web_fetch', 'read_image'] as const);
export const MAX_ALLOWED_HOST_TOOLS = 128;
export const HOST_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type HostToolPresetGroup = 'skills' | 'readOnlyHelpers';
export type HostToolSourceKind = 'dsh-builtin' | 'mcp' | 'plugin';
export type HostToolGroupId =
  | 'preset:skills'
  | 'preset:readOnlyHelpers'
  | 'dsh:builtin'
  | `plugin:${string}`
  | `mcp:${string}`
  | 'other_plugins';

export interface HostToolLocalizedText {
  en?: string;
  zh?: string;
}

export interface HostToolOriginHint {
  kind: 'dsh-builtin' | 'plugin';
  packageName?: string;
  groupTitles?: HostToolLocalizedText;
  groupDescriptions?: HostToolLocalizedText;
}

export interface HostToolCatalogItem {
  name: string;
  description: string;
  sourceKind: HostToolSourceKind;
  groupId: HostToolGroupId;
  groupLabel: string;
  serverName?: string;
  packageName?: string;
  groupTitles?: HostToolLocalizedText;
  groupDescriptions?: HostToolLocalizedText;
  preset?: HostToolPresetGroup;
  readOnlySafe?: boolean;
  defaultRecommended?: boolean;
}
export interface HostToolCatalogResponse { tools: HostToolCatalogItem[] }
export interface LocalAgentHostCapabilitiesConfig {
  enabled: boolean;
  mnemonReadOnly: boolean;
  skills: boolean;
  readOnlyHelpers: boolean;
  allowedTools: string[];
  allowWhitelistInReadOnly: boolean;
}

export type BridgeHostCapabilitiesPolicy = Omit<LocalAgentHostCapabilitiesConfig, 'allowedTools'> & {
  allowedTools: readonly string[];
};

export function createDefaultHostCapabilitiesConfig(): LocalAgentHostCapabilitiesConfig {
  return { enabled: true, mnemonReadOnly: true, skills: true, readOnlyHelpers: true, allowedTools: [], allowWhitelistInReadOnly: true };
}

export function effectiveHostCapabilitiesConfig(cfg?: LocalAgentHostCapabilitiesConfig): LocalAgentHostCapabilitiesConfig {
  return cfg ?? createDefaultHostCapabilitiesConfig();
}

// Delegated agents cannot change the owner's execution host or delegate recursively.
// AGY main conversations can expose local_agent_* but never the retired tool family.
const nativeControlTools = new Set([
  'subagent', 'smart_subagent', 'reviewed_subagent', 'list_agents', 'wait_agent', 'send_message',
  'list_subagent_models', 'octopus_delegate', 'octopus_status', 'octopus_cancel', 'local_agent_wait', 'change_host', 'list_host',
]);
export function isNativeControlTool(name: string): boolean {
  return nativeControlTools.has(name) || name.startsWith('team_task_') || name.startsWith('subagent_');
}

export const SHOW_TOOLS_NAME = 'octopus_show_tools';
const blockedTools = new Set<string>([
  SHOW_TOOLS_NAME,
  'local_agent_delegate',
  'local_agent_status', 'local_agent_result', 'local_agent_cancel', 'local_agent_worktree', 'local_agent_brief', 'ask_user_question',
  ...MIRROR_TOOL_NAMES, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME, 'create_skill', 'timeline_tree', 'timeline_tasks', 'timeline_reply', 'timeline_pull',
  'exit_plan_mode',
  'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh', 'job_list', 'job_output', 'job_kill',
  'enter_worktree', 'exit_worktree', 'create_worktree', 'working_directory', 'todo_write', 'ops_inspect_local_file',
  'ops_glob', 'ops_grep', 'ops_read_files', 'ops_write_file', 'ops_edit_file', 'ops_replace', 'ops_diff', 'ops_stat',
  'ops_copy', 'ops_move', 'ops_remove', 'ops_result', 'ops_discover_tools', ...MNEMON_BLOCKED_WRITE_TOOLS,
]);

const presets = new Map<string, HostToolPresetGroup>();
for (const name of SKILL_BRIDGE_TOOLS) presets.set(name, 'skills');
for (const name of READ_ONLY_HELPER_TOOLS) presets.set(name, 'readOnlyHelpers');

const MNEMON_READ_ONLY_SET = new Set<string>(MNEMON_READ_ONLY_TOOLS);
const KNOWN_DSH_BUILTIN_TOOLS = new Set<string>([
  'web_search',
  'present',
  'document_render',
  'document_convert',
  'document_recalculate',
  'office_render',
  'office_convert',
  'office_recalculate',
  'get_goal',
  'create_goal',
  'update_goal',
  'plugin_manager',
  'cordis_inspect',
]);

export function isKnownDshBuiltinTool(name: string): boolean {
  return KNOWN_DSH_BUILTIN_TOOLS.has(name) || name.startsWith('document_') || name.startsWith('office_') || name.startsWith('schedule_');
}

export function isHostToolGroupId(value: unknown): value is HostToolGroupId {
  if (typeof value !== 'string' || !value) return false;
  if (value === 'preset:skills' || value === 'preset:readOnlyHelpers' || value === 'dsh:builtin' || value === 'other_plugins') {
    return true;
  }
  if (value.startsWith('plugin:') && value.length > 7) return true;
  return value.startsWith('mcp:') && value.length > 4;
}

export function getHostToolPreset(name: string): HostToolPresetGroup | undefined {
  return presets.get(name);
}

export function isPresetHostTool(name: string): boolean {
  return presets.has(name);
}

export function isMnemonReadOnlyTool(name: string): boolean {
  return MNEMON_READ_ONLY_SET.has(name);
}

export function isUnshareableHostTool(name: string): boolean {
  return isNativeControlTool(name) || blockedTools.has(name) || name.startsWith('terminal_') || name.startsWith('user_terminal_');
}

export function parseMcpToolServerName(name: string): string | undefined {
  return /^mcp__(.+?)__.+$/.exec(name)?.[1] ?? /^mcp_([^_]+)_.+$/.exec(name)?.[1];
}

export function classifyShareableHostTool(
  name: string,
  description = '',
  origin?: HostToolOriginHint,
): HostToolCatalogItem | undefined {
  if (!HOST_TOOL_NAME_RE.test(name) || isUnshareableHostTool(name)) return undefined;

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

export function resolvePermittedBridgeToolNames(
  availableNames: Iterable<string>, config: BridgeHostCapabilitiesPolicy | undefined, readOnlyRun: boolean,
  strictReadOnly = false,
): Set<string> {
  const effective = config ?? createDefaultHostCapabilitiesConfig();
  const result = new Set<string>();
  if (!effective.enabled) return result;
  const allowed = new Set(!readOnlyRun || effective.allowWhitelistInReadOnly ? effective.allowedTools : []);
  for (const name of availableNames) {
    if (!HOST_TOOL_NAME_RE.test(name) || isUnshareableHostTool(name)) continue;
    const preset = presets.get(name);
    if (preset && effective[preset]) {
      result.add(name);
      continue;
    }
    if (MNEMON_READ_ONLY_SET.has(name) && effective.mnemonReadOnly) {
      result.add(name);
      continue;
    }
    // Opting in to extra tools on ordinary read-only turns does not classify
    // arbitrary third-party tools as safe for a strict read-only request.
    if (allowed.has(name) && (!strictReadOnly || preset || MNEMON_READ_ONLY_SET.has(name))) result.add(name);
  }
  return result;
}
