import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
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

  const executedLogs: Array<{ name: string; args: unknown; hasLog: boolean }> = [];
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
      getAll: () => hostTools,
      execute: async (batch: { calls: ReadonlyArray<{ id: unknown; name: string; arguments: string }>; log?: unknown }) => {
        const results = [];
        for (const call of batch.calls) {
          const parsedArgs = JSON.parse(call.arguments) as Record<string, unknown>;
          executedLogs.push({ name: call.name, args: parsedArgs, hasLog: batch.log !== undefined });
          const found = hostTools.find(t => t.name === call.name);
          if (!found) {
            results.push({ callId: call.id, result: { content: [{ type: 'text', text: 'not found' }], isError: true } });
            continue;
          }
          const rawOut = await (found.execute as (a: unknown, e: unknown) => Promise<unknown>)(parsedArgs, {});
          const textVal = typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut);
          results.push({ callId: call.id, result: { content: [{ type: 'text', text: textVal }], isError: false } });
        }
        return { results, additionalContexts: [], concluded: false };
      },
    },
  };

  const getRegisteredTool = (name: string) => {
    for (const reg of included) {
      const def = reg.get(name, rootAgent) as { execute: (args: Record<string, unknown>, exec: { agent: unknown; callId: string; signal: AbortSignal }) => Promise<unknown> } | undefined;
      if (def) return def;
    }
    throw new Error(`Tool ${name} not registered`);
  };

  return { ctx: ctx as never, executedLogs, getRegisteredTool };
}

