import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { capForegroundReply, coordinatorResultPage, formatBriefPage, noticeDetails } from '../src/adapter/dsh/coordinator-delivery.ts';
import { AGY_RESULT_PAGE_BYTES, COORDINATOR_RESULT_PAGE_BYTES } from '../src/core/local-agent-delivery.ts';
import { canResumeLocalAgentRun } from '../src/core/local-agent-runs.ts';
import { fixture } from './fixtures/agent-merge.ts';

test('result pages fit the MCP envelope, preserve escaped Unicode, never drop taskReport/receipt, and reassemble losslessly', () => {
  const response = 'a😀中文\n"\\'.repeat(7000);
  const taskReport = {
    outcome: 'done' as const,
    summary: 'Implemented the fix and ran unit tests.',
    checks: ['npm run typecheck'],
    changedFiles: ['src/index.ts'],
    remainingGaps: [],
  };
  const receipt = { source: 'worker' as const, delivery: 'report' as const, acceptance: 'pending_review' as const, sideEffects: 'observed' as const };
  const result = {
    runId: 'demo',
    turn: 1,
    status: 'completed' as const,
    response,
    taskReport,
    receipt,
    persistenceWarning: 'disk warning',
    routeSummary: 'x'.repeat(16000),
  };
  let joined = '';
  let pages = 0;
  for (;;) {
    const page = coordinatorResultPage(result, joined.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= COORDINATOR_RESULT_PAGE_BYTES);
    assert.equal(typeof page.response, 'string');
    assert.equal('metadataOmitted' in page, false, 'essential metadata must never be silently dropped');
    assert.equal(page.totalChars, response.length);
    assert.equal(page.totalBytes, Buffer.byteLength(response, 'utf8'));
    if (pages === 0) {
      assert.deepEqual(page.taskReport, taskReport);
      assert.deepEqual(page.receipt, receipt);
      assert.equal(page.persistenceWarning, 'disk warning');
    }
    joined += page.response as string;
    pages++;
    assert.equal(page.returnedChars, (page.response as string).length);
    assert.equal(page.remainingChars, response.length - joined.length);
    assert.equal(page.hasMore, joined.length < response.length);
    if (!page.hasMore) break;
    assert.equal(joined.length, page.nextOffset);
    assert.ok(joined.isWellFormed());
  }
  assert.ok(pages >= 2);
  assert.equal(joined, response);
  assert.throws(() => coordinatorResultPage(result, 2), /nextOffset/);
});

test('long result pages use the largest complete prefix within the escaped byte budget and support views', () => {
  for (const char of ['a', '界', '😀']) {
    const result = { runId: 'demo', turn: 1, status: 'completed' as const, response: char.repeat(32000) };
    const page = coordinatorResultPage(result, 0);
    assert.ok('nextOffset' in page && typeof page.nextOffset === 'number' && page.nextOffset > 0);
    assert.equal(page.response, result.response.slice(0, page.nextOffset));
    assert.ok((page.response as string).isWellFormed());
    const bytes = Buffer.byteLength(JSON.stringify(page));
    assert.ok(bytes <= COORDINATOR_RESULT_PAGE_BYTES && bytes + Buffer.byteLength(char) > COORDINATOR_RESULT_PAGE_BYTES);
  }
  const long = 'HEAD-' + 'x'.repeat(40000) + '-TAIL😀';
  const summary = coordinatorResultPage({ runId: 'demo', turn: 1, status: 'completed', response: long }, 0, { view: 'summary' });
  assert.equal(summary.view, 'summary');
  assert.match(String(summary.preview), /^HEAD-.*chars omitted.*-TAIL😀$/s);
  const tail = coordinatorResultPage({ runId: 'demo', turn: 1, status: 'completed', response: long }, 0, { view: 'tail', limit: 200 });
  assert.equal(tail.view, 'tail');
  assert.equal(tail.hasMore, false);
  assert.ok(String(tail.response).endsWith('-TAIL😀'));
  assert.ok(String(tail.response).isWellFormed());
  const content = coordinatorResultPage({ runId: 'demo', turn: 1, status: 'completed', response: long, routeSummary: 'heavy' }, 0, { view: 'content', limit: 100 });
  assert.equal(content.view, 'content');
  assert.equal('routeSummary' in content, false);
  assert.equal(content.returnedChars, 100);
  assert.equal(content.hasMore, true);
  assert.throws(() => coordinatorResultPage({
    runId: 'x'.repeat(COORDINATOR_RESULT_PAGE_BYTES), turn: 1, status: 'failed', error: '😀',
  }, 0), /metadata exceeds/);
});

