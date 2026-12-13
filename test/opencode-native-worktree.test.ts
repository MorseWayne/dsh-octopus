import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { applySmartMerge, inspectRootMerge, getLocalAgentWorktreeDiff, getLocalAgentWorktreeFileDiff, prepareSmartMerge,
  removeIntegratedWorktree, scanWorktreeStorage, verifyRootMerge } from '../src/adapter/dsh/local-agent-worktree.ts';
import { withDirectWorkspace } from '../src/adapter/dsh/opencode-direct-workspace.ts';
import { nativeJournalPath, withNativeWorkspace } from '../src/adapter/dsh/opencode-native-worktree.ts';
import { nativeCompletion } from '../src/adapter/engines/opencode/native-provider.ts';
import { parseModelMetadata } from '../src/adapter/engines/opencode/catalog.ts';
import { catalogRow } from './fixtures/opencode-catalog.ts';
import { stageNativeState } from '../src/adapter/engines/opencode/native-state.ts';
import { sandboxSession, type SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { createDefaultLocalAgentsConfig, parseLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { NativeHarness } from './helpers.ts';

const model = 'opencode/big-pickle';
const files = ['left.js', 'right.js'];
const base = 'export const label = "before";\n';
const after = 'export const label = "after";\n';
const task = { category: 'deep', description: 'Edit two files', prompt: 'Edit both labels and check the result.',
  run_in_background: false };

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8',
    env: { PATH: '/usr/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return stdout.trim();
}

async function fixture(t: TestContext, realNative = false) {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  let router: TeamRouter | undefined;
  t.after(async () => { await router?.stop(); await host.close(); });
  const project = join(host.directory, 'project'), stateDir = join(host.directory, 'state');
  mkdirSync(project);
  mkdirSync(stateDir, { mode: 0o700 });
  for (const file of files) writeFileSync(join(project, file), base);
  writeFileSync(join(project, '.env'), 'FIXTURE_ONLY_PRIVATE');
  writeFileSync(join(project, 'opencode.json'), '{}');
  const verify = `const fs=require('fs');for(const name of ['left.js','right.js']){if(!fs.readFileSync(name,'utf8').includes('after'))throw Error(name)};console.log('verified-both-edits')`;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { test: `node -e "${verify}"` } }));
  await git(project, 'init', '--template=', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'base');
  const policy = { mode: 'workspace-write', workspaceRoot: project };
  host.fibers.push(await host.ctx.plugin(ctx => ctx.provide('sandboxPolicy', { resolve: () => policy } as never)));
  const routing = createDefaultRoutingConfig();
  const config = routing.localAgents = createDefaultLocalAgentsConfig();
  config.writePolicy = 'worktree';
  config.agents.opencode = { enabled: true,
    command: realNative ? (process.env.OPENCODE_SMOKE_BIN || join(homedir(), '.opencode/bin/opencode')) : process.execPath };
  const actual = realNative ? offlineRelay() : undefined;
  const saved = createVolatile(routing);
  const update = () => {
    updateVolatile(saved, createVolatile(routing));
    host.ctx.emit('loader/volatile-update', [['routing']]);
  };
  const seen: Array<{ path?: string; thread?: string; data?: string }> = [];
  let hook: (input: SandboxSession) => Promise<void> = async () => {};
  const peer = async (input: SandboxSession) => {
    const output = { version: '2.5.1', models: [{ id: model, label: 'Big Pickle', efforts: [] }],
      thread: 'native-fixture-thread', declared: { loadSession: true, resume: false, httpMcp: false, image: false, fork: false },
      mcpReady: false, answer: input.prompt ? 'Checked the fixture.' : '',
      resumedVia: input.thread ? 'load' as const : undefined };
    if (!input.prompt) return actual ? sandboxSession(input) : { ...output, keylessCatalog: parseModelMetadata([{
      ...catalogRow('big-pickle'), package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://opencode.ai/inference/openai/v1', apiKey: 'public' }, capabilities: { tools: true },
    }], 'keyless') };
    const path = input.nativeWorkspace;
    seen.push({ path, thread: input.thread, data: input.dataDir });
    assert.equal(input.identity, undefined);
    assert.equal(input.mcp, undefined);
    if (actual && path) return sandboxSession(input, actual.relay);
    for (const hidden of ['.git', '.env', 'opencode.json']) if (path) assert.equal(existsSync(join(path, hidden)), false);
    await input.onSession!(output.thread);
    input.checkWorkspace!();
    await hook(input);
    if (path) writeFileSync(join(input.dataDir!, 'opencode.db'), input.thread ? 'candidate resume DB' : 'candidate initial DB');
    return output;
  };
  router = new TeamRouter(host.ctx, { routing: saved, stateDir } as never);
  const local = router.localAgents;
  const adapter = createOpenCodeAdapter(stateDir, peer);
  for (const id of ['agy', 'codex']) t.mock.method(local.adapterRegistry.get(id), 'probe',
    async () => ({ id, enabled: false, available: false, models: [] }));
  t.mock.method(local.adapterRegistry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(local.adapterRegistry.get('opencode'), 'executeTurn', adapter.executeTurn);
  await router.start();
  const owner = await host.lead();
  owner.session.append('workspace-root/change', { cwd: project });
  owner.session.append('turn/start', { turn: 1 });
  let sequence = 0;
  const dispatch = async (args: object, signal = host.signals.signal) => {
    const result = (await host.ctx.tools.execute({
      agent: owner, signal, toolStep: ToolStep.capture(host.ctx.tools, owner),
      calls: [{ type: 'tool-call', name: 'local_agent_delegate', id: ToolCallId('native-' + ++sequence),
        arguments: JSON.stringify({ ...task, ...args }) }],
    })).results[0]!.result;
    if (result.isError) throw new Error(result.error.message);
    return result.value as { status: string; runId: string; threadId?: string; turn: number };
  };
  return { project, stateDir, policy, routing, config, update, local, seen, dispatch, owner, actual,
    setHook(fn: typeof hook) { hook = fn; },
    enable() { config.agents.opencode!.nativeWrite = true; update(); } };
}

