import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Context, Fiber } from '@deepseek-ai/cordis';
import * as router from '../src/index.ts';
import { PreparationRefused } from '../src/core/dispatch-receipt.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createAgyAttemptTimer, createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import type { LocalAgentRunSnapshot } from '../src/core/local-agent-runs.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { createAgyAcpEngine } from '../src/adapter/engines/agy/engine.ts';
import { decideDelegatedPermission } from '../src/adapter/acp/delegated-policy.ts';
import { CREDENTIAL_STORE_ENV_KEYS } from '../src/adapter/engines/agy/runtime/account-credentials.ts';
import { buildAccountEnv } from '../src/adapter/engines/agy/runtime/account-pool.ts';
import { delegatedStateRoots, withDelegatedShellBin } from '../src/adapter/engines/agy/runtime/session-cleanup.ts';
import { NativeHarness, OfflineAdapter } from './helpers.ts';

const peer = fileURLToPath(new URL('./fixtures/octopus-agy-peer.mjs', import.meta.url));
const stateDirs = ['brain', 'conversations', 'daemon', 'log', 'cache', 'mcp', 'implicit', 'annotations'];
const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd })).stdout;
async function makeRepo(parent: string) {
  const repo = join(parent, 'main');
  mkdirSync(repo);
  await git(repo, 'init', '-q');
  writeFileSync(join(repo, 'tracked'), 'original');
  await git(repo, 'add', 'tracked');
  await git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  return repo;
}
function config(dir: string, repo: string) {
  const routing = createDefaultRoutingConfig();
  routing.localAgents = createDefaultLocalAgentsConfig();
  routing.localAgents.agents.codex.enabled = false;
  const accounts = ['acct-a', 'acct-b'].map(id => {
    const homeDir = join(dir, id);
    mkdirSync(homeDir, { mode: 0o700 });
    mkdirSync(join(homeDir, '.gemini'), { mode: 0o700 });
    const store = join(homeDir, '.gemini', 'antigravity-cli');
    mkdirSync(store, { mode: 0o700 });
    mkdirSync(join(store, 'bin'), { mode: 0o700 });
    mkdirSync(join(store, 'updater'), { mode: 0o700 });
    writeFileSync(join(store, 'antigravity-oauth-token'), JSON.stringify({ token: { refresh_token: 'offline-fixture' } }), { mode: 0o600 });
    writeFileSync(join(store, 'installation_id'), 'fixture', { mode: 0o600 });
    return { id, homeDir, env: { SSH_CONNECTION: 'fixture' } };
  });
  return { routing, stateDir: join(dir, 'state'), agyAcp: { accounts, agyBin: peer, credentialSlotDir: join(dir, 'slots'),
    workspaceRoot: repo, geoFenceMode: 'off', mcpBridge: false, quotaAwareScheduling: true } };
}

test('AGY timing uses the first observed milestone and retains only elapsed milliseconds', () => {
  let clock = 1000;
  const timer = createAgyAttemptTimer(() => clock);
  clock += 10;
  timer.mark('ready');
  clock += 5;
  timer.mark('execution');
  clock += 2;
  timer.mark('activity');
  clock += 18;
  timer.mark('activity');
  timer.mark('recovery');
  clock += 8;
  timer.mark('teardown');
  clock += 3;
  timer.mark('teardown');
  assert.deepEqual(timer.finish(), {
    totalMs: 46, startToReadyMs: 10, readyToFirstActivityMs: 7,
    executionMs: 20, recoveryMs: 8, teardownMs: 3,
  });
});

test('AGY timing omits unobserved phases and preserves a measured zero', () => {
  const timer = createAgyAttemptTimer(() => 0);
  assert.deepEqual(timer.finish(), { totalMs: 0 });
  timer.mark('ready');
  timer.mark('activity'); // A replay before prompt execution is not activity for this turn.
  timer.mark('teardown');
  assert.deepEqual(timer.finish(), { totalMs: 0, startToReadyMs: 0, teardownMs: 0 });
});

