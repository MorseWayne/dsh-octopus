import type { TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolHostId } from '@deepseek-ai/dsh-tools';
import { apply as mount } from '../src/adapter/dsh/coordinator-preset.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { NativeHarness } from './helpers.ts';

export const shells = ['bash', 'pwsh'];
export const shellArgs = { command: 'git status', description: 'Show the working tree status' };

// Keep the DSH registry, step and guards real. Only the shell bodies are inert.
export async function shellFixture(t: TestContext) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const state = {
    plan: { active: false } as { active: boolean; pending?: boolean } | undefined,
    remote: false,
  };
  const presets = {
    composedPreset: () => COORDINATOR_PRESET,
    presetForSession: () => COORDINATOR_PRESET,
    serviceFor: (_agent: Agent, name: string) => name === 'planMode' && state.plan ? { get: () => state.plan } : undefined,
  };
  ctx.provide('agentPresets', presets);
  const executed: string[] = [];
  const create = async (parent?: Agent) => {
    const handle = await ctx.agents.create({
      sessionId: SessionId(parent ? 'child' : 'coordinator'),
      meta: { cwd: h.directory, agentPreset: COORDINATOR_PRESET, ...(parent && { origin: 'subagent', parentSession: parent.id }) },
      agentOptions: { provider: 'offline', model: 'demo' },
      setup: async view => {
        mount(view);
        for (const name of shells) {
          const tool = defineTool({
            name, description: name, host: 'bound',
            parameters: { command: { type: 'string', required: true }, description: { type: 'string', required: true } },
            output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
            execute: async ({ command }) => { executed.push(name); return command; },
          });
          view.tools.register({ ...tool, resolveHost: () => state.remote ? { id: 'remote' as ToolHostId } : undefined });
        }
      },
    });
    h.handles.push(handle);
    return handle.agent;
  };
  const owner = await create();
  return { ctx, owner, create, signal: h.signals.signal, state, presets, executed };
}