test('OpenCode native write defaults off and saved opt-in preserves read-only and account fences', async t => {
  const f = await fixture(t);
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /read.only|worktree|兼容|模型/i);
  assert.equal(f.seen.length, 0);
  f.enable();
  assert.equal(parseLocalAgentsConfig(f.config).agents.opencode?.nativeWrite, true);
  assert.throws(() => parseLocalAgentsConfig({ agents: { codex: { enabled: true, nativeWrite: true } } }), /nativeWrite/);
  f.policy.mode = 'read-only';
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /parent write policy/);
  assert.equal((await f.dispatch({ agent: 'opencode', worktree: false })).status, 'completed');
  assert.equal(f.seen.at(-1)?.path, undefined);
  f.policy.mode = 'workspace-write';
  f.config.writePolicy = 'workspace-write';
  f.update();
  await assert.rejects(f.dispatch({ agent: 'opencode' }));
  f.config.writePolicy = 'worktree';
  f.update();
  await assert.rejects(f.dispatch({ agent: 'opencode', accountId: 'oc-' + '1'.repeat(32) }));
  await assert.rejects(f.dispatch({ agent: 'opencode', worktree: true, editPaths: files }), /editPaths|opencode_denied/);
});

test('ordinary native dispatch publishes actual multi-file changes, resumes and feeds Smart Merge checks', async t => {
  const f = await fixture(t);
  f.enable();
  f.setHook(async input => {
    assert.ok(input.nativeWorkspace);
    if (input.thread) assert.equal(readFileSync(join(input.nativeWorkspace, files[1]!), 'utf8'), after);
    for (const file of files) writeFileSync(join(input.nativeWorkspace, file), after);
    if (input.thread) writeFileSync(join(input.nativeWorkspace, files[1]!), after + '// resumed\n');
  });
  f.routing.scenarioRoutes = { deep: { primary: { channel: 'local', agent: 'opencode', model } } };
  f.update();
  const first = await f.dispatch({});
  assert.equal(first.status, 'completed');
  const firstRun = f.local.tracker.get(first.runId)!;
  assert.equal(firstRun.worktree?.openCodeNative, true);
  assert.deepEqual(firstRun.evidence?.changedFiles, files);
  const resumed = await f.dispatch({ agent: 'opencode', resume_run_id: first.runId, prompt: 'Continue' });
  assert.equal(resumed.runId, first.runId);
  assert.equal(resumed.turn, 2);
  const latest = f.local.tracker.get(first.runId)!;
  const worktree = latest.worktree!;
  assert.equal(worktree.path, firstRun.worktree?.path);
  assert.equal(f.seen.length, 2);
  assert.equal(f.seen[1]?.thread, latest.threadId);
  assert.ok(f.seen.every(entry => !entry.path || !existsSync(entry.path)));
  assert.deepEqual(latest.evidence?.changedFiles, files);
  assert.ok(files.every(file => readFileSync(join(f.project, file), 'utf8') === base));
  const review = await inspectRootMerge(worktree);
  assert.deepEqual(review.changedPaths, files);
  const checked = await verifyRootMerge([{ worktree, snapshot: review.snapshot }], new AbortController().signal, {
    run: async (checkout, args, script) => {
      assert.equal(script, 'test');
      assert.equal(existsSync(join(checkout, '.git')), false);
      assert.equal(existsSync(join(checkout, '.env')), false);
      assert.ok(args.includes('--unshare-net') && !args.includes(join(f.project, 'node_modules')));
      assert.equal(readFileSync(join(checkout, files[1]!), 'utf8'), after + '// resumed\n');
      return { status: 'passed', output: 'Synthetic check runner' };
    },
  });
  assert.equal(checked.checks[0]?.status, 'passed');
  assert.deepEqual((await git(f.project, 'diff', '--name-only', checked.main, checked.commit)).split('\n'), files);
  assert.equal(await git(f.project, 'rev-parse', 'HEAD'), checked.main);
  f.config.agents.opencode!.nativeWrite = false;
  f.update();
  await assert.rejects(f.dispatch({ agent: 'opencode', resume_run_id: first.runId, prompt: 'Denied follow-up' }));
  const prepared = await prepareSmartMerge(worktree);
  await assert.rejects(applySmartMerge(worktree, prepared, checked.main, () => {}, undefined, checked.commit), /Smart Merge/);
  const manual = await f.local.routeActions().merge!(first.runId);
  assert.equal(manual.ok, false);
  if (!manual.ok) assert.match(manual.error, /Smart Merge/);
  assert.equal(readFileSync(join(f.project, files[1]!), 'utf8'), base);
});

test('unsafe output and cancellation discard the copy without publishing files', async t => {
  const f = await fixture(t);
  f.enable();
  const cancelled = new AbortController();
  f.setHook(async input => {
    const path = input.nativeWorkspace!;
    writeFileSync(join(path, files[0]!), after);
    cancelled.abort(new Error('fixture cancelled'));
  });
  await assert.rejects(f.dispatch({ agent: 'opencode' }, cancelled.signal));
  const run = f.local.tracker.list().find(item => item.worktree?.openCodeNative)!;
  const worktree = run.worktree!;
  assert.equal(run.phase, 'killed');
  assert.equal(readFileSync(join(worktree.path, files[0]!), 'utf8'), base);
  assert.ok(f.seen.every(entry => !entry.path || !existsSync(entry.path)));
  const signal = new AbortController().signal;
  const check = () => {};
  await assert.rejects(withNativeWorkspace(worktree, f.stateDir, signal, check, async path => {
    writeFileSync(join(path, files[0]!), after);
    symlinkSync(f.project, join(path, 'escape'));
  }), /link or special/);
  assert.equal(readFileSync(join(worktree.path, files[0]!), 'utf8'), base);
  linkSync(join(worktree.path, files[0]!), join(worktree.path, 'hardlink'));
  await assert.rejects(withNativeWorkspace(worktree, f.stateDir, signal, check, async () => assert.fail('unsafe input reached peer')),
    /link or special/);
  unlinkSync(join(worktree.path, 'hardlink'));
  assert.ok(readdirSync(f.stateDir).every(name => !name.startsWith('native-')));
});

