import { formatRunDuration, type LocalAgentRunTelemetry, type LocalAgentTokens } from '../../../core/local-agent-runs.ts';
import type { TranscriptStepGroup } from '../../../core/transcript-folding.ts';

export const buckets = ['input', 'cachedRead', 'cachedWrite', 'output', 'reasoning'] as const;

export function reportedTotal(tokens?: LocalAgentTokens) {
  if (!tokens) return;
  if (tokens.total != null) return tokens.total;
  const values = buckets.map(key => tokens[key]).filter(value => value != null);
  return values.length ? values.reduce((sum, value) => sum + value, 0) : undefined;
}

export function formatSessionTelemetry(telemetry: LocalAgentRunTelemetry, zh: boolean) {
  const latest = telemetry.latest;
  const used = latest?.contextTokens;
  const window = latest?.estimatedBudget ?? latest?.contextWindow;
  const prompt = (latest?.input ?? 0) + (latest?.cachedRead ?? 0) + (latest?.cachedWrite ?? 0);
  const cache = latest?.cachedRead != null && prompt > 0 ? Math.round(latest.cachedRead / prompt * 100) + '%' : '—';
  const percent = used != null && window ? Math.round(used / window * 100) : undefined;
  const total = reportedTotal(telemetry.cumulative);
  const compact = (value: number) => value >= 1e6 ? Number((value / 1e6).toFixed(1)) + 'M'
    : value >= 1000 ? Number((value / 1000).toFixed(1)) + 'k' : String(value);
  const context = used == null ? '—' : percent === undefined ? compact(used) + ' tok' : percent + '%';
  const estimated = (latest?.contextPrecision === 'estimated' || latest?.estimatedBudget) && used != null;
  return {
    context: estimated ? (zh ? '估算 ' : 'Est. ') + context : context,
    cache, percent,
    tokens: total == null ? '—' : compact(total) + ' tok',
  };
}

export function stepSummary(group: TranscriptStepGroup, zh: boolean) {
  const counts = group.categoryCounts ?? { tool: group.toolCount };
  const parts: string[] = [];
  function add(n: number | undefined, label: string, name: string, plural = name + 's') {
    if (n) parts.push(zh ? `${n} 次${label}` : `${n} ${n === 1 ? name : plural}`);
  }
  add(counts.command, '命令', 'command');
  add(counts.search, '搜索', 'search', 'searches');
  add(counts.read, '读取', 'read');
  add(counts.edit, '编辑', 'edit');
  add(counts.tool, '工具调用', 'tool call');
  add(group.thinkingCount, '思考', 'thought');
  if (group.failedToolCount) parts.push(zh ? `${group.failedToolCount} 项失败` : `${group.failedToolCount} failed`);
  const n = group.items.length;
  const title = zh ? (group.hasRunning ? '进行中' : '已完成') + ` ${n} 个步骤` : `${n} steps ${group.hasRunning ? 'in progress' : 'completed'}`;
  const detail = parts.join(' · ');
  const ms = group.durationMs;
  const duration = ms === undefined ? '' : ' · ' + (ms >= 1000 && ms < 60_000
    ? (ms / 1000).toFixed(1) + 's' : formatRunDuration(ms));
  return title + (zh ? `（${detail}）` : ` (${detail})`) + duration;
}
