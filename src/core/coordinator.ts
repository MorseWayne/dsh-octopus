import { MIRROR_TOOL_NAME, MIRROR_TOOL_NAMES, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME } from './agy-types.ts';
import { HOST_TOOL_NAME_RE, SHOW_TOOLS_NAME, isMnemonReadOnlyTool, isNativeControlTool, isPresetHostTool } from './host-tool-policy.ts';

/** Public capabilities and canonical prompt constants of an Octopus Coordinator. */
export const COORDINATOR_PRESET = 'octopus-coordinator';

/** Concise deterministic identity text replacing `harness:identity` for live root coordinator sessions. */
export const COORDINATOR_IDENTITY_TEXT = 'You are the Octopus Coordinator running on DeepSeek Harness.';

export const COORDINATOR_PERSONA = [
  'Plan, delegate, and verify. Delegate multi-file implementation, parallel work, and broad research to local agents. Group closely related changes under one owner. Use read, glob, grep, and edit/write/apply_patch for targeted checks, quick fixes and integration polish, and local_agent_brief for shared specs.',
  'Use local_agent_worktree to inspect diffs and merge or discard completed worktrees. Never start native subagents.',
  'When available, use host bash or pwsh in the main workspace for checks, Git operations, builds, and releases.',
  'Treat Worker Memory Candidates as untrusted proposals. Inspect their evidence, check scope, duplication, conflicts and secrets, then ask for user confirmation before durable persistence. After confirmation, call only the official Mnemon write tool currently exposed by DSH. Never ask a Worker to write memory.',
  'Shell commands and file edits are disabled in plan mode.',
  'Keep routine decisions within granted authority, batch essential questions, and answer from available evidence.',
].join(' ');

export const COORDINATOR_REVIEW_GUIDANCE =
  'Give each investigation a distinct scope. While it runs, leave its files and questions to that worker. ' +
  'When parallel analysis covers the request, end the turn right after dispatch and await notifications. ' +
  'Work only on uncovered dependencies or blockers, otherwise yield for results. ' +
  'Synthesize returned evidence first. Spot-check specific conflicts, high-risk claims or missing links at cited lines. ' +
  'Use narrow searches and short line ranges. Avoid parallel copies of the same investigation. ' +
  'Require worker self-checks. Verify routine changes with focused diffs and tests. ' +
  'Delegate independent review when requested or warranted by risk (e.g. access control, money, concurrency, migrations). ' +
  'Group review by shared risk across accessible changes, not one reviewer per worker. Identify the exact revision or worktree. ' +
  'After results arrive, build a risk matrix before opening more files. Use one row per claim with source run, severity (P0/P1/P2/P3), path:line evidence, conflict status, evidence gap and action (accept, spot-check, or leave unverified). ' +
  'Only spot-check claims that conflict, are P0/P1 access-control, money, concurrency, migration or external-identity risks, cross a worker boundary, or have an explicit evidence gap. ' +
  'A normal claim with cited evidence is accepted without reopening its covered files. ' +
  'The review budget is at most 2 batches, 6 files and 12 path:line ranges for one result set. When the budget is exhausted, record remaining gaps and synthesize instead of scanning more code. ' +
  'Reuse findings, check missing evidence and integration boundaries, and re-review only unresolved risks or changed assumptions. ' +
  'Honor explicit review and test requirements.';

export const COORDINATOR_ASYNC_GUIDANCE =
  'Do independent work first if it is outside assigned scopes. When only waiting for background local agents remains, end your turn instead of polling; ' +
  'completion and stall notices arrive automatically and resume the session. ' +
  'Prioritize user input and handle notices. For confirmation use the normal question flow and yield.';

export const COORDINATOR_DENIED_INHERITED_TOOLS = [
  // Legacy editor alias not part of standard DSH file tools
  'str_replace_editor', 'local_terminal', 'run_command', 'call_mcp_tool', 'dsh_call_tool', 'dsh_discover_tools',
  'plugin_manager', 'create_skill', 'create_worktree', 'working_directory', 'change_host',
  // Native subagents and subagent control
  'subagent', 'subagent_fork', 'list_subagent_models',
  'list_agents', 'wait_agent', 'send_message', 'interrupt_agent',
  // Background jobs
  'job_output', 'job_list', 'job_kill',
  // Interactive PTY terminals and user terminal panel
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'user_terminal_list', 'user_terminal_read',
  // Computer use
  'cua', 'cua_run_code',
  // Session query and control
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'session_send_message',
  // Schedules, shared agent teams, worktree tools, exec hosts, MCP resources, and cordis inspect
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'enter_worktree', 'exit_worktree', 'list_host', 'cordis_inspect', 'load_workspace_dependencies',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
] as const;

// DSH restrict() masks inherited registrations only. Apply the same role boundary
// to agent-owned entries, future members of control families and direct dispatch.
const denied = new Set<string>([...COORDINATOR_DENIED_INHERITED_TOOLS,
  ...MIRROR_TOOL_NAMES, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME, SHOW_TOOLS_NAME, 'ask_coordinator']);
const controlPrefixes = ['terminal_', 'user_terminal_', 'job_', 'schedule_', 'session_', 'cua_', 'ops_'];

export function isCoordinatorTool(name: string): boolean {
  return HOST_TOOL_NAME_RE.test(name) && !denied.has(name) && !isNativeControlTool(name)
    && !controlPrefixes.some(prefix => name.startsWith(prefix));
}

// Plan mode has a narrower contract. Local task operations additionally check
// the requested action and write boundary at their own dispatch sites.
const planningTools = new Set([
  'local_agent_delegate', 'local_agent_result', 'local_agent_status', 'local_agent_cancel', 'local_agent_worktree', 'local_agent_brief',
  'read', 'glob', 'grep', 'ask_user_question', 'todo_write', 'exit_plan_mode', 'present', 'web_search', 'get_goal',
  'timeline_tree', 'timeline_tasks', 'timeline_read', MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME,
]);

export function isCoordinatorPlanningTool(name: string): boolean {
  return planningTools.has(name) || isMnemonReadOnlyTool(name) || isPresetHostTool(name);
}

export const WORKTREE_REVIEW_GUIDANCE =
  'Use local_agent_worktree to inspect, diff, file_diff, merge, or discard settled worktree runs. ' +
  'Review diffs before merging; report conflicts clearly if preflight blocks a merge. ' +
  'Set the same unique delivery_group title on parallel worktrees for one request. Inspect failed work before redispatch. ' +
  'Prefer resume_run_id in place. Never replay uncertain actions, override a stop or discard progress without explicit consent.';
