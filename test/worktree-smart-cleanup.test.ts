import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorktreeStorageItem } from '../src/core/local-agent-runs.ts';
import { parseSmartCleanupVerdicts } from '../src/adapter/dsh/worktree-smart-cleanup.ts';

const item = (id: string, classification: WorktreeStorageItem['classification'] = 'pending_changes'): WorktreeStorageItem => ({
  id, dirName: id, path: `/managed/${id}`, classification, safeToAutoClean: false, hasChanges: true, sizeBytes: 1, updatedAt: 1,
});

test('review validates ids, verdicts and reasons, excludes live runs and fails closed', () => {
  const items = [item('a'), item('b'), item('c'), item('live', 'live')];
  const verdicts = parseSmartCleanupVerdicts(items, JSON.stringify([
    { id: 'a', verdict: 'delete', reason: 'Already included in main.' },
    { id: 'b', verdict: 'delete', reason: 'first' }, { id: 'b', verdict: 'delete', reason: 'duplicate' },
    { id: 'unknown', verdict: 'delete', reason: 'not in snapshot' },
    { id: 'live', verdict: 'delete', reason: 'live' },
  ]));
  assert.deepEqual(verdicts.map(entry => [entry.id, entry.verdict]), [['a', 'delete'], ['b', 'confirm'], ['c', 'confirm']]);
  assert.deepEqual(parseSmartCleanupVerdicts(items, 'invalid').map(entry => entry.verdict), ['confirm', 'confirm', 'confirm']);
  assert.equal(parseSmartCleanupVerdicts([item('x')], '[{"id":"x","verdict":"delete","reason":""}]')[0]?.verdict, 'confirm');
  assert.equal(parseSmartCleanupVerdicts([item('x')], '[{"id":"x","verdict":"other","reason":"no"}]')[0]?.verdict, 'confirm');
  assert.equal(parseSmartCleanupVerdicts([item('x')], '[{"id":"x","verdict":"confirm","verdict":"delete","reason":"duplicate"}]')[0]?.verdict, 'confirm');
});