test('native relay accepts only text for the pinned anonymous model', () => {
  const valid = Buffer.from(JSON.stringify({ model: 'big-pickle', messages: [{ role: 'user', content: 'fixture' }], stream: true }));
  assert.deepEqual(nativeCompletion(valid, model), valid);
  assert.throws(() => nativeCompletion(valid, 'other/model'), /invalid native completion/);
  assert.throws(() => nativeCompletion(Buffer.from(JSON.stringify({
    model: 'big-pickle', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'https://invalid.example' }] }],
  })), model), /invalid native completion/);
});

test('native session state checkpoints only validated staged bytes and reopens them on resume', async t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-native-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = join(root, 'store'), initial = join(root, 'first'), next = join(root, 'second');
  for (const path of [storage, initial, next]) mkdirSync(path);
  const first = await stageNativeState(initial, storage, false);
  const database = new DatabaseSync(join(first.data, 'opencode.db'));
  database.exec("PRAGMA journal_mode=WAL; CREATE TABLE thread (id TEXT); INSERT INTO thread VALUES ('native')");
  database.close();
  const signal = new AbortController().signal;
  await first.commit(signal, () => {});
  const copy = await stageNativeState(next, storage, true);
  const resumed = new DatabaseSync(join(copy.data, 'opencode.db'), { readOnly: true });
  assert.equal(resumed.prepare('SELECT id FROM thread').get()?.id, 'native');
  resumed.close();
  const saved = readFileSync(join(storage, 'opencode.db'));
  rmSync(join(copy.data, 'opencode.db-wal'), { force: true });
  symlinkSync(join(storage, 'opencode.db'), join(copy.data, 'opencode.db-wal'));
  await assert.rejects(copy.commit(signal, () => {}), /Invalid native session database component/);
  assert.deepEqual(readFileSync(join(storage, 'opencode.db')), saved);
});

/** Injected only at test composition. No model or network destination override is available in saved routing. */
function offlineRelay() {
  const observed: string[] = [];
  const proof = 'native-offline-command-passed';
  const calls = [
    ...files.map(file => ['edit', { path: '/workspace/' + file, oldString: base.trim(), newString: after.trim() }] as const),
    ['shell', {
      command: [
        'test ! -e /workspace/.git', 'test ! -e /home/agent/.config/opencode/auth.json', 'test ! -e /workspace/.env',
        ...files.map(file => `grep -Fx '${after.trim()}' ${file}`),
        "printf '%s%s\\n' native-offline-command- passed",
      ].join(' && '), workdir: '/workspace', timeout: 5000,
    }] as const,
  ];
  return { observed, proof, async relay(directory: string, modelId: string, signal: AbortSignal, check: () => void) {
    const fd = await open(directory);
    const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
      try {
        signal.throwIfAborted();
        check();
        assert.equal(req.url, '/zen/v1/chat/completions');
        assert.equal(req.method, 'POST');
        let raw = '';
        for await (const part of req) {
          raw += part;
          assert.ok(raw.length <= 1024 * 1024);
        }
        const body = JSON.parse(nativeCompletion(Buffer.from(raw), modelId).toString());
        const names = (body.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);
        const results = body.messages.filter((message: { role: string }) => message.role === 'tool');
        let delta: Record<string, unknown> = { role: 'assistant', content: 'Offline acceptance' };
        let finish = 'stop';
        if (names.includes('edit') && names.includes('shell')) {
          const index = results.length;
          assert.deepEqual(results.map((row: { tool_call_id: string }) => row.tool_call_id),
            Array.from({ length: index }, (_, i) => 'call_native_' + i));
          if (index < calls.length) {
            assert.equal(index, observed.length);
            const [name, args] = calls[index]!;
            observed.push(name);
            finish = 'tool_calls';
            delta = { role: 'assistant', tool_calls: [{
              id: 'call_native_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
            }] };
          } else {
            assert.equal(index, calls.length);
            assert.ok(JSON.stringify(results.at(-1)?.content).includes(proof), 'Native shell proof absent');
            delta.content = proof;
          }
        }
        const metadata = { id: 'chatcmpl-native-offline', model: body.model, created: 1_700_000_000 };
        if (body.stream) {
          const callList = delta.tool_calls as object[] | undefined;
          if (callList) delta.tool_calls = callList.map((call, index) => ({ ...call, index }));
          const base = { ...metadata, object: 'chat.completion.chunk' };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end([
            { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
          ].map(row => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n');
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ...metadata, object: 'chat.completion',
            choices: [{ index: 0, message: delta, finish_reason: finish }] }));
        }
      } catch (error) {
        observed.push(String(error).slice(0, 200));
        res.writeHead(400).end();
      }
    });
    try {
      await new Promise<void>((yes, no) => {
        server.once('error', no);
        server.listen('/proc/self/fd/' + fd.fd + '/provider.sock', yes);
      });
    } catch (error) { await fd.close(); throw error; }
    return async () => {
      try {
        await new Promise<void>(yes => { server.close(() => yes()); server.closeAllConnections(); });
      } finally { await fd.close(); }
    };
  } };
}

