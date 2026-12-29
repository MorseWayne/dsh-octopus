import assert from 'node:assert/strict';
import test from 'node:test';
import { noticeDefinition, parseNotice } from '../src/ui/features/runs/agent-notice.ts';
import { currentCommands, preview, sameTask } from '../src/ui/features/runs/task-evidence.ts';
import { makeRun, makeWorktree } from './fixtures/opencode-ui.ts';

const runId = 'lar-123456789abc';
function message(body: object, source: object = {}) {
  return { type: 'user/message', surfaceOp: 'append', time: 1700000000000, seq: 12,
    data: { role: 'user', id: 'message-1', source: { kind: 'octopus-local-result', form: 'notice', runId, turn: 2, ...source },
      content: [{ type: 'text', text: JSON.stringify({ runId, turn: 2, status: 'completed', ...body }) }] } };
}

test('notice claims preserve chat target, body ownership, identity, time and order', () => {
  const match = noticeDefinition.match['user/message'];
  for (const body of [
    { type: 'question', pendingQuestion: { question: 'Keep compatibility?' } },
    { type: 'stall', status: 'running', kind: 'waiting', silentSeconds: 720 },
    { type: 'result', body: 'Done', receipt: { delivery: 'answer' } },
    { type: 'result', status: 'failed', preview: 'test failed' },
    { type: 'result', status: 'killed', body: '' },
  ]) {
    const event = message(body);
    assert.deepEqual(match(event), { id: 'message-1', role: 'start', exclusive: true });
    const state = noticeDefinition.start({}, { event });
    assert.ok(state);
    assert.equal(state.type, body.type);
    const location = { kind: 'step', step: { step: 2 } };
    const context = { key: 'key', id: event.data.id, state, start: { location } };
    assert.equal(noticeDefinition.update(context), state);
    const node = noticeDefinition.buildViewNode(context)!;
    assert.equal(node.location, location);
    assert.equal(node.target, 'chat');
    assert.equal(node.anchorSeq, 12);
    assert.equal(node.data.time, event.time);
    assert.equal(node.groupTree, 'input');
    assert.equal(node.visibility, 'visible');
  }
});

test('unrecognized messages never suppress the native trigger, including multi-byte overflow', () => {
  const good = { type: 'result', body: 'reply' };
  const event = message(good);
  for (const entry of [
    message(good, { kind: 'octopus-delivery' }), message(good, { kind: 'user' }),
    message(good, { form: 'instruction' }), message(good, { runId: 'foreign' }),
    message({ ...good, version: 2 }), message({ ...good, status: 'unknown' }),
    message({ ...good, turn: 1 }), message({ ...good, turn: 0 }, { turn: 0 }),
    message({ ...good, taskReport: { runId, turn: 1, summary: 'old' } }),
    message({ type: 'question' }), message({ type: 'result', body: '界'.repeat(23000) }),
    message({ type: 'stall', kind: 'waiting', silentSeconds: 30 }), message({ type: 'unknown' }),
    { ...event, surfaceOp: 'replace' }, { ...event, data: { ...event.data, id: '' } },
    { ...event, data: { ...event.data, content: [...event.data.content, ...event.data.content] } },
    { ...event, data: { ...event.data, content: [{ type: 'text', text: '{' }] } },
  ]) assert.equal(noticeDefinition.match['user/message'](entry), null);
});

test('worker reports distinguish incomplete delivery from failed execution without projecting raw inputs', () => {
  const report = parseNotice(message({ type: 'result', body: 'raw',
    taskReport: { runId, turn: 2, summary: 'evidence' }, receipt: { acceptance: 'incomplete' } }));
  assert.ok(report?.type === 'result');
  assert.equal(report.text, 'evidence');
  assert.equal(report.incomplete, true);
  const safe = preview('tool --token very-secret /home/alice/.ssh/id_rsa password=example sk-1234567890abcdefghijk');
  assert.doesNotMatch(safe, /very-secret|alice|example|sk-/);
  assert.equal(preview('z'.repeat(70000)), '');
});

test('the detail must match the same session, turn and physical checkout', () => {
  const run = makeRun({ runId, worktree: makeWorktree({ directoryIdentity: '1/2' }) });
  assert.ok(sameTask(run, structuredClone(run)));
  for (const mismatch of [
    { runId: 'other' }, { sessionId: 'other' }, { sessionArchived: true }, { turns: 2 },
    { resumeBlocked: 'owner_deleted' as const }, { worktree: makeWorktree({ directoryIdentity: '2/3' }) },
    { worktree: { ...run.worktree!, handedOffToRunId: 'new-owner' } },
  ]) assert.equal(sameTask(run, { ...run, ...mismatch }), false);
});

test('commands require a reliable turn boundary and never include earlier or trimmed history', () => {
  const tool = { kind: 'tool', id: 'test', title: 'test', toolName: 'shell', startedAt: 8, updatedAt: 9,
    command: 'test', status: 'completed', exitCode: 1 } as const;
  const boundary = { kind: 'user', id: 'user-turn-2', turn: 2, text: 'new', at: 6 } as const;
  const run = makeRun({ turns: 2, transcript: [{ ...tool, id: 'prior' }, boundary,
    { ...tool, id: 'replayed', startedAt: 2 }, { ...tool, id: 'no-command', command: '' }, tool] });
  assert.deepEqual(currentCommands(run), [tool]);
  assert.deepEqual(currentCommands({ ...run, transcript: [tool] }), []);
  assert.deepEqual(currentCommands({ ...run, turns: 3 }), []);
});
