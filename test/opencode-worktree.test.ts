import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import type {} from '@deepseek-ai/dsh-user-approval';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { hostPackageSources, VERIFIED_DSH } from '../src/adapter/dsh/reviewed-coverage.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { verifyManagedWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { projectWorkspace } from '../src/adapter/engines/opencode/workspace.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { freeMetadataCatalog } from './fixtures/opencode-catalog.ts';
import { NativeHarness } from './helpers.ts';

const model = 'opencode/big-pickle';
const file = 'src/hello.ts';
const before = 'export const hello = "Hello";\n';
const after = 'export const hello = "你好";\n';
const answer = JSON.stringify({ path: file, content: after });
const args = { agent: 'opencode', category: 'deep', prompt: 'Translate the greeting.', description: '修改问候语',
  worktree: true, editPaths: [file], run_in_background: false };

function git(cwd: string, ...params: string[]) {
  return execFileSync('/usr/bin/git', ['--no-optional-locks', ...params], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' },
  });
}

async function fixture(t: TestContext, options: { noSandbox?: boolean; noApproval?: boolean } = {}) {
  const host = await NativeHarness.create({}, { mountRouter: false });
  let router: TeamRouter | undefined;
  t.after(async () => { await router?.stop(); router?.localAgents.tracker.flushToDisk(); await host.close(); });
  const { ctx } = host;
  const source = hostPackageSources(ctx).find(req => {
    try { return req('@deepseek-ai/dsh-sandbox-policy/package.json').version === VERIFIED_DSH; } catch { return false; }
  });
  assert.ok(source, 'Set DSH_INSTALL_DIR to the offline RC.2 installation');
  if (!options.noSandbox) host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-sandbox-policy').default, { mode: 'workspace-write' }));
  if (!options.noApproval) host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-user-approval').default, { policy: 'ask' }));
  const project = join(host.directory, 'project');
  const stateDir = join(host.directory, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, file), before);
  writeFileSync(join(project, 'src/other.ts'), 'UNAPPROVED-CANARY');
  git(project, 'init', '--template=', '-b', 'main');
  git(project, 'add', 'src');
  git(project, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-m', 'base');
  const routing = createDefaultRoutingConfig();
  const cfg = routing.localAgents = createDefaultLocalAgentsConfig();
  cfg.writePolicy = 'worktree';
  cfg.worktreeAutoAgentMerge = true;
  cfg.agents.opencode = { enabled: true, command: process.execPath };
  const config = createVolatile(routing);
  const change = (patch: object) => {
    Object.assign(cfg, patch);
    updateVolatile(config, createVolatile(routing));
    ctx.emit('loader/volatile-update', [['routing']]);
  };
  const approvals: string[] = [];
  const prompts: string[] = [];
  const paths: string[] = [];
  const hooks = {
    decide: async () => 'allowed-once',
    beforeSend: async (_path: string) => {},
    respond: async (_path: string) => answer,
  };
  ctx.on('approval/request', async request => {
    approvals.push(JSON.stringify([request.reason, request.callId, request.toolName]));
    return await hooks.decide() as 'allowed-once';
  });

  // Only the sandbox peer is substituted. Use the real adapter binding, model
  // selection, submission callback and read-only projection, with no external I/O.
  const peer = async (input: SandboxSession) => {
    const thread = 'offline-edit';
    const stub = { version: '2.5.1', thread, mcpReady: false, resumedVia: undefined,
      declared: { image: false, fork: false, resume: false, loadSession: true, httpMcp: false },
      models: [{ id: model, label: 'Big Pickle', efforts: [] }] };
    assert.equal(input.mcp, undefined);
    assert.equal(input.identity, undefined);
    assert.equal(input.turnSkill, undefined);
    assert.equal(input.thread, undefined);
    if (!input.prompt) return { ...stub, answer: '' };
    const cwd = readlinkSync('/proc/self/fd/' + input.workspace!.fd);
    paths.push(cwd);
    if (cwd !== project) {
      const snapshot = mkdtempSync(join(host.directory, 'readonly-'));
      assert.equal(input.proposal?.path, file);
      await projectWorkspace(input.workspace!, snapshot, input.signal, input.proposal);
      assert.deepEqual(readdirSync(snapshot, { recursive: true }), ['src', file]);
      assert.equal(readFileSync(join(snapshot, file), 'utf8'), before);
      assert.doesNotMatch(input.prompt, /UNAPPROVED-CANARY/);
    }
    await input.onSession!(thread);
    await hooks.beforeSend(cwd);
    input.checkWorkspace!();
    prompts.push(input.prompt);
    return { ...stub, answer: await hooks.respond(cwd) };
  };
  router = new TeamRouter(ctx, { routing: config, stateDir } as never);
  const local = router.localAgents;
  const adapter = createOpenCodeAdapter(stateDir, async input => {
    if (!input.catalogProbe) return peer(input);
    const result = await peer(input);
    return {
      ...result,
      models: [{ id: model, label: 'Big Pickle', efforts: ['low', 'high'], isDefault: true },
        { id: 'opencode/new-3.5', label: 'New 3.5', efforts: ['low', 'high'], isDefault: false }],
      keylessCatalog: freeMetadataCatalog(
        { id: 'big-pickle', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: true } },
        { id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: true } },
      ),
    };
  });
  const registry = local.adapterRegistry;
  for (const id of ['agy', 'codex']) t.mock.method(registry.get(id), 'probe', async () => ({ id, enabled: false, available: false, models: [] }));
  t.mock.method(registry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(registry.get('opencode'), 'executeTurn', adapter.executeTurn);
  await router.start();
  const owner = await host.lead();
  owner.session.append('workspace-root/change', { cwd: project });
  owner.session.append('turn/start', { turn: 1 });
  let sequence = 0;
  async function tool(name: string, body: object, original = true, signal = host.signals.signal) {
    const batch = await ctx.tools.execute({ agent: owner, signal, ...(original && { toolStep: ToolStep.capture(ctx.tools, owner) }),
      calls: [{ name, type: 'tool-call', id: ToolCallId('edit-' + ++sequence), arguments: JSON.stringify(body) }] });
    const result = batch.results[0]!.result;
    if (result.isError) throw new Error(result.error.message);
    return result.value as { status: string; runId: string; response: string; turn: number };
  }
  const dispatch = (patch: object = {}, original = true, signal?: AbortSignal) =>
    tool('local_agent_delegate', { ...args, ...patch }, original, signal);
  const mode = (mode: 'workspace-write' | 'read-only') => source('@deepseek-ai/dsh-sandbox-policy').setSandboxMode(owner.session, mode);
  return { host, owner, mode, stateDir, project, local, dispatch, tool, change, hooks, paths, prompts, approvals, actions: local.routeActions() };
}