function assertPromptTiming(evidence: LocalAgentRunSnapshot['evidence'], recovery = false) {
  const attempts = evidence?.agyAttemptTimings;
  assert.equal(attempts?.length, 1);
  const timing = attempts![0]!;
  assert.deepEqual(Object.keys(timing).sort(), [
    'totalMs', 'startToReadyMs', 'readyToFirstActivityMs', 'executionMs', 'teardownMs', ...(recovery ? ['recoveryMs'] : []),
  ].sort());
  assert.ok(Object.values(timing).every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= timing.totalMs));
}

test('named accounts resume in their managed worktree with per-turn approval and change evidence', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  // Isolate HOME so host ~/.dsh/storages/octopus/isolated-homes does not interfere with the offline fake bwrap shim.
  const origHome = process.env.HOME;
  const origDshHome = process.env.DSH_HOME;
  const fakeHome = join(h.directory, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  process.env.HOME = fakeHome;
  delete process.env.DSH_HOME;
  t.after(() => {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = origDshHome;
  });
  const repo = await makeRepo(h.directory);
  const settings = config(h.directory, repo);
  // Only the offline permission contract uses this launcher. Each turn still
  // probes the account's CLI version, which the fixture can return without Node startup.
  const launcher = join(h.directory, 'bwrap');
  writeFileSync(launcher, `#!/bin/sh
if [ "$2" = --version ]; then
  case "\${HOME##*/}" in acct-a|acct-b) printf 'agy 1.5.26\\n';; *) exit 1;; esac
  exit
fi
saw_chdir=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --chdir) cd "$2" || exit 1; saw_chdir=1; shift 2 ;;
    --) shift; break ;;
    --ro-bind|--bind) shift 3 ;;
    --tmpfs|--remount-ro) shift 2 ;;
    *) shift ;;
  esac
done
test "$saw_chdir" -eq 1 || exit 1
exec "$@"
`, { mode: 0o700 });
  h.ctx.provide('sandbox', { confine: async (argv: string[], p: {workspaceRoot: string; additionalWritableRoots?: string[]}) => {
    assert.equal(argv[0], peer);
    if (argv.includes('--settings')) {
      assert.equal(JSON.parse(argv[2]!).agentMode, undefined);
      const roots = p.additionalWritableRoots!;
      const cli = join(roots[0]!, '..');
      assert.deepEqual(roots, [...stateDirs.map(name => join(cli, name)), join(cli, '..', 'config')]);
      assert.match(p.workspaceRoot, /worktrees\/lar-/);
    }
    const wrapped = argv.includes('--settings') ? [launcher, '--tmpfs', '/tmp', '--', ...argv]
      : argv[1] === '--version' ? [launcher, ...argv] : argv;
    return { argv: wrapped, enforcement: 'full' };
  } });
  let parentMode = 'workspace-write';
  const common = join(repo, '.git');
  let parentRoots: string[] = [];
  let childRoots = [common];
  h.ctx.provide('sandboxPolicy', { resolve: ({ session }: {session: {id: string; header: {cwd: string; parentSession?: string}}}) => ({
    sessionId: session.id, workspaceRoot: session.header.parentSession ? session.header.cwd : repo, mode: session.header.parentSession ? 'workspace-write' : parentMode,
    additionalWritableRoots: session.header.parentSession ? childRoots : parentRoots,
  }) });
  h.ctx.provide('approval', { overrideOf: () => 'never' });
  h.ctx.provide('permissionPresets', { current: () => 'custom' });
  let runtime!: router.TeamRouter;
  await h.mountRouter(h.ctx.use({ ...router, apply: async (ctx: Context, cfg: router.Config) => {
    runtime = new router.TeamRouter(ctx, cfg);
    await runtime.start();
  } }, settings));
  const root = await h.lead();
  root.session.append('workspace-root/change', { cwd: repo });
  // The parent and children resolve their actual DSH working directories.
  const invoke = (turn: 'first' | 'next', more: object) => h.tool<LocalAgentRunSnapshot>(root, 'local_agent_delegate', {
    agent: 'agy', category: 'deep', description: 'Phase 3 contract', prompt: 'phase3 ' + turn + ' ' + repo,
    cwd: repo, run_in_background: false, ...more,
  });
  for (const [id, model, method] of [['acct-a', 'claude-opus', 'load'], ['acct-b', 'gemini-pro', 'resume']] as const) {
    const first = await invoke('first', { account_id: id, model, worktree: true });
    assert.equal(first.response, 'allowed,denied,denied,denied,allowed,denied,denied,allowed,allowed,allowed');
    assert.equal(first.receipt?.delivery, 'missing', 'worktree changes and worker text cannot substitute for the required task report');
    assert.equal(first.receipt?.policyDenials, 5);
    assert.equal(first.receipt?.acceptance, 'incomplete');
    assertPromptTiming(first.evidence);
    const evidence = { agyAttemptTimings: first.evidence!.agyAttemptTimings, accountId: id, threadId: first.threadId, writeBoundary: 'worktree', approvalPolicy: 'auto',
      continuationMode: 'new_thread', changedFiles: ['one'] };
    assert.deepEqual(first.evidence, evidence);
    assert.ok(first.threadId && first.worktree);
    const resume = { resume_run_id: first.runId };
    await assert.rejects(invoke('next', { ...resume, account_id: id === 'acct-a' ? 'acct-b' : 'acct-a' }),
      e => e instanceof PreparationRefused && /Cannot switch account/.test(e.message));
    for (const [i, approval] of ['review', 'file-only', undefined].entries()) {
      const next = await invoke('next', { ...resume, ...(approval ? { approval_policy: approval } : {}) });
      assert.equal(next.response, 'allowed,allowed,denied,denied,denied,denied,denied,denied,denied,denied,denied');
      assert.equal(next.threadId, first.threadId);
      assert.equal(next.worktree?.path, first.worktree.path);
      assertPromptTiming(next.evidence);
      assert.deepEqual(next.evidence, { ...evidence, agyAttemptTimings: next.evidence!.agyAttemptTimings, continuationMode: 'resumed_thread', resumedVia: method,
        approvalPolicy: approval ?? 'file-only', changedFiles: ['one', 'two'] });
      assert.deepEqual(runtime.localAgents.tracker.get(first.runId)?.evidence, next.evidence);
      const retained = await h.tool<LocalAgentRunSnapshot>(root, 'local_agent_result', { run_id: first.runId, turn: i + 2 });
      assert.deepEqual(retained.evidence, next.evidence);
    }
    await assert.rejects(invoke('next', { ...resume, approval_policy: 'review' }), /Cannot relax/);
    assert.equal(runtime.localAgents.tracker.get(first.runId)?.turns, 4);
    if (method === 'load') {
      for (const [mode, source] of [['empty', 'host_policy'], ['intro', 'host_policy'], ['rpc', 'upstream'], ['cancel', 'peer_cancel']]) {
        await assert.rejects(invoke('next', { ...resume, prompt: 'receipt-case ' + mode }), (err: Error) => {
          const terminal = JSON.parse(err.message);
          assert.equal(terminal.status, source === 'peer_cancel' ? 'killed' : 'failed');
          assertPromptTiming(terminal.evidence, mode === 'empty' || mode === 'intro');
          assert.deepEqual(runtime.localAgents.tracker.turnResult(first.runId, terminal.turn)?.evidence, terminal.evidence);
          assert.deepEqual(terminal.receipt, { source, delivery: 'missing', acceptance: 'incomplete',
            sideEffects: 'unknown', policyDenials: 1 });
          assert.deepEqual(runtime.localAgents.tracker.turnResult(first.runId, terminal.turn)?.receipt, terminal.receipt);
          return true;
        });
      }
      const tracker = runtime.localAgents.tracker;
      const turn = tracker.get(first.runId)!.turns! + 1;
      const stop = tracker.subscribe(({ runId }) => {
        if (runId !== first.runId || !tracker.get(runId)?.transcript?.some(item =>
          item.kind === 'thinking' && item.id.startsWith(`t${turn}-`))) return;
        stop();
        tracker.cancel(runId, 'Fixture cancellation', turn);
      });
      const deadline = setTimeout(() => tracker.cancel(first.runId, 'Fixture deadline', turn), 10_000);
      try {
        await assert.rejects(invoke('next', { ...resume, prompt: 'hold until cancelled' }), (err: Error) => {
          const terminal = JSON.parse(err.message);
          assert.equal(terminal.error, 'Fixture cancellation');
          assert.equal(terminal.receipt.source, 'host_cancel');
          assertPromptTiming(terminal.evidence);
          return true;
        });
      } finally {
        stop();
        clearTimeout(deadline);
      }
      const valid = await invoke('next', { ...resume, prompt: 'receipt-case valid' });
      const recovered = await invoke('next', { ...resume, prompt: 'receipt-case recover' });
      const report = await invoke('next', { ...resume, prompt: 'receipt-case report' });
      assertPromptTiming(valid.evidence);
      assertPromptTiming(recovered.evidence, true);
      assertPromptTiming(report.evidence);
      assert.equal(recovered.response, 'Completed edits; git push was blocked by policy.');
      assert.equal(recovered.receipt?.policyDenials, 1);
      assert.equal(report.receipt?.delivery, 'report');
      assert.equal(report.receipt?.acceptance, 'pending_review');
      assert.equal(report.receipt?.policyDenials, 1);
      assert.deepEqual(report.taskReport?.evidence, ['Read one: first']);
      assert.equal(valid.response, 'Two files match.');
      assert.equal(valid.receipt?.policyDenials, 1);
      assert.equal(valid.receipt?.acceptance, 'incomplete', 'answer after denial is available but this write task requires a report');
    }
    if (method === 'resume') {
      writeFileSync(join(first.worktree.path, 'load-only'), '');
      assert.equal((await invoke('next', resume)).evidence?.resumedVia, 'load');
    }
    if (method === 'resume') {
      const worktree = first.worktree.path;
      const engine = runtime.agyEngine;
      assert.ok(engine.active && engine.delegation);
      const delegate = (prompt: string, options?: Parameters<NonNullable<typeof engine.delegation>['runWorktree']>[1]) =>
        engine.delegation!.runWorktree({ parent: root, cwd: worktree, inWorktree: true, model,
          accountId: id, signal: AbortSignal.timeout(5_000), prompt }, options);
      const sharedDir = join(h.directory, 'shared');
      const alias = join(h.directory, 'shared-alias');
      const absent = join(h.directory, 'absent');
      const unknown = join(h.directory, 'unknown');
      mkdirSync(sharedDir);
      mkdirSync(unknown);
      symlinkSync(sharedDir, alias);
      parentRoots = [sharedDir, absent];
      childRoots = [sharedDir, common];
      assert.equal((await delegate('check inherited roots')).text, 'acct-b/gemini-pro/child');
      childRoots = [alias, absent, common];
      assert.equal((await delegate('check canonical and absent inherited roots')).text, 'acct-b/gemini-pro/child');
      rmSync(alias);
      symlinkSync(unknown, alias);
      await assert.rejects(delegate('check redirected root'), /Confined child authority unavailable/);
      parentRoots = [];
      childRoots = [unknown];
      await assert.rejects(delegate('check unknown root'), /Confined child authority unavailable/);

      const gitFile = join(worktree, '.git');
      const genuine = readFileSync(gitFile, 'utf8');
      const forgedAdmin = join(unknown, 'worktrees', 'forged');
      mkdirSync(forgedAdmin, { recursive: true });
      mkdirSync(join(unknown, 'objects'));
      mkdirSync(join(unknown, 'refs'));
      writeFileSync(join(unknown, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(forgedAdmin, 'commondir'), '../..\n');
      try {
        writeFileSync(gitFile, `gitdir: ${forgedAdmin}\n`);
        await assert.rejects(delegate('check forged pointer without backlink'), /Confined child authority unavailable/);
        writeFileSync(join(forgedAdmin, 'gitdir'), join(repo, '.git') + '\n');
        await assert.rejects(delegate('check forged pointer with wrong backlink'), /Confined child authority unavailable/);
      } finally {
        writeFileSync(gitFile, genuine);
      }

      // Toggling parent approval/preset while a confined child runs must NOT abort the child.
      childRoots = [];
      const authorityReady = join(h.directory, 'authority-ready');
      let toggledParent = false;
      const asyncGit = await delegate(`check asynchronous roots ${authorityReady}`, {
        onUpdate(update) {
          if (toggledParent || update.sessionUpdate !== 'agent_thought_chunk') return;
          toggledParent = true;
          root.session.append('approval/policy', { policy: 'ask', source: 'fixture' });
          root.session.append('permission/preset', { preset: 'auto', source: 'fixture' });
          childRoots = [common];
          writeFileSync(authorityReady, '');
        },
      });
      assert.ok(toggledParent);
      assert.equal(asyncGit.text, 'acct-b/gemini-pro/child');

      // Direct mutations to child sandbox/approval revoke the child immediately.
      for (const change of ['child-mode', 'child-approval'] as const) {
        childRoots = [common];
        let changed = false;
        const interrupted = delegate('hold until cancelled', {
          onUpdate(update) {
            if (changed || update.sessionUpdate !== 'agent_thought_chunk') return;
            changed = true;
            const child = h.created.at(-1)!;
            assert.equal(child.session.header.parentSession, root.session.id);
            if (change === 'child-mode') child.session.append('sandbox/mode', { mode: 'danger-full-access', source: 'fixture' });
            else child.session.append('approval/policy', { policy: 'ask', source: 'fixture' });
          },
        });
        await assert.rejects(interrupted, { name: 'AbortError' });
        assert.equal(changed, true);
        assert.equal(engine.pool.getAccountHealthSnapshots().find(a => a.id === id)?.activeLeases, 0);
      }
      renameSync(worktree, worktree + '.old');
      mkdirSync(worktree);
      await assert.rejects(invoke('next', resume), /directory was replaced/);
    }
    assert.deepEqual((await h.tool<LocalAgentRunSnapshot>(root, 'local_agent_result', { run_id: first.runId, turn: 1 })).evidence, evidence);
  }
  parentMode = 'read-only';
  await assert.rejects(invoke('first', { worktree: true, model: 'gemini-pro' }), /parent write policy/);
  const discovery = t.mock.method(runtime.localAgents.discovery, 'probeAll');
  await assert.rejects(invoke('first', { worktree: true, constraints: { requiresShell: true } }), /parent write policy/);
  assert.equal(discovery.mock.callCount(), 0);
  assert.equal(await git(repo, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(repo, 'tracked'), 'utf8'), 'original');
});

test('read-only bridge grants bind both server and tool, and reviews run after boundary checks', () => {
  const cwd = process.cwd();
  const policy = { sessionId: 'child', workspaceRoot: cwd, approval: 'never', mode: 'read-only', preset: 'custom' } as const;
  const frame = { sessionId: 'child', toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call', kind: 'execute',
    name: 'call_mcp_tool', rawInput: { ServerName: 'fixture', ToolName: 'read_image' } },
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }] } as const;
  const options = { ...frame, options: [...frame.options] };
  const bridge = { bridgeServerName: 'fixture', bridgeTools: ['read_image'] };
  assert.equal(decideDelegatedPermission(options, { mode: policy.mode, workspaceRoot: cwd, ...bridge }).result.outcome.outcome, 'selected');
  for (const denied of [{}, { ...bridge, bridgeServerName: 'other' }, { ...bridge, bridgeTools: [] }]) {
    assert.equal(decideDelegatedPermission(options, { mode: policy.mode, workspaceRoot: cwd, ...denied }).result.outcome.outcome, 'cancelled');
  }
  for (const command of ['pwd', 'npm test', 'git push origin main']) {
    const reviewPerm = decideDelegatedPermission({ ...options, toolCall: { ...frame.toolCall, name: 'run_command',
      rawInput: { CommandLine: command, Cwd: cwd } } }, { mode: 'workspace-write', workspaceRoot: cwd, approvalPolicy: 'review' }).result;
    // Legacy `review` conservatively maps to `file-only`, blocking shell commands.
    assert.equal(reviewPerm.outcome.outcome, 'cancelled');
    const autoPerm = decideDelegatedPermission({ ...options, toolCall: { ...frame.toolCall, name: 'run_command',
      rawInput: { CommandLine: command, Cwd: cwd } } }, { mode: 'workspace-write', workspaceRoot: cwd, approvalPolicy: 'auto' }).result;
    assert.equal(autoPerm.outcome.outcome, command === 'git push origin main' ? 'cancelled' : 'selected');
  }
});

