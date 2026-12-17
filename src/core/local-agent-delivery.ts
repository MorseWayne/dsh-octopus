/**
 * Single source of truth for local-agent delivery, pagination, and reverse-MCP inline budgets.
 * Every host tool, notification builder, worktree reviewer, and AGY reverse-MCP bridge reads
 * from this module so JSON envelopes never collide with transport truncation limits.
 */
export const AGY_MCP_DEFAULT_INLINE_BYTES = 6_500;
export const AGY_MCP_READ_HISTORY_INLINE_BYTES = 13_000;
export const AGY_MCP_READ_INLINE_BYTES = 24_000;

/** Reverse-MCP inline cap for structured/paged `local_agent_*` tool responses (32 KiB). */
export const LOCAL_AGENT_MCP_INLINE_BYTES = 32_768;

/**
 * Serialized JSON UTF-8 byte budget for paged `local_agent_result` / `local_agent_delegate`
 * responses over AGY reverse-MCP or coordinator steps. Leaves >4 KiB headroom below
 * `LOCAL_AGENT_MCP_INLINE_BYTES` for envelope overhead and mid-turn control blocks.
 */
export const COORDINATOR_RESULT_PAGE_BYTES = 28_000;

/** Serialized JSON UTF-8 byte budget for direct (non-AGY, non-coordinator) DSH sessions. */
export const DIRECT_RESULT_PAGE_BYTES = 64_000;

/** Serialized JSON UTF-8 byte budget for `local_agent_worktree` review pages. */
export const COORDINATOR_WORKTREE_PAGE_BYTES = 28_000;
export const DIRECT_WORKTREE_PAGE_BYTES = 48_000;

/** Maximum combined UTF-8 bytes of a small worktree diff auto-inlined inside `inspect`. */
export const WORKTREE_INLINE_DIFF_BYTES = 12_000;
export const WORKTREE_INLINE_MAX_FILES = 5;

/** UTF-8 byte budget for inlining a background completion body directly inside its notice. */
export const NOTICE_INLINE_BYTES = 16_384;
export const NOTICE_PREVIEW_HEAD_CHARS = 800;
export const NOTICE_PREVIEW_TAIL_CHARS = 400;

/** Live-progress diagnostic bounds returned while a local agent turn is still running. */
export const LIVE_PROGRESS_SUMMARY_CHARS = 200;
export const LIVE_PROGRESS_RECENT_EVENTS = 5;

/** Batch limits for multi-run result reads and cancellations. */
export const MAX_RESULT_BATCH = 16;
export const MAX_CANCEL_BATCH = 16;
export const MAX_WORKTREE_FILE_DIFF_BATCH = 8;

/** Paged/structured local-agent tools admitted to the higher AGY reverse-MCP inline ceiling. */
export const LOCAL_AGENT_MCP_TOOLS: ReadonlySet<string> = new Set([
  'local_agent_delegate',
  'local_agent_result',
  'local_agent_worktree',
  'local_agent_status',
  'local_agent_cancel',
  'local_agent_brief',
]);