test('native approval → registered delegate → private Git worktree, actual diff, result and user discard', async t => {
  const f = await fixture(t);
  const { project, local, actions } = f;
  const mainBefore = git(project, 'worktree', 'list', '--porcelain');
  const index = readFileSync(join(project, '.git/index'));
  const result = await f.dispatch();
  assert.equal(result.status, 'completed');
  assert.equal(f.approvals.length, 1);
  assert.match(f.approvals[0]!, /src\/hello.ts.*opencode\/big-pickle/);
  assert.equal(f.prompts.length, 1);
  const { runId } = result;
  const run = local.tracker.get(runId)!;
  const wt = run.worktree!;
  assert.equal(run.routeDecision?.source, 'standard');
  assert.deepEqual(run.routeDecision?.requested, ['agent']);
  assert.equal(run.routeDecision?.selectionMode, 'requested-once');
  assert.equal(run.routeDecision?.writeBoundary, 'worktree');
  assert.ok(run.routeDecision?.constraints.includes('requiresStrictReadOnly'));
  assert.deepEqual(run.routeDecision?.chosen, { agent: 'opencode', model, accountPinned: false });
  assert.deepEqual(run.evidence?.changedFiles, [file]);
  assert.equal(run.evidence?.writeBoundary, 'worktree');
  assert.equal(run.canResume, false);
  assert.equal(run.accountId, undefined);
  assert.equal(wt.path, f.paths[0]);
  assert.equal(wt.openCodeEdit?.head, git(project, 'rev-parse', 'HEAD').trim());
  assert.equal(wt.agentMerge, undefined);
  await verifyManagedWorktree(wt);
  assert.equal(git(wt.path, 'status', '--porcelain'), ' M ' + file + '\n');
  assert.equal(readFileSync(join(wt.path, file), 'utf8'), after);
  assert.equal(git(project, 'status', '--porcelain'), '');
  assert.equal(git(project, 'worktree', 'list', '--porcelain'), mainBefore);
  assert.deepEqual(readFileSync(join(project, '.git/index')), index);
  assert.equal(readFileSync(join(project, file), 'utf8'), before);
  const saved = await f.tool('local_agent_result', { run_id: runId, turn: 1 });
  assert.match(saved.response, /Verified host edit/);
  const restored = new LocalAgentRunTracker({ storagePath: join(f.stateDir, 'local-agent-runs.json') });
  assert.equal(restored.get(runId)?.worktree?.openCodeEdit?.seal, wt.openCodeEdit?.seal);
  assert.equal(restored.get(runId)?.canResume, false);
  const summary = await actions.diff!(runId, { mode: 'summary' });
  assert.ok(summary.ok);
  assert.equal(summary.diff.diff, '');
  assert.deepEqual(summary.diff.files, [{ path: file, status: 'modified', additions: 1, deletions: 1 }]);
  const diff = await actions.diff!(runId);
  assert.ok(diff.ok);
  assert.equal(diff.diff.diff, git(wt.path, 'diff'));
  assert.match(diff.diff.diff, /-export.*Hello.*\n\+export.*你好/);
  const preview = await actions.fileDiff!(runId, file, { force: false });
  assert.ok(preview.ok);
  assert.equal(preview.diff.diff, diff.diff.diff);
  assert.equal((await actions.fileDiff!(runId, '.git', { force: true })).ok, false);
  assert.equal((await actions.manualMerge!({ action: 'preflight', strategy: 'squash', targetRef: 'refs/heads/main',
    members: [{ sessionId: String(f.owner.id), runId, turn: 1 }] })).ok, false);
  await local.runScheduledWorktreeMaintenance();
  assert.equal(local.tracker.get(runId)!.worktree!.agentMerge, undefined);
  for (const action of ['merge', 'mark_merged', 'discard', 'reconcile', 'integrate', 'repair', 'inspect', 'covered'])
    await assert.rejects(f.tool('local_agent_worktree', { action, run_id: runId, members: [{ runId, turn: 1 }] }));
  assert.equal((await actions.resume!(runId, 'again')).ok, false);
  await assert.rejects(f.dispatch({ editPaths: undefined, resume_run_id: runId }));
  await assert.rejects(f.dispatch({ editPaths: undefined, worktree: false, cwd: wt.path }));
  assert.equal((await actions.start!({ agent: 'opencode', category: 'scout', prompt: 'reuse', cwd: wt.path, sessionId: f.owner.id })).ok, false);
  assert.equal((await actions.handoff!(runId, { targetAgent: 'codex', shareWorktree: true, prompt: 'reuse' })).ok, false);
  assert.equal((await actions.queue!(runId, { action: 'enqueue', prompt: 'again' })).ok, false);
  assert.equal((await actions.delete!(runId, { discardWorktree: true })).ok, false);
  assert.ok((await actions.discard!(runId)).ok);
  assert.equal(existsSync(wt.path), false);
  assert.equal(existsSync(wt.repoRoot), false);
  assert.equal(local.tracker.get(runId)!.worktree?.status, 'discarded');
  assert.equal(git(project, 'status', '--porcelain'), '');
});

