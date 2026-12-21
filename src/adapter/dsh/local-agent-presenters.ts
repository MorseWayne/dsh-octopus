import type { ToolCallView, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools';
import {
  formatLocalAgentLabel,
  isLocalAgentId,
  isLocalAgentWritePolicy,
} from '../../core/local-agents.ts';
import {
  formatRunDuration,
  summarizeRunTokens,
  truncateRunText,
} from '../../core/local-agent-runs.ts';

function parseToolResultJson(result: ToolResult): Record<string, unknown> | undefined {
  for (const block of result.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch { /* ignore */ }
    }
  }
  return undefined;
}

function formatReviewBadge(review: unknown): string | undefined {
  if (!review || typeof review !== 'object') return undefined;
  const r = review as Record<string, unknown>;
  const status = typeof r.status === 'string' ? r.status : '';
  const reviewer = typeof r.reviewer === 'string' ? r.reviewer : '';
  if (status === 'reviewed') {
    const decisionObj = r.decision as { decision?: unknown } | undefined;
    const verdict = typeof decisionObj?.decision === 'string' ? decisionObj.decision : 'approved';
    return reviewer ? `reviewed (${verdict}) by ${reviewer}` : `reviewed (${verdict})`;
  }
  if (status === 'fallback') {
    return reviewer ? `review fallback (${reviewer})` : 'review fallback';
  }
  if (status === 'single-candidate') {
    return 'single candidate';
  }
  return undefined;
}

export function presentLocalAgentStatusCall(args: unknown): ToolCallView {
  const refresh = typeof args === 'object' && args !== null && (args as { refresh?: unknown }).refresh === true;
  return {
    card: 'generic',
    title: refresh ? 'Refresh local CLI agents' : 'Check local CLI agents',
    kind: 'read',
  };
}

