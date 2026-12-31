import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentWorktreeMaintenance } from '../src/adapter/dsh/local-agent-worktree-maintenance.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { installLocalAgentRunRoutes } from '../src/adapter/dsh/local-agent-run-routes.ts';
import {
  cleanupWorktrees,
  computeDirectorySizeBytes,
  createLocalAgentWorktree,
  getLocalAgentWorktreeDiff,
  reconcileLocalAgentWorktree,
  scanWorktreeStorage,
} from '../src/adapter/dsh/local-agent-worktree.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { PreparationRefused } from '../src/core/dispatch-receipt.ts';
import {
  LOCAL_AGENT_PREVIEW_PATH,
  LOCAL_AGENT_RUNS_PATH,
  LOCAL_AGENT_WORKTREES_CLEANUP_PATH,
  LOCAL_AGENT_WORKTREES_PATH,
  LOCAL_AGENT_WORKTREES_RECONCILE_PATH,
  canResumeLocalAgentRun,
  type LocalAgentWorktreeInfo,
  type WorktreeCleanupResult,
  type WorktreeStorageSnapshot,
} from '../src/core/local-agent-runs.ts';
import {
  DEFAULT_WORKTREE_AUTO_CLEAN_DAYS,
  createDefaultLocalAgentsConfig,
  effectiveLocalAgentsConfig,
  parseLocalAgentsConfig,
  type LocalAgentStatus,
} from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { NativeHarness } from './helpers.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeFixture(t: TestContext, prefix = 'wt-lifecycle-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const stateDir = join(root, 'state');
  const baseDir = join(stateDir, 'worktrees');
  mkdirSync(repo, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@local');
  writeFileSync(join(repo, 'app.ts'), 'export const value = 1;\n', 'utf8');
  writeFileSync(join(repo, 'remove-me.txt'), 'bye\n', 'utf8');
  writeFileSync(join(repo, 'rename-src.txt'), 'unique rename body\n', 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'initial');
  return { root, repo, stateDir, baseDir };
}

function makeTools(stateDir: string, options?: { writableRepo?: string; tracker?: LocalAgentRunTracker; autoCleanDays?: number; cleanupAfterMerge?: boolean }) {
  const routing = createDefaultRoutingConfig();
  routing.localAgents = {
    ...createDefaultLocalAgentsConfig(),
    worktreeCleanupAfterMerge: options?.cleanupAfterMerge ?? false,
    ...(options?.autoCleanDays !== undefined ? { worktreeAutoCleanDays: options.autoCleanDays } : {}),
  };
  const owner = { id: baseRunInput.sessionId, session: { id: baseRunInput.sessionId, inheritedEventCount: 0,
    header: { id: baseRunInput.sessionId, version: 4, createdAt: 1, isSeeded: false } } };
  return new LocalAgentTools(
    { logger: { warn() {} }, ...(options?.writableRepo && {
      agents: { get: (id: string) => id === owner.id ? owner : undefined },
      get: (key: string) => key === 'sessionPersistence' ? { persistenceId: stateDir }
        : key === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write', workspaceRoot: options.writableRepo }) }
        : undefined,
    }) } as never,
    { config: () => routing, root: () => true },
    { stateDir, ...(options?.tracker ? { tracker: options.tracker } : {}) },
  );
}

const DAY = 86_400_000;

const baseRunInput = {
  background: true,
  category: 'deep',
  description: 'Worktree task',
  readOnly: false,
  sessionId: 'sess-owner',
};

function branchExists(repo: string, branch: string): boolean {
  return git(repo, 'branch', '--list', branch).length > 0;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

test('worktree path helper and worktreeAutoCleanDays config parsing', () => {
  assert.equal(LOCAL_AGENT_WORKTREES_PATH, 'api/octopus/worktrees');
  assert.equal(`/${LOCAL_AGENT_WORKTREES_CLEANUP_PATH}`, '/api/octopus/worktrees/cleanup');
  assert.equal(`/${LOCAL_AGENT_WORKTREES_RECONCILE_PATH}`, '/api/octopus/worktrees/reconcile');
  assert.equal(`/${LOCAL_AGENT_PREVIEW_PATH}`, '/api/octopus/routing/preview');
  assert.equal(`/${LOCAL_AGENT_RUNS_PATH}`, '/api/octopus/runs');

  const defaults = createDefaultLocalAgentsConfig();
  assert.equal(defaults.worktreeAutoCleanDays, DEFAULT_WORKTREE_AUTO_CLEAN_DAYS);
  assert.equal(DEFAULT_WORKTREE_AUTO_CLEAN_DAYS, 7);
  assert.deepEqual(parseLocalAgentsConfig({}), defaults);
  assert.equal(parseLocalAgentsConfig({ worktreeAutoCleanDays: 0 }).worktreeAutoCleanDays, 0);
  assert.equal(parseLocalAgentsConfig({ worktreeAutoCleanDays: 365 }).worktreeAutoCleanDays, 365);

  const legacyWithoutField = { ...defaults };
  delete legacyWithoutField.worktreeAutoCleanDays;
  assert.equal(effectiveLocalAgentsConfig(legacyWithoutField).worktreeAutoCleanDays, 7);
  assert.equal(effectiveLocalAgentsConfig(undefined).worktreeAutoCleanDays, 7);

  for (const invalid of [-1, 366, 1.5, Number.NaN, '7', null, true]) {
    assert.throws(() => parseLocalAgentsConfig({ worktreeAutoCleanDays: invalid }), TypeError);
  }
});

test('diff and reconciliation count the same worker edits while orphan scans use HEAD and repo links', async t => {
  const { repo, baseDir } = makeFixture(t);
  writeFileSync(join(repo, 'app.ts'), 'uncommitted user edit\n');
  writeFileSync(join(repo, '.gitignore'), 'shared/\n');
  mkdirSync(join(repo, 'shared'));
  const wt = await createLocalAgentWorktree(repo, 'manifest', {
    worktreeBaseDir: baseDir, worktreeSyncUncommitted: true, sharedDirs: ['shared'],
  });
  assert.ok(wt.baselineCommit && wt.baselineCommit !== wt.baseCommit);
  assert.ok(wt.setup?.linked?.includes('shared'));
  git(wt.path, 'mv', 'rename-src.txt', 'renamed.txt');
  git(wt.path, 'commit', '-qm', 'worker rename');
  rmSync(join(wt.path, 'remove-me.txt'));
  writeFileSync(join(wt.path, 'binary'), Buffer.from([0, 255]));
  writeFileSync(join(wt.path, 'a file'), 'line one\nline two');
  symlinkSync(join(repo, 'app.ts'), join(wt.path, 'manual-link'));

  const summary = await getLocalAgentWorktreeDiff('manifest', wt, { mode: 'summary' });
  assert.deepEqual(summary.files.map(f => [f.path, f.status]), [
    ['a file', 'untracked'], ['binary', 'untracked'], ['manual-link', 'untracked'],
    ['remove-me.txt', 'deleted'], ['renamed.txt', 'renamed'],
  ]);
  assert.equal(summary.files.at(-1)?.oldPath, 'rename-src.txt');
  assert.deepEqual((await getLocalAgentWorktreeDiff('manifest', wt)).files, summary.files);
  const rec = await reconcileLocalAgentWorktree(wt);
  assert.equal(rec.state, 'pending_changes');
  assert.deepEqual([rec.changedFilesCount, rec.additions, rec.deletions], [5, 3, 1]);

  // An orphan has no setup record. It excludes both links back into the repo
  // and the committed rename, but still counts the deletion and untracked files.
  const [orphan] = (await scanWorktreeStorage({ baseDir, runs: [], autoCleanDays: 7 })).items;
  assert.equal(orphan?.classification, 'orphan_dirty');
  assert.deepEqual([orphan.changedFilesCount, orphan.additions, orphan.deletions], [3, 2, 1]);

  rmSync(join(wt.path, 'shared'));
  writeFileSync(join(wt.path, 'shared'), 'replacement\n');
  const fresh = await getLocalAgentWorktreeDiff('manifest', wt, { mode: 'summary' });
  assert.equal(fresh.files.find(f => f.path === 'shared')?.additions, 1);
  assert.equal((await reconcileLocalAgentWorktree(wt)).changedFilesCount, 6);
});

test('reconcile detects external git merge without applying legacy cleanup permission', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker, cleanupAfterMerge: true });
  const wt = await createLocalAgentWorktree(repo, 'ext-merge', baseDir);
  writeFileSync(join(wt.path, 'app.ts'), 'export const value = 2;\n', 'utf8');
  git(wt.path, 'add', 'app.ts');
  git(wt.path, 'commit', '-qm', 'agent change');

  git(repo, 'merge', '--no-ff', '-m', 'merge agent', wt.branch);

  const outcome = await reconcileLocalAgentWorktree(wt);
  assert.equal(outcome.state, 'merged_external');
  assert.equal(outcome.hasChanges, false);

  const runId = tracker.start({ ...baseRunInput, worktree: wt });
  tracker.finish(runId, { phase: 'completed' });
  const res = await tools.reconcileWorktrees({ autoClean: true });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.reconciled, 1);
    assert.deepEqual(res.cleaned, []);
  }
  const updated = tracker.get(runId, false);
  assert.equal(updated?.worktree?.status, 'merged');
  assert.equal(updated?.worktree?.mergedVia, 'external');
  assert.equal(updated?.worktree?.reconcileState, 'merged_external');
  assert.ok(typeof updated?.worktree?.mergedAt === 'number');
  assert.equal(existsSync(wt.path), true);
  assert.equal(branchExists(repo, wt.branch), true);
});

