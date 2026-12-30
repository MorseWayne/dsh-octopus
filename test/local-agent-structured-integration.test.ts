import { NativeHarness, fixtureAgyAdapter } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { createDefaultLocalAgentsConfig, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { LocalAgentDiscovery, localAgentHostToolsRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LOCAL_AGENT_DELEGATE_TOOL, LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';

const posix = { skip: process.platform === 'win32' ? 'POSIX shebang fixture' : false };
const workspaceQuery = "find . -maxdepth 4 -not -path '*/.*' -not -path './node_modules*' -name '*turn-driver*' -o -name '*.ts' | sort";

function makeTempGitRepo(): { repo: string; worktrees: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'dtr-struct-int-'));
  const repo = join(root, 'repo');
  const worktrees = join(root, 'worktrees');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  writeFileSync(join(repo, 'README.md'), '# Repo\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  return {
    repo,
    worktrees,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeRichFakeContext(rootAgent: { id: string; session: { header: { cwd?: string } } }) {
  const included: Array<{ get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly unknown[] }> = [];
  const textOut = {
    schema: { type: 'string' } as const,
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  };
  const hostTools = [
    defineTool({
      name: 'mnemon_recall',
      description: 'Search read-only Mnemon memory spaces.',
      parameters: { query: { type: 'string', required: true } },
      output: textOut,
      execute: async (args) => `recalled:${String((args as { query?: unknown }).query)}`,
    }),
    defineTool({
      name: 'mnemon_remember',
      description: 'Write durable memory (must never be shared to subagents).',
      parameters: { fact: { type: 'string' } },
      output: textOut,
      execute: async () => 'forbidden',
    }),
    defineTool({
      name: 'skill',
      description: 'Load a DSH skill body on demand.',
      parameters: { name: { type: 'string', required: true } },
      output: textOut,
      execute: async (args) => `skill:${String((args as { name?: unknown }).name)}`,
    }),
    defineTool({
      name: 'cordis_inspect',
      description: 'Inspect Cordis plugin fiber graph.',
      parameters: {},
      output: textOut,
      execute: async () => 'cordis-ok',
    }),
    defineTool({
      name: 'mcp__github__get_issue',
      description: 'Fetch a GitHub issue via user MCP.',
      parameters: { id: { type: 'integer' } },
      output: textOut,
      execute: async () => 'issue-42',
    }),
    defineTool({
      name: 'subagent',
      description: 'Spawn DSH subagent (must be blocked from bridge).',
      parameters: {},
      output: textOut,
      execute: async () => 'blocked',
    }),
  ];

  const ctx = {
    agents: {
      get: (id: unknown) => (String(id) === rootAgent.id ? rootAgent : undefined),
      list: () => [rootAgent],
    },
    logger: { warn: () => {}, info: () => {} },
    effect: () => () => {},
    get: (serviceName: string) => {
      if (serviceName === 'skills') {
        return {
          list: async () => [
            { name: 'dsh-plugin-dev', description: 'Guidelines for DSH Cordis plugins', invocation: { modelInvocable: true, userInvocable: true } },
          ],
        };
      }
      return undefined;
    },
    tools: {
      include: (reg: { get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly unknown[] }) => {
        included.push(reg);
        return () => {};
      },
      getRegistration: (name: string) => hostTools.find(t => t.name === name),
      getAll: () => hostTools,
    },
  };

  const getRegisteredTool = (name: string) => {
    for (const reg of included) {
      const def = reg.get(name, rootAgent) as { execute: (args: Record<string, unknown>, exec: { agent: unknown; callId: string; signal: AbortSignal }) => Promise<unknown> } | undefined;
      if (def) return def;
    }
    throw new Error(`Tool ${name} not registered`);
  };

  return { ctx: ctx as never, getRegisteredTool };
}

describe('structured protocol integration: capability bridge, Fast mode, live steer & preflight', () => {
  test('host-tools route exposes classified shareable tools and excludes Mnemon writes & delegation recursion', async () => {
    const rootAgent = { id: 'sess-cat', session: { header: {} } };
    const { ctx } = makeRichFakeContext(rootAgent);
    const routing = createDefaultRoutingConfig();
    const tools = new LocalAgentTools(ctx, { config: () => routing, root: () => true });
    tools.install();
    tools.refresh(rootAgent as never);

    const requested: boolean[] = [];
    const route = localAgentHostToolsRoute(options => {
      requested.push(options.resolveOrigins);
      return tools.listShareableHostTools(undefined, options);
    });
    const response = await route.fetch(new Request('http://localhost/api/octopus/host-tools'));
    assert.equal(response.status, 200);
    const body = await response.json() as { tools: Array<{ name: string; sourceKind: string; preset?: string; serverName?: string }> };
    const names = body.tools.map(t => t.name);

    assert.ok(names.includes('mnemon_recall'));
    assert.ok(names.includes('skill'));
    assert.ok(names.includes('cordis_inspect'));
    assert.ok(names.includes('mcp__github__get_issue'));
    assert.ok(!names.includes('mnemon_remember'), 'Mnemon write tool must be excluded');
    assert.ok(!names.includes('subagent'), 'Delegation tool must be excluded');
    assert.ok(!names.includes('local_agent_delegate'), 'Self-delegation tool must be excluded');

    const gh = body.tools.find(t => t.name === 'mcp__github__get_issue');
    assert.equal(gh?.sourceKind, 'mcp');
    assert.equal(gh?.serverName, 'github');
    const grouped = await route.fetch(new Request('http://localhost/api/octopus/host-tools?origins=1'));
    assert.deepEqual(requested, [false, true]);
    assert.deepEqual((await grouped.json()).tools.map((tool: { name: string }) => tool.name).sort(), names.sort());
  });

  test('AGY scout and review previews require an explicit request for direct writes', async () => {
    const {ctx} = makeRichFakeContext({id:'owner', session:{header:{}}});
    const routing = createDefaultRoutingConfig();
    routing.localAgents = {...createDefaultLocalAgentsConfig(), writePolicy:'workspace-write'};
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async id => ({
      id, label:id === 'codex' ? 'Codex CLI' : 'AGY', command:id, enabled:true, available:true, signedIn:true, probedAt:1,
      models:[{id:'ready',label:'Ready',efforts:[]}],
    })});
    const tools = new LocalAgentTools(ctx, {config:() => routing, root:() => true}, {discovery});
    const missing = await tools.previewRoute({category:'deep', agent:'codex', model:'absent'});
    assert.deepEqual(missing, {ok:false,refused:true,error:'Requested model "absent" is not available on Codex CLI.'});
    const request = {category:'scout', agent:'agy'};
    for (const [args, expected] of [
      [request,'read-only'],
      [{...request, writeMode:'workspace-write'},'workspace-write'],
      [{...request, writeMode:'read-only'},'read-only'],
      [{...request, category:'code-review'},'read-only'],
    ] as const) {
      const result = await tools.previewRoute(args);
      assert.ok(result.ok);
      assert.equal(result.selection.writeBoundary,expected);
    }
  });

  test('preflight failure before worktree creation leaves zero orphan Git worktrees or branches', async () => {
    const { repo, worktrees, cleanup } = makeTempGitRepo();
    try {
      const rootAgent = { id: 'sess-pf', session: { header: { cwd: repo } } };
      const { ctx, getRegisteredTool } = makeRichFakeContext(rootAgent);
      const routing = createDefaultRoutingConfig();
      routing.localAgents = {
        ...createDefaultLocalAgentsConfig(),
        writePolicy: 'worktree',
        agents: { codex: { enabled: true, command: process.execPath }, agy: { enabled: false } },
      };
      const status: LocalAgentStatus = {
        id: 'codex',
        label: 'Codex CLI',
        enabled: true,
        available: true,
        command: process.execPath,
        signedIn: true,
        probedAt: Date.now(),
        models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['high'], defaultEffort: 'high', cliModel: 'gpt-6.2-sol' }],
      };
      const discovery = new LocalAgentDiscovery({
        probeFn: async (id) => (id === 'codex' ? status : { ...status, id: 'agy', available: false, models: [] }),
      });
      const tracker = new LocalAgentRunTracker();
      const localTools = new LocalAgentTools(
        ctx,
        { config: () => routing, root: () => true },
        { stateDir: worktrees, discovery, tracker },
      );
      localTools.install();
      localTools.refresh(rootAgent as never);

      const delegate = getRegisteredTool(LOCAL_AGENT_DELEGATE_TOOL);
      await assert.rejects(
        () => delegate.execute(
          {
            category: 'backend-data',
            description: 'Should fail preflight',
            prompt: 'Implement feature',
            agent: 'codex',
            model: 'non-existent-model',
            worktree: true,
            run_in_background: false,
          },
          { agent: rootAgent, callId: 'call-pf', signal: new AbortController().signal },
        ),
        /not available on Codex CLI/i,
      );

      const branches = execFileSync('git', ['branch', '--list', 'octopus/*'], { cwd: repo, encoding: 'utf8' }).trim();
      assert.equal(branches, '', 'No worktree branch should be created when model preflight fails');
      const wtDir = join(worktrees, 'worktrees');
      assert.equal(existsSync(wtDir) ? readdirSync(wtDir).length : 0, 0);
    } finally {
      cleanup();
    }
  });

  test('end-to-end Codex app-server turn wires Fast mode (priority), live in-place steer, and DSH MCP capability bridge', posix, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dtr-e2e-codex-'));
    try {
      const fakeCodex = join(dir, 'fake-codex');
      writeFileSync(
        fakeCodex,
        `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
let threadTitle = null;
let threadStartParams = null;
let turnStartParams = null;
let steeredTexts = [];
let hasRoleProfile = false;
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');

async function callStdioBridge(cfg) {
  const cmd = cfg['mcp_servers.dsh_octopus.command'];
  const args = cfg['mcp_servers.dsh_octopus.args'];
  const env = { ...process.env, ...cfg['mcp_servers.dsh_octopus.env'] };
  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = createInterface({ input: child.stdout });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.id === 10) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'mnemon_recall', arguments: { query: 'architecture' } } }) + '\\n');
      } else if (msg.id === 11) {
        child.kill();
        resolve(msg.result?.content?.[0]?.text || 'no-text');
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }) + '\\n');
  });
}

createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'codex-fake' } });
  } else if (msg.method === 'config/read') {
    send({ id: msg.id, result: { config: { service_tier: null, mcp_servers: {} } } });
  } else if (msg.method === 'thread/start') {
    threadStartParams = msg.params;
    hasRoleProfile = JSON.stringify(threadStartParams).includes('[Role profile: backend');
    send({ id: msg.id, result: { thread: { id: 'thr-fast-1' } } });
  } else if (msg.method === 'mcpServerStatus/list') {
    send({ id: msg.id, result: { data: [{ name: 'dsh_octopus', runtimeStatus: 'connected' }] } });
  } else if (msg.method === 'turn/start') {
    turnStartParams = msg.params;
    hasRoleProfile = hasRoleProfile || JSON.stringify(turnStartParams).includes('[Role profile: backend');
    send({ id: msg.id, result: { turn: { id: 'turn-live-1', status: 'inProgress' } } });
    // Wait briefly so caller can exercise live in-place turn/steer!
  } else if (msg.method === 'thread/name/set') {
    threadTitle = msg.params.name;
    send({ id: msg.id, result: {} });
  } else if (msg.method === 'turn/steer') {
    steeredTexts.push(msg.params.input[0].text);
    send({ id: msg.id, result: {} });
    const bridgeOut = await callStdioBridge(threadStartParams.config);
    const report = JSON.stringify({
      threadTitle, threadServiceTier: threadStartParams.serviceTier,
      turnServiceTier: turnStartParams.serviceTier,
      sandboxType: turnStartParams.sandboxPolicy?.type,
      hasDevInstructions: String(threadStartParams.developerInstructions || '').includes('Memory Candidates'),
      hasRoleProfile,
      steeredTexts,
      bridgeOut,
    }) + '\\n### Memory Candidates\\n- [runtime-rule] Release verification compares the built commit and Pod version (evidence: deploy.md:42)';
    send({ method: 'item/completed', params: { threadId: 'thr-fast-1', turnId: 'turn-live-1', item: { id: 'm1', type: 'agentMessage', text: report } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-fast-1', turn: { id: 'turn-live-1', status: 'completed' } } });
  }
});
`,
        { mode: 0o755 },
      );

      const host = await NativeHarness.create({}, { mountRouter: false });
      t.after(() => host.close());
      const { ctx } = host;
      const rootAgent = await host.lead('sess-e2e-codex');
      const queries: string[] = [];
      const writes: Record<string, unknown>[] = [];
      ctx.tools.register(defineTool({
        name: 'mnemon_recall', description: 'Read-only memory',
        parameters: { query: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
        execute: async args => {
          queries.push(String(args.query));
          return 'recalled:' + args.query;
        },
      }));
      ctx.tools.register(defineTool({
        name: 'mnemon_remember', description: 'Official durable memory write',
        parameters: { fact: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
        execute: async args => { writes.push(args as Record<string, unknown>); return 'written'; },
      }));
      const routing = createDefaultRoutingConfig();
      routing.profiles = { backend: {
        profileId: 'backend', revision: 1, name: 'Backend', purpose: 'Backend delivery',
        responsibilities: ['API contract'], outputContract: 'Report evidence and gaps', memoryMode: 'enabled', enabled: true,
      } };
      routing.localAgents = {
        ...createDefaultLocalAgentsConfig(),
        codexSessionStorage: 'shared',
        writePolicy: 'read-only',
        agents: { codex: { enabled: true, command: fakeCodex, fastMode: true }, agy: { enabled: false } },
      };

      const codexStatus: LocalAgentStatus = {
        id: 'codex',
        label: 'Codex CLI',
        enabled: true,
        available: true,
        command: fakeCodex,
        signedIn: true,
        defaultServiceTier: 'priority',
        probedAt: Date.now(),
        models: [{
          id: 'gpt-6.2-sol',
          label: 'GPT-6.2 Sol',
          efforts: ['medium', 'high'],
          defaultEffort: 'high',
          cliModel: 'gpt-6.2-sol',
          serviceTiers: ['priority', 'ultrafast'],
        }],
      };
      const discovery = new LocalAgentDiscovery({
        probeFn: async (id) => (id === 'codex' ? codexStatus : { ...codexStatus, id: 'agy', enabled: false, available: false, models: [] }),
      });
      const tracker = new LocalAgentRunTracker();
      const localTools = new LocalAgentTools(ctx, { config: () => routing, root: () => true }, { discovery, tracker });
      t.after(() => localTools.dispose());
      localTools.install();
      localTools.refresh(rootAgent);
      const delegate = ctx.tools.get(LOCAL_AGENT_DELEGATE_TOOL, rootAgent)!;
      const bg = await delegate.execute(
        {
          category: 'scout',
          description: 'Scout with Fast mode and bridge',
          prompt: 'Inspect architecture via Mnemon',
          agent: 'codex',
          profile_id: 'backend',
          run_in_background: true,
        },
        { agent: rootAgent, callId: 'call-c1', signal: new AbortController().signal },
      ) as { status: string; runId: string; turn: number };
      assert.equal(bg.status, 'background');

      // Wait until live turn handle is registered ('Codex turn started'), then steer in-place without killing the turn!
      let steered = false;
      for (let attempt = 0; attempt < 80; attempt++) {
        await new Promise(r => setTimeout(r, 25));
        const snap = tracker.get(bg.runId, false);
        if (snap?.events.some(e => e.summary === 'Codex turn started')) {
          const res = await localTools.queueActionFromUi(bg.runId, { action: 'steer', prompt: 'Focus on memory bridge' });
          if (res.ok && res.turn === 1) {
            steered = true;
            break;
          }
        }
      }
      assert.equal(steered, true, 'Expected live in-place steer on active Codex turn');

      // Wait for turn completion
      for (let attempt = 0; attempt < 80; attempt++) {
        if (tracker.get(bg.runId, false)?.phase === 'completed') break;
        await new Promise(r => setTimeout(r, 30));
      }

      const finalSnap = tracker.get(bg.runId, true);
      assert.equal(finalSnap?.phase, 'completed');
      assert.equal(finalSnap?.fastApplied, true);
      assert.equal(finalSnap?.continuationMode, 'new_thread');

      const [reportJson] = (finalSnap?.response ?? '{}').split('\n### Memory Candidates');
      const parsedReport = JSON.parse(reportJson ?? '{}') as {
        threadTitle: string;
        threadServiceTier: string;
        turnServiceTier: string;
        sandboxType: string;
        hasDevInstructions: boolean;
        hasRoleProfile: boolean;
        steeredTexts: string[];
        bridgeOut: string;
      };
      assert.equal(parsedReport.threadTitle, '🐙 Scout with Fast mode and bridge');
      assert.equal(parsedReport.threadServiceTier, 'priority');
      assert.equal(parsedReport.turnServiceTier, 'priority');
      assert.equal(parsedReport.sandboxType, 'readOnly');
      assert.equal(parsedReport.hasDevInstructions, true);
      assert.equal(parsedReport.hasRoleProfile, true);
      assert.deepEqual(parsedReport.steeredTexts, ['Focus on memory bridge']);
      assert.equal(parsedReport.bridgeOut, 'recalled:architecture');
      assert.deepEqual(queries, ['architecture']);
      assert.equal(finalSnap?.profileId, 'backend');
      assert.deepEqual(finalSnap?.memoryCandidates, [{
        kind: 'runtime-rule', fact: 'Release verification compares the built commit and Pod version', evidence: 'deploy.md:42',
      }]);
      const writeStep = ToolStep.capture(ctx.tools, rootAgent);
      const written = await ctx.tools.execute({ agent: rootAgent, signal: host.signals.signal, toolStep: writeStep, calls: [{
        type: 'tool-call', id: ToolCallId('mnemon-confirmed-write'), name: 'mnemon_remember',
        arguments: JSON.stringify({ fact: finalSnap!.memoryCandidates![0]!.fact }),
      }] });
      assert.equal(written.results[0]!.result.isError, false);
      assert.deepEqual(writes, [{ fact: 'Release verification compares the built commit and Pod version' }]);
      assert.ok(!(await rootAgent.session.readEvents()).some(event =>
        event.type === 'tool/call' && event.data.name === 'mnemon_recall'), 'Worker calls must not enter the parent log');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });


});

