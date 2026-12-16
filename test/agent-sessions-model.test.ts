import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionSummary } from '../src/core/agent-sessions.ts';
import { filterSessions, formatBytes, formatCompactTokens, formatSessionDuration, groupSessions,
  resolveOwner, selectPreset, sessionOverview, sessionRows, type SessionRow } from '../src/ui/agent-sessions-model.ts';
import { makeT } from './native-ui-helpers.ts';
import { makeRun } from './fixtures/opencode-ui.ts';

const t = makeT('en');
const day = 86400000, now = 60 * day;
const owners = { 'session-abcdef123': { title: 'Base', displayTitle: 'Main conversation' } };
const base = { ...sessionSummary(makeRun()), owner: 'session-abcdef123', activeWorktree: false, project: '/work/atlas',
  accountId: 'account-xyz', model: 'model-x', branch: 'feature/billing', agent: 'codex', threadId: 'native-123' };
const raw = [
  { ...base, runId: 'live', live: true, phase: 'running', storageBytes: 10, updatedAt: 12 * day, createdAt: 5, turns: 2 },
  { ...base, runId: 'ok', title: 'Invoice', storageBytes: 30, updatedAt: 53 * day, createdAt: 7, turns: 1 },
  { ...base, runId: 'tree', activeWorktree: true, storageBytes: 20, updatedAt: day, createdAt: 1, turns: 3 },
  { ...base, runId: 'old', owner: 'closed', agent: 'agy', phase: 'failed', storageBytes: 110, updatedAt: 29 * day, createdAt: 2, turns: 7 },
  { ...base, runId: 'wait', owner: 'closed', pending: true, phase: 'killed', storageBytes: 40, updatedAt: 2 * day, createdAt: 3, turns: 4 },
  { ...base, runId: 'direct', owner: undefined, project: '/another/atlas', storageBytes: 90, updatedAt: 30 * day, createdAt: 6, turns: 5 },
  { ...base, runId: 'archived', archived: true, phase: 'killed', storageBytes: 100, updatedAt: 44 * day, createdAt: 4, turns: 6 },
] as const;
const rows = sessionRows(raw, owners, [{ runId: 'tree', sizeBytes: 200 }, { runId: 'tree', sizeBytes: 50 },
  { runId: 'unrelated', sizeBytes: 800 }], t);
const ids = (items: readonly SessionRow[]) => items.map(row => row.runId);

test('session formatters distinguish missing data, zero and compact units', () => {
  assert.deepEqual([undefined, -1, 0, 640 * 1024, 14.2 * 1024 ** 2, 1.25 * 1024 ** 3].map(formatBytes),
    ['—', '—', '0 B', '640 KB', '14.2 MB', '1.25 GB']);
  assert.deepEqual([NaN, 0, 850, 12400, 1200000].map(formatCompactTokens), ['—', '0', '850', '12.4k', '1.2M']);
  assert.deepEqual([undefined, 0, 42123, 192000, 3840000].map(ms => formatSessionDuration(ms)), ['—', '0s', '42s', '3m 12s', '1h 4m']);
  assert.equal(formatSessionDuration(192000, 'zh-CN'), '3分 12秒');
});

test('owner labels prefer the live display title and distinguish direct from historical owners', () => {
  assert.equal(rows[0]!.ownerTitle, 'Main conversation');
  assert.equal(resolveOwner(base, { [base.owner]: { title: ' Named ' } }, t).ownerTitle, 'Named');
  assert.equal(resolveOwner({ ...base, project: 'C:\\src\\atlas\\' }, { [base.owner]: {} }, t).ownerTitle, 'atlas · abcdef');
  assert.deepEqual(resolveOwner(base, {}, makeT('zh')), { ownerKey: base.owner, ownerTitle: '历史主会话 · abcdef', isOrphanOwner: true });
  assert.deepEqual(resolveOwner({ ...base, owner: undefined }, undefined, t),
    { ownerKey: '__direct__', ownerTitle: 'Direct workbench', isOrphanOwner: false });
});

test('overview counts distinct owners, matched worktrees and strictly safe record bytes', () => {
  assert.equal(rows[2]!.recordBytes, 20);
  assert.equal(rows[2]!.worktreeBytes, 250);
  assert.deepEqual(sessionOverview(rows), { total: 7, live: 1, completed: 3, failed: 3, archived: 1,
    mainSessions: 2, historical: 1, pending: 1, worktrees: 7, activeWorktrees: 1, recordBytes: 400, worktreeBytes: 250,
    totalBytes: 650, cleanable: 4, reclaimableBytes: 330 });
});