test('reconcile detects external git cherry-pick (patch-equivalent commit)', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker });
  const wt = await createLocalAgentWorktree(repo, 'ext-cherry', baseDir);
  writeFileSync(join(wt.path, 'feature.ts'), 'export const feature = true;\n', 'utf8');
  git(wt.path, 'add', 'feature.ts');
  git(wt.path, 'commit', '-qm', 'add feature');
  const wtSha = git(wt.path, 'rev-parse', 'HEAD');

  writeFileSync(join(repo, 'unrelated.txt'), 'main moved\n', 'utf8');
  git(repo, 'add', 'unrelated.txt');
  git(repo, 'commit', '-qm', 'unrelated main commit');
  git(repo, 'cherry-pick', wtSha);

  const outcome = await reconcileLocalAgentWorktree(wt);
  assert.equal(outcome.state, 'merged_external');
  assert.equal(outcome.hasChanges, false);

  const runId = tracker.start({ ...baseRunInput, worktree: wt });
  tracker.finish(runId, { phase: 'completed' });
  const res = await tools.reconcileWorktrees({ runId, autoClean: true });
  assert.equal(res.ok, true);
  assert.equal(tracker.get(runId)?.worktree?.status, 'merged');
  assert.equal(tracker.get(runId)?.worktree?.mergedVia, 'external');
  assert.equal(existsSync(wt.path), true);
  assert.equal(branchExists(repo, wt.branch), true);
});

test('reconcile detects external git apply / file-copy absorption for committed, uncommitted, binary, delete, and rename', async t => {
  const { repo, baseDir } = makeFixture(t);

  // 1) Uncommitted modification, deletion, and binary addition copied into main working tree.
  const wtUncommitted = await createLocalAgentWorktree(repo, 'apply-uncommitted', baseDir);
  const bin = Buffer.from([0, 1, 2, 254, 255]);
  writeFileSync(join(wtUncommitted.path, 'app.ts'), 'export const value = 42;\n', 'utf8');
  writeFileSync(join(wtUncommitted.path, 'asset.bin'), bin);
  rmSync(join(wtUncommitted.path, 'remove-me.txt'));
  assert.equal((await reconcileLocalAgentWorktree(wtUncommitted)).state, 'pending_changes');

  // Partial copy still remains pending_changes.
  writeFileSync(join(repo, 'app.ts'), 'export const value = 42;\n', 'utf8');
  assert.equal((await reconcileLocalAgentWorktree(wtUncommitted)).state, 'pending_changes');

  writeFileSync(join(repo, 'asset.bin'), bin);
  rmSync(join(repo, 'remove-me.txt'));
  const absorbedUncommitted = await reconcileLocalAgentWorktree(wtUncommitted);
  assert.equal(absorbedUncommitted.state, 'pending_changes');
  assert.equal(absorbedUncommitted.hasChanges, true);

  // Commit main changes before checking committed absorption and renames.
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'apply uncommitted changes');

  assert.equal((await reconcileLocalAgentWorktree(wtUncommitted)).state, 'merged_external');

  // 2) Committed squash-copied edits and rename verification (oldPath must also be gone).
  const wtCommitted = await createLocalAgentWorktree(repo, 'apply-committed', baseDir);
  writeFileSync(join(wtCommitted.path, 'app.ts'), 'export const value = 99;\n', 'utf8');
  git(wtCommitted.path, 'mv', 'rename-src.txt', 'rename-dst.txt');
  git(wtCommitted.path, 'add', '-A');
  git(wtCommitted.path, 'commit', '-qm', 'step 1');
  writeFileSync(join(wtCommitted.path, 'app.ts'), 'export const value = 100;\n', 'utf8');
  git(wtCommitted.path, 'add', 'app.ts');
  git(wtCommitted.path, 'commit', '-qm', 'step 2');

  writeFileSync(join(repo, 'app.ts'), 'export const value = 100;\n', 'utf8');
  writeFileSync(join(repo, 'rename-dst.txt'), 'unique rename body\n', 'utf8');
  // rename-src.txt still exists on main -> not fully absorbed yet.
  assert.equal((await reconcileLocalAgentWorktree(wtCommitted)).state, 'pending_changes');

  rmSync(join(repo, 'rename-src.txt'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'squashed external apply');
  const absorbedCommitted = await reconcileLocalAgentWorktree(wtCommitted);
  assert.equal(absorbedCommitted.state, 'merged_external');
  assert.equal(absorbedCommitted.hasChanges, false);
});

test('reconcile marks overlapping moved edits as diverged and never auto-deletes them', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker });

  const wtDiverged = await createLocalAgentWorktree(repo, 'diverged-run', baseDir);
  writeFileSync(join(wtDiverged.path, 'app.ts'), 'export const value = 111;\n', 'utf8');

  const wtMixed = await createLocalAgentWorktree(repo, 'mixed-run', baseDir);
  writeFileSync(join(wtMixed.path, 'app.ts'), 'export const value = 222;\n', 'utf8');
  writeFileSync(join(wtMixed.path, 'brand-new.ts'), 'export const fresh = true;\n', 'utf8');

  writeFileSync(join(repo, 'app.ts'), 'export const value = 999;\n', 'utf8');
  git(repo, 'add', 'app.ts');
  git(repo, 'commit', '-qm', 'main moved forward');

  const divergedOutcome = await reconcileLocalAgentWorktree(wtDiverged);
  assert.equal(divergedOutcome.state, 'diverged');
  assert.equal(divergedOutcome.hasChanges, true);
  assert.equal(divergedOutcome.changedFilesCount, 1);

  // Mixed worktree still has an untouched brand-new file -> stays pending_changes.
  const mixedOutcome = await reconcileLocalAgentWorktree(wtMixed);
  assert.equal(mixedOutcome.state, 'pending_changes');
  assert.equal(mixedOutcome.hasChanges, true);

  const divergedId = tracker.start({ ...baseRunInput, worktree: wtDiverged });
  tracker.finish(divergedId, { phase: 'completed' });
  const maintenance = await tools.runScheduledWorktreeMaintenance();
  assert.equal(maintenance.cleaned.length, 0);
  assert.equal(tracker.get(divergedId)?.worktree?.status, 'active');
  assert.equal(tracker.get(divergedId)?.worktree?.reconcileState, 'diverged');
  assert.equal(existsSync(wtDiverged.path), true);
  assert.equal(branchExists(repo, wtDiverged.branch), true);
});

