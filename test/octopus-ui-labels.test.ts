import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionLabel, phaseLabel, runDotState } from '../src/ui/octopus-labels.ts';
import { bindOctopusLayout, backToChat, openWorkbench, workbenchNavigation } from '../src/ui/octopus-navigation.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';

const translate = (dictionary: typeof en | typeof zh): Translate => ((key: keyof typeof en) => dictionary[key]) as Translate;

test('execution evidence and task phases are localized without exposing internal mode names', () => {
  const input = 'new_thread · resume_native · resume_replay · worktree · read-only · workspace-write · auto · review · file-only';
  assert.equal(executionLabel(input, translate(zh)), '新会话 · 原生续聊 · 上下文续跑 · 隔离分支 · 只读 · 直接写入 · 自动策略 · 仅文件操作 · 仅文件操作');
  assert.equal(phaseLabel('completed', translate(zh)), '已完成');
  assert.equal(phaseLabel('killed', translate(zh)), '已停止');
  assert.equal(phaseLabel('failed', translate(zh)), '失败');
  assert.equal(phaseLabel('reviewing', translate(en)), 'Running');
  assert.equal(phaseLabel('completed', translate(zh), { delivery: 'report', acceptance: 'pending_review' }), '已交报告 · 待验收');
  assert.equal(phaseLabel('failed', translate(zh), { delivery: 'missing' }), '未交付');
  assert.equal(phaseLabel('killed', translate(zh), { delivery: 'missing' }), '已停止');
  assert.equal(phaseLabel('failed', translate(zh), { delivery: 'report', workerOutcome: 'blocked' }), '已报告阻碍');
  assert.equal(runDotState('completed', { delivery: 'report' }), 'warning');
  assert.equal(runDotState('completed', { delivery: 'missing' }), 'error');
  assert.equal(runDotState('completed', { delivery: 'invalid_report' }), 'error');
  assert.equal(runDotState('killed', { delivery: 'missing' }), 'warning');
  assert.equal(runDotState('completed', { delivery: 'answer' }), 'done');
});

test('all five workbench views navigate through the same layout and keep the selected run', () => {
  const panels: (string | null)[] = [];
  const unbind = bindOctopusLayout({ selectPanel: panel => panels.push(panel) });
  const snapshots: string[] = [];
  const unsubscribe = workbenchNavigation.subscribe(() => snapshots.push(workbenchNavigation.snapshot().activeTab));
  openWorkbench('tasks', 'run-1');
  for (const tab of ['worktrees', 'basics', 'agents', 'routing'] as const) openWorkbench(tab);
  assert.deepEqual(snapshots, ['tasks', 'worktrees', 'basics', 'agents', 'routing']);
  assert.equal(workbenchNavigation.snapshot().selectedRunId, 'run-1');
  backToChat();
  assert.deepEqual(panels, ['octopus', 'octopus', 'octopus', 'octopus', 'octopus', null]);
  unsubscribe(); unbind();
});

test('controlled jumps and chat exit wait for the agents form and never resume into a new layout', () => {
  const panels: (string | null)[] = [];
  const pending: Array<() => void> = [];
  const service = { selectPanel: (panel: string | null) => panels.push(panel) };
  const unbind = bindOctopusLayout(service, proceed => pending.push(proceed));
  openWorkbench('agents');
  openWorkbench('tasks', 'requested', 'owner');
  assert.equal(workbenchNavigation.snapshot().activeTab, 'agents');
  assert.equal(pending.length, 1);
  pending.shift()!();
  assert.deepEqual(workbenchNavigation.snapshot(), { activeTab: 'tasks', selectedRunId: 'requested', sessionId: 'owner' });
  openWorkbench('agents');
  backToChat();
  assert.deepEqual(panels, ['octopus', 'octopus', 'octopus']);
  unbind();
  const unbindNext = bindOctopusLayout(service);
  pending.shift()!();
  assert.equal(panels.length, 3);
  assert.equal(workbenchNavigation.snapshot().selectedRunId, undefined);
  unbindNext();
});