test('real 2.5.1 native production sandbox with an offline model fixture', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 90_000,
}, async t => {
  const f = await fixture(t, true);
  f.enable();
  let result;
  try { result = await f.dispatch({ agent: 'opencode', model: 'opencode/flint-40b-free' }); }
  catch (error) { throw new Error('Offline production sandbox failed: ' + f.actual!.observed.join(', '), { cause: error }); }
  assert.equal(result.status, 'completed');
  assert.deepEqual(f.actual!.observed, ['edit', 'edit', 'shell']);
  const run = f.local.tracker.get(result.runId)!;
  assert.equal(f.local.tracker.turnResult(result.runId, 1)?.response, f.actual!.proof);
  assert.deepEqual(run.evidence?.changedFiles, files);
  const review = await inspectRootMerge(run.worktree!);
  assert.deepEqual(review.changedPaths, files);
  const plan = await verifyRootMerge([{ worktree: run.worktree!, snapshot: review.snapshot }], t.signal);
  assert.deepEqual(plan.checks.map(check => [check.script, check.status]), [['test', 'passed']], JSON.stringify(plan.checks));
  assert.match(plan.checks[0]!.output, /\nverified-both-edits$/);
  for (const file of files) {
    assert.equal(readFileSync(join(run.worktree!.path, file), 'utf8'), after);
    assert.equal(readFileSync(join(f.project, file), 'utf8'), base);
  }
});

test('direct write is separately opt-in, honors strict read-only and publishes only verified changes', async t => {
  const f = await fixture(t);
  f.config.writePolicy = 'workspace-write';
  f.enable(); // The worktree grant gives no direct-write access.
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /model|read.only|worktree/i);
  assert.equal((await f.dispatch({ agent: 'opencode', constraints: { requiresStrictReadOnly: true } })).status, 'completed');
  assert.equal(f.seen.at(-1)?.path, undefined);
  f.config.agents.opencode!.directWrite = true;
  f.update();
  assert.equal(parseLocalAgentsConfig(f.config).agents.opencode?.directWrite, true);
  const originalMode = statSync(f.project).mode & 0o777;
  try {
    chmodSync(f.project, 0o775);
    const preview = await f.local.previewRoute({ agent: 'opencode', category: 'deep' });
    assert.equal(preview.ok, false);
    if (!preview.ok) assert.match(preview.error, /isolated worktree instead/);
    await assert.rejects(f.dispatch({ agent: 'opencode' }), /isolated worktree instead/);
    assert.equal(f.seen.length, 1, 'group-writable checkout must not reach the CLI');
  } finally { chmodSync(f.project, originalMode); }
  assert.throws(() => parseLocalAgentsConfig({ agents: { codex: { enabled: true, directWrite: true } } }), /directWrite/);
  f.policy.mode = 'read-only';
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /parent write policy/);
  assert.equal((await f.dispatch({ agent: 'opencode', constraints: { requiresStrictReadOnly: true } })).status, 'completed');
  assert.equal(f.seen.at(-1)?.path, undefined);
  f.policy.mode = 'workspace-write';
  const src = join(f.project, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'keep.js'), base);
  writeFileSync(join(f.project, '.gitignore'), 'ignored.js\nsrc/rejected.js\n');
  await git(f.project, 'add', '.');
  await git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'seed tracked parent');
  writeFileSync(join(f.project, 'ignored.js'), 'ignored fixture');
  writeFileSync(join(f.project, 'untracked.js'), 'untracked fixture');
  writeFileSync(join(f.project, files[1]!), 'staged fixture');
  await git(f.project, 'add', files[1]!);
  writeFileSync(join(f.project, files[1]!), 'dirty fixture');
  const head = await git(f.project, 'rev-parse', 'HEAD');
  const index = readFileSync(join(f.project, '.git/index'));
  f.setHook(async input => {
    assert.ok(input.nativeWorkspace);
    assert.deepEqual(readdirSync(input.nativeWorkspace).sort(), ['left.js', 'src']);
    writeFileSync(join(input.nativeWorkspace, files[0]!), after);
    writeFileSync(join(input.nativeWorkspace, 'src/new.js'), after, { mode: 0o644 });
  });
  f.routing.scenarioRoutes = { deep: { primary: { channel: 'local', agent: 'opencode', model } } };
  f.update();
  const result = await f.dispatch({});
  assert.equal(result.status, 'completed');
  const run = f.local.tracker.get(result.runId)!;
  assert.equal(run.evidence?.writeBoundary, 'workspace-write');
  assert.deepEqual(run.evidence?.changedFiles, ['left.js', 'src/new.js']);
  assert.equal(run.worktree, undefined);
  assert.equal(run.threadId, undefined);
  assert.equal(readFileSync(join(f.project, files[0]!), 'utf8'), after);
  assert.equal(readFileSync(join(f.project, 'src/new.js'), 'utf8'), after);
  assert.equal(readFileSync(join(f.project, files[1]!), 'utf8'), 'dirty fixture');
  assert.equal(readFileSync(join(f.project, 'ignored.js'), 'utf8'), 'ignored fixture');
  assert.equal(readFileSync(join(f.project, 'untracked.js'), 'utf8'), 'untracked fixture');
  assert.deepEqual(readFileSync(join(f.project, '.git/index')), index);
  assert.equal(await git(f.project, 'rev-parse', 'HEAD'), head);
  assert.ok(f.seen.every(entry => !entry.path || !existsSync(entry.path)));
  await assert.rejects(f.dispatch({ agent: 'opencode', resume_run_id: result.runId }), /new task/);
});