test('reconcile handles missing worktree directories cleanly across branch states', async t => {
  const { repo, root, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker });

  // 1) Both directory and branch removed externally.
  const wtGone = await createLocalAgentWorktree(repo, 'missing-gone', baseDir);
  git(repo, 'worktree', 'remove', '--force', wtGone.path);
  git(repo, 'branch', '-D', wtGone.branch);
  const goneRes = await reconcileLocalAgentWorktree(wtGone);
  assert.equal(goneRes.state, 'missing');
  assert.equal(goneRes.branchMerged, false);
  const goneId = tracker.start({ ...baseRunInput, worktree: wtGone });
  tracker.finish(goneId, { phase: 'completed' });

  // 2) Branch merged externally, then directory deleted with rmSync.
  const wtMerged = await createLocalAgentWorktree(repo, 'missing-merged', baseDir);
  writeFileSync(join(wtMerged.path, 'merged.txt'), 'ok\n', 'utf8');
  git(wtMerged.path, 'add', 'merged.txt');
  git(wtMerged.path, 'commit', '-qm', 'merged commit');
  git(repo, 'merge', '--no-ff', '-m', 'merge before rm', wtMerged.branch);
  rmSync(wtMerged.path, { recursive: true, force: true });
  const mergedRes = await reconcileLocalAgentWorktree(wtMerged);
  assert.equal(mergedRes.state, 'missing');
  assert.equal(mergedRes.branchMerged, true);
  const mergedId = tracker.start({ ...baseRunInput, worktree: wtMerged });
  tracker.finish(mergedId, { phase: 'completed' });

  // 3) Directory deleted with rmSync while branch still has unmerged commit -> branch preserved.
  const wtUnmerged = await createLocalAgentWorktree(repo, 'missing-unmerged', baseDir);
  writeFileSync(join(wtUnmerged.path, 'keep.txt'), 'important\n', 'utf8');
  git(wtUnmerged.path, 'add', 'keep.txt');
  git(wtUnmerged.path, 'commit', '-qm', 'unmerged commit');
  rmSync(wtUnmerged.path, { recursive: true, force: true });
  const unmergedRes = await reconcileLocalAgentWorktree(wtUnmerged);
  assert.equal(unmergedRes.state, 'missing');
  assert.equal(unmergedRes.branchMerged, false);
  const unmergedId = tracker.start({ ...baseRunInput, worktree: wtUnmerged });
  tracker.finish(unmergedId, { phase: 'completed' });

  // 4) Both worktree dir and repoRoot missing.
  const wtNoRepo: LocalAgentWorktreeInfo = {
    path: join(baseDir, 'missing-norepo'),
    branch: 'octopus/missing-norepo',
    baseBranch: 'main',
    baseCommit: git(repo, 'rev-parse', 'HEAD'),
    repoRoot: join(root, 'deleted-repo'),
    status: 'active',
  };
  const noRepoId = tracker.start({ ...baseRunInput, worktree: wtNoRepo });
  tracker.finish(noRepoId, { phase: 'failed' });

  const out = await tools.reconcileWorktrees({ autoClean: true });
  assert.equal(out.ok, true);
  assert.equal(tracker.get(goneId)?.worktree?.status, 'discarded');
  assert.equal(tracker.get(goneId)?.worktree?.reconcileState, 'missing');
  assert.equal(tracker.get(mergedId)?.worktree?.status, 'merged');
  assert.equal(tracker.get(mergedId)?.worktree?.mergedVia, 'external');
  assert.equal(branchExists(repo, wtMerged.branch), true);
  assert.equal(tracker.get(unmergedId)?.worktree?.status, 'active');
  assert.equal(tracker.get(unmergedId)?.worktree?.reconcileState, 'missing');
  assert.equal(branchExists(repo, wtUnmerged.branch), true);
  assert.equal(tracker.get(noRepoId)?.worktree?.status, 'active');
  assert.match(tracker.get(noRepoId)?.worktree?.reconcileDetail ?? '', /unavailable/);
});

test('a historical session without a binding or session services cannot release a checkout', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const worktree = await createLocalAgentWorktree(repo, 'legacy-unbound', baseDir);
  const tracker = new LocalAgentRunTracker({ storagePath: join(stateDir, 'local-agent-runs.json') });
  const id = tracker.start({ ...baseRunInput, worktree });
  tracker.finish(id, { phase: 'completed' });
  await tracker.dispose();
  for (const [day, options] of [[8, {}], [9, { writableRepo: repo }]] as const) {
    const tools = makeTools(stateDir, options);
    assert.deepEqual((await tools.runScheduledWorktreeMaintenance(Date.now() + day * DAY)).cleaned, []);
    assert.ok(existsSync(worktree.path) && branchExists(repo, worktree.branch));
    assert.equal(tools.tracker.sessionWorktree(id)?.status, 'active');
  }
});

test('empty runs survive settlement, cache pressure and refresh until their retention expires', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tools = makeTools(stateDir, { writableRepo: repo });
  const { tracker } = tools;

  const emptyCompleted = await createLocalAgentWorktree(repo, 'empty-ok', baseDir);
  const okId = tracker.start({ ...baseRunInput, worktree: emptyCompleted });
  tracker.finish(okId, { phase: 'completed' });

  const emptyFailed = await createLocalAgentWorktree(repo, 'empty-fail', baseDir);
  const failId = tracker.start({ ...baseRunInput, worktree: emptyFailed });
  tracker.finish(failId, { phase: 'failed', error: 'boom' });

  await waitFor(() =>
    tracker.get(okId)?.worktree?.reconcileState === 'empty'
    && tracker.get(failId)?.worktree?.reconcileState === 'empty',
  );
  assert.ok(existsSync(emptyCompleted.path) && existsSync(emptyFailed.path));
  const now = tracker.get(failId)!.finishedAt!;
  assert.deepEqual((await tools.runScheduledWorktreeMaintenance(now + 6 * DAY)).cleaned, []);
  assert.ok(existsSync(emptyCompleted.path) && existsSync(emptyFailed.path));
  assert.deepEqual((await tools.runScheduledWorktreeMaintenance(now + 7 * DAY)).cleaned.sort(), ['empty-fail', 'empty-ok']);
  assert.equal(tracker.get(okId)?.worktree?.status, 'discarded');
  assert.equal(tracker.get(failId)?.worktree?.status, 'discarded');
  assert.equal(existsSync(emptyCompleted.path), false);
  assert.equal(branchExists(repo, emptyCompleted.branch), false);
  assert.equal(existsSync(emptyFailed.path), false);
  assert.equal(branchExists(repo, emptyFailed.branch), false);

  // Cache pressure must not remove a checkout that still needs review.
  const evictedEmpty = await createLocalAgentWorktree(repo, 'evict-empty', baseDir);
  const evictedDirty = await createLocalAgentWorktree(repo, 'evict-dirty', baseDir);
  writeFileSync(join(evictedDirty.path, 'unsaved.ts'), 'export const keep = 1;\n', 'utf8');
  const tempFile = join(evictedEmpty.path, 'transient.txt');
  writeFileSync(tempFile, 'prevent finish auto-clean first', 'utf8');

  const evictedEmptyId = tracker.start({ ...baseRunInput, worktree: evictedEmpty });
  tracker.finish(evictedEmptyId, { phase: 'completed' });
  const evictedDirtyId = tracker.start({ ...baseRunInput, worktree: evictedDirty });
  tracker.finish(evictedDirtyId, { phase: 'completed' });
  // Wait for initial settle checks while both have changes, then clear the file from evictedEmpty before pruning.
  await waitFor(() =>
    tracker.get(evictedEmptyId)?.worktree?.reconcileState === 'pending_changes'
    && tracker.get(evictedDirtyId)?.worktree?.reconcileState === 'pending_changes',
  );
  rmSync(tempFile);

  for (let i = 0; i < 42; i++) {
    const id = tracker.start({ ...baseRunInput, description: `filler-${i}` });
    tracker.finish(id, { phase: 'completed' });
  }
  const pending = () => tracker.listWorkingSet(baseRunInput.sessionId).filter(r => r.worktree?.status === 'active').map(run => run.runId).sort();
  assert.deepEqual(pending(), [evictedEmptyId, evictedDirtyId].sort());
  await tools.reconcileSingleRun(evictedEmptyId, { autoClean: true });
  assert.ok(existsSync(evictedEmpty.path));
  assert.deepEqual((await tools.runScheduledWorktreeMaintenance(now + 8 * DAY)).cleaned, ['evict-empty']);
  assert.deepEqual(pending(), [evictedDirtyId]);

  await waitFor(() => !existsSync(evictedEmpty.path) && !branchExists(repo, evictedEmpty.branch));
  assert.equal(branchExists(repo, evictedEmpty.branch), false);
  assert.equal(existsSync(evictedDirty.path), true);
  assert.equal(branchExists(repo, evictedDirty.branch), true);
});