test('isolated accounts strip ambient credential stores and retain only explicit overrides', () => {
  assert.deepEqual(CREDENTIAL_STORE_ENV_KEYS, [
    'GEMINI_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_APP_DATA_DIR',
  ]);
  const original = process.env;
  const homeDir = join(process.cwd(), 'acct-a');
  const env = Object.fromEntries(CREDENTIAL_STORE_ENV_KEYS.map(key => [key, join(homeDir, key)]));
  try {
    process.env = { ...original, ...env };
    const isolated = buildAccountEnv({ id: 'acct-a', homeDir })!;
    const explicit = buildAccountEnv({ id: 'acct-a', homeDir, env })!;
    for (const key of CREDENTIAL_STORE_ENV_KEYS) {
      assert.equal(isolated[key], key === 'GEMINI_HOME' ? join(homeDir, '.gemini') : undefined);
      assert.equal(explicit[key], env[key]);
    }
  } finally {
    process.env = original;
  }
});

test('runtime state mounts refuse relative credential overrides before creating state directories', t => {
  const dir = mkdtempSync(join(process.cwd(), '.phase3-mounts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), workspace = join(dir, 'work');
  mkdirSync(home);
  mkdirSync(workspace);
  symlinkSync(home, join(workspace, 'alias'));
  for (const key of CREDENTIAL_STORE_ENV_KEYS) {
    const relative = join('alias', '.gemini', 'antigravity-cli', 'cache');
    assert.deepEqual(delegatedStateRoots(home, workspace, { [key]: relative }), [], key);
    assert.deepEqual(delegatedStateRoots(home, workspace, { [key]: '  ./store  ' }), [], key);
  }
  assert.equal(existsSync(join(home, '.gemini')), false);
  assert.equal(delegatedStateRoots(home, workspace, { GEMINI_HOME: '  ', ANTIGRAVITY_APP_DATA_DIR: '' }).length, 9);
});

test('runtime state mounts exclude credential stores before creating any overlapping directories', t => {
  const dir = mkdtempSync(join(process.cwd(), '.phase3-mounts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), workspace = join(dir, 'work');
  const gemini = join(home, '.gemini'), cli = join(gemini, 'antigravity-cli');
  const config = join(gemini, 'config'), cache = join(cli, 'cache');
  const custom = join(home, 'custom');
  mkdirSync(custom, { recursive: true });
  mkdirSync(join(cli, 'log'), { recursive: true });
  mkdirSync(join(cli, 'daemon'));
  symlinkSync(join(cli, 'log'), join(custom, 'antigravity-acp'));
  symlinkSync(join(cli, 'daemon'), join(custom, 'antigravity-cli'));
  symlinkSync(cli, join(home, 'alias'));
  const roots = delegatedStateRoots(home, workspace, {
    ANTIGRAVITY_APP_DATA_DIR: join(cache, 'tokens'),
    GEMINI_HOME: config,
    GEMINI_CLI_HOME: join(home, 'alias', 'brain', 'missing', 'store'),
    ANTIGRAVITY_GEMINI_DIR: custom,
  });
  assert.deepEqual(roots, ['conversations', 'mcp', 'implicit', 'annotations'].map(name => join(cli, name)));
  for (const excluded of [cache, config, join(cli, 'brain')]) assert.equal(existsSync(excluded), false);

  const standard = { GEMINI_HOME: gemini, ANTIGRAVITY_APP_DATA_DIR: cli };
  const expected = [...stateDirs.map(name => join(cli, name)), config];
  assert.deepEqual(delegatedStateRoots(home, workspace, standard), expected);
  assert.deepEqual(delegatedStateRoots(home, workspace), expected);
  assert.deepEqual(delegatedStateRoots(home, workspace, { ANTIGRAVITY_APP_DATA_DIR: cache, GEMINI_HOME: config }),
    expected.filter(root => root !== cache && root !== config));
});

test('runtime state mounts skip symlinks at every level', () => {
  const dir = mkdtempSync(join(process.cwd(), '.phase3-mounts-'));
  try {
    const home = join(dir, 'home'), outside = join(dir, 'other'), cli = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(cli, { recursive: true });
    mkdirSync(outside);
    for (const workspace of [dir, home, cli]) {
      assert.throws(() => delegatedStateRoots(home, workspace), /workspace overlaps account HOME/);
    }
    symlinkSync(outside, join(cli, 'daemon'));
    const roots = delegatedStateRoots(home, join(dir, 'work'));
    assert.deepEqual(roots, [...stateDirs.filter(n => n !== 'daemon').map(n => join(cli, n)), join(home, '.gemini', 'config')]);
    rmSync(join(home, '.gemini'), { recursive: true });
    symlinkSync(outside, join(home, '.gemini'));
    assert.deepEqual(delegatedStateRoots(home, join(dir, 'work')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the AGY shell helper mount refuses redirected paths and cannot undo nested masks', t => {
  const base = mkdtempSync(join(tmpdir(), 'agy-private-bin-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'account'), workspace = join(base, 'workspace');
  const store = join(home, '.gemini', 'antigravity-cli'), bin = join(store, 'bin');
  mkdirSync(home);
  mkdirSync(workspace);
  const env = { HOME: home };
  const roots = delegatedStateRoots(home, workspace, env);
  assert.ok(!roots.includes(bin));
  const argv = ['/usr/bin/bwrap', '--ro-bind', '/', '/', '--', 'agy', 'acp'];
  assert.equal(withDelegatedShellBin(argv, home, [], env), argv);
  assert.equal(withDelegatedShellBin(argv, home, roots, { HOME: workspace }), argv);
  assert.throws(() => withDelegatedShellBin(argv, home, roots, {
    ...env, ANTIGRAVITY_APP_DATA_DIR: join(bin, 'private'),
  }), /Unsafe AGY/);
  assert.throws(() => withDelegatedShellBin([argv[0]!, '--tmpfs', join(store, 'private'), ...argv.slice(1)],
    home, roots, env), /protected mount/);
  symlinkSync(workspace, bin);
  assert.throws(() => withDelegatedShellBin(argv, home, roots, env), /Unsafe AGY/);
});

const installed = process.env.DSH_TEST_CLI_PACKAGE;
test('installed DSH child enforces worktree and isolated runtime mounts with real bwrap', {
  skip: !installed && 'Set DSH_TEST_CLI_PACKAGE to the installed CLI package.json', timeout: 60_000,
}, async t => {
  const require = createRequire(installed!);
  const host = (name: string) => require('@deepseek-ai/' + name);
  const ctx: Context = new (host('cordis').Context)();
  // Host fixtures must remain visible beneath the read-only / mount when bwrap masks /tmp.
  const dir = mkdtempSync(join(process.cwd(), '.phase3-host-'));
  const fibers: Fiber[] = [];
  const mount = async (name: string, cfg?: object, namespace = false) => {
    const pkg = host(name);
    const fiber = ctx.use(namespace ? pkg : pkg.default, cfg);
    fibers.push(fiber);
    await fiber;
  };
  t.after(async () => {
    try {
      for (const fiber of fibers.reverse()) await fiber.dispose();
      await ctx.fiber.dispose();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const repo = await makeRepo(dir);
  const cfg = config(dir, repo);
  const wt = await createLocalAgentWorktree(repo, 'kernel-test', { worktreeBaseDir: join(dir, 'worktrees') });
  await mount('dsh-session-store');
  await mount('dsh-session-data-persisted');
  await mount('dsh-session-projection');
  await mount('dsh-system-prompt');
  await mount('dsh-tools');
  await mount('dsh-tool-registry-native', {}, true);
  await mount('dsh-llm');
  ctx.llm.registerAdapter(['offline'], new OfflineAdapter());
  await mount('dsh-agent');
  await mount('dsh-fs-local', { cwd: repo });
  await mount('dsh-working-directory', { defaultDirectory: repo });
  await mount('dsh-session-persistence-jsonl', { root: join(dir, 'sessions'), compression: 'none' }, true);
  await mount('dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' });
  await mount('dsh-agent-loop', {});
  await mount('dsh-subprocess-local');
  await mount('dsh-sandbox-local');
  await mount('dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: repo });
  await mount('dsh-sandbox-policy-git', {}, true);
  await mount('dsh-bash-sandbox');
  await mount('dsh-user-approval', { policy: 'ask' });
  await mount('dsh-permission-presets');
  let engine!: ReturnType<typeof createAgyAcpEngine>;
  let childId: string | undefined;
  const engineFiber = ctx.use({ inject: ['agents', 'tools'], apply(scope: Context) {
    engine = createAgyAcpEngine(scope, cfg.agyAcp, cfg.stateDir);
    scope.on('agent/created', ({ agent }) => {
      if (agent.session.header.parentSession) childId = agent.session.id;
    });
  } });
  fibers.push(engineFiber);
  await engineFiber;
  assert.ok(engine.active && engine.delegation);
  const root = await ctx.agents.create({ sessionId: host('dsh-session').SessionId('kernel-parent'), meta: { cwd: repo },
    agentOptions: { provider: 'offline', model: 'strong' } });
  try {
    const parent = root.agent;
    const policy = engine.pool.policy(parent.session.id);
    assert.equal(policy.mode, 'workspace-write');
    const prepared = await ctx.sandbox.confine([peer, '--version'], policy);
    const store = join(dir, 'acct-b', '.gemini', 'antigravity-cli');
    const bin = join(store, 'bin');
    rmSync(bin, { recursive: true });
    const readOnly = () => engine.delegation!.runReadOnly({ parent, cwd: repo, model: 'gemini-pro',
      accountId: 'acct-b', prompt: 'readonly shell injection', signal: AbortSignal.timeout(20_000) });
    for (let i = 0; i < 2; i++) {
      assert.equal((await readOnly()).text, 'allowed');
      assert.equal(existsSync(bin), false, 'a missing bin must stay absent on the host');
    }
    mkdirSync(bin);
    writeFileSync(join(bin, 'agentapi'), 'host helper');
    assert.equal((await readOnly()).text, 'allowed');
    assert.equal(readFileSync(join(bin, 'agentapi'), 'utf8'), 'host helper');
    const result = await engine.delegation.runWorktree({ parent, inWorktree: true, cwd: wt.path, model: 'gemini-pro',
      accountId: 'acct-b', prompt: 'phase3 kernel ' + repo, signal: AbortSignal.timeout(30_000) }, {
      validate() {
        assert.ok(childId);
        assert.ok(engine.pool.policy(childId).additionalWritableRoots?.includes(join(repo, '.git')));
        assert.equal(basename(prepared.argv[0]), 'bwrap', 'Host must select real bwrap for this contract');
      },
    });
    const outcomes = result.text.split(',');
    assert.deepEqual(outcomes.slice(0, 3), ['ok', 'ok', 'ok']);
    assert.equal(outcomes.length, 8);
    for (const outcome of outcomes.slice(3)) assert.match(outcome, /^(EROFS|EACCES)$/);
    assert.equal(existsSync(join(bin, 'fixture')), false);
    assert.equal(readFileSync(join(wt.path, 'two'), 'utf8'), 'probe');
    assert.equal(readFileSync(join(dir, 'acct-b', '.gemini', 'antigravity-cli', 'conversations', 'kernel-check'), 'utf8'), 'probe');
    assert.equal(existsSync(join(repo, '.git', 'octopus-kernel-check')), false);
    assert.equal(await git(repo, 'status', '--porcelain'), '');
  } finally { await root.dispose(); }
});
