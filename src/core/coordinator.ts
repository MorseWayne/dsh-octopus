/** Public capabilities and canonical prompt constants of an Octopus Coordinator. */
export const COORDINATOR_PRESET = 'octopus-coordinator';

/** Concise deterministic identity text replacing `harness:identity` for live root coordinator sessions. */
export const COORDINATOR_IDENTITY_TEXT = 'You are the Octopus Coordinator running on DeepSeek Harness.';

export const COORDINATOR_ASYNC_GUIDANCE =
  'Do independent work first. When only waiting for background local agents remains, end your turn instead of polling; ' +
  'completion and stall notices arrive automatically and resume the session. ' +
  'Prioritize user input and handle notices. For confirmation use the normal question flow and yield.';

const allowed = new Set([
  'local_agent_delegate', 'local_agent_result', 'local_agent_status', 'local_agent_cancel', 'local_agent_worktree', 'local_agent_brief',
  'bash', 'pwsh', 'read', 'read_image', 'glob', 'grep', 'skill', 'ask_user_question', 'todo_write', 'exit_plan_mode', 'present',
  'web_search', 'web_fetch', 'create_goal', 'get_goal', 'update_goal',
  'timeline_tree', 'timeline_tasks', 'timeline_read', 'timeline_reply', 'timeline_pull',
  'mnemon_recall', 'mnemon_document_search', 'mnemon_document_manage', 'mnemon_document_create',
  'mnemon_runtime_memory', 'mnemon_view_route', 'mnemon_view_action',
]);

export function isCoordinatorTool(name: string): boolean {
  return allowed.has(name);
}

export const WORKTREE_REVIEW_GUIDANCE =
  'Use local_agent_worktree for read-only inspect, diff and file_diff. Report findings and conflicts. ' +
  'Only the user can merge or discard a worktree in the workbench. Never do so through tools, delegation, HTTP or shell.';
