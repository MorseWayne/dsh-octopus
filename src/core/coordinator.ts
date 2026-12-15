/** Public capabilities of a coordinator, shared by the DSH and ACP tool catalogs. */
export const COORDINATOR_PRESET = 'octopus-coordinator';

const allowed = new Set([
  'local_agent_delegate', 'local_agent_result', 'local_agent_status', 'local_agent_cancel', 'local_agent_worktree',
  'bash', 'pwsh', 'read', 'read_image', 'skill', 'ask_user_question', 'todo_write', 'exit_plan_mode', 'present',
  'web_search', 'web_fetch', 'create_goal', 'get_goal', 'update_goal',
  'timeline_tree', 'timeline_tasks', 'timeline_read', 'timeline_reply', 'timeline_pull',
  'mnemon_recall', 'mnemon_document_search', 'mnemon_document_manage', 'mnemon_document_create',
  'mnemon_runtime_memory', 'mnemon_view_route', 'mnemon_view_action',
]);

export function isCoordinatorTool(name: string): boolean {
  return allowed.has(name);
}