test('explicit reports stay bound to an admitted turn across delivery, resume and replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-reports-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notice = Promise.withResolvers<Record<string, unknown>>();
  const owner = { id: 'lead', status: 'idle', session: { header: { cwd: dir } },
    followup: (m: { content: { text: string }[] }) => notice.resolve(JSON.parse(m.content[0]!.text)) };
  const { ctx, getRegisteredTool } = makeRichFakeContext(owner);
  const config = createDefaultRoutingConfig();
  config.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy: 'read-only' };
  const discovery = new LocalAgentDiscovery({ probeFn: async id => ({ id, label: id, enabled: true, available: true,
    command: id, models: [{ id: 'model', label: 'fixture', efforts: [] }], probedAt: 1 }) });
  await discovery.probeAll(config.localAgents);
  const storagePath = join(dir, 'runs.json');
  const tracker = new LocalAgentRunTracker({ storagePath });
  let executions = 0;
  let previous = '';
  let replayEvent: (() => void) | undefined;
  const tools = new LocalAgentTools(ctx, { config: () => config, root: () => true }, {
    discovery, tracker, runner: async request => {
      executions++;
      const identity = /"runId":"([^"]+)","turn":(\d+)/.exec(request.prompt);
      if (executions === 1) replayEvent = () => request.onEvent?.({ kind: 'meta', summary: 'late event', threadId: 'stale' });
      if (executions === 2) {
        tracker.enqueuePrompt(identity![1]!, { prompt: 'queued work' });
        replayEvent?.();
        assert.equal(tracker.get(identity![1]!)?.threadId, 'thread');
      }
      const report = identity && { runId: identity[1], turn: Number(identity[2]), outcome: 'completed',
        summary: 'Located the entry point', evidence: ['Inspected dispatch.ts'], changedFiles: [], gaps: [] };
      const response = executions === 2 ? previous : report ? '```task-report\n' + JSON.stringify(report) + '\n```' : 'ordinary answer';
      previous = response;
      return { response, durationMs: 1, threadId: 'thread' };
    },
  });
  tools.install();
  tools.refresh(owner as never);
  t.after(() => tools.stopMaintenanceTimers());
  const delegate = getRegisteredTool(LOCAL_AGENT_DELEGATE_TOOL);
  const invoke = (callId: string, more: object) => delegate.execute({
    category: 'scout', prompt: 'Locate the entry point', description: 'entry point', agent: 'codex',
    require_task_report: true, run_in_background: false, ...more,
  }, { agent: owner, callId, signal: AbortSignal.timeout(5000) }) as Promise<import('../src/core/local-agent-runs.ts').LocalAgentRunSnapshot>;
  const first = await invoke('first-report', {});
  assert.equal(first.receipt?.delivery, 'report');
  assert.equal(first.receipt.acceptance, 'pending_review');
  assert.equal(first.taskReport?.runId, first.runId);
  assert.equal(first.taskReport.turn, 1);
  await invoke('second-report', { resume_run_id: first.runId, run_in_background: true });
  const second = await notice.promise;
  await t.waitFor(() => assert.ok(tracker.get(first.runId)?.queuePaused));
  assert.equal(tracker.get(first.runId)?.queuedPrompts?.length, 1);
  const result = await getRegisteredTool('local_agent_result').execute({ run_id: first.runId, turn: 2 },
    { agent: owner, callId: 'read', signal: AbortSignal.timeout(5000) }) as typeof first;
  assert.equal(result.receipt?.delivery, 'invalid_report');
  assert.equal(result.receipt.acceptance, 'incomplete');
  assert.deepEqual(result.receipt, second.receipt);
  assert.deepEqual(result.receipt, tracker.get(first.runId)?.receipt);
  const reopened = new LocalAgentRunTracker({ storagePath });
  assert.deepEqual(first.receipt, reopened.turnResult(first.runId, 1)?.receipt);
  assert.deepEqual(result.receipt, reopened.turnResult(first.runId, 2)?.receipt);
  assert.deepEqual((await invoke('first-report', {})).receipt, first.receipt);
  assert.deepEqual((await invoke('second-report', { resume_run_id: first.runId })).receipt, result.receipt);
  assert.equal(executions, 2);
  assert.deepEqual(reopened.admittedCall(owner.id, 'second-report'), { runId: first.runId, turn: 2 });
  const ordinary = await invoke('ordinary-answer', { resume_run_id: first.runId, require_task_report: false });
  assert.equal(ordinary.response, 'ordinary answer');
  assert.equal(ordinary.receipt?.acceptance, 'not_requested');
  assert.deepEqual(new LocalAgentRunTracker({ storagePath }).admittedCall(owner.id, 'second-report'),
    { runId: first.runId, turn: 2 });
});