test('direct publication rejects conflicting changes, scope violations, active Git, revocation and cancellation', async t => {
  const f = await fixture(t);
  f.config.writePolicy = 'workspace-write';
  f.config.agents.opencode!.directWrite = true;
  f.update();
  const file = join(f.project, files[0]!);
  const second = join(f.project, files[1]!);
  const stageEdit = (input: SandboxSession) => {
    writeFileSync(join(input.nativeWorkspace!, files[0]!), after);
    writeFileSync(join(input.nativeWorkspace!, files[1]!), after);
  };
  f.setHook(async input => {
    stageEdit(input);
    writeFileSync(file, 'concurrent user edit');
  });
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /publication target changed/);
  assert.equal(readFileSync(file, 'utf8'), 'concurrent user edit');
  assert.equal(readFileSync(second, 'utf8'), base);
  writeFileSync(file, base);
  f.setHook(async input => {
    stageEdit(input);
    const candidate = join(input.nativeWorkspace!, files[0]!);
    chmodSync(candidate, (statSync(candidate).mode & 0o777) === 0o600 ? 0o644 : 0o600);
  });
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /permission outside/);
  f.setHook(async input => {
    stageEdit(input);
    writeFileSync(join(f.project, '.git/MERGE_HEAD'), 'active merge fixture');
  });
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /Git operation or lock/);
  unlinkSync(join(f.project, '.git/MERGE_HEAD'));
  f.setHook(async input => {
    stageEdit(input);
    f.config.agents.opencode!.directWrite = false;
    f.update();
  });
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /policy changed/);
  f.config.agents.opencode!.directWrite = true;
  f.update();
  const cancel = new AbortController();
  f.setHook(async input => {
    stageEdit(input);
    cancel.abort(new Error('direct fixture cancelled'));
  });
  await assert.rejects(f.dispatch({ agent: 'opencode' }, cancel.signal));
  assert.ok(f.local.tracker.list().some(item => item.phase === 'killed' && item.evidence?.writeBoundary === 'workspace-write'));
  assert.equal(readFileSync(file, 'utf8'), base);
  assert.equal(readFileSync(second, 'utf8'), base);
  assert.ok(f.seen.every(entry => !entry.path || !existsSync(entry.path)));
  assert.equal(existsSync(join(f.project, '.octopus-direct-publish')), false);
});

test('separate direct writers for the same checkout cannot acquire the same repository lease', async t => {
  const f = await fixture(t);
  const signal = new AbortController().signal;
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const first = withDirectWorkspace(f.project, f.stateDir, f.stateDir, signal, () => {}, async () => {
    started.resolve();
    await release.promise;
  }, () => {});
  try {
    await Promise.race([first.then(() => assert.fail('lease released too early')), started.promise]);
    await assert.rejects(withDirectWorkspace(f.project, f.stateDir, f.stateDir, signal, () => {},
      async () => assert.fail('overlapping projection'), () => {}), /opencode_busy/);
  } finally { release.resolve(); await first; }
});

test('direct publication rolls back earlier files when a concurrent edit wins halfway through', async t => {
  const f = await fixture(t);
  const left = join(f.project, files[0]!);
  const right = join(f.project, files[1]!);
  let interfered = false;
  await assert.rejects(withDirectWorkspace(f.project, f.stateDir, f.stateDir, new AbortController().signal, () => {
    if (!interfered && existsSync(left) && readFileSync(left, 'utf8') === after) {
      interfered = true;
      writeFileSync(right, 'user edit during publication');
    }
  }, async path => {
    for (const file of files) writeFileSync(join(path, file), after);
  }, () => assert.fail('a rolled-back batch must not return a publication receipt')), /publication target changed/);
  assert.ok(interfered);
  assert.equal(readFileSync(left, 'utf8'), base);
  assert.equal(readFileSync(right, 'utf8'), 'user edit during publication');
  assert.equal(existsSync(join(f.project, '.octopus-direct-publish')), false);
});

test('real 2.5.1 direct production sandbox with an offline model fixture', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 90_000,
}, async t => {
  const f = await fixture(t, true);
  f.config.writePolicy = 'workspace-write';
  f.config.agents.opencode!.directWrite = true;
  f.update();
  const index = readFileSync(join(f.project, '.git/index'));
  let result;
  try { result = await f.dispatch({ agent: 'opencode' }); }
  catch (error) { throw new Error('Offline production sandbox failed: ' + f.actual!.observed.join(', '), { cause: error }); }
  assert.equal(result.status, 'completed');
  assert.deepEqual(f.actual!.observed, ['edit', 'edit', 'shell']);
  assert.deepEqual(f.local.tracker.get(result.runId)?.evidence?.changedFiles, files);
  assert.equal(f.local.tracker.turnResult(result.runId, 1)?.response, f.actual!.proof);
  assert.deepEqual(readFileSync(join(f.project, '.git/index')), index);
  for (const file of files) assert.equal(readFileSync(join(f.project, file), 'utf8'), after);
});

test('direct write refuses ignored outputs, untracked collisions, linked files and an interrupted publication', async t => {
  const f = await fixture(t);
  const src = join(f.project, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'tracked.js'), base);
  writeFileSync(join(f.project, '.gitignore'), 'src/ignored.js\n');
  await git(f.project, 'add', '.');
  await git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'seed safe parent');
  writeFileSync(join(src, 'Untracked.js'), 'untracked bytes');
  const signal = new AbortController().signal;
  const run = (execute: (path: string) => Promise<void>) => withDirectWorkspace(f.project, f.stateDir, f.stateDir, signal,
    () => {}, execute, () => assert.fail('unexpected publication'));
  await assert.rejects(run(async path => {
    writeFileSync(join(path, 'src/ignored.js'), after);
  }), /ignored/);
  await assert.rejects(run(async path => {
    writeFileSync(join(path, 'src/untracked.js'), after);
  }), /collide/);
  const target = join(f.project, 'src/tracked.js');
  linkSync(target, join(src, 'link.js'));
  await assert.rejects(run(async () => assert.fail('linked input reached CLI')), /linked/);
  unlinkSync(join(src, 'link.js'));
  unlinkSync(target);
  symlinkSync(join(f.project, '.env'), target);
  await assert.rejects(run(async () => assert.fail('symlink input reached CLI')), /linked/);
  unlinkSync(target);
  writeFileSync(target, base);
  const interrupted = join(f.project, '.octopus-direct-publish');
  mkdirSync(interrupted);
  writeFileSync(join(interrupted, 'old-0'), base);
  await assert.rejects(run(async () => assert.fail('interrupted publication reached CLI')), /interrupted .*publication/);
  assert.equal(readFileSync(join(interrupted, 'old-0'), 'utf8'), base);
  assert.equal(readFileSync(join(src, 'Untracked.js'), 'utf8'), 'untracked bytes');
  assert.equal(existsSync(join(src, 'ignored.js')), false);
});

async function newNativeRun(t: TestContext) {
  const f = await fixture(t);
  f.enable();
  const first = await f.dispatch({ agent: 'opencode' });
  return { ...f, first, worktree: f.local.tracker.get(first.runId)!.worktree! };
}

