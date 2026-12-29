import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { TeamRouter } from '../src/index.ts';
import { PROVIDER_ID as AGY_PROVIDER_ID } from '../src/core/agy-types.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import {
  AGY_RESULT_PAGE_BYTES,
  COORDINATOR_RESULT_PAGE_BYTES,
  DIRECT_RESULT_PAGE_BYTES,
} from '../src/core/local-agent-delivery.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import {
  presentLocalAgentCancelCall,
  presentLocalAgentCancelResult,
  presentLocalAgentResultCall,
  presentLocalAgentResultResult,
  presentLocalAgentStatusResult,
  presentLocalAgentWorktreeCall,
  presentLocalAgentWorktreeResult,
} from '../src/adapter/dsh/local-agent-presenters.ts';
import { NativeHarness } from './helpers.ts';

async function fixture(t: TestContext, opts: { coordinator?: boolean; isAgy?: boolean; maxConcurrent?: number } = {}) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  if (opts.coordinator) {
    h.ctx.provide('agentPresets', {
      composedPreset: () => COORDINATOR_PRESET,
      presetForSession: () => COORDINATOR_PRESET,
    });
  }
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = createDefaultLocalAgentsConfig();
  cfg.localAgents.writePolicy = 'read-only';
  cfg.localAgents.agents.agy.enabled = false;
  cfg.localAgents.agents.opencode = { enabled: false };
  const discovery = new LocalAgentDiscovery({
    probeFn: async id => ({
      id,
      label: id === 'codex' ? 'Codex' : id,
      enabled: id === 'codex',
      available: id === 'codex',
      ...(id === 'codex' ? { command: '/usr/bin/codex' } : {}),
      models: id === 'codex'
        ? [
            { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high'] },
            { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', efforts: ['medium'] },
          ]
        : [],
      probedAt: Date.now(),
    }),
  });
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  const steered: string[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-la-v2-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const router = new TeamRouter(
    h.ctx,
    {
      routing: createVolatile(cfg),
      stateDir,
      localAgentExecution: { maxConcurrentPerSession: opts.maxConcurrent ?? 4, wakeOnResult: true },
    } as never,
    {
      localAgentDiscovery: discovery,
      localAgentRunner: async req => {
        req.onEvent?.({ kind: 'phase', summary: 'Starting ' + req.prompt.slice(0, 60) });
        if (req.prompt.includes('LIVE_STEER')) {
          req.onLiveControl?.({
            interrupt: async () => {},
            steer: async msg => {
              steered.push(msg);
              return !req.prompt.includes('LOST_ACK');
            },
          });
        }
        if (req.prompt.includes('HOLD:')) {
          const key = req.prompt.match(/HOLD:(\S+)/)![1]!;
          const gate = Promise.withResolvers<string>();
          gates.set(key, gate);
          const onAbort = () => gate.reject(req.signal.reason ?? new Error('aborted'));
          req.signal.addEventListener('abort', onAbort, { once: true });
          try {
            const response = await gate.promise;
            return { response, durationMs: 10, threadId: req.resumeThreadId ?? 'th-' + key };
          } finally {
            req.signal.removeEventListener('abort', onAbort);
          }
        }
        return {
          response: `reply(${req.turnIndex}): ${req.prompt}`,
          durationMs: 8,
          threadId: req.resumeThreadId ?? 'th-' + req.turnIndex,
        };
      },
    },
  );
  await router.start();
  t.after(() => router.stop());
  const owner = await h.lead('owner');
  if (opts.isAgy) {
    const origCurrent = owner.model.current.bind(owner.model);
    owner.model.current = () => ({ ...(origCurrent() ?? {}), provider: AGY_PROVIDER_ID } as never);
  }
  const other = await h.lead('other');
  const waitTurn = async (runId: string, turn: number) => {
    if (router.localAgents.tracker.turnResult(runId, turn)) return;
    await new Promise<void>(resolve => {
      const off = router.localAgents.tracker.subscribe(() => {
        if (router.localAgents.tracker.turnResult(runId, turn)) {
          off();
          resolve();
        }
      });
    });
  };
  return { h, router, owner, other, gates, steered, waitTurn };
}

test('local_agent_result supports optional turn, list mode, batch mode, views, rich live progress, and cold-storage lookup', async t => {
  const { h, router, owner, other, gates, waitTurn } = await fixture(t);

  // 1) Create a multi-turn foreground run and a live run.
  const r1 = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    category: 'code-review', description: 'first task', prompt: 'alpha', worktree: false, run_in_background: false,
  });
  await waitTurn(r1.runId, 1);

  // Resume r1 WITHOUT passing category or description (optional on resume_run_id!).
  const r1t2 = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    resume_run_id: r1.runId, prompt: 'alpha-turn-2 ' + 'X'.repeat(2500), run_in_background: false,
  });
  assert.equal(r1t2.turn, 2);
  await waitTurn(r1.runId, 2);

  // Live run with long progress event + private detail.
  const rLive = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    category: 'code-review', description: 'running task', prompt: 'HOLD:live1', worktree: false,
  });
  await new Promise<void>(resolve => {
    const check = () => (gates.has('live1') ? resolve() : setTimeout(check, 5));
    check();
  });
  for (let i = 1; i <= 7; i++) {
    router.localAgents.tracker.appendEvent(rLive.runId, 'tool', `Step ${i}: ${'d'.repeat(120)}`, 'SECRET_DETAIL_' + i);
  }

  // Foreign run owned by another session.
  const rForeign = await h.tool<{ runId: string }>(other, 'local_agent_delegate', {
    category: 'code-review', description: 'foreign', prompt: 'secret-foreign', worktree: false,
  });
  await waitTurn(rForeign.runId, 1);

  // 2) Optional turn defaults to latest (turn 2).
  const latest = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: r1.runId });
  assert.equal(latest.turn, 2);
  assert.match(String(latest.response), /alpha-turn-2/);
  assert.equal(latest.hasMore, false);
  assert.equal(typeof latest.totalChars, 'number');

  // 3) View modes: summary, tail, content with limit.
  const summary = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: r1.runId, view: 'summary' });
  assert.equal(summary.view, 'summary');
  assert.match(String(summary.preview), /alpha-turn-2/);

  const tail = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: r1.runId, view: 'tail', limit: 60 });
  assert.equal(tail.view, 'tail');
  assert.equal(tail.returnedChars, 60);
  assert.equal(tail.hasMore, false);

  // 4) Richer bounded live progress without leaking `detail`.
  const liveRes = await h.tool<{ status: string; progress: { recentEvents: { summary: string }[]; silentSeconds: number; startedAt: number } }>(
    owner, 'local_agent_result', { run_id: rLive.runId },
  );
  assert.equal(liveRes.status, 'running');
  assert.equal(liveRes.progress.recentEvents.length, 5);
  assert.ok(liveRes.progress.recentEvents.at(-1)!.summary.length > 80);
  assert.equal(typeof liveRes.progress.silentSeconds, 'number');
  assert.equal(typeof liveRes.progress.startedAt, 'number');
  assert.doesNotMatch(JSON.stringify(liveRes), /SECRET_DETAIL/);

  // 5) A delivered foreground answer remains available only on explicit lookup.
  const history = t.mock.method(router.localAgents.tracker, 'listSessionRuns');
  const listRes = await h.tool<{ mode: string; activeCount: number; maxConcurrent: number; items: { runId: string }[] }>(
    owner, 'local_agent_result', {},
  );
  assert.equal(listRes.mode, 'list');
  assert.equal(listRes.activeCount, 1);
  assert.equal(listRes.maxConcurrent, 4);
  assert.equal(listRes.items.some(item => item.runId === r1.runId), false);
  assert.equal('archivedCount' in listRes, false);
  assert.equal(listRes.items.some(item => item.runId === rLive.runId), true);
  assert.equal(listRes.items.some(item => item.runId === rForeign.runId), false);

  // 6) Batch mode reads multiple runs in one call and isolates foreign/missing errors.
  const batch = await h.tool<{ mode: string; count: number; results: Record<string, unknown>[] }>(owner, 'local_agent_result', {
    runs: [
      { run_id: r1.runId, turn: 1 },
      { run_id: r1.runId, turn: 2, view: 'summary' },
      { run_id: rForeign.runId },
    ],
  });
  assert.equal(batch.mode, 'batch');
  assert.equal(batch.count, 3);
  assert.equal(batch.results[0]?.turn, 1);
  assert.equal(batch.results[1]?.view, 'summary');
  assert.equal(batch.results[2]?.ok, false);
  assert.match(String(batch.results[2]?.error), /not found in this session/);

  assert.equal(history.mock.callCount(), 0);
  const retained = await h.tool<typeof listRes>(owner, 'local_agent_result', { include_history: true });
  assert.equal(retained.activeCount, 1);
  assert.deepEqual(retained.items.map(item => item.runId), [rLive.runId, r1.runId]);
  assert.equal(history.mock.callCount(), 1);

  // 7) Cold-storage read-only lookup: evict r1 past the 40-run hot cache and verify local_agent_result still reads it!
  for (let i = 0; i < 42; i++) {
    const id = router.localAgents.tracker.start({ sessionId: owner.id, category: 'code-review', description: `fill-${i}`, background: false, readOnly: true });
    router.localAgents.tracker.finish(id, { phase: 'completed', response: `fill-body-${i}` });
  }
  router.localAgents.tracker.flushToDisk();
  assert.equal(router.localAgents.tracker.get(r1.runId, false), undefined, 'r1 should have been evicted from hot cache');
  const coldRead = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: r1.runId, turn: 1 });
  assert.equal(coldRead.archived, true);
  assert.match(String(coldRead.response), /^reply\(1\):[\s\S]*\balpha$/);
  assert.equal(router.localAgents.tracker.get(r1.runId, false), undefined, 'cold read must NOT mutate hot cache');

  const coldHistory = await h.tool<typeof listRes>(owner, 'local_agent_result', { include_history: true });
  assert.ok(coldHistory.items.some(item => item.runId === r1.runId));
  assert.ok(coldHistory.items.every(item => item.runId !== rForeign.runId));
  const listWithArchived = await h.tool<{ archivedCount: number; items: { runId: string; archived?: boolean }[] }>(
    owner, 'local_agent_result', { include_archived: true },
  );
  assert.ok(listWithArchived.archivedCount >= 1);
  assert.equal(listWithArchived.items.some(item => item.runId === r1.runId && item.archived === true), true);

  assert.equal(router.localAgents.tracker.get(r1.runId, false), undefined);
  gates.get('live1')!.resolve('live-done');
  await waitTurn(rLive.runId, 1);
});

