import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import type { AgentAdapter } from '../src/adapter/agents/types.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import type { Fiber } from '@deepseek-ai/cordis';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { AgentRegistry } from '@deepseek-ai/dsh-agent';
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent';
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop';
import * as localFs from '@deepseek-ai/dsh-fs-local';
import { LlmAdapter, LlmRuntime, ReasoningEffortId, ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ContentBlock, GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import { SessionStore } from '@deepseek-ai/dsh-session-store';
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted';
import { SessionId } from '@deepseek-ai/dsh-session';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SqliteSessionQueryEngine } from '@deepseek-ai/dsh-session-query-sqlite';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory';
import * as router from '../src/index.ts';
import type { Config as EffectiveRouterConfig } from '../src/adapter/dsh/config.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import type { CustomCategory, RoutingConfig, Target } from '../src/core/routing-policy.ts';
import type { ActiveCategory } from '../src/core/active-registry.ts';

export const safeRouting = createDefaultRoutingConfig;
export const explicitTarget = (model: string, reasoningEffort?: string): Extract<Target, { mode: 'explicit' }> => ({
  mode: 'explicit', provider: 'offline', model,
  ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
});
export const customCategory = (id = 'custom-evidence', overrides: Partial<CustomCategory> = {}): CustomCategory => ({
  id, name: 'Evidence', purpose: 'Verify sources and uncertainties.', enabled: true, proactive: true,
  binding: { mode: 'default' }, ...overrides,
});
type HarnessConfig = { routing?: RoutingConfig };

export const text = (value: string): ContentBlock[] => [{ type: 'text', text: value }];
export const route = (model: string, reasoningEffort?: string) => ({
  provider: 'offline', model, ...(reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) }),
});

