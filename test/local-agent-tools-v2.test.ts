import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { TeamRouter } from '../src/index.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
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

async function fixture(t: TestContext, opts: { coordinator?: boolean; maxConcurrent?: number } = {}) {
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
  const stateDir = join(h.directory, 'state');
  mkdirSync(stateDir, { recursive: true });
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
            steer: async msg => {
              steered.push(msg);
              return true;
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

  // 1) Create two settled runs and one live run.
  const r1 = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    category: 'code-review', description: 'first task', prompt: 'alpha', worktree: false,
  });
  await waitTurn(r1.runId, 1);

  // Resume r1 WITHOUT passing category or description (optional on resume_run_id!).
  const r1t2 = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    resume_run_id: r1.runId, prompt: 'alpha-turn-2 ' + 'X'.repeat(2500),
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

  // 5) List mode (omit run_id and runs).
  const listRes = await h.tool<{ mode: string; activeCount: number; maxConcurrent: number; items: { runId: string }[] }>(
    owner, 'local_agent_result', {},
  );
  assert.equal(listRes.mode, 'list');
  assert.equal(listRes.activeCount, 1);
  assert.equal(listRes.maxConcurrent, 4);
  assert.equal(listRes.items.some(item => item.runId === r1.runId), true);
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

  // 7) Cold-storage read-only lookup: evict r1 past the 40-run hot cache and verify local_agent_result still reads it!
  for (let i = 0; i < 42; i++) {
    const id = router.localAgents.tracker.start({ sessionId: owner.id, category: 'code-review', description: `fill-${i}`, background: true, readOnly: true });
    router.localAgents.tracker.finish(id, { phase: 'completed', response: `fill-body-${i}` });
  }
  router.localAgents.tracker.flushToDisk();
  assert.equal(router.localAgents.tracker.get(r1.runId, false), undefined, 'r1 should have been evicted from hot cache');
  const coldRead = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: r1.runId, turn: 1 });
  assert.equal(coldRead.archived, true);
  assert.match(String(coldRead.response), /^reply\(1\):[\s\S]*\balpha$/);
  assert.equal(router.localAgents.tracker.get(r1.runId, false), undefined, 'cold read must NOT mutate hot cache');

  const listWithArchived = await h.tool<{ archivedCount: number; items: { runId: string; archived?: boolean }[] }>(
    owner, 'local_agent_result', { include_archived: true },
  );
  assert.ok(listWithArchived.archivedCount >= 1);
  assert.equal(listWithArchived.items.some(item => item.runId === r1.runId && item.archived === true), true);

  gates.get('live1')!.resolve('live-done');
  await waitTurn(rLive.runId, 1);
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