test('working set is quiet without pending work and explicit history pages respect archives and session ownership', async t => {
  const { h, router, owner, other } = await fixture(t, { coordinator: true, isAgy: true });
  const { tracker } = router.localAgents;
  const start = (description: string, sessionId = owner.id) => tracker.start({
    sessionId, category: 'code-review', description, background: false, readOnly: true,
  });
  const archive = (id: string) => tracker.editSession(id, 1, async () => ({ archived: true, result: undefined }));
  const cold = start('cold archive');
  tracker.finish(cold, { phase: 'completed', response: 'old answer' });
  await archive(cold);
  const retained = new Set<string>();
  for (let i = 0; i < 42; i++) {
    const id = start(`review-${i}-` + '进度'.repeat(80));
    tracker.updateMeta(id, { agent: 'codex', threadId: 'thread-' + i });
    tracker.finish(id, { phase: 'completed', response: 'done' });
    retained.add(id);
  }
  const hot = start('hot archive');
  tracker.finish(hot, { phase: 'completed', response: 'recent answer' });
  await archive(hot);
  tracker.flushToDisk();
  assert.equal(tracker.get(cold, false), undefined);
  assert.ok(tracker.get(hot, false)?.sessionArchived);
  const foreign = start('foreign', other.id);
  const history = t.mock.method(tracker, 'listSessionRuns');
  type Page = {
    items: { runId: string; archived?: boolean; sessionArchived?: boolean; needsCoordinatorReply?: boolean }[];
    activeCount: number; totalRuns: number; totalItems: number; hasMore: boolean; nextOffset?: number;
  };
  const list = (args: Record<string, unknown> = {}) => h.tool<Page>(owner, 'local_agent_result', args);
  const empty = await list();
  assert.equal(empty.totalRuns, 0);
  assert.equal(empty.totalItems, 0);
  assert.deepEqual(empty.items, []);
  assert.equal('archivedCount' in empty, false);
  await assert.rejects(list({ offset: 1 }), /Invalid item offset/);
  const question = start('awaiting reply');
  tracker.finish(question, { phase: 'completed', response: 'question',
    pendingQuestion: { question: 'Which branch?', askedAt: Date.now(), source: 'ask_coordinator' } });
  const live = start('live');
  const pending = await list({ include_archived: false, include_history: false });
  assert.equal(pending.totalRuns, 2);
  assert.equal(pending.activeCount, 1);
  assert.deepEqual(pending.items.map(row => row.runId), [live, question]);
  assert.equal(pending.items[1]?.needsCoordinatorReply, true);
  assert.doesNotMatch(JSON.stringify(pending), /Which branch/);
  const status = await h.tool<{ sessionRuns: { totalCount: number; activeCount: number } }>(owner, 'local_agent_status', {});
  assert.equal(status.sessionRuns.totalCount, 2);
  assert.equal(status.sessionRuns.activeCount, 1);
  const batch = await h.tool<{ results: { archived?: boolean; response?: string }[] }>(owner, 'local_agent_result', {
    runs: [{ run_id: hot }, { run_id: cold }],
  });
  assert.deepEqual(batch.results.map(row => [row.archived, row.response]), [[true, 'recent answer'], [true, 'old answer']]);
  await assert.rejects(h.tool(other, 'local_agent_result', { run_id: cold }), /not found in this session/);
  assert.equal(history.mock.callCount(), 0);
  retained.add(question);
  retained.add(live);
  for (const include_archived of [false, true]) {
    const expected = new Set(retained);
    if (include_archived) { expected.add(hot); expected.add(cold); }
    const seen = new Set<string>();
    let offset = 0;
    do {
      const page = await list({ include_history: true, include_archived, offset });
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= AGY_RESULT_PAGE_BYTES);
      assert.equal(page.totalRuns, expected.size);
      assert.equal(page.totalItems, expected.size);
      assert.equal(page.activeCount, 1);
      if (offset === 0) assert.ok(page.hasMore);
      for (const row of page.items) {
        assert.ok(!seen.has(row.runId));
        seen.add(row.runId);
        if (row.runId === hot || row.runId === cold) {
          assert.equal(row.archived, true);
          assert.equal(row.sessionArchived, true);
        } else if (row.archived) {
          assert.equal(row.sessionArchived, false, 'cold storage alone is not a manual archive');
        } else assert.ok(!row.sessionArchived);
      }
      if (!page.hasMore) break;
      assert.ok(page.nextOffset && page.nextOffset > offset);
      offset = page.nextOffset;
    } while (offset < expected.size);
    assert.deepEqual(seen, expected);
  }
  assert.equal(tracker.get(cold, false), undefined);
  assert.ok(tracker.get(hot, false)?.sessionArchived);
  for (const id of [live, foreign]) tracker.finish(id, { phase: 'killed' });
});