test('empty checkout survives settlement and resumes through the UI, delegate and queue after cleanup', async t => {
  // TestContext runs after hooks in registration order. Drain the router's
  // pending writes before makeFixture removes its state directory.
  const h = await NativeHarness.create({}, { mountRouter: false });
  let router: TeamRouter | undefined;
  t.after(async () => {
    try { await router?.stop(); } finally { await h.close(); }
  });
  const { repo, stateDir, baseDir } = makeFixture(t);
  h.ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: repo }) });
  writeFileSync(join(repo, '.gitignore'), '.setup-ready\nshared/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-qm', 'ignore setup outputs');
  mkdirSync(join(repo, 'shared'));

  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), worktreeSharedDirs: ['shared'],
    worktreeSetupCommand: 'echo ready > .setup-ready' };
  const discovery = new LocalAgentDiscovery({ probeFn: async id => ({
    id, label: id, enabled: true, available: true, command: id, probedAt: 1,
    models: [{ id: 'fixture', label: 'fixture', efforts: [] }],
  }) });
  await discovery.probeAll(cfg.localAgents);
  const turns: Array<{ prompt: string; cwd: string; thread?: string }> = [];
  router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir } as never, {
    localAgentDiscovery: discovery,
    localAgentRunner: async request => {
      assert.ok(request.inWorktree && request.allowWrite);
      assert.equal(git(request.cwd, 'rev-parse', '--show-toplevel'), request.cwd);
      turns.push({ prompt: request.prompt, cwd: request.cwd, thread: request.resumeThreadId });
      if (request.prompt === 'make the edit') writeFileSync(join(request.cwd, 'answer.txt'), 'resolved');
      return { response: 'Clarification needed', durationMs: 1, threadId: 'original-thread' };
    },
  });
  await router.start();
  const tools = router.localAgents;
  tools.stopMaintenanceTimers();
  const owner = await h.lead();
  const { tracker } = tools;
  const wt = await createLocalAgentWorktree(repo, 'original-checkout', baseDir);
  const id = tracker.start({ ...baseRunInput, sessionId: String(owner.id), agent: 'codex', model: 'fixture', cwd: wt.path, worktree: wt });
  const hostResume = (prompt: string) => h.tool<{ turn: number; worktree: LocalAgentWorktreeInfo; evidence: { writeBoundary: string } }>(
    owner, 'local_agent_delegate', { resume_run_id: id, category: 'deep', description: 'Continue', prompt, run_in_background: false });
  tracker.finish(id, { phase: 'completed', threadId: 'original-thread', response: 'Which file?' });
  await waitFor(() => tracker.get(id)?.worktree?.reconcileState === 'empty');
  assert.equal(tracker.get(id)?.worktree?.status, 'active');
  assert.ok(existsSync(wt.path));
  assert.equal((await tools.resumeRunFromUi(id, 'immediate')).ok, true);
  await waitFor(() => !!tracker.turnResult(id, 2));
  assert.equal(turns[0]?.cwd, wt.path);
  assert.equal(tracker.get(id)?.worktree?.directoryIdentity, wt.directoryIdentity);

  const expectedPath = join(baseDir, id);
  for (const [offset, entry] of ['delegate', 'ui', 'enqueue', 'resume-queue'].entries()) {
    const turn = offset + 3;
    const before = tracker.get(id)!.worktree!;
    for (const file of ['shared', '.setup-ready']) rmSync(join(before.path, file), { force: true });
    await tools.runScheduledWorktreeMaintenance(Date.now() + (8 + offset) * DAY);
    const cleaned = tracker.get(id)!;
    assert.equal(cleaned.worktree?.status, 'discarded');
    assert.equal(cleaned.worktree.reconcileState, 'empty');
    assert.equal(existsSync(before.path), false);
    assert.equal(cleaned.canResume, true);
    assert.equal(canResumeLocalAgentRun(cleaned), true);
    assert.equal(new LocalAgentRunTracker({ storagePath: join(stateDir, 'local-agent-runs.json') }).get(id)?.canResume, true);
    if (entry === 'delegate') {
      const result = await hostResume(entry);
      assert.equal(result.turn, turn);
      assert.equal(result.worktree.status, 'active');
      assert.equal(result.evidence.writeBoundary, 'worktree');
    } else if (entry === 'ui') {
      assert.ok((await tools.resumeRunFromUi(id, entry)).ok);
    } else if (entry === 'enqueue') {
      assert.ok((await tools.queueActionFromUi(id, { action: 'enqueue', prompt: entry })).ok);
    } else {
      tracker.enqueuePrompt(id, { prompt: entry });
      tracker.setQueuePaused(id, true);
      assert.ok((await tools.queueActionFromUi(id, { action: 'resume-queue' })).ok);
    }
    await waitFor(() => !!tracker.turnResult(id, turn));
    assert.equal(tracker.turnResult(id, turn)?.status, 'completed');
    const resumed = tracker.get(id)!;
    assert.equal(resumed.worktree?.status, 'active');
    assert.equal(resumed.worktree.path, expectedPath);
    assert.equal(resumed.cwd, expectedPath);
    assert.deepEqual(turns.at(-1), { cwd: expectedPath, thread: 'original-thread', prompt: entry });
    assert.ok(existsSync(join(expectedPath, '.setup-ready')));
    assert.deepEqual(resumed.worktree.setup?.linked, ['shared']);
    assert.ok(resumed.transcript?.some(item => item.kind === 'status' && item.tone === 'neutral' && item.id === `worktree-recreated-${turn}`));
    const restored = new LocalAgentRunTracker({ storagePath: join(stateDir, 'local-agent-runs.json') }).get(id)!;
    assert.equal(restored.cwd, expectedPath);
    assert.equal(restored.worktree?.status, 'active');
  }

  rmSync(join(expectedPath, '.setup-ready'));
  rmSync(join(expectedPath, 'shared'));
  // Both operations discover the common Git directory asynchronously. Start
  // the follow-up inside the real sweep lock so it cannot win that race.
  const maintenance = LocalAgentWorktreeMaintenance.prototype;
  const write = maintenance.withWorktreeWrites;
  let resumedDuringSweep: ReturnType<typeof tools.resumeRunFromUi> | undefined;
  const sweep = t.mock.method(maintenance, 'withWorktreeWrites', function (keys, action, kind) {
    if (!(keys instanceof Set) || !keys.has(repo)) return write.call(this, keys, action, kind);
    return write.call(this, keys, () => {
      resumedDuringSweep = tools.resumeRunFromUi(id, 'make the edit');
      return action();
    }, kind);
  });
  const cleanup = await tools.cleanupWorktreesAction({ mode: 'safe' });
  sweep.mock.restore();
  assert.ok(resumedDuringSweep, 'the storage sweep must hold the repository lock');
  const followUp = await resumedDuringSweep;
  assert.ok(cleanup.ok && cleanup.cleaned.includes(id));
  assert.ok(followUp.ok && followUp.turn === 7);
  await waitFor(() => tracker.get(id)?.worktree?.reconcileState === 'pending_changes');
  assert.equal(readFileSync(join(expectedPath, 'answer.txt'), 'utf8'), 'resolved');
  assert.equal(existsSync(join(repo, 'answer.txt')), false);

  // Manual discard of a checkout previously observed as empty is terminal.
  rmSync(join(expectedPath, 'answer.txt'));
  await tools.reconcileSingleRun(id, { autoClean: false });
  assert.equal(tracker.get(id)?.worktree?.reconcileState, 'empty');
  const discard = tools.routeActions().discard!;
  const preview = await discard(id, tracker.get(id)?.turns);
  assert.ok(preview.ok && preview.pin, JSON.stringify(preview));
  assert.ok((await discard(id, preview.pin.turn, preview.pin.token)).ok);
  const discarded = tracker.get(id)!;
  assert.equal(discarded.worktree?.status, 'discarded');
  assert.equal(discarded.worktree.reconcileState, undefined);
  for (const status of ['discarded', 'merged'] as const) {
    tracker.updateWorktree(id, { ...discarded.worktree, status });
    assert.equal(tracker.get(id)?.canResume, false);
    const ui = await tools.resumeRunFromUi(id, 'closed');
    assert.ok(!ui.ok && ui.error === 'The worktree is closed.');
    const queue = await tools.queueActionFromUi(id, { action: 'enqueue', prompt: 'closed' });
    assert.ok(!queue.ok && queue.error === 'The worktree is closed.');
    await assert.rejects(hostResume('closed'), /The worktree is closed\./);
  }
  assert.equal(turns.length, 6);
});

test('failed empty-worktree recreation preserves the settled record, queued prompt and occupied path', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker });
  const id = tracker.start({ background: true, category: 'deep', description: 'Resume me', readOnly: false, agent: 'codex', nativeStorage: 'isolated' });
  t.mock.method(tools.discovery, 'probeAll', async () => [{
    id: 'codex', label: 'Codex', available: true, enabled: true, command: 'fixture', probedAt: 1, models: [],
  }]);
  const worktree = await createLocalAgentWorktree(repo, id, baseDir);
  tracker.updateMeta(id, { cwd: worktree.path, worktree });
  tracker.finish(id, { phase: 'completed', response: 'Which file?', threadId: 'thread' });
  await tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY);
  mkdirSync(worktree.path);
  writeFileSync(join(worktree.path, 'keep'), 'unrelated content');
  tracker.enqueuePrompt(id, { prompt: 'first' });
  tracker.enqueuePrompt(id, { prompt: 'second' });
  tracker.setQueuePaused(id, true);
  const before = tracker.get(id)!;
  const result = await tools.queueActionFromUi(id, { action: 'resume-queue' });
  assert.ok(!result.ok && /Could not recreate.*path already exists/.test(result.error));
  const after = tracker.get(id)!;
  for (const field of ['worktree', 'cwd', 'phase', 'threadId', 'response', 'turns', 'queuedPrompts', 'queuePaused', 'transcript'] as const)
    assert.deepEqual(after[field], before[field], field);
  assert.equal(after.canResume, true);
  assert.equal(readFileSync(join(worktree.path, 'keep'), 'utf8'), 'unrelated content');
  assert.equal(branchExists(repo, worktree.branch), false);
});

