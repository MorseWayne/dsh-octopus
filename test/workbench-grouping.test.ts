import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';
import { groupWorkbenchRuns, matchesWorkbenchSearch, formatCompactRelativeTime } from '../src/ui/workbench-grouping.ts';

const wt: LocalAgentWorktreeInfo = { path: '/wt', branch: 'feature/needle', baseBranch: 'main', baseCommit: 'abc', repoRoot: '/repo', status: 'active' };
function run(id: string, more: Partial<LocalAgentRunSnapshot> = {}): LocalAgentRunSnapshot {
  return { runId: id, background: false, category: 'code', description: id, readOnly: false, phase: 'completed', startedAt: 1, updatedAt: 2, events: [], canCancel: false, ...more };
}

test('groups sessions and directs, uses live titles and fallback paths, orders by live state and activity', () => {
  const runs = [run('old', { sessionId: 'abcdef123', cwd: '/home/project/', finishedAt: 500 }),
    run('direct', { finishedAt: 700 }), run('live-old', { sessionId: '123456789', phase: 'running', startedAt: 10, updatedAt: 20 }),
    run('live-new', { sessionId: '123456789', phase: 'selecting', startedAt: 30, updatedAt: 31 }),
    run('pending', { sessionId: '123456789', finishedAt: 40, worktree: wt }), run('settled', { sessionId: '123456789', finishedAt: 50 }),
    run('without-path', { sessionId: 'fedcba987', finishedAt: 5 })];
  const groups = groupWorkbenchRuns(runs, { '123456789': { title: 'Title', displayTitle: 'Live title' } }, { locale: 'en', unreadIds: new Set(['pending']) });
  assert.deepEqual(groups.map(g => g.title), ['Live title', 'Direct workbench', 'project · abcdef', 'Session fedcba']);
  assert.deepEqual(groups[0]!.runs.map(r => r.runId), ['live-new', 'live-old', 'settled', 'pending']);
  assert.equal(groups[0]!.liveCount, 2); assert.equal(groups[0]!.pendingMergeCount, 1);
  assert.deepEqual(groups[0]!.settledDeletableIds, ['settled']); assert.equal(groups[0]!.hasUnread, true);
  assert.equal(groups[0]!.latestActivityAt, 50); assert.equal(groups[2]!.cwd, '/home/project/');
  assert.equal(groupWorkbenchRuns([runs[1]!], undefined, { locale: 'zh' })[0]!.title, '工作台直派');
  assert.equal(groupWorkbenchRuns([runs[6]!], undefined, { locale: 'zh' })[0]!.title, '会话 fedcba');
  assert.equal(groupWorkbenchRuns([run('prefixed', { sessionId: 'session-1b2ad232-32b9', cwd: '/home/dsh-octopus' })], undefined, { locale: 'zh' })[0]!.title, 'dsh-octopus · 1b2ad2');
});

test('settled cleanup excludes working-set and archived tasks even in a mixed group', () => {
  const [group] = groupWorkbenchRuns([
    run('settled'),
    run('new-result', { turns: 2, resultPendingTurn: 2 }),
    run('question', { pendingQuestion: { question: 'Proceed?', source: 'ask_coordinator', askedAt: 2 } }),
    run('queued', { queuedPrompts: [{ id: 'q', prompt: 'Continue', createdAt: 2 }] }),
    run('archived', { sessionArchived: true }),
    run('archived-live', { sessionArchived: true, phase: 'running' }),
    run('archived-tree', { sessionArchived: true, worktree: wt }),
  ]);
  assert.deepEqual(group!.settledDeletableIds, ['settled']);
});