export function presentLocalAgentStatusResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  const writePolicy = isLocalAgentWritePolicy(data.writePolicy)
    ? data.writePolicy
    : (data.allowWrite === true ? 'workspace-write' : 'read-only');
  const agents = Array.isArray(data.agents) ? data.agents as Record<string, unknown>[] : [];
  const sessionRuns = data.sessionRuns && typeof data.sessionRuns === 'object'
    ? data.sessionRuns as { activeCount?: unknown; maxConcurrent?: unknown; totalCount?: unknown }
    : undefined;
  const headerParts = [`**Write policy:** \`${writePolicy}\``];
  if (typeof sessionRuns?.activeCount === 'number' && typeof sessionRuns?.maxConcurrent === 'number') {
    headerParts.push(`**Active runs:** ${sessionRuns.activeCount}/${sessionRuns.maxConcurrent}`);
  }
  const lines = [headerParts.join(' · '), ''];
  for (const agent of agents) {
    const label = typeof agent.label === 'string' ? agent.label : String(agent.id ?? 'agent');
    const available = agent.available === true;
    const enabled = agent.enabled !== false;
    const version = typeof agent.version === 'string' ? `v${agent.version}` : '';
    const modelsCount = typeof agent.modelCount === 'number'
      ? agent.modelCount
      : Array.isArray(agent.models) ? agent.models.length : undefined;
    const readySuffix = modelsCount !== undefined ? ` (${modelsCount} models)` : '';
    const state = !enabled ? 'Disabled' : available ? `Ready${readySuffix}` : 'Unavailable';
    const err = typeof agent.error === 'string' && agent.error ? ` — ${agent.error}` : '';
    const routing = enabled && typeof agent.autoParticipate === 'boolean'
      ? agent.autoParticipate ? ' · automatic routing' : ' · explicit routes only' : '';
    lines.push(`- **${label}** ${version}: ${state}${routing}${err}`);
  }
  return {
    card: 'generic',
    title: 'Local CLI agents',
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

export function presentLocalAgentDelegateCall(args: unknown): ToolCallView {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const agent = typeof input.agent === 'string' && isLocalAgentId(input.agent)
    ? formatLocalAgentLabel(input.agent)
    : 'Local Agent';
  const resumeRunId = typeof input.resume_run_id === 'string' && input.resume_run_id.trim()
    ? input.resume_run_id.trim()
    : undefined;
  const delivery = input.delivery === 'steer' || input.delivery === 'queue' ? input.delivery : undefined;
  const category = typeof input.category === 'string' && input.category.trim()
    ? input.category.trim()
    : (resumeRunId ? (delivery ?? 'resume') : 'task');
  const description = typeof input.description === 'string' && input.description.trim()
    ? truncateRunText(input.description, 88)
    : (resumeRunId ? truncateRunText(String(input.prompt ?? ''), 88) : '');
  const bg = !delivery && input.run_in_background !== false ? ' [bg]' : '';
  const title = description
    ? `${agent} · ${category}${bg}: ${description}`
    : `${agent} · ${category}${bg}`;

  const rawInput: Record<string, unknown> = {
    category,
    ...(typeof input.agent === 'string' ? { agent: input.agent } : {}),
    ...(typeof input.model === 'string' ? { model: input.model } : {}),
    ...(resumeRunId ? { resume_run_id: resumeRunId } : {}),
    ...(delivery ? { delivery } : {}),
    ...(typeof input.effort === 'string' ? { effort: input.effort } : {}),
    ...(typeof input.fast === 'boolean' ? { fast: input.fast } : {}),
    ...(typeof input.workload === 'string' ? { workload: input.workload } : {}),
    ...(typeof input.depth === 'string' ? { depth: input.depth } : {}),
    ...(typeof input.run_in_background === 'boolean' ? { run_in_background: input.run_in_background } : {}),
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
    ...(typeof input.inspect_run_id === 'string' && input.inspect_run_id.trim() ? { inspect_run_id: input.inspect_run_id.trim() } : {}),
    ...(Array.isArray(input.briefs) && input.briefs.length ? { briefs: input.briefs } : {}),
    ...(Array.isArray(input.context_from_runs) && input.context_from_runs.length ? { context_from_runs: input.context_from_runs } : {}),
    ...(Array.isArray(input.focus_files) && input.focus_files.length ? { focus_files: input.focus_files } : {}),
    ...(typeof input.context === 'string' && input.context.trim() ? { contextBytes: Buffer.byteLength(input.context.trim(), 'utf8') } : {}),
  };
  return {
    card: 'generic',
    title,
    kind: 'execute',
    rawInput,
  };
}

export function presentLocalAgentDelegateResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const status = typeof data.status === 'string' ? data.status : '';
  const agentLabel = typeof data.agentLabel === 'string'
    ? data.agentLabel
    : (typeof data.agent === 'string' && isLocalAgentId(data.agent) ? formatLocalAgentLabel(data.agent) : 'Local Agent');
  const model = typeof data.model === 'string' ? data.model : '';
  const effort = typeof data.effort === 'string' && data.effort ? data.effort : '';
  const category = typeof data.category === 'string' ? data.category : String(input.category ?? '');
  const readOnly = data.readOnly !== false;
  const writeBoundary = typeof (data.evidence as { writeBoundary?: unknown } | undefined)?.writeBoundary === 'string'
    ? (data.evidence as { writeBoundary: string }).writeBoundary
    : undefined;
  const modeLabel = writeBoundary === 'worktree' || data.worktreeRequested === true
    ? 'worktree'
    : readOnly ? 'read-only' : 'workspace-write';
  const reviewBadge = formatReviewBadge(data.review);

  if (status === 'steered' || status === 'queued') {
    const runId = typeof data.runId === 'string' ? data.runId : '';
    const turn = typeof data.turn === 'number' ? data.turn : undefined;
    const queued = typeof data.queuedPromptsCount === 'number' ? data.queuedPromptsCount : undefined;
    const summary = status === 'steered'
      ? `Steered local agent \`${runId}\`${turn ? ` (turn ${turn})` : ''}.`
      : `Queued follow-up for local agent \`${runId}\`${queued !== undefined ? ` (${queued} queued)` : ''}.`;
    return {
      card: 'generic',
      title: `Local Agent · ${status} (${runId})`,
      content: [{ type: 'text', text: summary }],
    };
  }

  if (status === 'background') {
    const turn = typeof data.turn === 'number' ? data.turn : 1;
    const runId = typeof data.runId === 'string' ? data.runId : '';
    const desc = typeof data.description === 'string' ? data.description : '';
    const detached = data.detached === true;
    const lines = [
      detached
        ? `Moved local agent \`${runId}\`, turn ${turn} to the background to avoid blocking.`
        : `Started local agent \`${runId}\`, turn ${turn}.`,
      `- **Category:** \`${category}\` · **Mode:** ${modeLabel}`,
      ...(desc ? [`- **Task:** ${desc}`] : []),
      '- Live progress and steps are streaming in the Session Panel (**Local Agents**).',
      '- Results and stall notices arrive automatically. Use `local_agent_result` to read this turn or `local_agent_cancel` to stop it.',
    ];
    return {
      card: 'generic',
      title: `Local Agent · ${category} (background · ${runId} · turn ${turn})`,
      content: [{ type: 'text', text: lines.join('\n') }],
    };
  }

  if (status === 'completed') {
    const durationMs = typeof data.durationMs === 'number' ? data.durationMs : undefined;
    const durationText = durationMs !== undefined ? formatRunDuration(durationMs) : undefined;
    const tokensText = summarizeRunTokens(data.usage as Record<string, unknown> | undefined);
    const modelSpec = model ? `${model}${effort ? ` (${effort})` : ''}` : '';
    const titleParts = [agentLabel, modelSpec, durationText].filter(Boolean);
    const response = typeof data.response === 'string' ? data.response : '';
    const hasMore = data.hasMore === true;
    const returnedChars = typeof data.returnedChars === 'number' ? data.returnedChars : undefined;
    const totalChars = typeof data.totalChars === 'number' ? data.totalChars : undefined;
    const nextOffset = typeof data.nextOffset === 'number' ? data.nextOffset : undefined;
    const isPaged = hasMore || (returnedChars !== undefined && totalChars !== undefined && returnedChars < totalChars);
    const pageMeta = isPaged
      ? `**Chars:** ${returnedChars ?? response.length}/${totalChars ?? '?'} (partial${nextOffset !== undefined ? `, nextOffset: ${nextOffset}` : ''})`
      : '';
    const metaParts = [
      category ? `**Category:** \`${category}\`` : '',
      `**Mode:** ${readOnly ? 'read-only' : 'workspace-write'}`,
      reviewBadge ? `**Review:** ${reviewBadge}` : '',
      tokensText ? `**Usage:** ${tokensText}` : '',
      pageMeta,
    ].filter(Boolean);
    const pagingFooter = isPaged
      ? `\n\n> *Partial output (${returnedChars ?? response.length}/${totalChars ?? '?'} chars).${nextOffset !== undefined ? ` More available at offset ${nextOffset}.` : ''}*`
      : '';
    const body = [
      metaParts.join(' · '),
      '',
      '---',
      '',
      response + pagingFooter,
    ].join('\n');
    return {
      card: 'generic',
      title: titleParts.join(' · '),
      content: [{ type: 'text', text: body }],
    };
  }

  return undefined;
}