test('scanner classifies orphans and symlinks safely, TTL preserves dirty dirs, and safe vs selected cleanup works', async t => {
  const { root, repo, stateDir, baseDir } = makeFixture(t);
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n', 'utf8');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-qm', 'ignore node_modules');
  const externalDeps = join(root, 'external-node-modules');
  mkdirSync(externalDeps, { recursive: true });
  const bigFile = join(externalDeps, 'bundle.bin');
  writeFileSync(bigFile, Buffer.alloc(256 * 1024, 7));

  const orphanOldClean = await createLocalAgentWorktree(repo, 'orphan-old-clean', baseDir);
  symlinkSync(externalDeps, join(orphanOldClean.path, 'node_modules'), 'dir');

  const orphanFreshClean = await createLocalAgentWorktree(repo, 'orphan-fresh-clean', baseDir);
  const orphanOldDirty = await createLocalAgentWorktree(repo, 'orphan-old-dirty', baseDir);
  writeFileSync(join(orphanOldDirty.path, 'dirty.ts'), 'export const dirty = true;\n', 'utf8');

  const orphanForeignPath = join(baseDir, 'orphan-foreign-branch');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/keep-me', orphanForeignPath, 'main');

  const liveWt = await createLocalAgentWorktree(repo, 'live-run', baseDir);
  const pendingWt = await createLocalAgentWorktree(repo, 'pending-run', baseDir);
  writeFileSync(join(pendingWt.path, 'pending.ts'), 'export const pending = true;\n', 'utf8');
  const mergedWt = await createLocalAgentWorktree(repo, 'merged-run', baseDir);
  writeFileSync(join(mergedWt.path, 'app.ts'), 'export const value = 7;\n', 'utf8');
  writeFileSync(join(repo, 'app.ts'), 'export const value = 7;\n', 'utf8');

  // Symlink target must never be counted in directory size.
  const measured = computeDirectorySizeBytes(orphanOldClean.path);
  assert.ok(measured < 64 * 1024, `expected symlink target to be excluded, got ${measured} bytes`);

  const tracker = new LocalAgentRunTracker();
  const liveId = tracker.start({ ...baseRunInput, worktree: liveWt });
  const pendingId = tracker.start({ ...baseRunInput, worktree: pendingWt });
  tracker.finish(pendingId, { phase: 'completed' });
  const mergedId = tracker.start({ ...baseRunInput, worktree: mergedWt });
  tracker.finish(mergedId, { phase: 'completed' });

  const snapshot = await scanWorktreeStorage({ baseDir, runs: tracker.list(), autoCleanDays: 7 });
  const byId = new Map(snapshot.items.map(item => [item.id, item]));
  assert.equal(byId.get('live-run')?.classification, 'live');
  assert.equal(byId.get('live-run')?.safeToAutoClean, false);
  assert.equal(byId.get('pending-run')?.classification, 'pending_changes');
  assert.equal(byId.get('pending-run')?.safeToAutoClean, false);
  assert.equal(byId.get('merged-run')?.classification, 'pending_changes');
  assert.equal(byId.get('merged-run')?.safeToAutoClean, false);
  assert.equal(byId.get('orphan-old-clean')?.classification, 'orphan_dirty');
  assert.equal(byId.get('orphan-old-clean')?.branch, orphanOldClean.branch);
  assert.equal(byId.get('orphan-old-clean')?.safeToAutoClean, false);
  assert.ok((byId.get('orphan-old-clean')?.sizeBytes ?? 0) < 64 * 1024);
  assert.equal(byId.get('orphan-old-dirty')?.classification, 'orphan_dirty');
  assert.equal(byId.get('orphan-old-dirty')?.safeToAutoClean, false);
  assert.equal(byId.get('orphan-foreign-branch')?.classification, 'orphan_dirty');
  assert.equal(byId.get('orphan-foreign-branch')?.branch, undefined);
  assert.equal(snapshot.liveCount, 1);
  assert.equal(snapshot.pendingCount, 2);
  assert.equal(snapshot.orphanCount, 4);

  // Set mtime 10 days ago on old clean and old dirty orphans.
  const now = Date.now();
  const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
  // Removing the ignored link makes this orphan genuinely empty.
  rmSync(join(orphanOldClean.path, 'node_modules'));
  utimesSync(orphanOldClean.path, tenDaysAgo, tenDaysAgo);
  utimesSync(orphanOldDirty.path, tenDaysAgo, tenDaysAgo);

  // autoCleanDays = 0 disables orphan TTL deletion (still preserves orphanOldClean).
  const disabledTools = makeTools(stateDir, { tracker, autoCleanDays: 0 });
  await disabledTools.runScheduledWorktreeMaintenance(now);
  assert.equal(existsSync(orphanOldClean.path), true);
  assert.equal(existsSync(mergedWt.path), true);
  assert.equal(tracker.get(mergedId)?.worktree?.status, 'active');
  assert.equal(tracker.get(mergedId)?.worktree?.mergedVia, undefined);

  // autoCleanDays = 7 deletes expired orphan_clean only, keeping symlink target, fresh orphan, orphan_dirty, and pending.
  const ttlTools = makeTools(stateDir, { tracker, autoCleanDays: 7 });
  const swept = await ttlTools.runScheduledWorktreeMaintenance(now);
  assert.ok(swept.cleaned.includes('orphan-old-clean'));
  assert.equal(existsSync(orphanOldClean.path), false);
  assert.equal(existsSync(bigFile), true);
  assert.equal(readFileSync(bigFile).length, 256 * 1024);
  assert.equal(existsSync(orphanFreshClean.path), true);
  assert.equal(existsSync(orphanOldDirty.path), true);
  assert.equal(existsSync(pendingWt.path), true);

  // mode: 'safe' removes remaining clean orphans without removing foreign non-octopus branch or dirty/live dirs.
  const safeRes = await cleanupWorktrees({
    baseDir,
    runs: () => tracker.list(),
    autoCleanDays: 7,
    mode: 'safe',
  });
  assert.equal(safeRes.ok, true);
  if (safeRes.ok) {
    assert.ok(safeRes.cleaned.includes('orphan-fresh-clean'));
    assert.ok(!safeRes.cleaned.includes('orphan-foreign-branch'));
    assert.ok(!safeRes.cleaned.includes('orphan-old-dirty'));
    assert.ok(!safeRes.cleaned.includes('pending-run'));
    assert.ok(!safeRes.cleaned.includes('live-run'));
    assert.ok(safeRes.skipped.some(item => item.id === 'pending-run'));
  }
  assert.equal(branchExists(repo, 'feature/keep-me'), true);
  assert.equal(existsSync(orphanOldDirty.path), true);
  assert.equal(existsSync(pendingWt.path), true);
  assert.equal(existsSync(liveWt.path), true);

  // mode: 'selected' skips live runs and unknown IDs, removes user-selected dirty/pending entries, and updates tracker.
  const latest = await ttlTools.inspectWorktrees();
  const selectedRes = await ttlTools.cleanupWorktreesAction({
    mode: 'selected',
    selections: ['live-run', 'does-not-exist', 'orphan-old-dirty', 'pending-run'].map(id =>
      ({ id, token: latest.items.find(item => item.id === id)?.cleanupToken ?? '0'.repeat(64) })),
  });
  assert.equal(selectedRes.ok, true);
  if (selectedRes.ok) {
    assert.deepEqual(selectedRes.cleaned.sort(), ['orphan-old-dirty', 'pending-run']);
    assert.ok(selectedRes.skipped.some(item => item.id === 'live-run'));
    assert.ok(selectedRes.skipped.some(item => item.id === 'does-not-exist' && item.reason === 'not_found'));
  }
  assert.equal(existsSync(liveWt.path), true);
  assert.equal(existsSync(orphanOldDirty.path), false);
  assert.equal(existsSync(pendingWt.path), false);
  assert.equal(tracker.get(pendingId)?.worktree?.status, 'discarded');
  tracker.finish(liveId, { phase: 'completed' });
});