test('search finds task fields and parent title without mutating runs', () => {
  const a = run('a', { sessionId: 's', agentLabel: 'Codex', model: 'Model-X', worktree: wt });
  const b = run('b', { sessionId: 's', description: 'Another' });
  for (const term of ['codex', 'model-x', 'code', 'feature/needle', 'a']) assert.equal(matchesWorkbenchSearch(a, 'Parent', term), true);
  assert.deepEqual(groupWorkbenchRuns([a, b], { s: { title: 'Parent session' } }, { query: 'PARENT' })[0]!.runs.map(x => x.runId), ['a', 'b']);
  assert.deepEqual(groupWorkbenchRuns([a, b], { s: { title: 'Parent' } }, { query: 'needle' })[0]!.runs.map(x => x.runId), ['a']);
  assert.equal(groupWorkbenchRuns([a], undefined, { query: 'absent' }).length, 0);
});

test('file search matches recorded basenames and paths on just the affected rows', () => {
  const a = run('a', { evidence: { writeBoundary: 'worktree', approvalPolicy: 'auto',
    changedFiles: ['src/ui/Input.tsx', 'docs\\setup\\Guide.md'], changedFilesTruncated: true } });
  const b = run('b', { evidence: { writeBoundary: 'workspace-write', approvalPolicy: 'auto' } });
  for (const query of [' input.TSX ', 'SRC/ui/inp', 'src\\ui', 'setup/guide', 'docs\\setup']) {
    const groups = groupWorkbenchRuns([a, b, run('legacy')], undefined, { query });
    assert.deepEqual(groups.flatMap(group => group.runs.map(run => run.runId)), ['a']);
  }
  assert.equal(matchesWorkbenchSearch(a, '', 'absent'), false);
});

test('relative times are concise and clamp future timestamps', () => {
  const now = 1_000_000_000;
  for (const [ms, en, zh] of [[-1, 'now', '刚刚'], [30_000, 'now', '刚刚'], [180_000, '3m', '3分钟'], [7_200_000, '2h', '2小时'], [259_200_000, '3d', '3天']] as const) {
    assert.equal(formatCompactRelativeTime(now - ms, now, 'en'), en); assert.equal(formatCompactRelativeTime(now - ms, now, 'zh'), zh);
  }
});

test('running and settled session order stays stable when streaming or metadata updates updatedAt', () => {
  const s1 = run('r1', { sessionId: 'sess-older', phase: 'running', startedAt: 100, updatedAt: 9999 });
  const s2 = run('r2', { sessionId: 'sess-newer', phase: 'running', startedAt: 200, updatedAt: 250 });
  const doneOlder = run('r3', { sessionId: 'sess-done-old', phase: 'completed', startedAt: 50, finishedAt: 60, updatedAt: 8888 });
  const doneNewer = run('r4', { sessionId: 'sess-done-new', phase: 'completed', startedAt: 70, finishedAt: 80, updatedAt: 90 });

  const order1 = groupWorkbenchRuns([s1, s2, doneOlder, doneNewer]).map(g => g.key);
  assert.deepEqual(order1, ['sess-newer', 'sess-older', 'sess-done-new', 'sess-done-old']);

  // Flipping updatedAt during live streaming must not reorder running session groups.
  const order2 = groupWorkbenchRuns([
    { ...s1, updatedAt: 50_000 },
    { ...s2, updatedAt: 300 },
    doneOlder,
    doneNewer,
  ]).map(g => g.key);
  assert.deepEqual(order2, order1);
});

test('a replacement session cannot rename or bulk clear a prior instance', () => {
  const old = run('old', { sessionId: 'same', resumeBlocked: 'owner_deleted' });
  const fresh = run('new', { sessionId: 'same' });
  const groups = groupWorkbenchRuns([old, fresh], { same: { title: 'new name' } });
  assert.equal(groups.length, 2);
  const historical = groups.find(g => g.runs.includes(old))!;
  assert.doesNotMatch(historical.title, /new name/);
  assert.deepEqual(historical.settledDeletableIds, []);
  assert.deepEqual(groups.find(g => g.key === 'same')?.settledDeletableIds, ['new']);
});
