import { runDetailPath } from './run-store-fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import type { DelegatedTurnOptions } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { NativeHarness } from './helpers.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { canResumeLocalAgentRun } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { effectiveLocalAgentsConfig } from '../src/core/local-agents.ts';
import type { LocalAgentExecutionRequest } from '../src/adapter/dsh/local-agent-executor.ts';

async function settled(tracker: LocalAgentRunTracker, id: string, turn: number) {
  if (!tracker.turnResult(id, turn)) await new Promise<void>(resolve => {
    const off = tracker.subscribe(() => { if (tracker.turnResult(id, turn)) { off(); resolve(); } });
  });
}

for (const entry of ['ui', 'host']) test(entry + ' recovers in place and checkpoints before turn completion', { timeout: 20000 }, async t => {
  const h = await NativeHarness.create();
  await h.unloadRouter();
  const cfg = createDefaultRoutingConfig();
  const discovery = new LocalAgentDiscovery({ probeFn: async id => ({
    id, label: id, enabled: true, available: true, command: id, probedAt: 1,
    models: [{ id: 'fixture', label: 'fixture', efforts: [] }],
  }) });
  await discovery.probeAll(effectiveLocalAgentsConfig(cfg.localAgents));
  const ready = Promise.withResolvers<LocalAgentExecutionRequest>();
  const release = Promise.withResolvers<void>();
  const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir: h.directory } as never, {
    localAgentDiscovery: discovery,
    localAgentRunner: async req => {
      req.onEvent?.({ kind: 'meta', summary: 'opened', threadId: 'fresh' });
      req.onEvent?.({ kind: 'meta', summary: 'accepted', promptAccepted: true });
      ready.resolve(req);
      await release.promise;
      return { response: 'done', durationMs: 1, continuationMode: 'new_thread', threadId: 'fresh' };
    },
  });
  await router.start();
  t.after(async () => { await router.stop(); await h.close(); });
  const owner = await h.lead();
  const tools = router.localAgents;
  const tracker = tools.tracker;
  const repo = join(h.directory, 'repo');
  mkdirSync(repo);
  await promisify(execFile)('git', ['init', '-q', repo]);
  await promisify(execFile)('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '--allow-empty', '-qm', 'initial']);
  const wt = await createLocalAgentWorktree(repo, 'partial', join(h.directory, 'worktrees'));
  writeFileSync(join(wt.path, 'partial.txt'), 'keep');
  const input = { background: true, readOnly: false, agent: 'codex', category: 'deep', model: 'fixture',
    description: 'Repair the importer', prompt: 'Preserve existing rows', sessionId: String(owner.id), worktree: wt, cwd: wt.path };
  const id = tracker.start(input);
  const resume = (runId: string) => entry === 'ui' ? tools.resumeRunFromUi(runId, 'Continue importing') :
    h.tool<{ runId: string }>(owner, 'local_agent_delegate', { resume_run_id: runId, description: 'Continue task',
      category: 'deep', prompt: 'Continue importing', run_in_background: true });
  async function rejected(runId: string, pattern: RegExp) {
    if (entry === 'host') await assert.rejects(resume(runId), pattern);
    else assert.match((await tools.resumeRunFromUi(runId, 'Continue') as { error: string }).error, pattern);
  }
  await rejected(id, /active/);
  tracker.finish(id, { phase: 'failed', error: 'interrupted while scanning' });
  assert.ok(canResumeLocalAgentRun(tracker.get(id)!));
  assert.equal(tracker.get(id)?.canResume, true);
  assert.equal((await resume(id) as { runId: string }).runId, id);
  try {
    const req = await ready.promise;
    assert.equal(req.cwd, wt.path);
    assert.equal('resumeThreadId' in req, false);
    for (const text of ['Repair the importer', 'Preserve existing rows', 'partial.txt', 'Continue importing', 'interrupted while scanning'])
      assert.ok(req.prompt.includes(text), text);
    assert.equal(tracker.get(id)?.threadId, 'fresh');
    const storagePath = join(h.directory, 'local-agent-runs.json');
    const persisted = JSON.parse(readFileSync(runDetailPath(storagePath, id), 'utf8')).snapshot;
    assert.equal(persisted.threadId, 'fresh');
    assert.equal(persisted.worktree.path, wt.path);
    assert.equal(persisted.continuationMode, 'restarted_with_history');
    assert.ok(persisted.transcript.some(i => i.kind === 'status' && i.title.includes('cold recovery')));
    const fresh = new LocalAgentRunTracker({ storagePath });
    const restored = Promise.withResolvers<string | undefined>();
    const reopened = new LocalAgentTools(h.ctx, { config: () => cfg, root: () => true }, {
      tracker: fresh, discovery, runner: async request => {
        restored.resolve(request.resumeThreadId);
        return { response: 'restored', durationMs: 1 };
      },
    });
    try {
      assert.match(fresh.get(id)!.phase, /failed|killed/);
      assert.equal(fresh.get(id)?.canResume, true);
      assert.ok((await reopened.resumeRunFromUi(id, 'Resume existing thread')).ok);
      assert.equal(await restored.promise, 'fresh');
      await settled(fresh, id, 3);
      await t.waitFor(() => assert.equal(fresh.get(id)?.worktree?.reconcileState, 'pending_changes'));
    } finally {
      await reopened.dispose();
    }
  } finally { release.resolve(); }
  await settled(tracker, id, 2);
  await t.waitFor(() => assert.equal(tracker.get(id)?.worktree?.reconcileState, 'pending_changes'));
  assert.equal(tracker.get(id)?.continuationMode, 'restarted_with_history');
  for (const status of ['merged', 'discarded', 'handed_off'] as const) {
    tracker.updateMeta(id, { worktree: { ...wt, status } });
    assert.equal(tracker.get(id)?.canResume, false);
    await rejected(id, /closed/);
  }
  tracker.updateMeta(id, { worktree: wt });
  rmSync(wt.path, { recursive: true });
  await rejected(id, /directory is missing/);
});