test('REST routes expose owner-only worktree endpoints in the octopus namespace', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker });

  const routes = new Map<string, { methods: readonly string[]; auth?: string; fetch(req: Request): Promise<Response> }>();
  const ctx = {
    inject(_deps: string[], fn: (child: unknown) => void) { fn(this); },
    get() {
      return {
        fetch: {
          register(route: { path: string; methods: readonly string[]; auth?: string; fetch(req: Request): Promise<Response> }) {
            routes.set(route.path, route);
            return () => {};
          },
        },
      };
    },
    effect() {},
  };
  installLocalAgentRunRoutes(ctx as never, tracker, tools.routeActions());

  for (const suffix of ['smart-merge', 'smart-merge/decision', 'agent-merge', 'merge', 'worktree/preflight', 'worktree/prepare-conflict'])
    assert.equal(routes.has('/api/octopus/runs/' + suffix), false);
  assert.equal(routes.get('/api/octopus/worktrees/manual-merge')?.auth, 'required');
  const prefix = '/api/octopus/worktrees';
  for (const suffix of ['', '/reconcile', '/cleanup', '/smart-cleanup']) {
    const route = routes.get(`${prefix}${suffix}`);
    assert.ok(route, `missing route ${prefix}${suffix}`);
    assert.equal(route.auth, 'required');
  }

  const smartRoute = routes.get('/api/octopus/worktrees/smart-cleanup')!;
  for (const body of ['{', '[]', '{"ids":["x"]}']) {
    assert.equal((await smartRoute.fetch(new Request('http://localhost/x', { method: 'POST', body }))).status, 400);
  }

  const wtMerged = await createLocalAgentWorktree(repo, 'api-merged', baseDir);
  writeFileSync(join(wtMerged.path, 'app.ts'), 'export const value = 55;\n', 'utf8');
  writeFileSync(join(repo, 'app.ts'), 'export const value = 55;\n', 'utf8');
  const mergedId = tracker.start({ ...baseRunInput, worktree: wtMerged });
  tracker.finish(mergedId, { phase: 'completed' });

  const wtPending = await createLocalAgentWorktree(repo, 'api-pending', baseDir);
  writeFileSync(join(wtPending.path, 'note.txt'), 'draft\n', 'utf8');
  const pendingId = tracker.start({ ...baseRunInput, worktree: wtPending });
  tracker.finish(pendingId, { phase: 'completed' });

  // GET /api/octopus/worktrees scans storage and reconciles tracker metadata without removing files on disk.
  const getRes = await routes.get('/api/octopus/worktrees')!.fetch(new Request('http://localhost/api/octopus/worktrees'));
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('cache-control'), 'no-store');
  const snap = await getRes.json() as WorktreeStorageSnapshot;
  assert.equal(snap.totalCount, 2);
  assert.equal(tracker.get(mergedId)?.worktree?.status, 'active');
  assert.equal(tracker.get(mergedId)?.worktree?.mergedVia, undefined);
  assert.equal(existsSync(wtMerged.path), true);

  // POST reconcile route validates bad inputs and preserves unverified changes when autoClean: true.
  const reconcileRoute = routes.get('/api/octopus/worktrees/reconcile')!;
  for (const badBody of ['{', '[]', '{"runId":""}', '{"autoClean":"yes"}']) {
    assert.equal((await reconcileRoute.fetch(new Request('http://localhost/x', { method: 'POST', body: badBody }))).status, 400);
  }
  assert.equal((await reconcileRoute.fetch(new Request('http://localhost/x', { method: 'POST', body: '{"runId":"missing"}' }))).status, 404);
  const recRes = await reconcileRoute.fetch(new Request('http://localhost/x', { method: 'POST', body: '{"autoClean":true}' }));
  assert.equal(recRes.status, 200);
  const recJson = await recRes.json() as { ok: true; reconciled: number; cleaned: string[]; snapshot: WorktreeStorageSnapshot };
  assert.equal(recJson.ok, true);
  assert.ok(!recJson.cleaned.includes('api-merged'));
  assert.equal(existsSync(wtMerged.path), true);
  assert.equal(existsSync(wtPending.path), true);

  // POST octopus cleanup route validates bad payloads and honors safe vs selected mode.
  const cleanupRoute = routes.get('/api/octopus/worktrees/cleanup')!;
  for (const badBody of ['{', '{}', '{"mode":"all"}', '{"mode":"safe","ids":["a"]}', '{"mode":"selected"}', '{"mode":"selected","ids":["api-pending"]}', '{"mode":"selected","ids":[""]}']) {
    assert.equal((await cleanupRoute.fetch(new Request('http://localhost/x', { method: 'POST', body: badBody }))).status, 400);
  }
  const safeRes = await cleanupRoute.fetch(new Request('http://localhost/x', { method: 'POST', body: '{"mode":"safe"}' }));
  assert.equal(safeRes.status, 409);
  assert.equal((await safeRes.json()).error, 'confirmation_required');

  const selectedRes = await routes.get('/api/octopus/worktrees/cleanup')!.fetch(
    new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ mode: 'selected', selections: [{ id: 'api-pending', token: snap.items.find(i => i.runId === pendingId)!.cleanupToken }] }) }),
  );
  assert.equal(selectedRes.status, 200);
  const selectedJson = await selectedRes.json() as Extract<WorktreeCleanupResult, { ok: true }>;
  // The mock has no current session grant. A token alone cannot grant writes.
  assert.deepEqual(selectedJson.cleaned, []);
  assert.deepEqual(selectedJson.skipped, [{ id: 'api-pending', reason: 'target_write_denied' }]);
  assert.equal(tracker.get(pendingId)?.worktree?.status, 'active');
  assert.equal(existsSync(wtPending.path), true);
});

test('local_agent_worktree allows only session-local read-only review', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const h = await NativeHarness.create();
  t.after(() => h.close());
  await h.unloadRouter();

  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy: 'worktree' };
  const status: LocalAgentStatus = {
    id: 'codex',
    label: 'Codex',
    enabled: true,
    available: true,
    command: '/usr/bin/codex',
    models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'], defaultEffort: 'medium', cliModel: 'gpt-5' }],
    probedAt: Date.now(),
  };
  const discovery = new LocalAgentDiscovery({ probeFn: async id => ({ ...status, id, available: id === 'codex' }) });
  await discovery.probeAll(cfg.localAgents);

  const router = new TeamRouter(
    h.ctx,
    { routing: createVolatile(cfg), stateDir } as never,
    { localAgentDiscovery: discovery },
  );
  await router.start();
  t.after(() => router.stop());

  const owner = await h.lead('owner-root');
  const other = await h.lead('other-root');
  const tracker = router.localAgents.tracker;
  const sessionId = String(owner.id);

  const pending = await createLocalAgentWorktree(repo, 'root-queue', baseDir);
  writeFileSync(join(pending.path, 'review'), 'candidate');
  const pendingId = tracker.start({ ...baseRunInput, sessionId, worktree: pending });
  tracker.finish(pendingId, { phase: 'completed', response: 'Untrusted worker claim' });
  const members = [{ run_id: pendingId, turn: 1 }];
  const tool = (action: string) => h.tool(owner, 'local_agent_worktree', { members, action });
  await assert.rejects(h.tool(other, 'local_agent_worktree', { members, action: 'inspect' }));
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { members: [{ runId: pendingId, turn: 1 }], action: 'inspect' }));
  const inspected = await tool('inspect') as { snapshot: string; inlineDiffs?: { path: string }[] };
  assert.ok(inspected.snapshot);
  assert.equal(inspected.inlineDiffs?.[0]?.path, 'review');
  const shorthand = await h.tool(owner, 'local_agent_worktree', { action: 'inspect', run_id: pendingId }) as { snapshot: string };
  assert.equal(shorthand.snapshot, inspected.snapshot);
  for (const action of ['integrate', 'mark_merged', 'retain', 'covered', 'repair', 'reconcile', 'request_review'])
    await assert.rejects(tool(action));
  await assert.rejects(h.tool(other, 'local_agent_worktree', { members, action: 'merge' }));
  await assert.rejects(h.tool(other, 'local_agent_worktree', { members, action: 'discard' }));
  assert.equal(tracker.get(pendingId)?.worktree?.agentMerge, undefined);
  assert.equal(existsSync(join(repo, 'review')), false);
  assert.equal(existsSync(pending.path), true);
});

test('empty report-required turns use the same TTL and legacy autoClean cannot bypass it', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const wt = await createLocalAgentWorktree(repo, 'missing-report', baseDir);
  const tools = makeTools(stateDir, { writableRepo: repo });
  const id = tools.tracker.start({ ...baseRunInput, agent: 'agy', worktree: wt, requireTaskReport: true });
  tools.tracker.finish(id, { phase: 'completed', response: 'I will inspect it.' });
  assert.equal(tools.tracker.get(id)?.receipt?.acceptance, 'incomplete');
  await tools.runScheduledWorktreeMaintenance();
  assert.equal(tools.tracker.get(id)?.worktree?.status, 'active');
  assert.ok(existsSync(wt.path));
  assert.ok((await tools.reconcileSingleRun(id, { autoClean: true })).ok);
  assert.ok(existsSync(wt.path));
  assert.deepEqual((await tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, ['missing-report']);
  assert.equal(existsSync(wt.path), false);
});