export function presentLocalAgentResultCall(args: unknown): ToolCallView {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const runId = typeof input.run_id === 'string' && input.run_id.trim() ? input.run_id.trim() : undefined;
  const runs = Array.isArray(input.runs) ? input.runs : undefined;
  const view = typeof input.view === 'string' ? input.view : undefined;
  const turn = typeof input.turn === 'number' ? input.turn : undefined;
  let title = 'List local agent runs';
  if (runId) {
    title = `Read local agent result · ${runId}${turn ? ` (turn ${turn})` : ''}${view && view !== 'full' ? ` [${view}]` : ''}`;
  } else if (runs?.length) {
    title = `Read ${runs.length} local agent results`;
  }
  return { card: 'generic', title, kind: 'read' };
}

export function presentLocalAgentResultResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  if (data.mode === 'list') {
    const items = Array.isArray(data.items) ? data.items as Record<string, unknown>[] : [];
    const active = typeof data.activeCount === 'number' ? data.activeCount : 0;
    const max = typeof data.maxConcurrent === 'number' ? data.maxConcurrent : 0;
    const lines = [`**Active:** ${active}/${max} · **Shown:** ${items.length}`];
    for (const item of items.slice(0, 12)) {
      lines.push(`- \`${String(item.runId ?? '')}\` (turn ${String(item.turn ?? 1)}) · ${String(item.phase ?? '')} · ${truncateRunText(String(item.description ?? ''), 80)}`);
    }
    return { card: 'generic', title: 'Local agent runs', content: [{ type: 'text', text: lines.join('\n') }] };
  }
  if (data.mode === 'batch') {
    const results = Array.isArray(data.results) ? data.results as Record<string, unknown>[] : [];
    const lines = results.map(row => `- \`${String(row.runId ?? '')}\`: ${String(row.status ?? (row.ok === false ? 'error' : ''))}`);
    return { card: 'generic', title: `Batch local agent results (${results.length})`, content: [{ type: 'text', text: lines.join('\n') }] };
  }
  const runId = typeof data.runId === 'string' ? data.runId : '';
  const turn = typeof data.turn === 'number' ? data.turn : 1;
  const status = typeof data.status === 'string' ? data.status : '';
  const hasMore = data.hasMore === true;
  const totalChars = typeof data.totalChars === 'number' ? data.totalChars : undefined;
  const returnedChars = typeof data.returnedChars === 'number' ? data.returnedChars : undefined;
  const body = typeof data.response === 'string'
    ? data.response
    : typeof data.error === 'string'
      ? data.error
      : typeof data.preview === 'string'
        ? data.preview
        : '';
  const summaryParts = [
    `**Run:** \`${runId}\` (turn ${turn})`,
    `**Status:** ${status}`,
    ...(totalChars !== undefined && returnedChars !== undefined ? [`**Chars:** ${returnedChars}/${totalChars}${hasMore ? ' (more)' : ''}`] : []),
  ];
  const progress = data.progress && typeof data.progress === 'object'
    ? data.progress as { phaseDetail?: unknown; silentSeconds?: unknown }
    : undefined;
  const lines = [summaryParts.join(' · ')];
  if (typeof progress?.phaseDetail === 'string' && progress.phaseDetail) {
    lines.push(`- ${progress.phaseDetail}${typeof progress.silentSeconds === 'number' ? ` (${progress.silentSeconds}s quiet)` : ''}`);
  }
  if (body) lines.push('', truncateRunText(body, 600));
  return {
    card: 'generic',
    title: `Local agent result · ${runId} (${status})`,
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

export function presentLocalAgentCancelCall(args: unknown): ToolCallView {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const runId = typeof input.run_id === 'string' && input.run_id.trim() ? input.run_id.trim() : undefined;
  const runs = Array.isArray(input.runs) ? input.runs : undefined;
  const title = runId
    ? `Stop local agent · ${runId}`
    : runs?.length
      ? `Stop ${runs.length} local agents`
      : 'Stop local agent';
  return { card: 'generic', title, kind: 'execute' };
}

export function presentLocalAgentCancelResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  if (Array.isArray(data.results)) {
    const rows = data.results as Record<string, unknown>[];
    const lines = rows.map(row => `- \`${String(row.runId ?? '')}\`: ${String(row.status ?? '')}`);
    const requested = rows.filter(row => row.status === 'requested').length;
    return { card: 'generic', title: `Stop requested for ${requested}/${rows.length} local agents`, content: [{ type: 'text', text: lines.join('\n') }] };
  }
  const runId = typeof data.runId === 'string' ? data.runId : '';
  const status = typeof data.status === 'string' ? data.status : '';
  return {
    card: 'generic',
    title: `Stop local agent · ${runId} (${status})`,
    content: [{ type: 'text', text: `\`${runId}\`: ${status}` }],
  };
}