test('local_agent_delegate supports delivery steer/queue on active runs with automatic completion notices and rejects retired fields', async t => {
  const { h, router, owner, gates, steered, waitTurn } = await fixture(t);

  // Retired keys are rejected cleanly.
  for (const [bad, pattern] of [
    [{ sharedContext: true }, /sharedContext/],
    [{ editPaths: ['a.ts'] }, /editPaths/],
    [{ fork_run_id: 'lar-1234567890ab' }, /fork_run_id/],
    [{ accountId: 'acct-1' }, /account_id/],
  ] as const) {
    await assert.rejects(
      h.tool(owner, 'local_agent_delegate', { category: 'code-review', description: 'bad', prompt: 'hi', ...bad }),
      pattern,
    );
  }

  // Active run with live steer support.
  const rSteer = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    category: 'code-review', description: 'steerable', prompt: 'LIVE_STEER HOLD:s1', worktree: false,
  });
  await new Promise<void>(resolve => {
    const check = () => (gates.has('s1') ? resolve() : setTimeout(check, 5));
    check();
  });

  // Steer active run without passing category or description.
  const steerRes = await h.tool<{ status: string; runId: string; steered: boolean }>(owner, 'local_agent_delegate', {
    resume_run_id: rSteer.runId,
    delivery: 'steer',
    prompt: 'focus on auth.ts only',
  });
  assert.equal(steerRes.status, 'steered');
  assert.equal(steerRes.steered, true);
  assert.deepEqual(steered, ['focus on auth.ts only']);

  // Queue follow-up on the active run -> drains automatically after turn 1 completes AND notifies parent!
  const queueRes = await h.tool<{ status: string; queuedPromptsCount: number }>(owner, 'local_agent_delegate', {
    resume_run_id: rSteer.runId,
    delivery: 'queue',
    prompt: 'queued-followup-check',
  });
  assert.equal(queueRes.status, 'queued');
  assert.equal(queueRes.queuedPromptsCount, 1);

  const noticesBefore = owner.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'octopus-local-result').length;
  gates.get('s1')!.resolve('turn-1-done');
  await waitTurn(rSteer.runId, 2);
  await new Promise(r => setTimeout(r, 30));
  const noticesAfter = owner.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'octopus-local-result');
  assert.ok(noticesAfter.length >= noticesBefore + 2, 'both turn 1 and tool-queued turn 2 must deliver completion notices');
  assert.match(JSON.stringify(noticesAfter.at(-1)!.data.content), /queued-followup-check/);
});

