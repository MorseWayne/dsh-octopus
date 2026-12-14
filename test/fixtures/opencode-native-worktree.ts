import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { createOpenCodeAdapter } from '../../src/adapter/agents/opencode-adapter.ts';
import { TeamRouter } from '../../src/adapter/dsh/runtime.ts';
import { parseModelMetadata } from '../../src/adapter/engines/opencode/catalog.ts';
import { catalogRow } from './opencode-catalog.ts';
import type { SandboxSession } from '../../src/adapter/engines/opencode/sandbox.ts';
import { createDefaultLocalAgentsConfig } from '../../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../../src/core/routing-policy.ts';
import { NativeHarness } from '../helpers.ts';

export const model = 'opencode/big-pickle';
export const files = ['left.js', 'right.js'];
export const base = 'export const label = "before";\n';
export const after = 'export const label = "after";\n';
const task = { category: 'deep', description: 'Edit two files', prompt: 'Edit both labels and check the result.',
  run_in_background: false };

export async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8',
    env: { PATH: '/usr/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return stdout.trim();
}

export async function fixture(t: TestContext, signedCli?: string) {
  const host = await NativeHarness.create({}, { mountRouter: false });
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
  config.agents.opencode = { enabled: true, command: signedCli ?? process.execPath };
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
    if (!input.prompt) return { ...output, keylessCatalog: parseModelMetadata([{
      ...catalogRow('big-pickle'), package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://opencode.ai/inference/openai/v1', apiKey: 'public' }, capabilities: { tools: true },
    }], 'keyless') };
    const path = input.nativeWorkspace;
    seen.push({ path, thread: input.thread, data: input.dataDir });
    assert.equal(input.identity, undefined);
    assert.equal(input.mcp, undefined);
    for (const hidden of ['.git', '.env', 'opencode.json']) if (path) assert.equal(existsSync(join(path, hidden)), false);
    await input.onSession!(output.thread);
    input.checkWorkspace!();
    await hook(input);
    if (path) writeFileSync(join(input.dataDir!, 'opencode.db'), input.thread ? 'candidate resume DB' : 'candidate initial DB');
    return output;
  };
  router = new TeamRouter(host.ctx, { routing: saved, stateDir } as never);
  const local = router.localAgents;
  for (const id of ['agy', 'codex']) t.mock.method(local.adapterRegistry.get(id), 'probe',
    async () => ({ id, enabled: false, available: false, models: [] }));
  // The CLI acceptance cases use the registered signed-in adapter end to end.
  if (!signedCli) {
    const adapter = createOpenCodeAdapter(stateDir, peer);
    t.mock.method(local.adapterRegistry.get('opencode'), 'probe', adapter.probe);
    t.mock.method(local.adapterRegistry.get('opencode'), 'executeTurn', adapter.executeTurn);
  }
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
  return { project, stateDir, policy, routing, config, update, local, seen, dispatch, owner,
    setHook(fn: typeof hook) { hook = fn; } };
}