/** Only the LLM transport is synthetic: sessions, Agents and hooks are native. */
export class OfflineAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = [];
  /** Live capabilities: changing these does not replace the registered adapter. */
  readonly efforts = new Map<string, readonly string[]>();
  private readonly gates: Array<ReturnType<typeof this.makeGate>> = [];
  private readonly pendingTools = new Map<string,{ name:string; args:string }>();

  /** Only the addressed session's next conversational stream consumes its scripted call. */
  callToolOnNextRequest(sessionId:string, name: string, args: Record<string, unknown> = {}) {
    assert.ok(!this.pendingTools.has(sessionId));
    this.pendingTools.set(sessionId, { name, args: JSON.stringify(args) });
  }

  override async listModels(provider: string) {
    return ['strong', 'fast', 'review'].map((id) => ({ provider, id, name: `Offline ${id}`, inputModalities: ['text' as const] }));
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    signal?.throwIfAborted();
    const found = (await this.listModels(provider)).find((entry) => entry.id === model);
    assert.ok(found, `Unexpected offline model lookup: ${model}`);
    return { ...found, context: { contextWindow: 65536 }, reasoning: {
      efforts: (this.efforts.get(model) ?? ['low', 'high']).map(id => ({ id: ReasoningEffortId(id), name: id })),
    } };
  }

  private makeGate(matches:(options:GenerateOptions)=>boolean) {
    return { matches, started: Promise.withResolvers<GenerateOptions>(), released: Promise.withResolvers<void>() };
  }

  /** Explicit rendezvous for a running-request test; never sleeps or polls. */
  holdNextRequest(matches:(options:GenerateOptions)=>boolean = ()=>true) {
    const gate = this.makeGate(matches);
    this.gates.push(gate);
    return { started: gate.started.promise, release: () => gate.released.resolve(), fail: (error: Error) => gate.released.reject(error) };
  }

  releaseAll() {
    for (const gate of this.gates) gate.released.resolve();
    this.gates.length = 0;
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted();
    this.requests.push(options);
    const sessionId = options.purpose === undefined ? options.sessionId : undefined;
    const toolCall = sessionId === undefined ? undefined : this.pendingTools.get(sessionId);
    if (sessionId !== undefined) this.pendingTools.delete(sessionId);
    const index=this.gates.findIndex(g=>g.matches(options));
    const gate=index<0 ? undefined : this.gates.splice(index,1)[0];
    if (gate !== undefined) {
      gate.started.resolve(options);
      const aborted = Promise.withResolvers<never>();
      const onAbort = () => aborted.reject(options.signal?.reason ?? new Error('Offline request aborted'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      try { await Promise.race([gate.released.promise, aborted.promise]); }
      finally { options.signal?.removeEventListener('abort', onAbort); }
    }
    options.signal?.throwIfAborted();
    if (toolCall !== undefined) {
      const { name, args } = toolCall;
      const id = ToolCallId(`offline-tool-call-${this.requests.length}`);
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    const message = 'Offline completion.';
    yield { type: 'text-delta', index: 0, text: message };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: message } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export class NativeHarness {
  readonly ctx = new Context();
  readonly adapter = new OfflineAdapter();
  readonly errors: Array<{ agent: Agent; error: unknown }> = [];
  readonly handles: AgentHandle[] = [];
  readonly created: Agent[] = [];
  readonly signals = new AbortController();
  private readonly fibers: Fiber[] = [];
  private readonly extraDirs: string[] = [];
  private routerFiber: Fiber | undefined;
  private serial = 0;
  private closed = false;

  readonly directory: string;
  readonly policy: HarnessConfig;
  private constructor(directory: string, policy: HarnessConfig) {
    this.directory = directory;
    this.policy = policy;
  }

  static async create(policy: HarnessConfig = {}, { mountRouter = true } = {}) {
    const harness = new NativeHarness(await mkdtemp(join(tmpdir(), 'dsh-octopus-native-')), policy);
    try { await harness.mount(mountRouter); return harness; }
    catch (error) { await harness.close(); throw error; }
  }

  // Keep the handle before awaiting startup. Cordis alpha.2 resolves a Fiber
  // to the component instance (or undefined), including on async return.
  async track(fiber: ReturnType<Context['use']>) {
    this.fibers.push(fiber);
    await fiber;
  }

  async mountRouter(fiber: ReturnType<Context['use']>) {
    this.routerFiber = fiber;
    await fiber;
  }

  private async mount(mountRouter: boolean) {
    const { ctx } = this;
    // Mount service providers in dependency order; namespace plugins retain inject/Config metadata.
    await this.track(ctx.use(SessionStore));
    await this.track(ctx.use(PersistedSessionDataService));
    await this.track(ctx.use(SessionProjectionRegistry));
    await this.track(ctx.use(SystemPrompt));
    await this.track(ctx.use(ToolsService));
    await this.track(ctx.use(nativeRegistry));
    await this.track(ctx.use(LlmRuntime));
    ctx.llm.registerAdapter(['offline'], this.adapter);
    await this.track(ctx.use(AgentRegistry));
    await this.track(ctx.use(localFs.default, { cwd: this.directory }));
    await this.track(ctx.use(WorkingDirectoryService, { defaultDirectory: this.directory }));
    await this.track(ctx.use(jsonl, { root: join(this.directory, 'sessions'), compression: 'none' }));
    await this.track(ctx.use(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' }));
    await this.track(ctx.use(AgentLoop, {}));
    ctx.on('agent/error', ({ agent, error }) => { this.errors.push({ agent, error }); });
    ctx.on('agent/created', ({ agent }) => { this.created.push(agent); return undefined; });
    if (mountRouter) await this.reloadRouter();
  }

  async unloadRouter() {
    await this.routerFiber?.dispose();
    this.routerFiber = undefined;
  }

  async reloadRouter() {
    assert.equal(this.routerFiber, undefined, 'Unload the old plugin before remounting');
    await this.mountRouter(this.ctx.use(router, { ...this.policy, stateDir: join(this.directory, 'routes') }));
  }

  /** Test-only live commit: native candidate validation then Loader-style refs.
   * This is not ConfigEditor persistence; those paths have separate real-Loader tests.
   */
  updatePolicy(policy: HarnessConfig) {
    const fiber = this.routerFiber;
    assert.ok(fiber, 'A mounted native router Fiber is required');
    const active = fiber.effectiveConfig as EffectiveRouterConfig;
    const candidate = fiber.resolveConfig({ ...policy, stateDir: active.stateDir }) as EffectiveRouterConfig;
    assert.equal(candidate.stateDir, active.stateDir, 'This helper only commits live policy fields');
    updateVolatile(active.routing, candidate.routing);
    fiber.ctx.emit('loader/volatile-update', [['routing']]);
    assert.equal(fiber.effectiveConfig, active, 'Live updates retain the native effective config references');
  }

  async lead(prefix = 'lead', reasoningEffort?: string, provider = 'offline') {
    const handle = await this.ctx.agents.create({
      sessionId: SessionId(`${prefix}-${++this.serial}`),
      meta: { cwd: this.directory },
      agentOptions: { ...route('strong', reasoningEffort), provider },
    });
    this.handles.push(handle);
    return handle.agent;
  }

  requests(agent: Agent) {
    return this.adapter.requests.filter((request) => request.sessionId === agent.id);
  }

  async idle(agent: Agent, expectedRequests?: number) {
    await agent.whenIdle();
    assert.equal(agent.status, 'idle');
    assert.deepEqual(this.errors.filter((entry) => entry.agent === agent), [], 'whenIdle() is not proof of a successful turn');
    if (expectedRequests !== undefined) assert.equal(this.requests(agent).length, expectedRequests, 'Actual adapter dispatch count');
  }

  async drive(agent: Agent, prompt: string, expectedRequests?: number) {
    agent.inbox.clear();
    agent.followup(createUserMessage({ content: text(prompt), source: { kind: 'user' } }));
    await this.idle(agent, expectedRequests);
  }

  async tool<T = unknown>(agent: Agent, name: string, args: unknown = {}, caller: Agent = agent): Promise<T> {
    const definition = this.ctx.tools.get(name, agent);
    assert.ok(definition, `${name} must be visible in ${agent.id}'s native scope`);
    // Exercise the actual registered tool definition and its authority checks. The
    // plugin needs only these execution fields; no runtime or Team methods are mocked.
    return await definition.execute(args, { agent: caller, signal: this.signals.signal } as ToolRunContext) as T;
  }

  async tempDir(prefix = 'dsh-octopus-state-'): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    this.extraDirs.push(dir);
    return dir;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.signals.abort(new Error('Native test teardown'));
    this.adapter.releaseAll();
    try {
      // Draining native activations before the persistence provider unloads avoids
      // racing independently owned Cordis sibling disposers.
      for (const handle of [...this.handles].reverse()) {
        await handle.dispose();
      }
      await this.unloadRouter();
      for (const fiber of [...this.fibers].reverse()) await fiber.dispose();
      await this.ctx.fiber.dispose();
    } finally {
      assert.ok(this.directory.startsWith(join(tmpdir(), 'dsh-octopus-native-')));
      await rm(this.directory, { recursive: true, force: true });
      for (const dir of this.extraDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
}

// Discovery tests supply the probe and runner independently.
export const fixtureAgyAdapter: AgentAdapter = {
  manifest: BUILTIN_AGENT_MANIFESTS.agy,
  requiresExecutable: true,
  probe: async () => { throw new Error('Expected fixture probe'); },
  executeTurn: async () => { throw new Error('Expected fixture runner'); },
};