test('local_agent_status reports accurate modelCount, activeCategories, sessionRuns, and on-demand catalog in coordinator mode', async t => {
  const { h, owner, gates, waitTurn } = await fixture(t, { coordinator: true, maxConcurrent: 3 });

  const live = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
    category: 'code-review', description: 'active check', prompt: 'HOLD:st1', worktree: false,
  });
  await new Promise<void>(resolve => {
    const check = () => (gates.has('st1') ? resolve() : setTimeout(check, 5));
    check();
  });

  // Coordinator default status omits heavy model catalog items but returns modelCount, activeCategories, sessionRuns!
  const status = await h.tool<Record<string, unknown>>(owner, 'local_agent_status', {});
  assert.equal(status.mode, 'coordinator');
  assert.equal('items' in status, false, 'model catalog should be on-demand by default in coordinator mode');
  assert.equal(status.totalModels, 2);
  assert.ok(Array.isArray(status.activeCategories) && status.activeCategories.includes('code-review'));
  const sessionRuns = status.sessionRuns as { activeCount: number; maxConcurrent: number; active: { runId: string }[] };
  assert.equal(sessionRuns.activeCount, 1);
  assert.equal(sessionRuns.maxConcurrent, 3);
  assert.equal(sessionRuns.active[0]?.runId, live.runId);
  const codex = (status.agents as Record<string, unknown>[]).find(a => a.id === 'codex')!;
  assert.equal(codex.modelCount, 2);
  assert.equal(codex.label, 'Codex');

  // Verify presenter renders `Ready (2 models)` instead of `Ready (0 models)`!
  const presented = presentLocalAgentStatusResult({}, {
    content: [{ type: 'text', text: JSON.stringify(status) }],
    isError: false,
  } as never);
  assert.match(String((presented?.content?.[0] as { text?: string })?.text), /Ready \(2 models\)/);
  assert.match(String((presented?.content?.[0] as { text?: string })?.text), /Active runs:\*\* 1\/3/);

  // Explicit include_models: true returns paged model catalog.
  const withModels = await h.tool<{ items: { agent: string; model: string }[] }>(owner, 'local_agent_status', { include_models: true });
  assert.equal(withModels.items.length, 2);

  // Batch local_agent_cancel with optional turn + custom reason.
  const live2 = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
    category: 'code-review', description: 'active check 2', prompt: 'HOLD:st2', worktree: false,
  });
  await new Promise<void>(resolve => {
    const check = () => (gates.has('st2') ? resolve() : setTimeout(check, 5));
    check();
  });
  const cancelled = await h.tool<{ count: number; results: { runId: string; status: string }[] }>(owner, 'local_agent_cancel', {
    runs: [{ run_id: live.runId }, { run_id: live2.runId }],
    reason: 'Superseded by new requirements',
  });
  assert.equal(cancelled.count, 2);
  assert.deepEqual(cancelled.results.map(r => r.status), ['requested', 'requested']);
  await Promise.all([waitTurn(live.runId, 1), waitTurn(live2.runId, 1)]);

  // Verify new presenters return readable titles & bodies.
  assert.match(presentLocalAgentResultCall({ run_id: live.runId, view: 'tail' }).title, /tail/);
  assert.ok(presentLocalAgentResultResult({}, { content: [{ type: 'text', text: JSON.stringify({ runId: live.runId, turn: 1, status: 'killed' }) }], isError: false } as never));
  assert.match(presentLocalAgentCancelCall({ runs: [{ run_id: live.runId }, { run_id: live2.runId }] }).title, /2 local agents/);
  assert.ok(presentLocalAgentCancelResult({}, { content: [{ type: 'text', text: JSON.stringify(cancelled) }], isError: false } as never));
  assert.match(presentLocalAgentWorktreeCall({ action: 'inspect', run_id: live.runId }).title, new RegExp(live.runId));
  assert.ok(presentLocalAgentWorktreeResult({}, { content: [{ type: 'text', text: JSON.stringify({ action: 'inspect', totalFiles: 2, inlineDiffs: [{}, {}] }) }], isError: false } as never));
});