test('no generic write capability, automatic selection, mixed input, missing tool step or workbench edit', async t => {
  const f = await fixture(t);
  assert.equal(f.local.adapterRegistry.manifest('opencode')?.supportsWorktreeConfinement, false);
  for (const patch of [
    { agent: undefined }, { agent: 'codex' }, { agent: '' }, { worktree: false }, { worktree: undefined },
    { editPaths: undefined }, { editPaths: [] }, { editPaths: [file, file] }, { editPaths: 'src/hello.ts' },
    { accountId: 'oc-' + 'a'.repeat(32) }, { account_id: 'anonymous' }, { skillName: 'translate' },
    { resume_run_id: 'lar-abcd' }, { cwd: f.project }, { image_paths: ['fake.png'] }, { read_paths: [f.project] },
    { approval_policy: 'auto' }, { fast: false }, { effort: 'low' }, { require_task_report: true },
    ...['requiresMcpBridge', 'requiresStrictReadOnly', 'requiresImage', 'requiresResume', 'requiresShell'].map(k => ({ constraints: { [k]: true } })),
    { constraints: { writeMode: 'workspace-write' } }, { constraints: { writeMode: 'read-only' } },
    { worktree: undefined, editPaths: undefined }, { worktree: undefined, editPaths: undefined, constraints: { writeMode: 'worktree' } },
  ]) await assert.rejects(f.dispatch(patch), JSON.stringify(patch));
  await assert.rejects(f.dispatch({}, false));
  assert.equal((await f.actions.start!({ ...args, sessionId: String(f.owner.id) })).ok, false);
  assert.equal((await f.actions.start!({ agent: 'opencode', worktree: true, prompt: 'edit', category: 'deep', sessionId: f.owner.id })).ok, false);
  assert.equal(f.approvals.length, 0);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.local.tracker.list().length, 0);
  f.change({ writePolicy: 'workspace-write' });
  await assert.rejects(f.dispatch());
  await assert.rejects(f.dispatch({ worktree: false, editPaths: undefined }));
  f.change({ writePolicy: 'read-only' });
  await assert.rejects(f.dispatch());
  const ordinary = await f.dispatch({ worktree: undefined, editPaths: undefined });
  assert.equal(ordinary.status, 'completed');
  assert.equal(f.local.tracker.get(ordinary.runId)?.readOnly, true);
  assert.deepEqual(f.paths, [f.project]);
  assert.equal(f.approvals.length, 0);
  assert.equal(git(f.project, 'status', '--porcelain'), '');
});