test('pure native publication rollback restores the ownership inventory', async t => {
  const f = await newNativeRun(t);
  const root = f.worktree.path;
  const left = join(root, files[0]!);
  const original = statSync(left, { bigint: true });
  let interrupted = false;
  await assert.rejects(withNativeWorkspace(f.worktree, f.stateDir, new AbortController().signal, () => {
    if (!interrupted && readFileSync(left, 'utf8') === after) {
      interrupted = true;
      throw new Error('synthetic revocation after first write');
    }
  }, async stage => {
    for (const name of files) writeFileSync(join(stage, name), after);
  }), /synthetic revocation after first write/);
  assert.ok(interrupted);
  assert.equal(statSync(left, { bigint: true }).ino, original.ino);
  assert.notEqual(statSync(left, { bigint: true }).ctimeNs, original.ctimeNs);
  for (const name of files) assert.equal(readFileSync(join(root, name), 'utf8'), base);
  assert.equal(await git(root, '--no-optional-locks', 'status', '--porcelain'), '');
  assert.equal(existsSync(nativeJournalPath(root)), false);
  assert.equal((await getLocalAgentWorktreeDiff(f.first.runId, f.worktree)).hasChanges, false);
  assert.deepEqual((await inspectRootMerge(f.worktree)).changedPaths, []);
  f.setHook(async input => writeFileSync(join(input.nativeWorkspace!, files[1]!), after));
  assert.equal((await f.dispatch({ agent: 'opencode', resume_run_id: f.first.runId })).turn, 2);
  assert.deepEqual((await inspectRootMerge(f.worktree)).changedPaths, [files[1]]);
});

test('native publication rolls back an earlier file, preserves a racing target and never overwrites a newly created path', async t => {
  const f = await newNativeRun(t);
  const root = f.worktree.path;
  const left = join(root, files[0]!);
  const newName = 'newly-created.js';
  const fresh = join(root, newName);
  await assert.rejects(withNativeWorkspace(f.worktree, f.stateDir, new AbortController().signal, () => {
    if (existsSync(nativeJournalPath(root)) && !existsSync(fresh)) writeFileSync(fresh, 'user created this first');
  }, async stage => {
    writeFileSync(join(stage, files[0]!), after);
    writeFileSync(join(stage, newName), after);
  }), /could not verify rollback/);
  assert.equal(readFileSync(left, 'utf8'), base);
  assert.equal(readFileSync(fresh, 'utf8'), 'user created this first');
  assert.ok(existsSync(nativeJournalPath(root)));
});

test('native rollback verifies untouched entries and Git before renewing ownership', async t => {
  for (const race of ['same bytes', 'hard link', 'Git index'] as const) await t.test(race, async t => {
    const f = await newNativeRun(t);
    const root = f.worktree.path;
    const left = join(root, files[0]!), right = join(root, files[1]!);
    const index = join(f.project, '.git', 'worktrees', f.first.runId, 'index');
    const otherLink = join(f.stateDir, 'user-link.js');
    await assert.rejects(withNativeWorkspace(f.worktree, f.stateDir, new AbortController().signal, () => {
      if (readFileSync(left, 'utf8') !== after) return;
      if (race === 'same bytes') writeFileSync(right, base);
      if (race === 'hard link') linkSync(right, otherLink);
      if (race === 'Git index') chmodSync(index, 0o700);
      throw new Error('synthetic revocation after first file');
    }, async stage => {
      for (const name of files) writeFileSync(join(stage, name), after);
    }), /could not verify rollback/);
    assert.equal(readFileSync(left, 'utf8'), base);
    assert.equal(readFileSync(right, 'utf8'), base);
    if (race === 'hard link') assert.equal(statSync(otherLink).ino, statSync(right).ino);
    assert.ok(existsSync(join(nativeJournalPath(root), 'previous-ownership.json')));
    await assert.rejects(inspectRootMerge(f.worktree), /interrupted publication/);
  });
});

test('pure native rollback removes only the directories created for that publication', async t => {
  const f = await newNativeRun(t);
  const added = 'new-dir/child/first.js';
  await assert.rejects(withNativeWorkspace(f.worktree, f.stateDir, new AbortController().signal, () => {
    if (existsSync(join(f.worktree.path, added))) throw new Error('synthetic revocation after creation');
  }, async stage => {
    mkdirSync(dirname(join(stage, added)), { recursive: true });
    writeFileSync(join(stage, added), after);
    writeFileSync(join(dirname(join(stage, added)), 'second.js'), after);
  }), /synthetic revocation after creation/);
  assert.equal(existsSync(join(f.worktree.path, 'new-dir')), false);
  assert.equal(existsSync(nativeJournalPath(f.worktree.path)), false);
  assert.deepEqual((await inspectRootMerge(f.worktree)).changedPaths, []);
});

test('native rollback preserves a concurrent overwrite and fences the journal', async t => {
  const f = await newNativeRun(t);
  const left = join(f.worktree.path, files[0]!);
  const right = join(f.worktree.path, files[1]!);
  let competed = false;
  await assert.rejects(withNativeWorkspace(f.worktree, f.stateDir, new AbortController().signal, () => {
    if (!competed && existsSync(left) && readFileSync(left, 'utf8') === after) {
      competed = true;
      writeFileSync(left, 'new user bytes');
      writeFileSync(right, 'different user bytes');
    }
  }, async stage => {
    for (const name of files) writeFileSync(join(stage, name), after);
  }), /incomplete rollback/);
  assert.ok(competed);
  assert.equal(readFileSync(left, 'utf8'), 'new user bytes');
  assert.equal(readFileSync(right, 'utf8'), 'different user bytes');
  assert.equal(readFileSync(join(nativeJournalPath(f.worktree.path), 'old-0'), 'utf8'), base);
  await assert.rejects(inspectRootMerge(f.worktree), /interrupted publication/);
  assert.equal((await f.local.routeActions().discard!(f.first.runId)).ok, false);
});

