import { tokenCount } from '../../core/local-agent-telemetry.ts';
import { LocalTurnFailure } from '../../core/local-turn-failure.ts';
import { existsSync } from 'node:fs';
import { CODEX_CLIENT_INFO } from '../shared/product.ts';
import { isolatedHome } from '../sandbox/isolated-home.ts';
import { resolveHostCodexHome, syncCodexHostConfig } from './codex-host-config.ts';
import { spawn } from 'node:child_process';
import { delimiter, isAbsolute } from 'node:path';
import { dataUrlForImage, safeSlice, type LocalAgentImageAttachment, type LocalAgentTranscriptItem } from '../../core/local-agent-runs.ts';
import { buildIsolatedAgentEnv, envForLocalAgent } from '../agents/cli.ts';
import type { AgentConfinement } from '../sandbox/types.ts';
import { resolveSafeWorktreeGitWritableDirs } from '../sandbox/worktree-git.ts';
import type {
  LiveSteerResult, LocalAgentExecutionRequest, LocalAgentExecutionResult, LocalAgentLiveControl, LocalAgentStreamEvent,
} from './local-agent-executor.ts';

type Fields = Record<string, unknown>;
export function codexUserInput(text: string, images: readonly LocalAgentImageAttachment[] = []) {
  return [...(text ? [{ type: 'text' as const, text, text_elements: [] }] : []), ...images.map(image => image.localPath ? ({ type: 'localImage' as const, path: image.localPath }) : ({ type: 'image' as const, url: dataUrlForImage(image) }))];
}
export type CodexLiveTurnHandle = Required<LocalAgentLiveControl>;

export interface CodexRpcExecutionRequest extends Omit<LocalAgentExecutionRequest, 'agent'> {
  agent?: 'codex';
  managed?: {
    accountId: string;
    home: string;
    verify(rpc: CodexConnection): Promise<void>;
  };
  developerInstructions?: string;
  developerInstructionsOnResume?: string;
  policyUpdateNotice?: string;
  /** Complete replacement turn input, including history and the current request. */
  fallbackHistoryPrompt?: string;
  fastMode?: boolean;
  modelSupportsFastTier?: boolean;
  bridgeServerName?: string;
  /** Per-server config fields, e.g. { url, http_headers } or { command, args, env }. */
  bridgeServerConfig?: Fields;
  requireBridgeConnected?: boolean;
  confinement?: AgentConfinement;
  onHandleReady?: (handle: CodexLiveTurnHandle) => void;
}