test('fail closed on untracked, dirty, binary, protected, traversal, symlink, hardlink and executable input', async t => {
  const f = await fixture(t);
  for (const path of ['.git/config', '../src/hello.ts', '/tmp/hello.ts', 'src/../hello.ts', 'src//hello.ts', 'src/.git/x.ts',
    'src/hidden/.env.ts', 'src/node_modules/file.ts', 'docs/AGENTS.md', 'docs/credentials.md', 'src/secret.ts',
    'src/hello.ts\n', 'src/hello.ts\0', 'src\\hello.ts', 'src/hello.ts;touch', 'src/link.ts', 'package.json', 'src/new.ts'])
    await assert.rejects(f.dispatch({ editPaths: [path] }), path);
  writeFileSync(join(f.project, 'src/new.ts'), 'untracked');
  await assert.rejects(f.dispatch({ editPaths: ['src/new.ts'] }));
  const target = join(f.project, file);
  const external = join(f.host.directory, 'outside');
  writeFileSync(external, before);
  for (const input of [Buffer.from([0xff, 0]), Buffer.alloc(16 * 1024 + 1, 65), 'dirty\n', '']) {
    writeFileSync(target, input);
    await assert.rejects(f.dispatch());
  }
  unlinkSync(target);
  symlinkSync(external, target);
  await assert.rejects(f.dispatch());
  unlinkSync(target);
  linkSync(external, target);
  await assert.rejects(f.dispatch());
  unlinkSync(target);
  writeFileSync(target, before, { mode: 0o700 });
  await assert.rejects(f.dispatch());
  renameSync(join(f.project, 'src'), join(f.project, 'moved'));
  symlinkSync(join(f.project, 'moved'), join(f.project, 'src'));
  await assert.rejects(f.dispatch());
  assert.equal(readFileSync(external, 'utf8'), before);
  assert.equal(f.approvals.length, 0);
  assert.equal(f.prompts.length, 0);
});

