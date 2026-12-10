import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionLabel, phaseLabel, runDotState } from '../src/ui/octopus-labels.ts';
import { bindOctopusLayout, backToChat, openWorkbench, workbenchNavigation } from '../src/ui/octopus-navigation.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';

const translate = (dictionary: typeof en | typeof zh): Translate => ((key: keyof typeof en) => dictionary[key]) as Translate;

test('execution evidence and task phases are localized without exposing internal mode names', () => {
  const input = 'new_thread · resume_native · resume_replay · worktree · read-only · workspace-write · auto · review · file-only';
  assert.equal(executionLabel(input, translate(zh)), '新会话 · 原生续聊 · 上下文续跑 · 隔离分支 · 只读 · 直接写入 · 自动放行 · 需审批 · 仅改文件');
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

test('all four workbench views navigate through the same layout and keep the selected run', () => {
  const panels: (string | null)[] = [];
  const unbind = bindOctopusLayout({ selectPanel: panel => panels.push(panel) });
  const snapshots: string[] = [];
  const unsubscribe = workbenchNavigation.subscribe(() => snapshots.push(workbenchNavigation.snapshot().activeTab));
  openWorkbench('tasks', 'run-1');
  for (const tab of ['basics', 'agents', 'routing'] as const) openWorkbench(tab);
  assert.deepEqual(snapshots, ['tasks', 'basics', 'agents', 'routing']);
  assert.equal(workbenchNavigation.snapshot().selectedRunId, 'run-1');
  backToChat();
  assert.deepEqual(panels, ['octopus', 'octopus', 'octopus', 'octopus', null]);
  unsubscribe(); unbind();
});