test('selected cleanup preserves both checkouts when the branch is in use elsewhere', async t => {
  const { repo, baseDir, root } = makeFixture(t);
  const wt = await createLocalAgentWorktree(repo, 'branch-busy', { worktreeBaseDir: baseDir });
  const other = join(root, 'other-checkout');
  git(repo, 'worktree', 'add', '--force', other, wt.branch);
  const snapshot = await scanWorktreeStorage({ baseDir, runs: [], autoCleanDays: 0 });
  const result = await cleanupWorktrees({ baseDir, runs: [], autoCleanDays: 0, mode: 'selected',
    selections: [{ id: 'branch-busy', token: snapshot.items[0]!.cleanupToken! }] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.cleaned, []);
  assert.match(result.skipped[0]?.reason ?? '', /branch_checked_out_elsewhere/);
  assert.ok(existsSync(wt.path) && existsSync(other));
  assert.equal(branchExists(repo, wt.branch), true);
});


test('smart cleanup uses a read-only ownerless run and never sends live worktrees', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const pending = await createLocalAgentWorktree(repo, 'review-settled', baseDir);
  const reviewed = join(pending.path, 'app.ts');
  writeFileSync(reviewed, 'local-only-snapshot-A');
  const active = await createLocalAgentWorktree(repo, 'review-live', baseDir);
  const settledId = tracker.start({ ...baseRunInput, worktree: pending });
  tracker.finish(settledId, { phase: 'completed' });
  const liveId = tracker.start({ ...baseRunInput, worktree: active });
  const config = createDefaultRoutingConfig();
  config.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy: 'read-only' };
  const discovery = new LocalAgentDiscovery({ probeFn: async id => ({ id, label: id, enabled: true, available: id === 'codex',
    command: 'codex', models: [{ id: 'fixture', label: 'fixture', efforts: [] }], probedAt: Date.now() }) });
  const seen: { allowWrite: boolean; requiresStrictReadOnly?: boolean; prompt: string }[] = [];
  let failReview = false;
  const tools = new LocalAgentTools({ logger: { warn() {} }, get() { return undefined; } } as never,
    { config: () => config, root: () => true }, { stateDir, tracker, discovery, runner: async request => {
      seen.push(request);
      if (failReview) throw new Error('fixture review failed');
      return { response: JSON.stringify([{ id: 'review-settled', verdict: 'delete', reason: 'Already in main' },
        { id: 'review-live', verdict: 'delete', reason: 'Invalid live item' }]), durationMs: 1 };
    } });
  const before = tracker.list().map(run => run.runId).sort();
  const result = await tools.reviewStorageForCleanup(new AbortController().signal);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.allowWrite, false);
  assert.equal(seen[0]?.requiresStrictReadOnly, true);
  assert.match(seen[0]!.prompt, /review-settled/);
  assert.doesNotMatch(seen[0]!.prompt, /review-live|local-only-snapshot|cleanupToken/);
  assert.deepEqual(result.verdicts.map(entry => [entry.id, entry.verdict]), [['review-settled', 'delete']]);
  const token = result.snapshot.items.find(i => i.runId === settledId)!.cleanupToken!;
  assert.ok(token);
  writeFileSync(reviewed, 'local-only-snapshot-B');
  const stale = await tools.cleanupWorktreesAction({ mode: 'selected', selections: [{ id: 'review-settled', token }] });
  assert.ok(stale.ok);
  assert.deepEqual(stale.cleaned, []);
  assert.equal(stale.skipped[0]?.reason, 'selection_stale');
  assert.equal(readFileSync(reviewed, 'utf8'), 'local-only-snapshot-B');
  assert.deepEqual(tracker.list().map(run => run.runId).sort(), before);
  failReview = true;
  const failed = await tools.reviewStorageForCleanup(new AbortController().signal);
  assert.deepEqual(failed.verdicts.map(entry => [entry.id, entry.verdict]), [['review-settled', 'confirm']]);
  assert.deepEqual(tracker.list().map(run => run.runId).sort(), before);
  assert.equal(existsSync(pending.path), true);
  tracker.finish(liveId, { phase: 'completed' });
});

test('selected cleanup records a removed merged directory without losing merge history', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const wt = await createLocalAgentWorktree(repo, 'merged-history', baseDir);
  const id = tracker.start({ ...baseRunInput, worktree: wt });
  tracker.finish(id, { phase: 'completed' });
  tracker.updateWorktree(id, { ...wt, status: 'merged', mergedVia: 'external', mergedAt: 1 });
  const tools = makeTools(stateDir, { tracker });
  const token = (await tools.inspectWorktrees()).items[0]!.cleanupToken!;
  const result = await tools.cleanupWorktreesAction({ mode: 'selected', selections: [{ id: 'merged-history', token }] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.cleaned, ['merged-history']);
  assert.equal(tracker.get(id)?.worktree?.status, 'merged');
  assert.equal(tracker.get(id)?.worktree?.mergedAt, 1);
  assert.ok(tracker.get(id)?.worktree?.directoryRemovedAt);
  assert.equal(branchExists(repo, wt.branch), false);
});

test('storage batches literal paths across chunks, reconciles once and rechecks on refresh', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker });
  const paths = ['-dash', '[abc]', 'a\tb', 'line\nbreak', '空 格', ...Array.from({ length: 70 }, (_, i) => 'path-' + i)];
  const content = (i: number, value: number) => Buffer.from([0, 255, i, 10, value, 0, 10]);
  paths.forEach((name, i) => writeFileSync(join(repo, name), content(i, 1)));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'binary files');
  const wt = await createLocalAgentWorktree(repo, 'batch-compare', baseDir);
  paths.forEach((name, i) => {
    writeFileSync(join(wt.path, name), content(i, 2));
    writeFileSync(join(repo, name), content(i, 3));
  });
  git(repo, 'commit', '-qam', 'change all on main');
  const id = tracker.start({ ...baseRunInput, worktree: wt });
  tracker.finish(id, { phase: 'completed' });

  const { channel } = await import('node:diagnostics_channel');
  const started = channel('tracing:child_process.spawn:start');
  const calls: string[][] = [];
  const record = (event: unknown) => {
    const argv = (event as { process: { spawnargs: string[] } }).process.spawnargs;
    if (argv[0] === 'git') calls.push(argv);
  };
  started.subscribe(record);
  t.after(() => { started.unsubscribe(record); });
  const first = tools.inspectWorktrees();
  assert.equal(first, tools.inspectWorktrees());
  const snapshot = await first;
  assert.equal(snapshot.items[0]?.classification, 'diverged');
  assert.equal(snapshot.items[0]?.changedFilesCount, paths.length);
  assert.equal(tracker.get(id)?.worktree?.reconcileState, undefined, 'GET only inspects');
  assert.equal(calls.filter(args => args.includes('--numstat')).length, 1);
  const blobs = calls.filter(args => args.includes('cat-file'));
  assert.ok(blobs.length > 0 && blobs.length <= 4 && blobs.every(args => args.includes('--batch')));

  // The root directory mtime need not change when a nested file is edited.
  writeFileSync(join(repo, '空 格'), content(4, 1));
  calls.length = 0;
  const result = await tools.reconcileWorktrees({ autoClean: false });
  assert.ok(result.ok);
  assert.equal(result.snapshot.items[0]?.classification, 'pending_changes');
  assert.equal(result.reconciled, 1);
  assert.equal(calls.filter(args => args.includes('--numstat')).length, 1);
  assert.equal(tracker.get(id)?.worktree?.reconcileState, 'pending_changes');
});

test('preview is never reused as permission to clean a changed orphan', async t => {
  const { stateDir, baseDir } = makeFixture(t);
  const tools = makeTools(stateDir);
  const path = join(baseDir, 'empty-orphan');
  mkdirSync(path);
  assert.equal((await tools.inspectWorktrees()).safeCleanCount, 1);
  writeFileSync(join(path, 'uncommitted'), 'keep me');
  const result = await tools.cleanupWorktreesAction({ mode: 'safe' });
  assert.ok(result.ok);
  assert.equal(result.cleaned.length, 0);
  assert.equal(result.snapshot.items[0]?.classification, 'orphan_dirty');
  assert.equal(readFileSync(join(path, 'uncommitted'), 'utf8'), 'keep me');
});

test('a directory id cannot authorize deletion after takeover, protection, new turn or replacement', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const tracker = new LocalAgentRunTracker();
  const tools = makeTools(stateDir, { tracker });
  const wt = await createLocalAgentWorktree(repo, 'handoff-test', baseDir);
  writeFileSync(join(wt.path, 'payload'), 'keep');
  const id = tracker.start({ ...baseRunInput, worktree: wt });
  tracker.finish(id, { phase: 'completed', response: 'done' });
  const item = (await tools.inspectWorktrees()).items[0]!;
  assert.ok(item.cleanupToken);
  const remove = () => tools.cleanupWorktreesAction({ mode: 'selected', selections: [{ id: item.id, token: item.cleanupToken! }] });
  tracker.updateWorktree(id, { ...wt, agentMerge: { status: 'processing', turn: 1, plannedCommit: wt.baseCommit } });
  assert.deepEqual((await remove()).cleaned, []);
  tracker.updateWorktree(id, wt);
  tracker.prepareResume(id, 'next');
  assert.deepEqual((await remove()).cleaned, []);
  tracker.finish(id, { phase: 'completed', response: 'new work' });
  assert.deepEqual((await remove()).cleaned, []);
  const fresh = (await tools.inspectWorktrees()).items[0]!;
  const next = tracker.start({ ...baseRunInput, worktree: wt, handoffFromRunId: id });
  tracker.finish(next, { phase: 'completed', response: 'done' });
  const prior = await tools.cleanupWorktreesAction({ mode: 'selected', selections: [{ id: fresh.id, token: fresh.cleanupToken! }] });
  assert.deepEqual(prior.cleaned, []);
  assert.equal(readFileSync(join(wt.path, 'payload'), 'utf8'), 'keep');
  assert.equal(tracker.get(next)?.worktree?.status, 'active');
});