test('setup, shared directories, dirty sync and include directives never run', async t => {
  const f = await fixture(t);
  const marker = join(f.host.directory, 'executed');
  for (const patch of [{ worktreeSharedDirs: ['node_modules'] }, { worktreeSetupCommand: 'touch ' + marker }, { worktreeSyncUncommitted: true }]) {
    f.change({ worktreeSharedDirs: [], worktreeSetupCommand: undefined, worktreeSyncUncommitted: false, ...patch });
    await assert.rejects(f.dispatch());
  }
  f.change({ worktreeSyncUncommitted: false });
  writeFileSync(join(f.project, '.worktreeinclude'), '.env\n');
  await assert.rejects(f.dispatch());
  assert.equal(f.approvals.length, 0);
  assert.equal(existsSync(marker), false);
  unlinkSync(join(f.project, '.worktreeinclude'));
  git(f.project, 'config', 'core.hooksPath', f.project);
  writeFileSync(join(f.project, 'post-checkout'), '#!/bin/sh\ntouch ' + marker, { mode: 0o700 });
  git(f.project, 'config', 'core.fsmonitor', join(f.project, 'post-checkout'));
  git(f.project, 'config', 'diff.external', join(f.project, 'post-checkout'));
  git(f.project, 'config', 'filter.test.smudge', join(f.project, 'post-checkout'));
  writeFileSync(join(f.project, '.gitattributes'), '*.ts filter=test\n');
  const result = await f.dispatch({ constraints: { writeMode: 'worktree', requiresWorktree: true } });
  assert.equal(result.status, 'completed');
  assert.equal(existsSync(marker), false);
  assert.ok((await f.actions.discard!(result.runId)).ok);
});

for (const missing of ['noSandbox', 'noApproval']) test('no dispatch without ' + missing.slice(2), async t => {
  const f = await fixture(t, { [missing]: true });
  await assert.rejects(f.dispatch());
  assert.equal(f.approvals.length, 0);
  assert.equal(f.paths.length, 0);
});

test('one-time native approval is mandatory, no re-use after rejection, disabled prompts or read-only parent', async t => {
  const f = await fixture(t);
  f.hooks.decide = async () => 'rejected';
  await assert.rejects(f.dispatch());
  f.hooks.decide = async () => 'cancelled';
  await assert.rejects(f.dispatch());
  f.hooks.decide = async () => 'allowed-once';
  f.owner.session.append('approval/policy', { policy: 'never' });
  await assert.rejects(f.dispatch());
  f.owner.session.append('approval/policy', { policy: 'ask' });
  f.mode('read-only');
  await assert.rejects(f.dispatch());
  assert.equal(f.approvals.length, 2);
  assert.equal(f.paths.length, 0);
  assert.equal(f.local.tracker.list().length, 0);
  assert.equal(git(f.project, 'status', '--porcelain'), '');
});

