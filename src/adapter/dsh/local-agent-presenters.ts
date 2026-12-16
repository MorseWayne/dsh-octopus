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
import { isTurnSkillName } from './turn-skill.ts';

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
  const lines = [
    `**Write policy:** \`${writePolicy}\``,
    '',
  ];
  for (const agent of agents) {
    const label = typeof agent.label === 'string' ? agent.label : String(agent.id ?? 'agent');
    const available = agent.available === true;
    const enabled = agent.enabled !== false;
    const version = typeof agent.version === 'string' ? `v${agent.version}` : '';
    const modelsCount = Array.isArray(agent.models) ? agent.models.length : 0;
    const state = !enabled ? 'Disabled' : available ? `Ready (${modelsCount} models)` : 'Unavailable';
    const err = typeof agent.error === 'string' && agent.error ? ` — ${agent.error}` : '';
    const routing = enabled && typeof agent.autoParticipate === 'boolean'
      ? agent.autoParticipate ? ' · automatic routing' : ' · explicit routes only' : '';
    lines.push(`- **${label}** ${version}: ${state}${routing}${err}`);
  }
  return {
    card: 'generic',
    title: `Local CLI agents`,
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

export function presentLocalAgentDelegateCall(args: unknown): ToolCallView {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const agent = typeof input.agent === 'string' && isLocalAgentId(input.agent)
    ? formatLocalAgentLabel(input.agent)
    : 'Local Agent';
  const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : 'task';
  const description = typeof input.description === 'string' && input.description.trim()
    ? truncateRunText(input.description, 88)
    : '';
  const bg = input.run_in_background !== false ? ' [bg]' : '';
  const title = description
    ? `${agent} · ${category}${bg}: ${description}`
    : `${agent} · ${category}${bg}`;

  const rawInput: Record<string, unknown> = {
    category,
    ...(typeof input.agent === 'string' ? { agent: input.agent } : {}),
    ...(typeof input.model === 'string' ? { model: input.model } : {}),
    ...(input.sharedContext === true && { sharedContext: true }),
    ...(typeof input.fork_run_id === 'string' && /^lar-[a-f0-9]{12}$/.test(input.fork_run_id) && { fork_run_id: input.fork_run_id }),
    ...(isTurnSkillName(input.skillName) ? { skillName: input.skillName } : {}),
    ...(typeof input.effort === 'string' ? { effort: input.effort } : {}),
    ...(typeof input.fast === 'boolean' ? { fast: input.fast } : {}),
    ...(typeof input.workload === 'string' ? { workload: input.workload } : {}),
    ...(typeof input.depth === 'string' ? { depth: input.depth } : {}),
    ...(typeof input.run_in_background === 'boolean' ? { run_in_background: input.run_in_background } : {}),
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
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
    const metaParts = [
      category ? `**Category:** \`${category}\`` : '',
      `**Mode:** ${readOnly ? 'read-only' : 'workspace-write'}`,
      reviewBadge ? `**Review:** ${reviewBadge}` : '',
      tokensText ? `**Usage:** ${tokensText}` : '',
    ].filter(Boolean);
    const response = typeof data.response === 'string' ? data.response : '';
    const body = [
      metaParts.join(' · '),
      '',
      '---',
      '',
      response,
    ].join('\n');
    return {
      card: 'generic',
      title: titleParts.join(' · '),
      content: [{ type: 'text', text: body }],
    };
  }

  return undefined;
}