test('embedded AGY forwards the delegated session identity while the prompt is pending', async () => {
  const release = Promise.withResolvers<void>();
  const engine = {
    active: true, getConfig: () => ({ enabled: true }), canConfine: () => true,
    accounts: { getAccountStates: () => [{ id: 'acct' }], isAccountEligible: () => true },
    pool: { getAccountHealthSnapshots: () => [{ id: 'acct', enabled: true, authStatus: 'logged_in', families: {} }] },
    delegation: {
      async runReadOnly(_request: unknown, options: DelegatedTurnOptions) {
        options.onSessionReady?.('child-id');
        await release.promise;
        return { acpSessionId: 'child-id', text: 'done' };
      },
    },
  };
  const adapter = createEmbeddedAgyAdapter(engine as unknown as Parameters<typeof createEmbeddedAgyAdapter>[0]);
  let observed: string | undefined;
  const turn = adapter.executeTurn({ agent: 'agy', parentAgent: {} as never, cliModel: 'gemini',
    command: 'agy', signal: new AbortController().signal, timeoutMs: 5000, cwd: process.cwd(), allowWrite: false,
    prompt: 'Continue', onEvent: e => { if (e.kind === 'meta') observed = e.threadId; } });
  try { assert.equal(observed, 'child-id'); }
  finally { release.resolve(); }
  assert.equal((await turn).threadId, 'child-id');
});

test('ready-only crash leaves no native binding and an unsent correction stays out of recovery', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const cfg = createDefaultRoutingConfig();
  const storagePath = join(h.directory, 'runs.json');
  const tracker = new LocalAgentRunTracker({ storagePath });
  const discovery = new LocalAgentDiscovery({ probeFn: async id => ({
    id, label: id, enabled: true, available: true, command: id, probedAt: 1,
    models: [{ id: 'fixture', label: 'fixture', efforts: [] }],
  }) });
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const tools = new LocalAgentTools(h.ctx, { config: () => cfg, root: () => true }, {
    tracker, discovery, runner: async req => {
      req.onEvent?.({ kind: 'meta', summary: 'ready', threadId: 'unbound' });
      ready.resolve();
      await gate.promise;
      throw new Error('model selection failed');
    },
  });
  t.after(() => tools.dispose());
  const id = tracker.start({ background: true, readOnly: true, agent: 'codex', category: 'scout',
    model: 'fixture', description: 'task', prompt: 'original instruction', cwd: h.directory });
  tracker.finish(id, { phase: 'failed' });
  assert.ok((await tools.resumeRunFromUi(id, 'rejected correction')).ok);
  try {
    await ready.promise;
    tracker.flushToDisk();
    const disk = JSON.parse(readFileSync(runDetailPath(storagePath, id), 'utf8'));
    assert.equal(disk.snapshot.threadId, undefined);
    assert.equal(disk.delivery.inputs.at(-1).status, 'prepared');
    const fresh = new LocalAgentRunTracker({ storagePath });
    assert.equal(fresh.get(id)?.threadId, undefined);
    assert.equal(fresh.get(id)?.canResume, true);
    assert.equal(fresh.handoffCorrection(id), undefined);
    const seen: LocalAgentExecutionRequest[] = [];
    const reopened = new LocalAgentTools(h.ctx, { config: () => cfg, root: () => true }, {
      tracker: fresh, discovery, runner: async req => {
        seen.push(req);
        return { response: 'ok', durationMs: 1 };
      },
    });
    try {
      assert.ok((await reopened.resumeRunFromUi(id, 'continue')).ok);
      await settled(fresh, id, 3);
      assert.equal(seen[0]?.resumeThreadId, undefined);
      assert.match(seen[0]!.prompt, /original instruction/);
      assert.doesNotMatch(seen[0]!.prompt, /rejected correction/);
    } finally { await reopened.dispose(); }
  } finally { gate.resolve(); }
  await settled(tracker, id, 2);
  assert.equal(tracker.get(id)?.threadId, undefined);
});
