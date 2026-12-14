import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { LocalAgentRunSnapshot, LocalAgentTranscriptItem } from '../src/core/local-agent-runs.ts';
import { groupTranscriptEntries } from '../src/core/transcript-folding.ts';
import { LocalAgentUnreadTracker } from '../src/ui/local-agent-unread.ts';

function makeRun(
  runId: string,
  phase: LocalAgentRunSnapshot['phase'],
  finishedAt?: number,
): LocalAgentRunSnapshot {
  return {
    runId,
    background: true,
    category: 'debugging',
    description: `Task ${runId}`,
    readOnly: true,
    phase,
    startedAt: 1_000,
    updatedAt: finishedAt ?? 2_000,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    events: [],
    canCancel: phase === 'running',
  };
}

describe('phase 3: transcript step folding', () => {
  test('collapses settled 2+ thinking/tool runs and keeps live trailing steps expanded', () => {
    const items: LocalAgentTranscriptItem[] = [
      { id: 'u1', kind: 'user', at: 1, text: 'Fix bug' },
      { id: 't1', kind: 'thinking', startedAt: 2, updatedAt: 3, text: 'Checking files', streaming: false },
      { id: 'tool1', kind: 'tool', startedAt: 4, updatedAt: 5, toolName: 'read', title: 'Read file', status: 'completed' },
      { id: 'tool2', kind: 'tool', startedAt: 6, updatedAt: 7, toolName: 'bash', title: 'Run test', status: 'failed' },
      { id: 'm1', kind: 'message', startedAt: 8, updatedAt: 9, text: 'First reply', streaming: false },
      { id: 't2', kind: 'thinking', startedAt: 10, updatedAt: 11, text: 'Working on turn 2', streaming: false },
      { id: 'tool3', kind: 'tool', startedAt: 12, updatedAt: 13, toolName: 'bash', title: 'Re-run test', status: 'running' },
    ];

    const liveGrouped = groupTranscriptEntries(items, true);
    assert.equal(liveGrouped.length, 4);
    assert.equal(liveGrouped[0]!.kind, 'item');
    assert.equal(liveGrouped[1]!.kind, 'step-group');
    if (liveGrouped[1]!.kind === 'step-group') {
      assert.equal(liveGrouped[1]!.thinkingCount, 1);
      assert.equal(liveGrouped[1]!.toolCount, 2);
      assert.equal(liveGrouped[1]!.failedToolCount, 1);
      assert.equal(liveGrouped[1]!.defaultCollapsed, true);
    }
    assert.equal(liveGrouped[2]!.kind, 'item');
    assert.equal(liveGrouped[3]!.kind, 'step-group');
    if (liveGrouped[3]!.kind === 'step-group') {
      assert.equal(liveGrouped[3]!.hasRunning, true);
      assert.equal(liveGrouped[3]!.defaultCollapsed, false);
    }

    // Once the run settles and no step is running, the trailing group collapses too.
    const settledItems = items.map(item => (
      item.kind === 'tool' && item.status === 'running'
        ? { ...item, status: 'completed' as const }
        : item
    ));
    const settledGrouped = groupTranscriptEntries(settledItems, false);
    const trailing = settledGrouped[3]!;
    assert.equal(trailing.kind, 'step-group');
    if (trailing.kind === 'step-group') {
      assert.equal(trailing.defaultCollapsed, true);
    }
  });

  test('does not wrap a single standalone step in a collapsible group', () => {
    const items: LocalAgentTranscriptItem[] = [
      { id: 'tool1', kind: 'tool', startedAt: 1, updatedAt: 2, toolName: 'read', title: 'Read file', status: 'completed' },
      { id: 'm1', kind: 'message', startedAt: 3, updatedAt: 4, text: 'Done', streaming: false },
    ];
    const grouped = groupTranscriptEntries(items, false);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0]!.kind, 'item');
    assert.equal(grouped[1]!.kind, 'item');
  });
});

describe('phase 3: background completion unread badge & optional chime', () => {
  test('a different session snapshot cannot clear unread runs', () => {
    const tracker = new LocalAgentUnreadTracker({ storage: null });
    tracker.observeRuns([{ ...makeRun('run', 'running'), sessionId: 'one' }], 'one');
    tracker.observeRuns([{ ...makeRun('run', 'completed'), sessionId: 'one' }], 'one');
    tracker.observeRuns([], 'two');
    assert.ok(tracker.getSnapshot().unreadIds.has('run'));
    tracker.observeRuns([], 'one');
    assert.equal(tracker.getSnapshot().unreadIds.size, 0);
  });

  test('marks unread only when a live run completes while not actively viewed, and respects sound toggle', () => {
    let chimes = 0;
    const tracker = new LocalAgentUnreadTracker({
      playChime: () => { chimes += 1; },
      storage: null,
    });

    // Historical already-completed run on initial load must NOT trigger unread or chime.
    tracker.observeRuns([makeRun('old-1', 'completed', 5_000)]);
    assert.equal(tracker.getSnapshot().unreadIds.size, 0);
    assert.equal(chimes, 0);

    // Enable optional completion chime.
    tracker.setSoundEnabled(true);
    assert.equal(tracker.getSnapshot().soundEnabled, true);

    // Observe run-1 while running, then transition to completed while user is elsewhere.
    tracker.observeRuns([makeRun('run-1', 'running')]);
    assert.equal(tracker.getSnapshot().unreadIds.has('run-1'), false);

    tracker.observeRuns([makeRun('run-1', 'completed', 9_000)]);
    assert.equal(tracker.getSnapshot().unreadIds.has('run-1'), true);
    assert.equal(chimes, 1);

    // Opening the session clears unread immediately.
    tracker.setActiveRun('run-1');
    assert.equal(tracker.getSnapshot().unreadIds.has('run-1'), false);

    // Completing another run that IS already open in the sidebar does not mark unread or chime.
    tracker.setActiveRun('run-2');
    tracker.observeRuns([makeRun('run-2', 'running')]);
    tracker.observeRuns([makeRun('run-2', 'completed', 10_000)]);
    assert.equal(tracker.getSnapshot().unreadIds.has('run-2'), false);
    assert.equal(chimes, 1);

    // Failed/killed runs do not trigger the completed-unread badge or chime.
    tracker.setActiveRun(null);
    tracker.observeRuns([makeRun('run-3', 'running')]);
    tracker.observeRuns([makeRun('run-3', 'failed', 11_000)]);
    assert.equal(tracker.getSnapshot().unreadIds.has('run-3'), false);
    assert.equal(chimes, 1);
  });
});
