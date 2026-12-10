import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDiffLoadScheduler, shouldDeferFileDiffAutoLoad } from '../src/core/diff-load-scheduler.ts';

test('three concurrent loads; a tree click promotes an existing queued request', async () => {
  const started: string[] = [];
  const releases: (() => void)[] = [];
  const scheduler = createDiffLoadScheduler({
    loadFile: path => new Promise(resolve => { started.push(path); releases.push(resolve); }),
    isFileVisible: () => true, isFileExpanded: () => true,
  });
  for (const path of ['a', 'b', 'c', 'd', 'e', 'f']) scheduler.request(path, { viewportOnly: true });
  scheduler.request('c');
  scheduler.request('f', { priority: true });
  assert.deepEqual(started, ['a', 'b', 'c']);
  releases.shift()!();
  await setImmediate();
  assert.deepEqual(started, ['a', 'b', 'c', 'f']);
  scheduler.dispose();
  releases.forEach(resolve => resolve());
  await setImmediate();
  assert.equal(started.length, 4);
});

test('prunes stale viewport work, preserves explicit work and resets safely during a load', async () => {
  const started: string[] = [];
  const visible = new Set(['a', 'b', 'c', 'd', 'e']);
  const expanded = new Set(visible);
  const releases: (() => void)[] = [];
  const scheduler = createDiffLoadScheduler({
    maxConcurrent: 1, isFileVisible: path => visible.has(path), isFileExpanded: path => expanded.has(path),
    loadFile: path => new Promise(resolve => { started.push(path); releases.push(resolve); }),
  });
  for (const path of visible) scheduler.request(path, { viewportOnly: true });
  visible.delete('b');
  expanded.delete('c');
  scheduler.cancelViewportOnly('d');
  scheduler.request('e', { priority: true });
  scheduler.cancelViewportOnly('e');
  scheduler.prune();
  releases.shift()!();
  await setImmediate();
  assert.deepEqual(started, ['a', 'e']);
  scheduler.request('discard');
  scheduler.reset();
  scheduler.request('e');
  releases.shift()!();
  await setImmediate();
  assert.deepEqual(started, ['a', 'e', 'e']);
  releases.shift()!();
  await setImmediate();
  assert.equal(started.length, 3);
});

test('large text auto-load guards apply strictly above each threshold and exempt binary files', () => {
  const file = { path: 'a', status: 'untracked' as const, additions: 2000, deletions: 1000, sizeBytes: 256 * 1024 };
  assert.equal(shouldDeferFileDiffAutoLoad(file), false);
  assert.equal(shouldDeferFileDiffAutoLoad({ ...file, deletions: 1001 }), true);
  assert.equal(shouldDeferFileDiffAutoLoad({ ...file, sizeBytes: file.sizeBytes + 1 }), true);
  assert.equal(shouldDeferFileDiffAutoLoad({ ...file, additions: 4000, binary: true }), false);
});