test('native rollback preserves a concurrent removal of a published file', async t => {
  const f = await newNativeRun(t);
  const left = join(f.worktree.path, files[0]!);
  const right = join(f.worktree.path, files[1]!);
  await assert.rejects(withNativeWorkspace(f.worktree, f.stateDir, new AbortController().signal, () => {
    if (existsSync(left) && readFileSync(left, 'utf8') === after) {
      unlinkSync(left);
      writeFileSync(right, 'concurrent edit');
    }
  }, async stage => {
    for (const name of files) writeFileSync(join(stage, name), after);
  }), /incomplete rollback/);
  assert.equal(existsSync(left), false);
  assert.equal(readFileSync(right, 'utf8'), 'concurrent edit');
  assert.equal(readFileSync(join(nativeJournalPath(f.worktree.path), 'old-0'), 'utf8'), base);
});

test('native discard and expiry require the original Git registration and keep a replacement directory', async t => {
  const f = await newNativeRun(t);
  const initial = f.worktree.path;
  const moved = initial + '-user-held';
  renameSync(initial, moved);
  mkdirSync(initial);
  writeFileSync(join(initial, 'user.txt'), 'keep replacement');
  const discard = await f.local.routeActions().discard!(f.first.runId);
  assert.equal(discard.ok, false);
  await assert.rejects(removeIntegratedWorktree(f.worktree, dirname(initial)), /replaced/);
  assert.equal(readFileSync(join(initial, 'user.txt'), 'utf8'), 'keep replacement');
  assert.equal(readFileSync(join(moved, files[0]!), 'utf8'), base);
});

test('native Git refusal leaves the registered checkout intact while a verified discard removes only its own worktree', async t => {
  await t.test('locked registration cannot trigger recursive fallback', async t => {
    const f = await newNativeRun(t);
    await git(f.project, 'worktree', 'lock', f.worktree.path);
    assert.equal((await f.local.routeActions().discard!(f.first.runId)).ok, false);
    assert.equal(readFileSync(join(f.worktree.path, files[0]!), 'utf8'), base);
    assert.match(await git(f.project, 'worktree', 'list', '--porcelain'), /locked/);
  });
  await t.test('owned dirty worktree is discarded through Git quarantine', async t => {
    const f = await fixture(t);
    f.enable();
    f.setHook(async input => writeFileSync(join(input.nativeWorkspace!, files[0]!), after));
    const first = await f.dispatch({ agent: 'opencode' });
    const info = f.local.tracker.get(first.runId)!.worktree!;
    const result = await f.local.routeActions().discard!(first.runId);
    assert.equal(result.ok, true, !result.ok ? result.error : undefined);
    assert.equal(existsSync(info.path), false);
    assert.equal(existsSync(nativeJournalPath(info.path)), false);
    assert.equal(readFileSync(join(f.project, files[0]!), 'utf8'), base);
  });
});

test('native resume and review refuse user-added files before the model receives another task', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.project, '.gitignore'), 'local-cache.js\n');
  await git(f.project, 'add', '.gitignore');
  await git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Ignore local cache');
  f.enable();
  const first = await f.dispatch({ agent: 'opencode' });
  const worktree = f.local.tracker.get(first.runId)!.worktree!;
  for (const name of ['personal.js', '.credentials', 'local-cache.js']) {
    const path = join(worktree.path, name);
    writeFileSync(path, 'synthetic private value');
    await assert.rejects(f.dispatch({ agent: 'opencode', resume_run_id: first.runId }), /outside the recorded task/);
    assert.equal(f.seen.length, 1);
    await assert.rejects(inspectRootMerge(worktree), /outside the recorded task/);
    await assert.rejects(getLocalAgentWorktreeDiff(first.runId, worktree), /outside the recorded task/);
    assert.equal((await f.local.routeActions().discard!(first.runId)).ok, false);
    assert.equal(readFileSync(path, 'utf8'), 'synthetic private value');
    unlinkSync(path);
  }
});

test('an ignored native output rejects publishing and preserves the prior native DB', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.project, '.gitignore'), 'cached.js\n');
  await git(f.project, 'add', '.gitignore');
  await git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Ignore fixture output');
  f.enable();
  const first = await f.dispatch({ agent: 'opencode' });
  const worktree = f.local.tracker.get(first.runId)!.worktree!;
  const saved = join(dirname(f.seen[0]!.data!), 'db', 'opencode.db');
  assert.equal(readFileSync(saved, 'utf8'), 'candidate initial DB');
  f.setHook(async input => {
    writeFileSync(join(input.nativeWorkspace!, 'cached.js'), 'ignored synthetic output');
    writeFileSync(join(input.nativeWorkspace!, files[0]!), after);
  });
  await assert.rejects(f.dispatch({ agent: 'opencode', resume_run_id: first.runId }), /generated an ignored file/);
  assert.equal(readFileSync(saved, 'utf8'), 'candidate initial DB');
  assert.equal(readFileSync(join(worktree.path, files[0]!), 'utf8'), base);
  assert.equal(existsSync(join(worktree.path, 'cached.js')), false);
});