export interface CodexRpcExecutionResult extends Omit<LocalAgentExecutionResult, 'continuationMode'> {
  threadId: string;
  fastApplied: boolean;
  continuationMode: 'started' | 'resumed' | 'restarted_with_history';
}

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value: unknown): Fields {
  return isFields(value) ? value : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function extractCodexDefaultServiceTier(configReadResult: unknown): string | undefined {
  return string(fields(fields(configReadResult).config).service_tier).trim() || undefined;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function replyToServer(method: string): Fields {
  // Codex handles native reviews internally. An RPC that still asks this
  // client for permission has no automatic grant, even in DSH Auto.
  switch (method) {
    case 'item/fileChange/requestApproval':
    case 'item/commandExecution/requestApproval': return { result: { decision: 'decline' } };
    case 'item/permissions/requestApproval': return { result: { permissions: {}, scope: 'turn' } };
    case 'mcpServer/elicitation/request': return { result: { action: 'cancel' } };
    case 'item/tool/requestUserInput': return { result: { answers: {} } };
    default: return { error: { code: -32601, message: 'Unsupported server request' } };
  }
}

/** Fixed diagnostics are safe to surface even for a managed account. */
export class CodexAutoReviewError extends LocalTurnFailure {
  constructor(denials = 0) {
    super('host_policy', denials
      ? 'Codex auto-review denied an action and the turn did not finish. Check the task transcript.'
      : 'Codex did not confirm on-request with auto_review. Check the CLI version and workspace approval policy.', denials);
  }
}

// Managed turns can expose these diagnostics without retaining the peer's error or cause.
const codexFailures = {
  QUOTA_EXHAUSTED: ['upstream', 'Codex usage limit exceeded. Check the account quota.'],
  CODEX_IDENTITY_TIMEOUT: ['host', 'Codex account verification timed out.'],
  CODEX_IDENTITY_UNCONFIRMED: ['host', 'Managed Codex account identity could not be confirmed.'],
  CODEX_TIMEOUT: ['host', 'Codex execution timed out.'],
  CODEX_START_FAILED: ['host', 'Codex app-server could not start.'],
  CODEX_TRANSPORT: ['host', 'Codex app-server connection lost or invalid.'],
  CODEX_IDENTITY_CHANGED: ['host', 'Managed Codex account identity changed. Verify the account.'],
  CODEX_BRIDGE_UNAVAILABLE: ['host', 'Required Codex MCP bridge unavailable.'],
  CODEX_RPC_FAILED: ['upstream', 'Codex app-server rejected a request.'],
  CODEX_TURN_FAILED: ['upstream', 'Codex reported a failed turn.'],
} as const;

export class CodexTurnFailure extends LocalTurnFailure {
  declare readonly code: keyof typeof codexFailures;
  constructor(code: keyof typeof codexFailures, denials = 0) {
    const [source, message] = codexFailures[code];
    super(source, message, denials);
    this.code = code;
  }
}

export class RpcError extends Error {
  readonly code: number | undefined;
  constructor(message: string, code?: unknown) {
    super(message);
    this.code = typeof code === 'number' ? code : undefined;
  }
}

export function codexCliLaunch(stateDir?: string, workspace?: string, inheritHostConfig = true) {
  const home = isolatedHome(stateDir, 'codex', workspace);
  syncCodexHostConfig(home, inheritHostConfig);
  return {
    env: buildIsolatedAgentEnv({ CODEX_HOME: home }),
    args: ['app-server', '-c', 'cli_auth_credentials_store="file"'],
  };
}

function checkManagedConfig(config: Fields) {
  // Keep managed accounts bound to file credential storage and official OpenAI endpoints
  // while allowing non-credential host settings (models, rules, skills, MCP preferences).
  const provider = fields(fields(config.model_providers).openai);
  if ((config.model_provider != null && config.model_provider !== 'openai') ||
      (config.cli_auth_credentials_store != null && config.cli_auth_credentials_store !== 'file') ||
      (config.chatgpt_base_url != null && config.chatgpt_base_url !== 'https://chatgpt.com/backend-api/' &&
        config.chatgpt_base_url !== 'https://chatgpt.com/backend-api') ||
      config.openai_base_url || provider.base_url || provider.env_key)
    throw new Error('Unexpected managed Codex configuration');
}

export interface PreparedCodexLaunch {
  readonly command: string;
  readonly args: string[];
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly enforceManaged: boolean;
  readonly activeHome?: string;
}

function buildCodexLaunchPlan(
  req: Pick<CodexRpcExecutionRequest, 'command' | 'cwd' | 'nativeStorage' | 'stateDir' | 'inheritHostConfig'> & {
    maintenance?: boolean;
    enforceManagedConfig?: boolean;
  },
  home?: string,
): PreparedCodexLaunch {
  const inheritHost = req.inheritHostConfig !== false;
  const enforceManaged = home ? req.enforceManagedConfig !== false : false;
  if (home) syncCodexHostConfig(home, inheritHost, undefined, { managed: enforceManaged });
  const isolated = !home && req.nativeStorage === 'isolated'
    ? codexCliLaunch(req.stateDir, req.maintenance ? undefined : req.cwd, inheritHost)
    : undefined;
  const env = home
    ? buildIsolatedAgentEnv({
      HOME: home,
      CODEX_HOME: home,
      USERPROFILE: home,
      PATH: (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter),
    })
    : isolated?.env ?? process.env;
  const args = home
    ? ['app-server', '-c', 'cli_auth_credentials_store="file"', ...(enforceManaged ? ['-c', 'model_provider="openai"'] : [])]
    : isolated?.args ?? ['app-server'];
  const activeHome = home ?? isolated?.env.CODEX_HOME ?? resolveHostCodexHome();
  return {
    command: req.command,
    args,
    cwd: home ?? (req.maintenance ? isolated?.env.CODEX_HOME : undefined) ?? req.cwd,
    env,
    enforceManaged,
    activeHome,
  };
}

// A session owns one subprocess. Transport failures wake both the handshake and an idle active turn.
export function connectCodex(req: Pick<CodexRpcExecutionRequest, 'managed' | 'command' | 'cwd' | 'timeoutMs' | 'killGraceMs' | 'nativeStorage' | 'stateDir' | 'inheritHostConfig'> & { signal?: AbortSignal; maintenance?: boolean; enforceManagedConfig?: boolean },
  notify: (method: string, params: Fields) => void, home?: string, prepared?: PreparedCodexLaunch) {
  // Start outside the project and user home unless a prepared confined launch overrides argv/cwd.
  const plan = prepared ?? buildCodexLaunchPlan(req, home);
  const enforceManaged = plan.enforceManaged;
  const child = spawn(plan.command, plan.args, {
    cwd: plan.cwd ?? req.cwd,
    env: envForLocalAgent('codex', req.command, plan.env), stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32', windowsHide: true,
  });
  const pending = new Map<number, ReturnType<typeof deferred<unknown>>>();
  const failure = deferred<never>();
  const closed = deferred<void>();
  let stopped: Error | undefined;
  let identityRequestId: number | undefined;
  let nextId = 0;
  let stderr = '';
  function stop(error: Error) {
    if (stopped) return;
    stopped = error;
    failure.reject(error);
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  }
  function transportFailure(error: Error) {
    stop(req.managed ? new CodexTurnFailure('CODEX_TRANSPORT') : error);
  }
  function send(frame: Fields) {
    if (stopped) throw stopped;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }
  function frame(line: string) {
    const msg = fields(JSON.parse(line));
    if (typeof msg.method === 'string') {
      // Login itself may emit account/updated. Once an identity check begins
      // the connection must never continue under a different identity.
      if (identityRequestId !== undefined && msg.method === 'account/updated')
        return stop(new CodexTurnFailure('CODEX_IDENTITY_CHANGED'));
      if ('id' in msg) send({ id: msg.id, ...replyToServer(msg.method) });
      else notify(msg.method, fields(msg.params));
    } else if (typeof msg.id === 'number') {
      const call = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) call?.reject(new RpcError(string(fields(msg.error).message) || 'Codex RPC error', fields(msg.error).code));
      else call?.resolve(msg.result);
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: string[] = [];
  let length = 0;
  child.stdout.on('data', (bytes: Buffer) => {
    if (stopped) return;
    try {
      const lines = decoder.decode(bytes, { stream: true }).split('\n');
      for (const [i, part] of lines.entries()) {
        length += part.length;
        if (length > 16 * 1024 * 1024) throw new Error('Codex RPC frame too large');
        parts.push(part);
        if (i === lines.length - 1) break;
        const line = parts.join('');
        parts = [];
        length = 0;
        if (line.trim()) frame(line);
        if (stopped) return;
      }
    } catch (err) { transportFailure(new Error(`Invalid Codex RPC frame: ${err}`)); }
  });
  child.stderr.setEncoding('utf8').on('data', (s: string) => { if (!home) stderr = (stderr + s).slice(-4096); });
  child.on('error', err => {
    if (child.pid) return transportFailure(err);
    closed.resolve();
    stop(req.managed ? new CodexTurnFailure('CODEX_START_FAILED') : err);
  });
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', transportFailure);
  child.once('close', (code, signal) => {
    closed.resolve();
    transportFailure(new Error(`Codex app-server exited (${signal ?? code}) ${stderr.trim()}`.trim()));
  });
  const abort = () => stop(new Error('Codex execution cancelled'));
  req.signal?.addEventListener('abort', abort, { once: true });
  if (req.signal?.aborted) abort();
  const timer = setTimeout(() => {
    const verifying = identityRequestId !== undefined && pending.has(identityRequestId);
    stop(new CodexTurnFailure(verifying ? 'CODEX_IDENTITY_TIMEOUT' : 'CODEX_TIMEOUT'));
  }, req.timeoutMs);
  function kill(signal: NodeJS.Signals) {
    if (!child.pid) return;
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch { /* group already exited */ }
  }
  return {
    failure: failure.promise, send,
    async initialize() {
      await this.call('initialize', { clientInfo: CODEX_CLIENT_INFO, capabilities: {} });
      send({ method: 'initialized', params: {} });
      const settings = await this.call('config/read', {});
      const config = fields(settings.config);
      if (enforceManaged) checkManagedConfig(config);
      return config;
    },
    async call(method: string, params: Fields) {
      const id = ++nextId;
      if (home && method === 'account/read') identityRequestId = id;
      send({ method, params, id });
      const call = deferred<unknown>();
      pending.set(id, call);
      const result = await call.promise;
      // An empty object can acknowledge steer. A missing result must not become one.
      if (method === 'turn/steer' && !isFields(result)) throw new Error('Invalid Codex steer acknowledgement');
      return fields(result);
    },
    async close() {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', abort);
      stop(new Error('Codex turn settled'));
      child.stdin.end();
      kill('SIGTERM');
      const graceMs = req.killGraceMs ?? 1000;
      const grace = setTimeout(() => {
        kill('SIGKILL');
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }, graceMs);
      grace.unref?.();
      const killClose = setTimeout(() => {
        kill('SIGKILL');
        child.unref?.();
        closed.resolve();
      }, graceMs + 1000);
      killClose.unref?.();
      try { await closed.promise; } finally {
        clearTimeout(grace);
        clearTimeout(killClose);
        // The leader may have exited while descendants still own the process group.
        if (process.platform !== 'win32') kill('SIGKILL');
      }
    },
  };
}

export type CodexConnection = ReturnType<typeof connectCodex>;

const BRIDGE_MAX_PAGES = 32;
const BRIDGE_MAX_RETRIES = 40;
const BRIDGE_POLL_MS = 250;

function bridgeState(server: Fields) {
  // A connected transport can still have failed tool discovery. Never surface peer diagnostics.
  if (server.toolsError != null) return 'failed';
  if (!Object.hasOwn(server, 'runtimeStatus')) {
    // Legacy inventories omit runtimeStatus. A modern null may indicate a stale catalog.
    return Object.entries(fields(server.tools)).some(([name, tool]) => name.trim() && isFields(tool))
      ? 'connected' : 'unconfirmed';
  }
  switch (server.runtimeStatus) {
    case 'connected': case 'starting': case 'notStarted': case 'disabled':
    case 'authenticationRequired': case 'cancelled': case 'failed':
      return server.runtimeStatus;
    default: return 'unconfirmed';
  }
}

async function readBridgeState(rpc: CodexConnection, threadId: string, serverName: string) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  let scoped = true;
  while (seen.size < BRIDGE_MAX_PAGES) {
    let page: Fields;
    try {
      page = await rpc.call('mcpServerStatus/list', {
        ...(scoped && { threadId, serverName }), ...(cursor && { cursor }),
      });
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      // Only retry without filters when an older peer explicitly rejects those fields.
      if (scoped && !cursor && /(?:unknown|unexpected|unsupported) field\W+(?:threadId|serverName)\b/i.test(error.message)) {
        scoped = false;
        continue;
      }
      return 'unconfirmed';
    }
    if (!Array.isArray(page.data)) return 'unconfirmed';
    const matches = page.data.filter((server): server is Fields => isFields(server) && server.name === serverName);
    if (matches.length > 1) return 'unconfirmed';
    const server = matches[0];
    if (server) {
      if (!scoped && Object.hasOwn(server, 'runtimeStatus')) return 'unconfirmed';
      return bridgeState(server);
    }
    cursor = string(page.nextCursor);
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  return 'unconfirmed';
}

function display(value: unknown): string {
  if (value == null) return '';
  return safeSlice(typeof value === 'string' ? value : JSON.stringify(value), 12000);
}

// Limit individual tool outputs in the native context, never the saved final answer.
const ANALYSIS_TOOL_OUTPUT_TOKENS = 4096;

function createTranscript(emit: (item: LocalAgentTranscriptItem) => void) {
  const messages = new Map<string, { text: string; phase: string | undefined }>();
  const items = new Map<string, LocalAgentTranscriptItem>();
  const pendingEmit = new Map<string, LocalAgentTranscriptItem>();
  const lastEmitById = new Map<string, number>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let messageLength = 0;

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (!pendingEmit.size) return;
    const now = Date.now();
    const batch = [...pendingEmit.entries()];
    pendingEmit.clear();
    for (const [id, item] of batch) {
      lastEmitById.set(id, now);
      emit(item);
    }
  }

  function scheduleEmit(id: string, next: LocalAgentTranscriptItem, immediate: boolean) {
    if (immediate) {
      pendingEmit.delete(id);
      flush();
      lastEmitById.set(id, Date.now());
      emit(next);
      return;
    }
    const now = Date.now();
    const last = lastEmitById.get(id) ?? 0;
    if (now - last >= 120) {
      pendingEmit.delete(id);
      lastEmitById.set(id, now);
      emit(next);
      return;
    }
    pendingEmit.set(id, next);
    if (!flushTimer) {
      flushTimer = setTimeout(flush, Math.max(20, 120 - (now - last)));
      flushTimer.unref?.();
    }
  }

  function update(method: string, p: Fields) {
    const item = fields(p.item);
    const id = string(item.id ?? p.itemId);
    if (!id) return;
    const delta = string(p.delta);
    const type = item.type ?? ({
      'item/agentMessage/delta': 'agentMessage',
      'item/reasoning/textDelta': 'reasoning',
      'item/reasoning/summaryTextDelta': 'reasoning',
      'item/commandExecution/outputDelta': 'commandExecution',
    } as Record<string, string>)[method];
    const done = method === 'item/completed';
    const isDelta = method.endsWith('Delta') || method.endsWith('/delta');
    const old = items.get(id);
    const now = Date.now();
    const base = { id: `codex-${id}`, startedAt: old && 'startedAt' in old ? old.startedAt : now, updatedAt: now };
    let next: LocalAgentTranscriptItem;
    if (type === 'agentMessage' || type === 'reasoning') {
      const kind = type === 'agentMessage' ? 'message' : 'thinking';
      const previous = kind === 'message' ? messages.get(id)?.text ?? '' : old?.kind === 'thinking' ? old.text : '';
      const parts = [item.summary, item.content].flatMap(value => Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);
      const text = string(item.text) || parts.join('\n') || previous + delta;
      if (kind === 'message') {
        messageLength += text.length - previous.length;
        if (messageLength > 8 * 1024 * 1024) throw new Error('Codex response too large');
        messages.set(id, { text, phase: typeof item.phase === 'string' ? item.phase : messages.get(id)?.phase });
      }
      next = { ...base, kind, text: safeSlice(text, kind === 'message' ? 16384 : 24000), streaming: !done,
        ...(done && old && { durationMs: tokenCount(item.durationMs) ?? Math.max(0, now - base.startedAt) }) };
    } else {
      const prior = old?.kind === 'tool' ? old : undefined;
      let title: string;
      let input: unknown;
      let output: unknown;
      switch (type) {
        case 'commandExecution':
          title = 'Shell command';
          output = item.aggregatedOutput ?? ((prior?.output ?? '') + delta);
          break;
        case 'fileChange': title = 'File changes'; input = item.changes; break;
        case 'mcpToolCall':
          title = [item.server, item.tool].filter(Boolean).join('/') || 'MCP tool';
          input = item.arguments;
          output = item.error ?? item.result;
          break;
        case 'webSearch': title = 'Web search'; input = item.query ?? item.action; break;
        default: return;
      }
      const action = Array.isArray(item.commandActions) && item.commandActions.length === 1
        ? fields(item.commandActions[0]) : {};
      const category = type === 'fileChange' ? 'edit' : type === 'webSearch' || action.type === 'search' ? 'search'
        : action.type === 'read' || action.type === 'listFiles' ? 'read'
        : type === 'commandExecution' ? prior?.category ?? 'command' : 'tool';
      const args = fields(item.arguments);
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const path = string(fields(changes[0]).path);
      const argument = path ? path + (changes.length > 1 ? ` (+${changes.length - 1})` : '')
        : string(action.query ?? action.path ?? item.query ?? fields(item.action).query ?? item.command ??
          args.command ?? args.query ?? args.path ?? args.filePath);
      const summary = safeSlice(argument.replace(/[\s\p{Cc}]+/gu, ' ').trim(), 160);
      const failed = item.status === 'failed' || item.status === 'declined' || !!item.error ||
        (typeof item.exitCode === 'number' && item.exitCode !== 0);
      next = { ...prior, ...base, kind: 'tool', toolName: type === 'mcpToolCall' ? title : string(type), title,
        category, ...(summary && { summary }),
        status: done ? failed ? 'failed' : 'completed' : 'running',
        ...(typeof item.command === 'string' ? { command: display(item.command) } : {}),
        ...(input != null ? { input: display(input) } : {}),
        ...(output != null ? { output: display(output) } : {}),
        ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
        ...(tokenCount(item.durationMs) !== undefined ? { durationMs: item.durationMs as number }
          : done && prior ? { durationMs: Math.max(0, now - base.startedAt) } : {}),
      };
    }
    const firstOutputDelta = type === 'commandExecution' && isDelta && !(old?.kind === 'tool' && old.output);
    items.set(id, next);
    scheduleEmit(id, next, done || !isDelta || firstOutputDelta);
  }
  function response(analysis: boolean) {
    // Only suppress explicitly labeled progress when a final answer exists.
    // Older peers send unphased messages. The streamed transcript retains every item.
    const parts = [...messages.values()];
    const hasFinal = analysis && parts.some(m => m.phase === 'final_answer' && m.text.trim());
    return parts.filter(m => m.text && (!hasFinal || m.phase !== 'commentary')).map(m => m.text).join('\n\n');
  }
  return { update, flush, response };
}

function requiredId(value: unknown, kind: string): string {
  const id = string(fields(value).id);
  if (!id) throw new Error(`Codex did not return a ${kind} id`);
  return id;
}

// Thread totals include earlier turns. Anchor the first update to its last
// model call, then use cumulative differences, including for duplicate frames.
export function codexUsage(tokenUsage: Fields, resumed: boolean, baseline: Record<string, number>) {
  const last = fields(tokenUsage.last);
  const total = fields(tokenUsage.total);
  const usage: Record<string, number> = {};
  for (const [key, source] of Object.entries({
    input_tokens: 'inputTokens', cached_input_tokens: 'cachedInputTokens', output_tokens: 'outputTokens',
    reasoning_output_tokens: 'reasoningOutputTokens', total_tokens: 'totalTokens',
  })) {
    const value = tokenCount(last[source] ?? last[key]);
    const running = tokenCount(total[source] ?? total[key]);
    if (running !== undefined && (value !== undefined || !resumed || baseline[key] !== undefined)) {
      baseline[key] ??= resumed ? Math.max(0, running - value!) : 0;
      if (running >= baseline[key]!) usage[key] = running - baseline[key]!;
    } else if (value !== undefined) usage[key] = value;
  }
  const prompt = tokenCount(last.inputTokens ?? last.input_tokens);
  if (prompt !== undefined && prompt !== usage.input_tokens) usage.contextTokens = prompt;
  const size = tokenCount(tokenUsage.modelContextWindow ?? tokenUsage.model_context_window);
  if (size) usage.contextWindow = size;
  return Object.keys(usage).length ? usage : undefined;
}

export async function runCodexRpcTask(req: CodexRpcExecutionRequest): Promise<CodexRpcExecutionResult> {
  if (req.accountId !== req.managed?.accountId) throw new Error('Codex account unavailable');
  if (req.signal.aborted) throw new Error('Codex execution cancelled before start');
  if (req.codexAutoReview && req.hostFullAccess) throw new Error('Conflicting Codex session permissions');
  const startedAt = Date.now();
  const prefix = (req.turnIndex ?? 1) > 1 ? `t${req.turnIndex}-` : '';
  let threadId = '';
  let turnId = '';
  let active = false;
  let startingTurn = false;
  const early: [string, Fields][] = [];
  let usage: Record<string, number> | undefined;
  const baseline: Record<string, number> = {};
  const completed = deferred<void>();
  const fastApplied = req.fastMode === true && req.modelSupportsFastTier !== false;
  let continuationMode: CodexRpcExecutionResult['continuationMode'] = 'started';
  function event(value: LocalAgentStreamEvent) {
    try { req.onEvent?.(value); } catch { /* observer only */ }
  }
  function emit(item: LocalAgentTranscriptItem) {
    event({ kind: item.kind === 'status' || item.kind === 'user' ? 'phase' : item.kind,
      summary: item.kind === 'tool' ? [item.title, item.summary].filter(Boolean).join(' · ')
        : 'title' in item && item.title ? item.title : item.kind,
      ...(threadId ? { threadId } : {}), transcript: { ...item, id: prefix + item.id } });
  }
  function status(id: string, title: string, tone: 'info' | 'warning' = 'info') {
    emit({ kind: 'status', id, at: Date.now(), title, tone });
  }
  const transcript = createTranscript(emit);
  // Keep commands, reviewer rationale and arbitrary peer strings out of status records.
  const reviews = new Map<string, { id: string; done: boolean }>();
  let policyDenials = 0;
  function reviewEvent(p: Fields, done: boolean) {
    const key = string(p.reviewId);
    if (!key || key.length > 256 || p.threadId !== threadId || p.turnId !== turnId) return;
    const record = reviews.get(key) ?? { id: 'codex-review-' + (reviews.size + 1), done: false };
    if (record.done) return;
    reviews.set(key, record);
    record.done = done;
    if (!done) return status(record.id, 'Codex auto-review in progress');
    switch (fields(p.review).status) {
      case 'approved': return status(record.id, 'Codex auto-review approved');
      case 'denied':
        policyDenials++;
        return status(record.id, 'Codex auto-review denied', 'warning');
      case 'timedOut': return status(record.id, 'Codex auto-review timed out', 'warning');
      case 'aborted': return status(record.id, 'Codex auto-review aborted', 'warning');
      default: return status(record.id, 'Codex auto-review result unknown', 'warning');
    }
  }
  function notify(method: string, p: Fields) {
    if (!threadId || (p.threadId && p.threadId !== threadId)) return;
    // A single stdout chunk can contain the turn/start response and all its events.
    if (startingTurn) { early.push([method, p]); return; }
    if (!active || (p.turnId && p.turnId !== turnId)) return;
    if (autoReview && (method === 'item/autoApprovalReview/started' || method === 'item/autoApprovalReview/completed')) {
      reviewEvent(p, method === 'item/autoApprovalReview/completed');
    } else if (method === 'turn/completed') {
      const turn = fields(p.turn);
      if (turn.id && turn.id !== turnId) return;
      active = false;
      transcript.flush();
      if (turn.status === 'completed') completed.resolve();
      else if (turn.status === 'interrupted' && policyDenials) completed.reject(new CodexAutoReviewError(policyDenials));
      else if (fields(turn.error).codexErrorInfo === 'usageLimitExceeded')
        completed.reject(new CodexTurnFailure('QUOTA_EXHAUSTED', policyDenials));
      else if (req.managed) completed.reject(new CodexTurnFailure('CODEX_TURN_FAILED', policyDenials));
      else completed.reject(new Error(string(fields(turn.error).message) || `Codex turn ${turn.status ?? 'failed'}`));
    } else if (method === 'thread/tokenUsage/updated') {
      const tokenUsage = fields(p.tokenUsage);
      const sample = codexUsage(tokenUsage, continuationMode === 'resumed', baseline);
      if (!sample) return;
      usage = sample;
      event({ kind: 'phase', summary: 'Codex token usage updated', threadId, usage, usageOnly: true });
    } else if (method.startsWith('item/')) transcript.update(method, p);
  }
  const confinement = process.platform === 'linux' && req.confinement?.canConfine() === true ? req.confinement : undefined;
  if (req.additionalReadRoots?.length && !confinement)
    throw new Error('Codex requires full Linux sandbox enforcement for additional read roots');
  let launchPlan = buildCodexLaunchPlan(req, req.managed?.home);
  let externallyConfined = false;
  if (confinement) {
    const activeHome = launchPlan.activeHome;
    const writableRoots = activeHome && existsSync(activeHome) ? [activeHome] : [];
    const imageReadRoots = (req.images ?? [])
      .map(img => img.localPath)
      .filter((p): p is string => Boolean(p));
    const additionalReadRoots = [...(req.additionalReadRoots ?? []), ...imageReadRoots];
    const confined = await confinement.prepare(
      [launchPlan.command, ...launchPlan.args],
      {
        sessionId: req.runId ?? 'codex-turn',
        mode: req.allowWrite ? 'workspace-write' : 'read-only',
        workspaceRoot: req.cwd,
        ...(req.stateDir ? { stateDir: req.stateDir } : {}),
        ...(activeHome ? { activeAccountHome: activeHome } : {}),
        ...(writableRoots.length ? { engineWritableRoots: writableRoots } : {}),
        ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
        ...(req.hostFullAccess ? { hostFullAccess: true } : {}),
        executablePath: req.command,
        gitWritePolicy: 'safe-commit',
      },
      req.signal,
    );
    const [bin, ...argv] = confined.argv;
    if (!bin) throw new Error('Confined Codex launch command is empty');
    if (confined.backend !== 'bwrap' || confined.enforcement !== 'full')
      throw new Error('Codex requires full Linux sandbox enforcement');
    launchPlan = {
      ...launchPlan,
      command: bin,
      args: argv,
      cwd: confined.cwd,
    };
    externallyConfined = true;
  }
  // An approved action can escape Codex's own sandbox. Only allow a reviewer
  // when the independent outer sandbox still enforces the delegated boundary.
  const autoReview = req.codexAutoReview && externallyConfined;
  const approval = autoReview
    ? { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' } as const
    : { approvalPolicy: 'never' } as const;
  const rpc = connectCodex(req, notify, req.managed?.home, launchPlan);
  let checkingBridge = false;
  async function checkBridge(serverName: string) {
    let previous: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const state = await readBridgeState(rpc, threadId, serverName);
      const title = `Codex MCP bridge ${serverName}: ${state}`;
      if (state !== previous) status('codex-bridge', title, state === 'connected' ? 'info' : 'warning');
      if (!req.requireBridgeConnected || state === 'connected') return;
      if ((state !== 'starting' && state !== 'notStarted') || attempt >= BRIDGE_MAX_RETRIES) return title;
      previous = state;
      // The connection's existing timeout and cancellation also interrupt the pause between polls.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([rpc.failure, new Promise<void>(resolve => { timer = setTimeout(resolve, BRIDGE_POLL_MS); })]);
      } finally { clearTimeout(timer); }
    }
  }

  const input = codexUserInput;
  async function execute() {
    const configObj = await rpc.initialize();
    await req.managed?.verify(rpc);
    const inherited = fields(configObj.mcp_servers);
    const configuredNetworkAccess = !req.managed && fields(configObj.sandbox_workspace_write).network_access === true;
    let bridge = req.bridgeServerName;
    let config: Fields | undefined;
    const baseBridge = bridge ?? 'dsh';
    if (req.bridgeServerConfig) {
      if (!/^[\w-]+$/.test(baseBridge)) throw new Error('Invalid Codex bridge server name');
      bridge = baseBridge;
      let suffix = 2;
      while (Object.hasOwn(inherited, bridge)) bridge = `${baseBridge}_${suffix++}`;
      config = Object.fromEntries(Object.entries(req.bridgeServerConfig).map(([k, v]) => [`mcp_servers.${bridge}.${k}`, v]));
    }
    const analysis = req.coordinatorAnalysis === true && !req.allowWrite;
    const configuredLimit = configObj.tool_output_token_limit;
    if (analysis && (configuredLimit == null || (typeof configuredLimit === 'number' && configuredLimit > ANALYSIS_TOOL_OUTPUT_TOKENS))) {
      config = { ...config, tool_output_token_limit: ANALYSIS_TOOL_OUTPUT_TOKENS };
    }
    const rewriteBridgeLabel = (text: string | undefined): string | undefined =>
      text && bridge && bridge !== baseBridge
        ? text.replaceAll(`DSH capabilities on ${baseBridge}:`, `DSH capabilities on ${bridge}:`)
        : text;

    const priority = fastApplied ? { serviceTier: 'priority' } : {};
    const effectiveDevInstructions = rewriteBridgeLabel(req.developerInstructions);
    const threadParams = { cwd: req.cwd, model: req.cliModel, ...approval,
      sandbox: req.allowWrite ? 'workspace-write' : 'read-only', ...(config ? { config } : {}), ...priority };
    const start = () => rpc.call('thread/start', { ...threadParams,
      ...(effectiveDevInstructions ? { developerInstructions: effectiveDevInstructions } : {}) });
    let prompt = req.prompt;
    let opened: Fields;
    if (req.resumeThreadId) {
      const resume = async () => {
        try { return await rpc.call('thread/resume', { ...threadParams, threadId: req.resumeThreadId, excludeTurns: true }); }
        catch (error) {
          if (!(error instanceof RpcError) || !/excludeTurns|unknown field|unexpected field|invalid params/i.test(error.message)) throw error;
          return rpc.call('thread/resume', { ...threadParams, threadId: req.resumeThreadId });
        }
      };
      let unarchived = false;
      for (;;) {
        try { opened = await resume(); break; } catch (err) {
          if (!(err instanceof RpcError)) throw err;
          if (!unarchived && /\barchived\b/i.test(err.message)) {
            await rpc.call('thread/unarchive', { threadId: req.resumeThreadId });
            unarchived = true;
            continue;
          }
          if (req.requireOriginalThread || !req.fallbackHistoryPrompt || !/no rollout found|(?:thread|session|rollout)\b.*(?:not found|does not exist)|unknown thread/i.test(err.message)) throw err;
          prompt = await req.resolveFallbackHistory?.() ?? req.fallbackHistoryPrompt;
          req.signal.throwIfAborted();
          opened = await start();
          continuationMode = 'restarted_with_history';
          break;
        }
      }
      if (continuationMode !== 'restarted_with_history') {
        continuationMode = 'resumed';
        const rawNotices = [req.policyUpdateNotice, req.developerInstructionsOnResume]
          .map(part => rewriteBridgeLabel(part)?.trim())
          .filter((part): part is string => Boolean(part));
        const notice = [...new Set(rawNotices)].join('\n\n');
        if (notice) prompt = `[Execution Policy Update]\n${notice}\n\n${prompt}`;
      }
    } else opened = await start();

    threadId = requiredId(opened.thread, 'thread');
    if ((req.requireOriginalThread || (req.managed && continuationMode === 'resumed')) && threadId !== req.resumeThreadId)
      throw new Error('Repair requires the original thread.');
    // Older servers may silently discard unknown options. Check the effective
    // thread policy before submitting the prompt, including recovery starts.
    if (autoReview && (opened.approvalPolicy !== approval.approvalPolicy || opened.approvalsReviewer !== 'auto_review'))
      throw new CodexAutoReviewError();
    event({ kind: 'meta', summary: 'Codex thread ready', threadId,
      ...(req.codexAutoReview && { adapterEvidence: { ...approval } }) });
    status('codex-init', 'Codex session initialized');
    if (autoReview) status('codex-review-mode', 'Codex native auto-review enabled');
    else if (req.codexAutoReview) status('codex-review-mode',
      'Codex auto-review unavailable without the outer sandbox. Approval requests are disabled.', 'warning');
    if (req.fastMode) status('codex-fast', fastApplied ? 'Codex Fast mode enabled (priority)' :
      'Codex Fast mode skipped: selected model does not advertise priority tier', fastApplied ? 'info' : 'warning');
    if (req.requireBridgeConnected && (!config || !Object.keys(config).length)) {
      if (req.managed) throw new CodexTurnFailure('CODEX_BRIDGE_UNAVAILABLE');
      throw new Error('Codex MCP bridge not configured');
    }
    if (bridge) {
      checkingBridge = true;
      const failure = await checkBridge(bridge);
      checkingBridge = false;
      if (failure && req.managed) throw new CodexTurnFailure('CODEX_BRIDGE_UNAVAILABLE');
      if (failure) throw new Error(failure);
    }

    const worktreeGitRoots = !externallyConfined && req.allowWrite ? resolveSafeWorktreeGitWritableDirs(req.cwd) : [];
    const sandboxPolicy = externallyConfined
      ? { type: 'externalSandbox' as const, networkAccess: 'enabled' as const }
      : req.allowWrite
        ? { type: 'workspaceWrite' as const, writableRoots: [req.cwd, ...worktreeGitRoots], ...(configuredNetworkAccess ? { networkAccess: true } : {}) }
        : { type: 'readOnly' as const };
    const turnParams = { threadId, input: input(prompt, req.images), model: req.cliModel,
      ...(req.cliEffort ? { effort: req.cliEffort } : {}), ...approval,
      sandboxPolicy,
      ...priority, ...(req.fastMode === false ? { serviceTierForTurn: 'default' } : {}),
    };
    req.signal.throwIfAborted();
    req.onPromptSending?.();
    startingTurn = true;
    const result = await rpc.call('turn/start', turnParams);
    turnId = requiredId(result.turn, 'turn');
    startingTurn = false;
    active = true;
    event({ kind: 'phase', summary: 'Codex turn started', threadId, promptAccepted: true });
    for (const [method, params] of early) notify(method, params);
    early.length = 0;
    if (active) {
      req.onHandleReady?.({
        async steer(text, images): Promise<LiveSteerResult> {
          if (!active || req.signal.aborted) return { status: 'not_sent' };
          const params = { threadId, expectedTurnId: turnId, input: input(text, images) };
          try {
            const ack = await rpc.call('turn/steer', params);
            if (ack.turnId !== undefined && ack.turnId !== turnId) return { status: 'unknown' };
            return { status: 'accepted' };
          } catch {
            // The peer may have consumed the input before the reply was lost.
            return { status: 'unknown' };
          }
        },
        async interrupt() {
          if (active) await rpc.call('turn/interrupt', { threadId, turnId });
        },
      });
    }
    // Name only newly created threads. Some older servers ignore unknown
    // methods entirely, so a cosmetic operation must never hold up the turn.
    let naming: Promise<void> | undefined;
    if (continuationMode !== 'resumed' && req.sessionTitle && !string(fields(opened.thread).name).trim()) {
      naming = rpc.call('thread/name/set', { threadId, name: req.sessionTitle }).then(() => {}, () => {
        status('codex-name', 'Codex title was not synced. Retry from Sessions.', 'warning');
      });
    }
    await completed.promise;
    if (naming) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([naming, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
      } finally { clearTimeout(timer); }
    }
    const response = transcript.response(analysis);
    if (!response && policyDenials) throw new CodexAutoReviewError(policyDenials);
    if (!response) throw new Error('Codex completed without a text response');
    return { response, threadId, fastApplied, continuationMode, durationMs: Date.now() - startedAt, ...(usage ? { usage } : {}),
      ...(policyDenials && { policyDenials }) };
  }
  try {
    const outcome = await Promise.race([execute(), rpc.failure]);
    // The turn has succeeded. Even a transport failure or exit during archive
    // must not win the execution race and discard a validated response.
    if (req.autoArchive && !req.signal.aborted) {
      let timer: NodeJS.Timeout | undefined;
      try {
        if (typeof req.hasQueuedPrompts === 'function' ? req.hasQueuedPrompts() : req.hasQueuedPrompts) return outcome;
        await Promise.race([
          rpc.call('thread/archive', { threadId: outcome.threadId }),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); }),
        ]);
      } catch { /* Optional native list housekeeping. */ }
      finally { clearTimeout(timer); }
    }
    return outcome;
  } catch (error) {
    if (checkingBridge) {
      // A transport failure can include stderr or an invalid frame from the bridge.
      if (req.signal.aborted) throw new Error('Codex execution cancelled');
      if (error instanceof CodexTurnFailure) throw error;
      throw new Error('Codex MCP bridge status unavailable');
    }
    if (autoReview && !turnId && error instanceof RpcError && /approvals?[_ ]?reviewer|auto_review/i.test(error.message))
      throw new CodexAutoReviewError();
    throw error;
  } finally { active = false; await rpc.close(); }
}