export function presentLocalAgentWorktreeCall(args: unknown): ToolCallView {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const action = typeof input.action === 'string' ? input.action : 'inspect';
  const members = Array.isArray(input.members) ? input.members as Record<string, unknown>[] : [];
  const runId = typeof input.run_id === 'string' && input.run_id.trim()
    ? input.run_id.trim()
    : typeof members[0]?.run_id === 'string' ? String(members[0].run_id) : undefined;
  const title = runId ? `Worktree (${action}) · ${runId}` : `Worktree (${action})`;
  return { card: 'generic', title, kind: action === 'merge' || action === 'discard' ? 'execute' : 'read' };
}

export function presentLocalAgentWorktreeResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  const action = typeof data.action === 'string' ? data.action : 'review';
  const totalFiles = typeof data.totalFiles === 'number' ? data.totalFiles : undefined;
  const inlineCount = Array.isArray(data.inlineDiffs) ? data.inlineDiffs.length : 0;
  const lines = [`**Action:** \`${action}\`${totalFiles !== undefined ? ` · **Files:** ${totalFiles}` : ''}${inlineCount ? ` · **Inline diffs:** ${inlineCount}` : ''}`];
  if (typeof data.path === 'string') lines.push(`- **File:** \`${data.path}\``);
  if (typeof data.commit === 'string') lines.push(`- **Commit:** \`${data.commit.slice(0, 12)}\``);
  if (typeof data.targetRef === 'string') lines.push(`- **Target:** \`${data.targetRef}\``);
  if (typeof data.error === 'string') lines.push(`- **Error:** \`${data.error}\``);
  return {
    card: 'generic',
    title: `Worktree review · ${action}${data.confirmationRequired ? ' · confirmation required' : data.ok === false ? ' · failed' : ''}`,
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

export function presentLocalAgentBriefCall(args: unknown): ToolCallView {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const action = typeof input.action === 'string' ? input.action : 'list';
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined;
  const title = name ? `Session brief (${action}) · ${name}` : `Session briefs (${action})`;
  return {
    card: 'generic',
    title,
    kind: action === 'read' || action === 'list' ? 'read' : 'execute',
  };
}

export function presentLocalAgentBriefResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  const action = typeof data.action === 'string' ? data.action : 'list';
  if (action === 'list') {
    const briefs = Array.isArray(data.briefs) ? data.briefs as Record<string, unknown>[] : [];
    const runs = Array.isArray(data.completedRuns) ? data.completedRuns as Record<string, unknown>[] : [];
    const lines = [`**Briefs:** ${briefs.length} · **Completed runs:** ${runs.length}`];
    for (const brief of briefs.slice(0, 10)) {
      lines.push(`- \`${String(brief.name ?? '')}\` (v${String(brief.version ?? 1)}): ${truncateRunText(String(brief.title ?? ''), 80)}`);
    }
    for (const run of runs.slice(0, 8)) {
      lines.push(`- Run \`${String(run.runId ?? '')}:${String(run.turn ?? 1)}\` [${String(run.category ?? '')}]: ${truncateRunText(String(run.title ?? ''), 80)}`);
    }
    return {
      card: 'generic',
      title: 'Session context directory',
      content: [{ type: 'text', text: lines.join('\n') }],
    };
  }
  const name = typeof data.name === 'string' ? data.name : '';
  const version = typeof data.version === 'number' ? data.version : undefined;
  const bytes = typeof data.bytes === 'number' ? data.bytes : undefined;
  const lines = [
    `**Brief:** \`${name}\`${version !== undefined ? ` · v${version}` : ''}${bytes !== undefined ? ` · ${bytes} B` : ''}`,
    ...(typeof data.title === 'string' && data.title ? [`- ${data.title}`] : []),
    ...(action === 'delete' ? [`- Deleted: ${data.deleted === true ? 'yes' : 'no'}`] : []),
  ];
  return {
    card: 'generic',
    title: `Session brief · ${action}${name ? ` (${name})` : ''}`,
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}