test('native writeback with a failed DB rename retains first-turn recovery and fences all worktree consumers', async t => {
  const f = await fixture(t);
  f.enable();
  f.setHook(async input => {
    assert.ok(input.dataDir && input.nativeWorkspace);
    // The candidate passes validation. Only installation over the destination fails.
    mkdirSync(join(dirname(input.dataDir), 'db', 'opencode.db'));
    for (const name of files) writeFileSync(join(input.nativeWorkspace, name), after);
  });
  await assert.rejects(f.dispatch({ agent: 'opencode' }), /unsettled publication after file writeback/);
  const run = f.local.tracker.list().find(row => row.worktree?.openCodeNative)!;
  const worktree = run.worktree!;
  const journal = nativeJournalPath(worktree.path);
  const candidate = f.seen[0]!.data!;
  assert.equal(readFileSync(join(candidate, 'opencode.db'), 'utf8'), 'candidate initial DB');
  assert.equal(JSON.parse(readFileSync(join(journal, 'session.json'), 'utf8')).candidate, candidate);
  assert.equal(existsSync(join(dirname(candidate), 'session.json')), false);
  assert.equal(readFileSync(join(journal, 'old-0'), 'utf8'), base);
  for (const name of files) assert.equal(readFileSync(join(worktree.path, name), 'utf8'), after);
  const blocked = /interrupted publication/;
  await assert.rejects(f.dispatch({ agent: 'opencode', resume_run_id: run.runId }), blocked);
  await assert.rejects(inspectRootMerge(worktree), blocked);
  await assert.rejects(prepareSmartMerge(worktree), blocked);
  await assert.rejects(getLocalAgentWorktreeDiff(run.runId, worktree), blocked);
  await assert.rejects(getLocalAgentWorktreeFileDiff(run.runId, worktree, files[0]!), blocked);
  await assert.rejects(removeIntegratedWorktree(worktree, dirname(worktree.path)), blocked);
  assert.equal((await f.local.routeActions().discard!(run.runId)).ok, false);
  const storage = await scanWorktreeStorage({ baseDir: dirname(worktree.path), runs: [run], autoCleanDays: 1 });
  assert.equal(storage.items[0]?.safeToAutoClean, false);
  assert.match(storage.items[0]?.detail ?? '', blocked);
  assert.equal(f.seen.length, 1);
  assert.equal(await git(f.project, 'status', '--porcelain'), '');
});

test('a revoked native resume with no new files leaves the settled worktree reviewable', async t => {
  const f = await fixture(t);
  f.enable();
  f.setHook(async input => writeFileSync(join(input.nativeWorkspace!, files[0]!), after));
  const first = await f.dispatch({ agent: 'opencode' });
  const worktree = f.local.tracker.get(first.runId)!.worktree!;
  const saved = join(dirname(f.seen[0]!.data!), 'db', 'opencode.db');
  f.setHook(async () => { f.policy.mode = 'read-only'; });
  await assert.rejects(f.dispatch({ agent: 'opencode', resume_run_id: first.runId }), /parent write policy|authorization|denied/i);
  f.policy.mode = 'workspace-write';
  assert.equal(readFileSync(saved, 'utf8'), 'candidate initial DB');
  assert.deepEqual((await inspectRootMerge(worktree)).changedPaths, [files[0]]);
  assert.deepEqual((await getLocalAgentWorktreeDiff(first.runId, worktree)).files.map(file => file.path), [files[0]]);
  assert.equal((await f.local.routeActions().discard!(first.runId)).ok, true);
});

test('in-flight native write polls parent authorization and aborts an idle sandbox promptly', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  f.enable();
  const active = Promise.withResolvers<AbortSignal>();
  f.setHook(async input => {
    writeFileSync(join(input.nativeWorkspace!, files[0]!), after);
    active.resolve(input.signal);
    await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
    input.signal.throwIfAborted();
  });
  const pending = f.dispatch({ agent: 'opencode' });
  const rejected = assert.rejects(pending, /parent write policy/);
  const signal = await Promise.race([active.promise, pending.then(() => assert.fail('sandbox returned early'))]);
  f.policy.mode = 'read-only';
  await rejected;
  assert.ok(signal.aborted);
  const run = f.local.tracker.list().find(run => run.worktree?.openCodeNative)!;
  assert.equal(readFileSync(join(run.worktree!.path, files[0]!), 'utf8'), base);
});

test('direct write rejects case collisions within one new-file batch', async t => {
  const f = await fixture(t);
  mkdirSync(join(f.project, 'src'));
  writeFileSync(join(f.project, 'src/seed.js'), base);
  await git(f.project, 'add', 'src');
  await git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Seed directory');
  await assert.rejects(withDirectWorkspace(f.project, f.stateDir, f.stateDir, new AbortController().signal, () => {}, async stage => {
    writeFileSync(join(stage, 'src/Pair.js'), after);
    writeFileSync(join(stage, 'src/pair.js'), after);
  }, () => assert.fail('case-colliding files published')), /collide by case/);
  assert.deepEqual(readdirSync(join(f.project, 'src')), ['seed.js']);
});

test('native resume retains prior agent-created files and refuses an unsettled database generation', async t => {
  const f = await fixture(t);
  f.enable();
  f.setHook(async input => {
    const file = join(input.nativeWorkspace!, 'authored.js');
    if (input.thread) assert.equal(readFileSync(file, 'utf8'), after);
    else writeFileSync(file, after);
  });
  const first = await f.dispatch({ agent: 'opencode' });
  const worktree = f.local.tracker.get(first.runId)!.worktree!;
  const resumed = await f.dispatch({ agent: 'opencode', resume_run_id: first.runId });
  assert.equal(resumed.turn, 2);
  assert.equal(readFileSync(join(worktree.path, 'authored.js'), 'utf8'), after);
  const directory = dirname(f.seen[1]!.data!);
  writeFileSync(join(directory, 'native-unsettled'), 'synthetic interruption');
  await assert.rejects(inspectRootMerge(worktree), /unsettled publication/);
  await assert.rejects(getLocalAgentWorktreeDiff(first.runId, worktree), /unsettled publication/);
  assert.equal((await f.local.routeActions().discard!(first.runId)).ok, false);
  unlinkSync(join(directory, 'session.json')); // Older turn-one crashes could precede thread metadata.
  await assert.rejects(inspectRootMerge(worktree), /unsettled publication/);
  const another = await f.dispatch({ agent: 'opencode' });
  assert.deepEqual((await inspectRootMerge(f.local.tracker.get(another.runId)!.worktree!)).changedPaths, ['authored.js']);
  await assert.rejects(f.dispatch({ agent: 'opencode', resume_run_id: first.runId }), /unsettled publication/);
  assert.equal(f.seen.length, 3);
  assert.equal(readFileSync(join(directory, 'db', 'opencode.db'), 'utf8'), 'candidate resume DB');
});