test('3-tier delivery budgets (AGY 8 KiB / coordinator 28 KiB / direct 64 KiB), batch budget conservation, brief pagination, and foreground metadata', async t => {
  const bigBody = 'Line "content" 😀 '.repeat(4500);

  // 1) Verify all 3 tiers on local_agent_result single-run pagination.
  for (const [label, opts, expectedBudget] of [
    ['agy', { coordinator: true, isAgy: true }, AGY_RESULT_PAGE_BYTES],
    ['coordinator', { coordinator: true, isAgy: false }, COORDINATOR_RESULT_PAGE_BYTES],
    ['direct', { coordinator: false, isAgy: false }, DIRECT_RESULT_PAGE_BYTES],
  ] as const) {
    const { h, router, owner } = await fixture(t, opts);
    const id = router.localAgents.tracker.start({
      sessionId: owner.id, category: 'code-review', description: `tier-${label}`, background: true, readOnly: true,
    });
    router.localAgents.tracker.finish(id, { phase: 'completed', response: bigBody });

    const page = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: id });
    const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    assert.ok(bytes <= expectedBudget, `${label}: ${bytes} must be <= ${expectedBudget}`);
    assert.ok(bytes > expectedBudget * 0.85, `${label}: ${bytes} should utilize its tier budget ${expectedBudget}`);
    assert.equal(page.hasMore, true);
  }

  // 2) AGY tier: 16-run batch mode strictly obeys Buffer.byteLength(JSON.stringify(res), 'utf8') <= AGY_RESULT_PAGE_BYTES,
  //    brief(read) paginates within 8 KiB, and foreground delegate preserves agentLabel/model/effort/category/durationMs/readOnly.
  const { h, router, owner } = await fixture(t, { coordinator: true, isAgy: true, maxConcurrent: 4 });
  const runIds: string[] = [];
  for (let i = 0; i < 16; i++) {
    const id = router.localAgents.tracker.start({
      sessionId: owner.id,
      category: 'code-review',
      description: `batch-run-${i}`,
      background: true,
      readOnly: true,
    });
    router.localAgents.tracker.finish(id, {
      phase: 'completed',
      response: `Run ${i}: ` + 'Z'.repeat(3000),
      routeSummary: 'r'.repeat(600),
    });
    runIds.push(id);
  }
  const batchRes = await h.tool<{ mode: string; count: number; results: Record<string, unknown>[] }>(owner, 'local_agent_result', {
    runs: runIds.map(run_id => ({ run_id, turn: 1 })),
  });
  assert.equal(batchRes.mode, 'batch');
  assert.equal(batchRes.count, 16);
  const batchBytes = Buffer.byteLength(JSON.stringify(batchRes), 'utf8');
  assert.ok(batchBytes <= AGY_RESULT_PAGE_BYTES, `16-run AGY batch (${batchBytes} B) must stay <= ${AGY_RESULT_PAGE_BYTES} B`);
  for (const entry of batchRes.results) {
    if (entry.deferred) {
      assert.equal(entry.reason, 'batch_budget_exhausted');
      assert.equal(typeof entry.runId, 'string');
    } else {
      assert.equal(typeof entry.response, 'string');
    }
  }

  // 3) local_agent_brief(read) paginates cleanly under AGY 8 KiB budget.
  const longBrief = 'Spec paragraph 😀 "escaped"\n'.repeat(800);
  await h.tool(owner, 'local_agent_brief', {
    action: 'write',
    name: 'large-spec.md',
    title: 'Large Spec',
    content: longBrief,
  });
  let briefJoined = '';
  let briefPages = 0;
  for (;;) {
    const bPage = await h.tool<Record<string, unknown>>(owner, 'local_agent_brief', {
      action: 'read',
      name: 'large-spec.md',
      ...(briefJoined.length > 0 ? { offset: briefJoined.length } : {}),
    });
    const bBytes = Buffer.byteLength(JSON.stringify(bPage), 'utf8');
    assert.ok(bBytes <= AGY_RESULT_PAGE_BYTES, `brief page (${bBytes} B) must stay <= ${AGY_RESULT_PAGE_BYTES} B`);
    assert.equal(bPage.ok, true);
    assert.equal(bPage.action, 'read');
    assert.equal(bPage.name, 'large-spec.md');
    briefJoined += String(bPage.content);
    briefPages++;
    if (!bPage.hasMore) break;
    assert.equal(bPage.nextOffset, briefJoined.length);
  }
  assert.ok(briefPages >= 3);
  assert.equal(briefJoined, longBrief.trim());

  // 4) Foreground delegate capping under AGY preserves essential metadata without falling back to 'Local Agent'.
  const fgReply = await h.tool<Record<string, unknown>>(owner, 'local_agent_delegate', {
    category: 'code-review',
    description: 'foreground large reply',
    prompt: 'LONG ' + 'Q'.repeat(15_000),
    worktree: false,
    run_in_background: false,
  });
  const fgBytes = Buffer.byteLength(JSON.stringify(fgReply), 'utf8');
  assert.ok(fgBytes <= AGY_RESULT_PAGE_BYTES, `foreground AGY reply (${fgBytes} B) must stay <= ${AGY_RESULT_PAGE_BYTES} B`);
  assert.equal(fgReply.status, 'completed');
  assert.equal(fgReply.hasMore, true);
  assert.equal(fgReply.agent, 'codex');
  assert.equal(fgReply.agentLabel, 'Codex');
  assert.equal(typeof fgReply.model, 'string');
  assert.ok('effort' in fgReply);
  assert.equal(fgReply.category, 'code-review');
  assert.equal(typeof fgReply.durationMs, 'number');
  assert.equal(fgReply.readOnly, true);
  assert.equal(typeof fgReply.selectionMode, 'string');

  // 5) Adversarial long run_ids in batch mode still strictly obey AGY_RESULT_PAGE_BYTES.
  const longIds16 = Array.from({ length: 16 }, (_, idx) => ({
    run_id: `lar-adversarial-${idx}-` + 'x'.repeat(512),
    turn: 1,
  }));
  const advBatch16 = await h.tool<{ mode: string; count: number; results: Record<string, unknown>[] }>(owner, 'local_agent_result', {
    runs: longIds16,
  });
  assert.equal(advBatch16.count, 16);
  assert.ok(
    Buffer.byteLength(JSON.stringify(advBatch16), 'utf8') <= AGY_RESULT_PAGE_BYTES,
    `16x512-char adversarial batch must stay <= ${AGY_RESULT_PAGE_BYTES} B`,
  );

  const advBatchSingle = await h.tool<{ mode: string; count: number; results: Record<string, unknown>[] }>(owner, 'local_agent_result', {
    runs: [{ run_id: 'lar-giant-' + 'y'.repeat(8192), turn: 1 }],
  });
  assert.equal(advBatchSingle.count, 1);
  assert.ok(
    Buffer.byteLength(JSON.stringify(advBatchSingle), 'utf8') <= AGY_RESULT_PAGE_BYTES,
    `8192-char single adversarial batch must stay <= ${AGY_RESULT_PAGE_BYTES} B`,
  );

  // 6) Live single-run result with 32 long nested changedFiles (>8.5 KiB raw) stays strictly <= AGY_RESULT_PAGE_BYTES.
  const longPaths = Array.from({ length: 32 }, (_, idx) => `packages/deeply/nested/workspace/module-${idx}/` + 'segment/'.repeat(28) + `file-${idx}.ts`);
  const liveRunId = router.localAgents.tracker.start({
    sessionId: owner.id,
    category: 'code-review',
    description: 'live run with huge changedFiles',
    background: true,
    readOnly: false,
    evidence: { changedFiles: longPaths },
  });
  for (let i = 0; i < 5; i++) {
    router.localAgents.tracker.appendEvent(liveRunId, 'tool', `Running check ${i}: ` + 'e'.repeat(160));
  }
  const liveBounded = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: liveRunId });
  const liveBytes = Buffer.byteLength(JSON.stringify(liveBounded), 'utf8');
  assert.ok(liveBytes <= AGY_RESULT_PAGE_BYTES, `live single-run result (${liveBytes} B) must stay <= ${AGY_RESULT_PAGE_BYTES} B`);
  assert.equal(liveBounded.status, 'selecting');
  assert.equal(liveBounded.evidenceChangedFilesTotal, 32);

  // 7) Coordinator AGY local_agent_status stays strictly <= AGY_RESULT_PAGE_BYTES even with dozens of active runs + include_models.
  for (let i = 0; i < 45; i++) {
    router.localAgents.tracker.start({
      sessionId: owner.id,
      category: 'code-review',
      description: `active-status-stress-${i}-` + 'd'.repeat(110),
      background: true,
      readOnly: true,
    });
  }
  const statusNoModels = await h.tool<Record<string, unknown>>(owner, 'local_agent_status', {});
  const statusNoModelsBytes = Buffer.byteLength(JSON.stringify(statusNoModels), 'utf8');
  assert.ok(statusNoModelsBytes <= AGY_RESULT_PAGE_BYTES, `status without models (${statusNoModelsBytes} B) must stay <= ${AGY_RESULT_PAGE_BYTES} B`);

  const statusWithModels = await h.tool<Record<string, unknown>>(owner, 'local_agent_status', { include_models: true });
  const statusWithModelsBytes = Buffer.byteLength(JSON.stringify(statusWithModels), 'utf8');
  assert.ok(statusWithModelsBytes <= AGY_RESULT_PAGE_BYTES, `status with models (${statusWithModelsBytes} B) must stay <= ${AGY_RESULT_PAGE_BYTES} B`);
  assert.ok(Array.isArray(statusWithModels.items) && statusWithModels.items.length > 0);
});