describe('structured protocol integration: capability bridge, Fast mode, live steer & preflight', () => {
  test('host-tools route exposes classified shareable tools and excludes Mnemon writes & delegation recursion', async () => {
    const rootAgent = { id: 'sess-cat', session: { header: {} } };
    const { ctx } = makeRichFakeContext(rootAgent);
    const routing = createDefaultRoutingConfig();
    const tools = new LocalAgentTools(ctx, { config: () => routing, root: () => true });
    tools.install();
    tools.refresh(rootAgent as never);

    const route = localAgentHostToolsRoute(() => tools.listShareableHostTools());
    const response = await route.fetch(new Request('http://localhost/api/team-router/local-agents/host-tools'));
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
  });

  test('preflight reports the pinned executor and honors direct write policy for AGY scout turns', async () => {
    const {ctx} = makeRichFakeContext({id:'owner', session:{header:{}}});
    const routing = createDefaultRoutingConfig();
    routing.localAgents = {...createDefaultLocalAgentsConfig(), writePolicy:'workspace-write'};
    const discovery = new LocalAgentDiscovery({probeFn:async id => ({
      id, label:id === 'codex' ? 'Codex CLI' : 'AGY', enabled:true, available:true, signedIn:true, probedAt:1,
      models:[{id:'ready',label:'Ready',efforts:[]}],
    })});
    const tools = new LocalAgentTools(ctx, {config:() => routing, root:() => true}, {discovery});
    const missing = await tools.previewRoute({category:'deep', agent:'codex', model:'absent'});
    assert.deepEqual(missing, {ok:false,refused:true,error:'Requested model "absent" is not available on Codex CLI.'});
    const request = {category:'scout', agent:'agy'};
    for (const [args, expected] of [
      [request,'workspace-write'],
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
        priority: 'local-first',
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

      const branches = execFileSync('git', ['branch', '--list', 'team-router/*'], { cwd: repo, encoding: 'utf8' }).trim();
      assert.equal(branches, '', 'No worktree branch should be created when model preflight fails');
      const wtDir = join(worktrees, 'worktrees');
      assert.equal(existsSync(wtDir) ? readdirSync(wtDir).length : 0, 0);
    } finally {
      cleanup();
    }
  });

  test('end-to-end Codex app-server turn wires Fast mode (priority), live in-place steer, and DSH MCP capability bridge', posix, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dtr-e2e-codex-'));
    try {
      const fakeCodex = join(dir, 'fake-codex');
      writeFileSync(
        fakeCodex,
        `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
let threadStartParams = null;
let turnStartParams = null;
let steeredTexts = [];
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');

async function callStdioBridge(cfg) {
  const cmd = cfg['mcp_servers.dsh_team_router.command'];
  const args = cfg['mcp_servers.dsh_team_router.args'];
  const env = { ...process.env, ...cfg['mcp_servers.dsh_team_router.env'] };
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
    send({ id: msg.id, result: { thread: { id: 'thr-fast-1' } } });
  } else if (msg.method === 'mcpServerStatus/list') {
    send({ id: msg.id, result: { data: [{ name: 'dsh_team_router', runtimeStatus: 'connected' }] } });
  } else if (msg.method === 'turn/start') {
    turnStartParams = msg.params;
    send({ id: msg.id, result: { turn: { id: 'turn-live-1', status: 'inProgress' } } });
    // Wait briefly so caller can exercise live in-place turn/steer!
  } else if (msg.method === 'turn/steer') {
    steeredTexts.push(msg.params.input[0].text);
    send({ id: msg.id, result: {} });
    const bridgeOut = await callStdioBridge(threadStartParams.config);
    const report = JSON.stringify({
      threadServiceTier: threadStartParams.serviceTier,
      turnServiceTier: turnStartParams.serviceTier,
      sandboxType: turnStartParams.sandboxPolicy?.type,
      hasDevInstructions: String(threadStartParams.developerInstructions || '').includes('Memory Candidates'),
      steeredTexts,
      bridgeOut,
    });
    send({ method: 'item/completed', params: { threadId: 'thr-fast-1', turnId: 'turn-live-1', item: { id: 'm1', type: 'agentMessage', text: report } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-fast-1', turn: { id: 'turn-live-1', status: 'completed' } } });
  }
});
`,
        { mode: 0o755 },
      );

      const rootAgent = { id: 'sess-e2e-codex', status: 'idle', followup: () => {}, inject: () => {}, session: { header: { cwd: dir } } };
      const { ctx, executedLogs, getRegisteredTool } = makeRichFakeContext(rootAgent);
      const routing = createDefaultRoutingConfig();
      routing.localAgents = {
        ...createDefaultLocalAgentsConfig(),
        priority: 'local-first',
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
      localTools.install();
      localTools.refresh(rootAgent as never);

      const delegate = getRegisteredTool(LOCAL_AGENT_DELEGATE_TOOL);
      const bg = await delegate.execute(
        {
          category: 'scout',
          description: 'Scout with Fast mode and bridge',
          prompt: 'Inspect architecture via Mnemon',
          agent: 'codex',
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

      const parsedReport = JSON.parse(finalSnap?.response ?? '{}') as {
        threadServiceTier: string;
        turnServiceTier: string;
        sandboxType: string;
        hasDevInstructions: boolean;
        steeredTexts: string[];
        bridgeOut: string;
      };
      assert.equal(parsedReport.threadServiceTier, 'priority');
      assert.equal(parsedReport.turnServiceTier, 'priority');
      assert.equal(parsedReport.sandboxType, 'readOnly');
      assert.equal(parsedReport.hasDevInstructions, true);
      assert.deepEqual(parsedReport.steeredTexts, ['Focus on memory bridge']);
      assert.equal(parsedReport.bridgeOut, 'recalled:architecture');
      assert.equal(executedLogs.length, 1);
      assert.equal(executedLogs[0]?.name, 'mnemon_recall');
      assert.equal(executedLogs[0]?.hasLog, false, 'Bridge execution must omit parent session step log');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('end-to-end AGY acp read-only turn delivers system instructions, mounts HTTP MCP bridge, and permits read-only MCP calls', posix, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dtr-e2e-agy-'));
    try {
      const fakeAgy = join(dir, 'fake-agy');
      writeFileSync(
        fakeAgy,
        `#!/usr/bin/env node
const http = require('node:http');
const { createInterface } = require('node:readline');
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let mcpServer = null;
let systemAppend = '';
let pendingPromptId = null;

function postMcp(urlStr, headersArr, payload) {
  const u = new URL(urlStr);
  const headers = { 'Content-Type': 'application/json' };
  for (const h of headersArr || []) headers[h.name] = h.value;
  const body = Buffer.from(JSON.stringify(payload));
  headers['Content-Length'] = String(body.length);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', agent: false, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    });
    req.on('error', reject);
    req.end(body);
  });
}

createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  } else if (msg.method === 'session/new') {
    mcpServer = msg.params.mcpServers?.[0] || null;
    systemAppend = msg.params._meta?.antigravity?.systemPrompt?.append || '';
    send({ id: msg.id, result: { sessionId: 'agy-sess-1', configOptions: [{ id: 'model', currentValue: 'gemini-4-neon-high', options: [{ value: 'gemini-4-neon-high' }] }] } });
  } else if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    // Ask permission for a read-only MCP call to DSH bridge!
    send({
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'agy-sess-1',
        toolCall: { toolCallId: 'tc-1', name: 'mcp_dsh_team_router_mnemon_recall' },
        options: [{ kind: 'allow_once', optionId: 'allow-1' }, { kind: 'reject_once', optionId: 'reject-1' }],
      },
    });
  } else if (msg.id === 99) {
    const granted = msg.result?.outcome?.optionId === 'allow-1';
    const mcpRes = granted && mcpServer
      ? await postMcp(mcpServer.url, mcpServer.headers, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill', arguments: { name: 'dsh-plugin-dev', toolSummary: 'Read skill' } } })
      : null;
    const text = JSON.stringify({
      granted,
      hasSkillCatalog: systemAppend.includes('dsh-plugin-dev'),
      skillOut: mcpRes?.result?.content?.[0]?.text || null,
    });
    send({ method: 'session/update', params: { sessionId: 'agy-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id: pendingPromptId, result: { stopReason: 'end_turn', usage: { input_tokens: 12, output_tokens: 8 } } });
  }
});
`,
        { mode: 0o755 },
      );

      const rootAgent = { id: 'sess-e2e-agy', status: 'idle', followup: () => {}, inject: () => {}, session: { header: { cwd: dir } } };
      const { ctx, getRegisteredTool } = makeRichFakeContext(rootAgent);
      const routing = createDefaultRoutingConfig();
      routing.localAgents = {
        ...createDefaultLocalAgentsConfig(),
        priority: 'local-first',
        writePolicy: 'read-only',
        agents: { codex: { enabled: false }, agy: { enabled: true, command: fakeAgy } },
      };

      const agyStatus: LocalAgentStatus = {
        id: 'agy',
        label: 'Antigravity (AGY)',
        enabled: true,
        available: true,
        command: fakeAgy,
        signedIn: true,
        probedAt: Date.now(),
        models: [{
          id: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          efforts: ['high'],
          defaultEffort: 'high',
          cliModelByEffort: { high: 'gemini-4-neon-high' },
        }],
      };
      const discovery = new LocalAgentDiscovery({
        probeFn: async (id) => (id === 'agy' ? agyStatus : { ...agyStatus, id: 'codex', enabled: false, available: false, models: [] }),
      });
      const tracker = new LocalAgentRunTracker();
      const localTools = new LocalAgentTools(ctx, { config: () => routing, root: () => true }, { discovery, tracker });
      localTools.install();
      localTools.refresh(rootAgent as never);

      const delegate = getRegisteredTool(LOCAL_AGENT_DELEGATE_TOOL);
      const out = await delegate.execute(
        {
          category: 'scout',
          description: 'AGY ACP read-only scout with MCP bridge',
          prompt: 'Check plugin development guidelines',
          agent: 'agy',
          run_in_background: false,
        },
        { agent: rootAgent, callId: 'call-a1', signal: new AbortController().signal },
      ) as { status: string; continuationMode: string; response: string };

      assert.equal(out.status, 'completed');
      assert.equal(out.continuationMode, 'new_thread');
      const parsed = JSON.parse(out.response) as { granted: boolean; hasSkillCatalog: boolean; skillOut: string };
      assert.equal(parsed.granted, true);
      assert.equal(parsed.hasSkillCatalog, true);
      assert.equal(parsed.skillOut, 'skill:dsh-plugin-dev');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const write of [false, true]) test(`AGY ${write ? 'writable' : 'read-only'} terminal query runs, then a no-text policy failure reaches its owner`, { ...posix, timeout: 10000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dtr-permission-receipt-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'sample.ts'), '');
    const command = join(dir, 'mock-agy.cjs');
    writeFileSync(command, `#!/usr/bin/env node
const { createReadStream, writeSync } = require('node:fs');
const rl = require('node:readline').createInterface({input: createReadStream(null, {fd: 0, autoClose: false})});
const send = o => writeSync(1, JSON.stringify({jsonrpc:'2.0', ...o}) + '\\n');
const sid = 'fixture'; let prompt;
const ask = (id, cmd) => send({id, method:'session/request_permission',params:{sessionId:sid,
  toolCall:{kind:'execute',name:'run_command',toolCallId:String(id),title:'synthetic private title',rawInput:{CommandLine:cmd,Cwd:process.cwd(),Blocking:true,WaitMsBeforeAsync:0,explanation:'synthetic private purpose'}},
  options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}});
const update = u => send({method:'session/update',params:{sessionId:sid,update:u}});
rl.on('line', line => {const m=JSON.parse(line);
  if(m.method==='initialize') send({id:m.id,result:{agentInfo:{name:'agy',version:'1.9.8'}}});
  if(m.method==='session/new') send({id:m.id,result:{sessionId:sid}});
  if(m.method==='session/prompt') {prompt=m.id;ask('query',${JSON.stringify(workspaceQuery)});}
  if(m.id==='query') {
    if(m.result.outcome.optionId!=='yes') process.exit(81);
    const out=require('node:child_process').execFileSync('/bin/sh',['-c',${JSON.stringify(workspaceQuery)}],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
    if(out.trim()!=='./sample.ts') process.exit(82);
    update({sessionUpdate:'tool_call_update',toolCallId:'query',status:'completed',rawOutput:out});
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'prior synthetic draft'}});
    ask('synthetic-private-id','privateprogram fixturesecret');
  }
  if(m.id==='synthetic-private-id' && m.result.outcome.optionId==='no') ask('outside','cat ../privatefile');
  if(m.id==='outside' && m.result.outcome.optionId==='no') ask('pipe','find . | sort -o privatefile');
  if(m.id==='pipe' && m.result.outcome.optionId==='no') ask('validation','npm test');
  if(m.id==='validation') {
    if(m.result.outcome.optionId!=='no') process.exit(83);
    update({sessionUpdate:'tool_call_update',toolCallId:'validation',status:'failed',rawOutput:'synthetic private output'});
    send({id:prompt,result:{stopReason:'end_turn'}});
  }
});`, { mode: 0o755 });
    const notice = Promise.withResolvers<{content: Array<{text: string}>}>();
    let notices = 0;
    const rootAgent = { id: 'owner', status: 'idle', followup: (m: never) => { notices++; notice.resolve(m); }, session: { header: { cwd: dir } } };
    const { ctx, getRegisteredTool } = makeRichFakeContext(rootAgent);
    const routing = createDefaultRoutingConfig();
    routing.localAgents = { ...createDefaultLocalAgentsConfig(), agyPermissionReview: true, writePolicy: write ? 'workspace-write' : 'read-only',
      agents: { codex: { enabled: false }, agy: { enabled: true, command } } };
    const discovery = new LocalAgentDiscovery({ probeFn: async id => ({ id, label: id, enabled: id === 'agy', available: id === 'agy', command,
      probedAt: 1, models: [{id: 'gemini', label: 'Gemini', efforts: []}] }) });
    const tracker = new LocalAgentRunTracker();
    const localTools = new LocalAgentTools(ctx, {config: () => routing, root: () => true}, {discovery, tracker});
    localTools.install(); localTools.refresh(rootAgent as never);
    const bg = await getRegisteredTool(LOCAL_AGENT_DELEGATE_TOOL).execute({agent:'agy',category:'scout',description:'Synthetic task',prompt:'Synthetic private prompt',run_in_background:true},
      { agent:rootAgent,callId:'local',signal:AbortSignal.timeout(10000) }) as {runId:string};
    const message = await notice.promise;
    const receipt = JSON.parse(message.content[0]!.text);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.receipt.source, 'host_policy', receipt.body);
    assert.equal(receipt.receipt.delivery, 'missing');
    assert.equal(receipt.receipt.acceptance, write ? 'incomplete' : 'not_requested');
    assert.deepEqual(tracker.turnResult(bg.runId, 1)?.receipt, receipt.receipt);
    assert.match(receipt.body, /denied 4 AGY terminal request\(s\); #2 \(generic\): unsupported command, pipeline or arguments; #3 \(cat\): path outside permitted workspace boundary; #4 \(find\): unsupported command, pipeline or arguments; #5 \(npm\):/);
    assert.match(receipt.body, write ? /executor confinement unverified/ : /validation script not permitted in read-only turn/);
    assert.match(receipt.body, /not a user refusal.*1 completed, 1 failed, 0 unfinished.*not verified.*No automatic retry/s);
    assert.doesNotMatch(receipt.body, /sample\.ts|synthetic|npm test|privatefile|privateprogram|fixturesecret|sort -o|prior .*draft/i);
    assert.equal(tracker.turnResult(bg.runId, 1)?.error, receipt.body);
    const probe = tracker.turnResult(bg.runId, 1)?.evidence?.agyReadOnlyProbe;
    if (!write) assert.deepEqual(probe, { cliVersion:'1.9.8', observedTerminalRequest: true });
    assert.equal(notices, 1);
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
