import type { LocalAgentRunPhase } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';

const zhTokens: Record<string, string> = {
  new_thread: '新会话', resume_native: '原生续聊', resume_replay: '上下文续跑',
  worktree: '隔离分支', 'read-only': '只读', 'workspace-write': '直接写入',
  auto: '自动放行', review: '需审批', 'file-only': '仅改文件',
};
const enTokens: Record<string, string> = {
  new_thread: 'New session', resume_native: 'Native continuation', resume_replay: 'Context continuation',
  worktree: 'Isolated branch', 'read-only': 'Read-only', 'workspace-write': 'Direct write',
  auto: 'Automatic', review: 'Approval required', 'file-only': 'Files only',
};
export function executionLabel(value: string | undefined, t: Translate): string {
  if (!value) return '';
  const labels = t('language') === 'zh' ? zhTokens : enTokens;
  return value.replace(/\b(?:new_thread|resume_native|resume_replay|worktree|read-only|workspace-write|auto|review|file-only)\b/g, token => labels[token] ?? token);
}
export function phaseLabel(phase: LocalAgentRunPhase, t: Translate): string {
  return t(phase === 'completed' ? 'localAgentsPhaseCompleted' : phase === 'failed' ? 'localAgentsPhaseFailed' : phase === 'killed' ? 'octopusStopped' : 'octopusRunning');
}