test('a changed target during approval, or a replaced checkout before submission, sends no prompt', async t => {
  const f = await fixture(t);
  const path = join(f.project, file);
  f.hooks.decide = async () => {
    renameSync(path, path + '.old');
    writeFileSync(path, before);
    return 'allowed-once';
  };
  await assert.rejects(f.dispatch());
  assert.equal(f.local.tracker.list().length, 0);
  f.hooks.decide = async () => 'allowed-once';
  f.hooks.beforeSend = async cwd => {
    renameSync(cwd, cwd + '-original');
    symlinkSync(f.project, cwd);
  };
  await assert.rejects(f.dispatch());
  assert.equal(f.prompts.length, 0);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('reject malformed, duplicate, oversize, no-op and out-of-scope suggestions without changing checkout bytes', async t => {
  const f = await fixture(t);
  const marker = join(f.host.directory, 'untrusted');
  for (const response of ['Done!', 'git apply patch', 'touch ' + marker, 'diff --git a/src/hello.ts b/src/hello.ts',
    JSON.stringify({ path: file, content: after, command: 'touch ' + marker }),
    '{"path":"../file.ts","path":"src/hello.ts","content":"hijack"}',
    JSON.stringify({ path: '.git/config', content: after }), JSON.stringify({ path: 'src/other.ts', content: after }),
    ...[before, '', '\x00', '\ud800', 'x'.repeat(16 * 1024 + 1)].map(content => JSON.stringify({ path: file, content })),
  ]) {
    f.hooks.respond = async () => response;
    await assert.rejects(f.dispatch());
    const cwd = f.paths.at(-1)!;
    assert.equal(readFileSync(join(cwd, file), 'utf8'), before);
    assert.equal(git(cwd, 'diff'), '');
    const run = f.local.tracker.list().find(r => r.cwd === cwd)!;
    assert.equal(run.phase, 'failed');
    assert.equal(run.evidence?.changedFiles, undefined);
    assert.ok((await f.actions.discard!(run.runId)).ok);
  }
  assert.equal(existsSync(marker), false);
  assert.equal(git(f.project, 'status', '--porcelain'), '');
});

for (const kind of ['sandbox', 'approval', 'routing', 'workspace', 'guard', 'owner', 'source', 'source-parent', 'worktree', 'parent', 'file',
  'directory-link', 'file-link', 'hardlink', 'gitfile', 'registration', 'extra-file']) {
  test('revocation or replacement during inference blocks a valid proposal — ' + kind, async t => {
    const f = await fixture(t);
    const source = join(f.project, file);
    f.hooks.respond = async cwd => {
      const target = join(cwd, file);
      switch (kind) {
        case 'sandbox':
          f.mode('read-only');
          f.mode('workspace-write');
          break;
        case 'approval': f.owner.session.append('approval/policy', { policy: 'never' }); break;
        case 'routing': f.change({ writePolicy: 'read-only' }); break;
        case 'workspace': f.owner.session.append('workspace-root/change', { cwd: f.host.directory }); break;
        case 'guard': f.host.ctx.tools.guard(exec => exec.name === 'local_agent_delegate' ? 'withdrawn' : undefined); break;
        case 'owner': f.host.ctx.emit('agent/disposed', { agent: f.owner } as never); break;
        case 'source': writeFileSync(source, 'changed'); break;
        case 'source-parent': renameSync(join(f.project, 'src'), join(f.project, 'old'));
          mkdirSync(join(f.project, 'src')); renameSync(join(f.project, 'old/hello.ts'), source); break;
        case 'worktree': renameSync(cwd, cwd + '-old'); symlinkSync(f.project, cwd); break;
        case 'parent': renameSync(join(cwd, 'src'), join(cwd, 'saved')); mkdirSync(join(cwd, 'src'));
          renameSync(join(cwd, 'saved/hello.ts'), target); break;
        case 'file': unlinkSync(target); writeFileSync(target, before); break;
        case 'directory-link': rmSync(join(cwd, 'src'), { recursive: true }); symlinkSync(join(f.project, 'src'), join(cwd, 'src')); break;
        case 'file-link': unlinkSync(target); symlinkSync(source, target); break;
        case 'hardlink': unlinkSync(target); linkSync(source, target); break;
        case 'gitfile': writeFileSync(join(cwd, '.git'), 'gitdir: ' + join(f.project, '.git')); break;
        case 'registration': writeFileSync(join(cwd, '../store.git/worktrees/checkout/gitdir'), join(f.project, '.git')); break;
        case 'extra-file': writeFileSync(join(cwd, 'injected'), 'keep'); break;
      }
      return answer;
    };
    await assert.rejects(f.dispatch());
    assert.equal(f.prompts.length, 1);
    assert.equal(readFileSync(source, 'utf8'), kind === 'source' ? 'changed' : before);
    assert.equal(readFileSync(join(f.paths[0]!, file), 'utf8'), before);
    assert.equal(f.local.tracker.list()[0]?.evidence?.changedFiles, undefined);
  });
}

test('late valid adapter result after user cancellation cannot reach host write', async t => {
  const f = await fixture(t);
  const pending = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  f.hooks.respond = async () => { started.resolve(); return pending.promise; };
  const result = await f.dispatch({ run_in_background: true });
  assert.equal(result.status, 'background');
  await started.promise;
  const { runId } = result;
  assert.equal((await f.tool('local_agent_cancel', { run_id: runId, turn: 1 })).status, 'requested');
  pending.resolve(answer);
  for (let i = 0; i < 100 && !f.local.tracker.turnResult(runId, 1); i++) await delay(5);
  assert.equal(f.local.tracker.turnResult(runId, 1)?.status, 'killed');
  assert.equal(readFileSync(join(f.paths[0]!, file), 'utf8'), before);
  assert.ok((await f.actions.discard!(runId)).ok);
});

test('expired host deadline blocks even an adapter returning a successful late answer', async t => {
  const f = await fixture(t);
  const now = performance.now.bind(performance);
  const clock = t.mock.method(performance, 'now', now);
  f.hooks.respond = async () => {
    clock.mock.mockImplementation(() => now() + 100_000_000);
    return answer;
  };
  await assert.rejects(f.dispatch(), /opencode_timeout/);
  assert.equal(f.prompts.length, 1);
  assert.equal(readFileSync(join(f.paths[0]!, file), 'utf8'), before);
});

test('tampered checkout fails closed for diff and user discard, preserving the unrelated directory', async t => {
  const f = await fixture(t);
  const { runId } = await f.dispatch();
  const cwd = f.paths[0]!;
  renameSync(cwd, cwd + '-moved');
  symlinkSync(f.project, cwd);
  assert.equal((await f.actions.diff!(runId)).ok, false);
  assert.equal((await f.actions.discard!(runId)).ok, false);
  assert.equal(readFileSync(join(f.project, file), 'utf8'), before);
  assert.equal(readFileSync(join(cwd + '-moved', file), 'utf8'), after);
});

test('proposal projection only copies the approved bytes, including with other eligible files nearby', async t => {
  const f = await fixture(t);
  const root = await open(f.project);
  const digest = createHash('sha256').update(before).digest('hex');
  const dest = () => mkdtempSync(join(f.host.directory, 'projection-'));
  const output = dest();
  try {
    const proposal = { path: file, sha256: digest };
    await projectWorkspace(root, output, f.host.signals.signal, proposal);
    assert.deepEqual(readdirSync(output, { recursive: true }), ['src', file]);
    writeFileSync(join(f.project, file), 'changed');
    await assert.rejects(projectWorkspace(root, dest(), f.host.signals.signal, proposal));
    unlinkSync(join(f.project, file));
    await assert.rejects(projectWorkspace(root, dest(), f.host.signals.signal, proposal));
  } finally { await root.close(); }
});

test('reject redirected Git metadata and unsupported packed objects before any approval', async t => {
  const f = await fixture(t);
  const ref = join(f.project, '.git/refs/heads/main');
  const saved = join(f.host.directory, 'saved-ref');
  renameSync(ref, saved);
  symlinkSync(saved, ref);
  await assert.rejects(f.dispatch());
  unlinkSync(ref);
  renameSync(saved, ref);
  git(f.project, 'repack', '-ad');
  await assert.rejects(f.dispatch());
  assert.equal(f.approvals.length, 0);
  assert.equal(f.paths.length, 0);
  assert.equal(git(f.project, 'status', '--porcelain'), '');
});

test('cancel a pending native approval even when its answer arrives late', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const pending = Promise.withResolvers<string>();
  const deciding = Promise.withResolvers<void>();
  f.hooks.decide = () => { deciding.resolve(); return pending.promise; };
  const cancel = new AbortController();
  const denied = assert.rejects(f.dispatch({}, true, cancel.signal));
  await deciding.promise;
  cancel.abort();
  await denied;
  pending.resolve('allowed-once');
  await delay(5);
  assert.equal(f.paths.length, 0);
  assert.equal(f.local.tracker.list().length, 0);
});

test('background round returns evidence on the same turn, each new edit requires new permission', async t => {
  const f = await fixture(t);
  const first = await f.dispatch({ run_in_background: true });
  assert.equal(first.status, 'background');
  for (let i = 0; i < 100 && !f.local.tracker.turnResult(first.runId, 1); i++) await delay(5);
  assert.equal((await f.tool('local_agent_result', { run_id: first.runId, turn: 1 })).status, 'completed');
  const run = f.local.tracker.get(first.runId)!;
  assert.deepEqual(run.evidence?.changedFiles, [file]);
  await f.owner.whenIdle();
  if (f.host.ctx.agents.turnBoundaryOf(f.owner.session).openTurnStartSeq === null) f.owner.session.append("turn/start", {turn: 2});
  f.hooks.decide = async () => 'rejected';
  await assert.rejects(f.dispatch());
  assert.equal(f.approvals.length, 2);
  assert.equal(f.prompts.length, 1);
  assert.ok((await f.actions.discard!(first.runId)).ok);
});

test('single-file edit still works on big-pickle with catalog variants and stays denied on dynamic free models', async t => {
  const f = await fixture(t);
  await assert.rejects(f.dispatch({ model: 'opencode/new-3.5' }), /opencode_denied/);
  const ok = await f.dispatch();
  assert.equal(ok.status, 'completed');
  assert.ok((await f.actions.discard!(ok.runId)).ok);
});