async function reviewed(t: TestContext) {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const send = async (action: string) => f.tools.reviewWorktrees(f.owner as unknown as Agent, action, [{ runId: id, turn: 1 }]) as Promise<{ items: any[] }>;
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { turn: 1, status: 'needs_attention', snapshot: 'previous' } });
  return { ...f, send, id, wt };
}

test('an unfinished checkout publication cannot be erased by a regular resume', async t => {
  const f = await reviewed(t);
  const tracker = f.tools.tracker;
  const wt = tracker.get(f.id)!.worktree!;
  tracker.updateWorktree(f.id, { ...wt, agentMerge: { ...wt.agentMerge!, stage: 'syncing_checkout', plannedCommit: f.base } });
  assert.equal(canResumeLocalAgentRun(tracker.get(f.id)!), false);
  assert.equal(tracker.prepareResume(f.id, 'do not drop the journal'), undefined);
  assert.equal(tracker.get(f.id)?.worktree?.agentMerge?.plannedCommit, f.base);
  const journal = tracker.get(f.id)!.worktree!;
  const attempt = { id: 'sync', startedAt: 2, phaseAt: 3, memberCount: 1, phase: 'sync' as const };
  tracker.updateWorktree(f.id, { ...journal, agentMerge: { ...journal.agentMerge!, attempt } });
  assert.equal((await f.send('status')).items[0].reason, 'syncing_checkout');
  tracker.updateWorktree(f.id, { ...journal, agentMerge: { ...journal.agentMerge!, attempt: { ...attempt, finishedAt: 4 } } });
  const pending = (await f.send('status')).items[0];
  assert.equal(pending.reason, 'publication_unconfirmed');
  assert.equal(pending.publication, undefined);
  await assert.rejects(f.send('integrate'), /unavailable/);
});

test('legacy checks require their original turn and snapshot, and arbitrary diagnostic fields stay private', async t => {
  const f = await reviewed(t);
  const wt = f.tools.tracker.get(f.id)!.worktree!;
  const receipt = wt.agentMerge!;
  const check = { status: 'regression' as const, script: 'test', durationMs: 4, reason: 'baseline_passed' as const,
    output: '/private/token', baselineOutput: 'PRIVATE', newFailures: ['PRIVATE'],
    locations: [{ path: '../private.test.ts', line: 1 }, { path: '/private.test.ts', line: 2 }] };
  f.tools.tracker.updateWorktree(f.id, { ...wt, agentMerge: { ...receipt, status: 'needs_attention', stage: 'awaiting_decision',
    reason: 'PRIVATE', progress: [{ step: 'review', at: 1, reason: 'PRIVATE', checkedSnapshot: receipt.snapshot!, checkedTurn: 1,
      checks: [check, { ...check, script: 'PRIVATE' }] }] } });
  const status = (await f.send('status')).items[0];
  assert.equal(status.checksStatus, 'failed');
  assert.equal(status.checks.length, 1);
  assert.doesNotMatch(JSON.stringify([status, coordinatorResultPage(f.tools.tracker.turnResult(f.id, 1)!, 0)]), /private/i);
  await f.send('inspect');
  assert.equal((await f.send('status')).items[0].checksStatus, 'failed');
});