for (const change of ['tracked', 'untracked', 'ignored', 'index', 'head', 'link']) {
  test('selected cleanup pins ' + change + ' changes even with unchanged classification and file count', async t => {
    const { repo, stateDir, baseDir, root } = makeFixture(t);
    writeFileSync(join(repo, '.gitignore'), 'ignored.bin\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'ignore output');
    const wt = await createLocalAgentWorktree(repo, 'pin-test', baseDir);
    const tools = makeTools(stateDir);
    const id = tools.tracker.start({ ...baseRunInput, worktree: wt });
    const file = join(wt.path, change === 'untracked' ? 'new.bin' : change === 'ignored' ? 'ignored.bin' : 'app.ts');
    const first = Buffer.from([0, 255, 1, 10]);
    const next = Buffer.from([0, 255, 2, 10]);
    const fixed = new Date('2020-01-01T00:00:00Z');
    writeFileSync(file, first);
    utimesSync(file, fixed, fixed);
    const target = join(root, 'external');
    const link = join(wt.path, 'outside');
    if (change === 'link') {
      mkdirSync(target);
      writeFileSync(join(target, 'keep'), 'external');
      symlinkSync(target, link, 'dir');
    }
    tools.tracker.finish(id, { phase: 'completed', response: 'done' });
    const item = (await tools.inspectWorktrees()).items[0]!;
    assert.ok(item.cleanupToken);
    const remove = (token: string) => tools.cleanupWorktreesAction({ mode: 'selected', selections: [{ id: item.id, token }] });
    assert.equal((await tools.inspectWorktrees()).items[0]?.cleanupToken, item.cleanupToken);
    if (change === 'index') {
      git(wt.path, 'add', 'app.ts');
    } else if (change === 'head') {
      git(wt.path, 'commit', '--allow-empty', '-qm', 'new head');
    } else if (change === 'link') {
      writeFileSync(join(target, 'keep'), 'external change');
      assert.equal((await tools.inspectWorktrees()).items[0]?.cleanupToken, item.cleanupToken);
      rmSync(link);
      symlinkSync(target + '-new', link, 'dir');
    } else {
      writeFileSync(file, next);
      utimesSync(file, fixed, fixed);
    }
    const fresh = (await tools.inspectWorktrees()).items[0]!;
    assert.equal(fresh.classification, item.classification);
    assert.equal(fresh.changedFilesCount, item.changedFilesCount);
    const stale = await remove(item.cleanupToken);
    assert.ok(stale.ok);
    assert.deepEqual(stale.cleaned, []);
    assert.equal(stale.skipped[0]?.reason, 'selection_stale');
    assert.ok(fresh.cleanupToken && fresh.cleanupToken !== item.cleanupToken);
    assert.deepEqual((await tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
    assert.deepEqual(readFileSync(file), ['tracked', 'untracked', 'ignored'].includes(change) ? next : first);
    assert.ok(branchExists(repo, wt.branch));
    assert.equal(tools.tracker.get(id)?.worktree?.status, 'active');
    assert.deepEqual((await remove(fresh.cleanupToken)).cleaned, [item.id]);
    if (change === 'link') assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'external change');
  });
}

test('storage withholds cleanup on an incomplete snapshot and never reads through an external symlink', async t => {
  const { repo, root, stateDir, baseDir } = makeFixture(t);
  const wt = await createLocalAgentWorktree(repo, 'unverified', baseDir);
  const tools = makeTools(stateDir);
  const id = tools.tracker.start({ ...baseRunInput, worktree: wt });
  tools.tracker.finish(id, { phase: 'completed' });
  const outside = join(root, 'outside');
  writeFileSync(outside, Buffer.alloc(9 * 1024 * 1024, 1));
  const entry = join(wt.path, 'new.bin');
  symlinkSync(outside, entry);
  const preview = (await tools.inspectWorktrees()).items[0]!;
  assert.ok(preview.cleanupToken);
  assert.ok(preview.sizeBytes < 65536);
  rmSync(entry);
  writeFileSync(entry, Buffer.alloc(9 * 1024 * 1024, 2));
  const snapshot = await tools.inspectWorktrees();
  assert.equal(snapshot.items[0]?.cleanupToken, undefined);
  assert.equal(snapshot.items[0]?.safeToAutoClean, false);
  const stale = await tools.cleanupWorktreesAction({ mode: 'selected', selections: [{ id: preview.id, token: preview.cleanupToken }] });
  assert.ok(stale.ok);
  assert.deepEqual(stale.cleaned, []);
  assert.deepEqual((await tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.equal(readFileSync(entry)[0], 2);
  assert.equal(readFileSync(outside)[0], 1);
});

test('selection is verified again under the removal lock and hidden tracked edits cannot pass safe cleanup', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const wt = await createLocalAgentWorktree(repo, 'last-check', baseDir);
  const tools = makeTools(stateDir);
  const id = tools.tracker.start({ ...baseRunInput, worktree: wt });
  tools.tracker.finish(id, { phase: 'completed' });
  const file = join(wt.path, 'app.ts');
  writeFileSync(file, 'first');
  const item = (await tools.inspectWorktrees()).items[0]!;
  assert.ok(item.cleanupToken);
  let reads = 0;
  const result = await cleanupWorktrees({
    baseDir, autoCleanDays: 0, mode: 'selected', selections: [{ id: item.id, token: item.cleanupToken }],
    runs() {
      // The second tracker read is after the request's initial storage scan.
      if (++reads === 2) writeFileSync(file, 'later');
      return tools.tracker.list();
    },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.cleaned, []);
  assert.equal(result.skipped[0]?.reason, 'selection_stale');
  git(wt.path, 'update-index', '--assume-unchanged', 'app.ts');
  assert.equal(git(wt.path, 'status', '--porcelain'), '');
  const hidden = (await tools.inspectWorktrees()).items[0]!;
  assert.equal(hidden.cleanupToken, undefined);
  assert.equal(hidden.safeToAutoClean, false);
  assert.deepEqual((await tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.equal(readFileSync(file, 'utf8'), 'later');
  assert.ok(branchExists(repo, wt.branch));
});

test('resumed failed run with an unchanged empty worktree refreshes reconciledAt once without repeated writes', async t => {
  const { repo, stateDir, baseDir } = makeFixture(t);
  const wt = await createLocalAgentWorktree(repo, 'failed-empty-resume', baseDir);
  const tools = makeTools(stateDir);
  const { tracker } = tools;
  const id = tracker.start({ ...baseRunInput, agent: 'codex', model: 'fixture', cwd: wt.path, worktree: wt });

  tracker.finish(id, { phase: 'failed', error: 'turn 1 failed' });
  const turn1FinishedAt = tracker.get(id)!.finishedAt!;
  await waitFor(() => tracker.get(id)?.worktree?.reconcileState === 'empty');
  const turn1ReconciledAt = tracker.get(id)!.worktree!.reconciledAt!;
  assert.equal(tracker.get(id)?.worktree?.status, 'active');
  assert.ok(turn1ReconciledAt >= turn1FinishedAt);

  // Resume the same empty worktree and fail again on turn 2 with a strictly newer finishedAt.
  assert.ok(tracker.prepareResume(id, 'retry turn 2'));
  await new Promise(resolve => setTimeout(resolve, 5));
  tracker.finish(id, { phase: 'failed', error: 'turn 2 failed' });
  const turn2FinishedAt = tracker.get(id)!.finishedAt!;
  assert.ok(turn2FinishedAt > turn1ReconciledAt);
  assert.equal(tracker.get(id)!.worktree!.reconciledAt, turn1ReconciledAt);

  await waitFor(() => (tracker.get(id)?.worktree?.reconciledAt ?? 0) >= turn2FinishedAt);
  const turn2ReconciledAt = tracker.get(id)!.worktree!.reconciledAt!;
  assert.equal(tracker.get(id)?.worktree?.status, 'active');
  assert.equal(tracker.get(id)?.worktree?.reconcileState, 'empty');
  assert.ok(turn2ReconciledAt >= turn2FinishedAt);

  // Subsequent reconciles must not rewrite when reconciledAt already covers the failed turn.
  const writes = t.mock.method(tracker, 'updateWorktree');
  await tools.reconcileSingleRun(id, { autoClean: false });
  await tools.runScheduledWorktreeMaintenance();
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(tracker.get(id)?.worktree?.reconciledAt, turn2ReconciledAt);

  // A missing reconciledAt on a settled failed empty tree is backfilled once, then skipped.
  writes.mock.restore();
  tracker.updateWorktree(id, { ...tracker.get(id)!.worktree!, reconciledAt: undefined });
  const backfillWrites = t.mock.method(tracker, 'updateWorktree');
  await tools.reconcileSingleRun(id, { autoClean: false });
  await tools.reconcileSingleRun(id, { autoClean: false });
  assert.equal(backfillWrites.mock.callCount(), 1);
  assert.ok((tracker.get(id)?.worktree?.reconciledAt ?? 0) >= turn2FinishedAt);
});
