import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, type ToolDefinition, type ToolStep } from '@deepseek-ai/dsh-tools';

const sources = new WeakMap<Agent, Map<string, ToolDefinition>>();

// Resolved only by the test process. These are real native registrations
// with an intentionally private rendering and an independent value projector.
export function registerProjectSources(ctx: Context, agent: Agent) {
  const definitions = new Map<string, ToolDefinition>();
  sources.set(agent, definitions);
  const calls: string[] = [];
  const state = { calls, fail: false, large: false };
  for (const name of ['mnemon_document_search', 'mnemon_recall']) {
    const definition = defineTool({
      name, description: 'PRIVATE-NATIVE-SCHEMA', isConcurrencySafe: () => true,
      parameters: { query: { type: 'string', required: true }, scope: { type: 'string', required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { snippet: { type: 'string', required: true } } },
        render: () => [{ type: 'text', text: 'PRIVATE-NATIVE-RENDER' }] },
      async execute(args, exec) {
        if (exec.agent !== agent || exec.toolStep?.agent !== agent || args.scope !== 'project') throw new Error('wrong scope');
        calls.push(name + '/' + args.query);
        if (state.fail) throw new Error('PRIVATE-EXECUTION-FAILURE');
        return { snippet: state.large ? 'x'.repeat(16384) : 'CANARY-' + name };
      },
    });
    definitions.set(name, definition);
    ctx.tools.register(definition);
  }
  return { calls, invalidate() { sources.delete(agent); }, state };
}

export function captureOpenCodeMnemon(ctx: Context, agent: Agent, step: ToolStep, cwd: string, name: string) {
  const def = sources.get(agent)?.get(name);
  if (!def || !step.declares(def) || ctx.workingDirectory.get(agent.session) !== cwd) return;
  return {
    definition: def,
    current: () => sources.get(agent)?.get(name) === def,
    async query(query: string, signal: AbortSignal, execute: (args: Record<string, unknown>) => Promise<unknown>) {
      const value = await execute({ query, scope: 'project' }) as { snippet: string };
      signal.throwIfAborted();
      if (typeof value.snippet !== 'string') throw new Error('Expected the native success value');
      return value.snippet;
    },
  };
}