test('formatBriefPage paginates large briefs under AGY 8 KiB budget losslessly and keeps small briefs backward-compatible', () => {
  const smallRecord = {
    name: 'short.md',
    title: 'Short spec',
    version: 2,
    bytes: 11,
    updatedAt: 1700000000000,
    source: 'brief' as const,
    content: 'Hello world',
  };
  const smallPage = formatBriefPage(smallRecord, 0, { budgetBytes: AGY_RESULT_PAGE_BYTES });
  assert.equal(smallPage.ok, true);
  assert.equal(smallPage.action, 'read');
  assert.equal(smallPage.name, 'short.md');
  assert.equal(smallPage.title, 'Short spec');
  assert.equal(smallPage.version, 2);
  assert.equal(smallPage.bytes, 11);
  assert.equal(smallPage.content, 'Hello world');
  assert.equal(smallPage.totalChars, 11);
  assert.equal(smallPage.totalBytes, 11);
  assert.equal(smallPage.offset, 0);
  assert.equal(smallPage.returnedChars, 11);
  assert.equal(smallPage.remainingChars, 0);
  assert.equal(smallPage.hasMore, false);
  assert.equal('nextOffset' in smallPage, false);

  const largeContent = 'a😀中文\n"\\'.repeat(2200);
  const largeRecord = {
    name: 'approved-plan.md',
    title: 'Approved Plan',
    version: 1,
    bytes: Buffer.byteLength(largeContent, 'utf8'),
    updatedAt: 1700000000000,
    source: 'approved-plan' as const,
    content: largeContent,
  };
  let joined = '';
  let pages = 0;
  for (;;) {
    const page = formatBriefPage(largeRecord, joined.length, { budgetBytes: AGY_RESULT_PAGE_BYTES });
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= AGY_RESULT_PAGE_BYTES);
    assert.equal(page.ok, true);
    assert.equal(page.action, 'read');
    assert.equal(page.name, 'approved-plan.md');
    assert.equal(page.totalChars, largeContent.length);
    assert.equal(page.totalBytes, largeRecord.bytes);
    assert.equal(page.offset, joined.length);
    const slice = String(page.content);
    assert.ok(slice.isWellFormed());
    joined += slice;
    pages++;
    assert.equal(page.returnedChars, slice.length);
    assert.equal(page.remainingChars, largeContent.length - joined.length);
    assert.equal(page.hasMore, joined.length < largeContent.length);
    if (!page.hasMore) break;
    assert.equal(page.nextOffset, joined.length);
  }
  assert.ok(pages >= 3);
  assert.equal(joined, largeContent);
  assert.throws(() => formatBriefPage(largeRecord, 2, { budgetBytes: AGY_RESULT_PAGE_BYTES }), /nextOffset/);

  // Index 50 lands mid-surrogate on `😀` in `'a😀中文\n"\\'`, so limit aligns back to 49 cleanly.
  const limited = formatBriefPage(largeRecord, 0, { budgetBytes: AGY_RESULT_PAGE_BYTES, limit: 50 });
  assert.equal(limited.returnedChars, 49);
  assert.ok(String(limited.content).isWellFormed());
  assert.equal(limited.hasMore, true);
  assert.equal(limited.nextOffset, 49);
});

test('capForegroundReply preserves essential foreground metadata within AGY and coordinator budgets', () => {
  const fullText = 'Detail line "quoted"\\n😀 '.repeat(2000);
  const saved = {
    runId: 'lar-meta001',
    turn: 1,
    status: 'completed' as const,
    response: fullText,
    receipt: { source: 'worker' as const, delivery: 'answer' as const, acceptance: 'not_requested' as const, sideEffects: 'unknown' as const },
  };
  const reply = {
    ...saved,
    agent: 'codex',
    agentLabel: 'Codex',
    model: 'gpt-5.4',
    effort: 'high',
    category: 'deep',
    durationMs: 1234,
    readOnly: false,
    selectionMode: 'auto',
    response: fullText.slice(0, 12000),
  };

  for (const budget of [AGY_RESULT_PAGE_BYTES, COORDINATOR_RESULT_PAGE_BYTES]) {
    const capped = capForegroundReply(reply, budget, { saved });
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= budget);
    assert.equal(capped.agent, 'codex');
    assert.equal(capped.agentLabel, 'Codex');
    assert.equal(capped.model, 'gpt-5.4');
    assert.equal(capped.effort, 'high');
    assert.equal(capped.category, 'deep');
    assert.equal(capped.durationMs, 1234);
    assert.equal(capped.readOnly, false);
    assert.equal(capped.selectionMode, 'auto');
    assert.equal(capped.totalChars, fullText.length);
    assert.equal(capped.hasMore, true);
    assert.ok(typeof capped.nextOffset === 'number' && capped.nextOffset > 0);
  }
});

test('formatResultPage and formatBriefPage advance past a leading surrogate pair when limit is 1', () => {
  const result = { runId: 'demo', turn: 1, status: 'completed' as const, response: '😀x' };
  const rPage1 = coordinatorResultPage(result, 0, { limit: 1 });
  assert.equal(rPage1.response, '😀');
  assert.equal(rPage1.returnedChars, 2);
  assert.equal(rPage1.hasMore, true);
  assert.equal(rPage1.nextOffset, 2);
  const rPage2 = coordinatorResultPage(result, rPage1.nextOffset as number, { limit: 1 });
  assert.equal(rPage2.response, 'x');
  assert.equal(rPage2.hasMore, false);

  const brief = {
    name: 'emoji.md',
    title: 'Emoji',
    version: 1,
    bytes: Buffer.byteLength('😀x', 'utf8'),
    updatedAt: 1700000000000,
    source: 'brief' as const,
    content: '😀x',
  };
  const bPage1 = formatBriefPage(brief, 0, { budgetBytes: AGY_RESULT_PAGE_BYTES, limit: 1 });
  assert.equal(bPage1.content, '😀');
  assert.equal(bPage1.returnedChars, 2);
  assert.equal(bPage1.hasMore, true);
  assert.equal(bPage1.nextOffset, 2);
  const bPage2 = formatBriefPage(brief, bPage1.nextOffset as number, { budgetBytes: AGY_RESULT_PAGE_BYTES, limit: 1 });
  assert.equal(bPage2.content, 'x');
  assert.equal(bPage2.hasMore, false);
});