test('tool surfaces uncertain delivery instead of acknowledging steer', async t => {
  const { h, owner, gates, steered, waitTurn } = await fixture(t);
  const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
    prompt: 'LIVE_STEER LOST_ACK HOLD:pending', worktree: false,
  });
  await t.waitFor(() => assert.ok(gates.has('pending')));
  const tool = h.ctx.tools.get('local_agent_delegate', owner)!;
  const send = () => tool.execute({
    resume_run_id: runId, delivery: 'steer', prompt: 'send once',
  }, { agent: owner, signal: new AbortController().signal, callId: 'lost-ack' } as never);
  try {
    await assert.rejects(send(), /delivery unknown/i);
  } finally { gates.get('pending')!.resolve('done'); }
  await waitTurn(runId, 1);
  await assert.rejects(send(), /delivery unknown/i);
  assert.deepEqual(steered, ['send once']);
});

test('coordinator-only analysis handoff reaches new and resumed workers and returns complete evidence', async t => {
  for (const coordinator of [true, false]) {
    const { h, owner, router, waitTurn } = await fixture(t, { coordinator });
    // This fixture selects the coordinator mode without mounting its agent loop.
    // Observe the native delivery boundary before the host consumes the inbox.
    const followup = t.mock.method(owner, 'followup');
    const inject = t.mock.method(owner, 'inject');
    const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
      category: 'code-review', prompt: 'inspect initial', description: 'initial', worktree: false,
    });
    await waitTurn(runId, 1);
    await h.tool(owner, 'local_agent_delegate', { resume_run_id: runId, prompt: 'inspect follow-up' });
    await waitTurn(runId, 2);
    for (const turn of [1, 2]) {
      const saved = router.localAgents.tracker.turnResult(runId, turn)!;
      assert.equal(saved.evidence?.writeBoundary, 'read-only');
      assert.equal(saved.response!.includes('self-contained final answer'), coordinator);
      assert.equal(saved.response!.includes('2,000 output tokens combined'), coordinator);
      assert.equal(saved.response!.includes('Risk matrix'), coordinator);
      assert.equal(saved.response!.includes('severity P0/P1/P2/P3'), coordinator);
    }
    const notices = [...followup.mock.calls, ...inject.mock.calls].map(c => c.arguments[0])
      .filter(m => m.source.kind === 'octopus-local-result' && m.source.runId === runId);
    assert.equal(notices.length, 2);
    for (const message of notices) {
      const notice = JSON.parse((message.content[0] as {text: string}).text);
      assert.equal(notice.body, router.localAgents.tracker.turnResult(runId, notice.turn)?.response);
      assert.equal(notice.readWith, undefined);
    }
  }
});
