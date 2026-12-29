/**
 * Single source of truth for local-agent delivery, pagination, and reverse-MCP inline budgets.
 * Every host tool, notification builder, worktree reviewer, and AGY reverse-MCP bridge reads
 * from this module so JSON envelopes never collide with transport truncation limits.
 */
export const AGY_MCP_DEFAULT_INLINE_BYTES = 6_500;
/** Strictly below AGY CLI's ~10 KiB inline spill threshold so coordinator reads never spill to unreadable /tmp files. */
export const AGY_MCP_READ_HISTORY_INLINE_BYTES = 9_000;
export const AGY_MCP_READ_INLINE_BYTES = 9_000;

/**
 * Reverse-MCP inline cap for structured/paged `local_agent_*` tool responses (9,600 B).
 * Empirical AGY CLI (1.5.32) measurement: 9,159 B inlines cleanly while 12,137 B is forcibly
 * spilled by AGY to `/tmp/.../output.txt` (unreadable in coordinator mode). Leaves headroom
 * below ~10 KiB while staying above `AGY_RESULT_PAGE_BYTES` plus mid-turn control blocks.
 */
export const LOCAL_AGENT_MCP_INLINE_BYTES = 9_600;

/** Serialized JSON UTF-8 byte budget for paged `local_agent_*` responses over AGY reverse-MCP. */
export const AGY_RESULT_PAGE_BYTES = 8_192;

/**
 * Serialized JSON UTF-8 byte budget for paged `local_agent_result` / `local_agent_delegate`
 * responses in non-AGY coordinator sessions.
 */
export const COORDINATOR_RESULT_PAGE_BYTES = 28_000;

/** Serialized JSON UTF-8 byte budget for direct (non-AGY, non-coordinator) DSH sessions. */
export const DIRECT_RESULT_PAGE_BYTES = 64_000;

/** Serialized JSON UTF-8 byte budget for `local_agent_worktree` review pages. */
export const AGY_WORKTREE_PAGE_BYTES = 8_192;
export const COORDINATOR_WORKTREE_PAGE_BYTES = 28_000;
export const DIRECT_WORKTREE_PAGE_BYTES = 48_000;

/** Maximum combined UTF-8 bytes of a small worktree diff auto-inlined inside `inspect`. */
export const WORKTREE_INLINE_DIFF_BYTES = 12_000;
export const WORKTREE_INLINE_MAX_FILES = 5;

/** Keep short answers intact and preserve conclusions when a coordinator needs a preview. */
export const COORDINATOR_NOTICE_HEAD_CHARS = 200;
export const COORDINATOR_NOTICE_TAIL_CHARS = 320;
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