test('capForegroundReply gracefully degrades when taskReport alone exceeds budgetBytes instead of failing a completed turn', () => {
  const receipt = { source: 'worker' as const, delivery: 'report' as const, acceptance: 'pending_review' as const, sideEffects: 'observed' as const };
  for (const [budget, reportSize] of [
    [AGY_RESULT_PAGE_BYTES, 10_500],
    [COORDINATOR_RESULT_PAGE_BYTES, 30_000],
  ] as const) {
    const saved = {
      runId: 'lar-huge-report',
      turn: 2,
      status: 'completed' as const,
      response: 'Completed body text.',
      receipt,
      taskReport: {
        runId: 'lar-huge-report',
        turn: 2,
        outcome: 'completed' as const,
        summary: 'S'.repeat(reportSize),
        evidence: [],
        changedFiles: [],
        gaps: [],
      },
    };
    const reply = {
      ...saved,
      agent: 'codex',
      agentLabel: 'Codex',
      model: 'gpt-5.4',
      effort: 'high',
      category: 'deep',
      durationMs: 999,
      readOnly: false,
      selectionMode: 'auto',
    };
    const capped = capForegroundReply(reply, budget, { saved });
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= budget);
    assert.equal(capped.status, 'completed');
    assert.equal(capped.runId, 'lar-huge-report');
    assert.equal(capped.turn, 2);
    assert.deepEqual(capped.receipt, receipt);
    assert.equal(capped.agent, 'codex');
    assert.equal(capped.agentLabel, 'Codex');
    assert.equal(capped.model, 'gpt-5.4');
    assert.equal(capped.category, 'deep');
    assert.equal(capped.durationMs, 999);
    assert.equal(capped.metadataOmitted, true);
    assert.equal(capped.totalChars, 'Completed body text.'.length);
    assert.equal(capped.totalBytes, Buffer.byteLength('Completed body text.', 'utf8'));
    assert.equal(capped.hasMore, true);
    assert.equal(capped.nextOffset, 0);
    assert.deepEqual(capped.readWith, { tool: 'local_agent_result', run_id: 'lar-huge-report', turn: 2 });
  }
});

test('coordinator shortens long answers only, preserving direct notices and actionable diagnostics', () => {
  const response = 'start ' + '🚀'.repeat(1600) + ' conclusion';
  const result = { runId: 'abc', turn: 5, status: 'completed' as const, response,
    evidence: { changedFiles: ['a.ts'], changedFilesTruncated: true } };
  const notice = noticeDetails(result, true);
  assert.equal(notice.changedFilesTruncated, true);
  assert.match(notice.preview!, /^start .*chars omitted.*conclusion$/s);
  assert.ok(notice.preview!.isWellFormed());
  assert.deepEqual(notice.readWith, { tool: 'local_agent_result', run_id: 'abc', turn: 5 });
  assert.equal(noticeDetails(result, false).body, response);
  assert.equal(noticeDetails({ ...result, persistenceWarning: 'storage' }, true).body, response);
  assert.equal(noticeDetails({ ...result, status: 'failed' }, true).body, response);
  assert.equal(noticeDetails({ ...result, pendingQuestion: {
    source: 'ask_coordinator', question: 'choose', askedAt: 1,
  } }, true).body, response);
});

test('an attributed read-only analysis carries the middle findings once with a bounded fallback', () => {
  const answer = '开头'.repeat(300) + ' P1 identity.go:213 ' + '结论'.repeat(300);
  const result = { runId: 'lar-123456789abc', turn: 2, status: 'completed' as const, response: answer,
    receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested', sideEffects: 'unknown' } as const,
    evidence: { writeBoundary: 'read-only' as const } };
  assert.deepEqual(noticeDetails(result, true), { body: answer });
  for (const evidence of [undefined, { writeBoundary: 'worktree' as const },
    { ...result.evidence, changedFiles: ['a.ts'] }]) {
    assert.ok(noticeDetails({ ...result, evidence }, true).readWith);
  }
  const oversized = noticeDetails({ ...result, response: '🚀'.repeat(4097) }, true);
  assert.ok(oversized.preview!.isWellFormed());
  assert.equal(oversized.body, undefined);
  assert.deepEqual(oversized.readWith, { tool: 'local_agent_result', run_id: result.runId, turn: 2 });
});