test('groups aggregate by full project path or owner and only pin live rows on newest activity', () => {
  const grouped = groupSessions(rows);
  assert.deepEqual(grouped.map(g => g.key), [base.owner, '__direct__', 'closed']);
  assert.equal(grouped[0]!.cleanable, 2);
  assert.equal(grouped[0]!.recordBytes, 160);
  assert.equal(grouped[0]!.latest, 53 * day);
  assert.equal(grouped[2]!.historical, true);
  assert.equal(groupSessions(rows, 'project').length, 2);
  const current = rows.slice(0, -1);
  assert.equal(groupSessions(current, 'owner', 'storageBytes')[0]!.key, 'closed');
  assert.equal(groupSessions(current, 'owner', 'storageBytes', 'asc')[0]!.key, base.owner);
  assert.equal(groupSessions(current, 'flat')[0]!.items[0]!.runId, 'live');
  for (const field of ['createdAt', 'updatedAt', 'storageBytes', 'turns'] as const) {
    for (const dir of ['asc', 'desc'] as const) {
      if (dir === 'desc' && field === 'updatedAt') continue;
      const sorted = groupSessions(rows, 'flat', field, dir);
      assert.equal(sorted.length, 1);
      const values = sorted[0]!.items.map(row => row[field]!);
      assert.deepEqual(values, [...values].sort((a, b) => dir === 'desc' ? b - a : a - b));
    }
  }
  assert.deepEqual(ids(rows), raw.map(item => item.runId));
});

test('filters combine archive scope, status, agent, owner and searchable identifiers', () => {
  for (const [filter, expected] of [
    ['live', ['live']], ['completed', ['ok', 'tree', 'direct']], ['worktree', ['tree']],
    ['failed', ['old', 'wait']], ['cleanable', ['ok', 'old', 'direct']],
  ] as const) assert.deepEqual(ids(filterSessions(rows, false, filter, '', '')), expected);
  assert.deepEqual(ids(filterSessions(rows, true, 'failed', '', '')), ['archived']);
  assert.deepEqual(ids(filterSessions(rows, false, 'failed', 'agy', 'Past SESSION')), ['old']);
  for (const term of ['main con', 'Invoice', '/work', 'feature/', 'codex', 'account-xyz', 'model-x', 'ok', 'native-123', 'abcdef123']) {
    assert.equal(filterSessions([rows[1]!], false, 'all', '', ' ' + term.toUpperCase()).length, 1);
  }
});

test('only the cleanable preset excludes protected rows and day boundaries stay strict', () => {
  const current = filterSessions(rows, false, 'all', '', '');
  assert.deepEqual(ids(selectPreset(current, 'older7d', now)), ['live', 'tree', 'old', 'wait', 'direct']);
  assert.deepEqual(ids(selectPreset(current, 'older30d', now)), ['live', 'tree', 'old', 'wait']);
  assert.deepEqual(ids(selectPreset(current, 'cleanable', now)), ['ok', 'old', 'direct']);
  assert.deepEqual(ids(selectPreset(current, 'withWorktree', now)), ids(current));
  for (const key of ['failed', 'orphanOwners'] as const)
    assert.deepEqual(ids(selectPreset(current.map(row => ({ ...row, activeWorktree: true })), key, now)), ['old', 'wait']);
  assert.deepEqual(ids(selectPreset(filterSessions(rows, true, 'all', '', ''), 'failed', now)), ['archived']);
});

test('worktree presets recognize retained metadata, branch-only records and measured zero-byte directories', () => {
  const { branch, worktreeStatus, ...plain } = rows[1]!;
  const mixed = [plain, { ...plain, runId: 'branch', branch }, { ...plain, runId: 'empty', worktreeBytes: 0 },
    { ...plain, runId: 'active', activeWorktree: true }, { ...plain, runId: 'merged', worktreeStatus: 'merged' as const },
    { ...plain, runId: 'transfer', worktreeStatus: 'handed_off' as const }];
  assert.deepEqual(ids(selectPreset(mixed, 'withWorktree', now)), ['branch', 'empty', 'active', 'merged', 'transfer']);
  assert.equal(sessionOverview(mixed).worktrees, 5);
  assert.equal(sessionOverview(mixed).activeWorktrees, 1);
});
