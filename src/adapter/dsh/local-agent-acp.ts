import { LocalTurnFailure, hasPostDenialAnswer, permissionWasDenied } from '../../core/local-turn-receipt.ts';
import { isAgyProviderFailureNotice } from '../../core/agy-provider-notice.ts';
import { spawn } from 'node:child_process';
import { agyPromptInput } from '../engines/agy/acp/protocol.ts';
export { agyPromptInput } from '../engines/agy/acp/protocol.ts';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isUnshareableHostTool } from '../../core/host-tool-policy.ts';
import { safeSlice, type LocalAgentImageAttachment, type LocalAgentTranscriptItem } from '../../core/local-agent-runs.ts';
import { envForLocalAgent } from '../agents/cli.ts';
import { isProtectedExternalReadPath, isWithinAdditionalReadRoots } from '../engines/agy/runtime/permission-manager.ts';
import { terminalFamily, terminalFrame } from './agy-terminal-policy.ts';
import { agyTerminalGate, staticTerminalReply, type LiveTerminalPolicy, type TerminalReply } from './agy-terminal-permission.ts';
import type { LocalAgentStreamEvent } from './local-agent-executor.ts';

export type AgyAcpMcpServerSpec =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> };

export interface AgyAcpTurnRequest {
  command: string;
  cliModel: string;
  cliEffort?: string;
  prompt: string;
  images?: LocalAgentImageAttachment[];
  systemInstructions?: string;
  fallbackHistoryPrompt?: string;
  cwd: string;
  allowWrite: boolean;
  additionalReadRoots?: readonly string[];
  agyPermissionReview?: boolean;
  agyLiveTerminalPolicy?: LiveTerminalPolicy;
  timeoutMs: number;
  /** Time for the ACP peer to acknowledge cancellation before SIGTERM. */
  cancelGraceMs?: number;
  /** Time between SIGTERM and forced termination. */
  killGraceMs?: number;
  signal: AbortSignal;
  resumeThreadId?: string;
  turnIndex?: number;
  mcpServers?: readonly AgyAcpMcpServerSpec[];
  resolveMcpServers?: (caps: { mcpHttp: boolean }) => readonly AgyAcpMcpServerSpec[] | Promise<readonly AgyAcpMcpServerSpec[]>;
  bridgeServerName?: string;
  extraArgs?: readonly string[];
  onEvent?: (event: LocalAgentStreamEvent) => void;
}

export interface AgyAcpTurnResult {
  policyDenials?: number;
  response: string;
  durationMs: number;
  threadId?: string;
  usage?: Record<string, unknown>;
  continuationMode: 'new_thread' | 'resumed_thread' | 'restarted_with_history';
  systemDelivery?: 'meta_append' | 'prompt_prefix';
}

type Dict = Record<string, unknown>;
function record(value: unknown): Dict {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Dict : {};
}
function records(value: unknown): Dict[] {
  return Array.isArray(value) ? value.map(record) : [];
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

type Policy = Pick<AgyAcpTurnRequest, 'allowWrite' | 'cwd' | 'bridgeServerName' | 'additionalReadRoots'>;
type Decision = { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } };
const cancelled = (): Decision => ({ outcome: { outcome: 'cancelled' } });

function workspacePath(cwd: string, target: string, allowRoot = true): boolean {
  if (!target.trim() || target.includes('\0')) return false;
  try {
    const root = realpathSync(cwd);
    const base = parse(target).root;
    let current = base || root;
    const protectedPath = (path: string) => /(?:^|[/\\])\.git(?:[/\\]|$)/i.test(path);
    // Follow each existing component before processing '..', including symlinks
    // preceding a not-yet-created file. A dangling symlink fails closed.
    for (const part of target.slice(base.length).split(process.platform === 'win32' ? /[\\/]/ : sep)) {
      if (!part || part === '.') continue;
      current = part === '..' ? dirname(current) : join(current, part);
      if (protectedPath(current)) return false;
      if (lstatSync(current, { throwIfNoEntry: false })) current = realpathSync(current);
      if (protectedPath(current)) return false;
    }
    const rel = relative(root, current);
    return (allowRoot || rel !== '') && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function pathsIn(value: unknown, key = ''): string[] {
  if (Array.isArray(value)) return value.flatMap(item => pathsIn(item, key));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([name, item]) => pathsIn(item, name));
  }
  return typeof value === 'string' && /(?:paths?|files?|directories|directory|targets?|source|destination|from|to|src|dest|cwd|dir)$/i.test(key)
    ? [value] : [];
}

function isAgyMcpSchemaPath(target: string): boolean {
  const normalized = target.replace(/\\/g, '/');
  if (normalized.includes('/../') || normalized.endsWith('/..') || normalized.includes('\0')) return false;
  return /(?:^|\/)(?:\.gemini|\.dsh\/agy-acp)\/(?:[^/]+\/)*mcp\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.json$/.test(normalized);
}

export function isAgyTerminalCall(call: Dict): boolean {
  // Genuine MCP calls may be tagged execute but their arguments belong to the
  // user's server, not our shell parser. Never classify native commands by a
  // contradictory read/edit label.
  const name = string(call.name) || string(call.title).replace(/^Run /, '').replace(/\?$/, '');
  if (/^(?:interaction_|ask_user|ask_question)/i.test(string(call.toolCallId)) || /^ask_(?:user|question)/i.test(name)) return false;
  if (/^(?:mcp_.+|call_mcp_tool|list_resources|read_resource)$/.test(name)) return false;
  if (terminalFrame(call)) return true;
  return call.kind === 'execute' && !/^MCP Tool [A-Za-z0-9_.:-]+\??$/.test(string(call.title));
}

export function evaluateAgyPermissionRequest(params: unknown, policy: Policy): Decision {
  const frame = record(params);
  const call = record(frame.toolCall);
  const name = string(call.name) || string(call.title).replace(/^Run /, '').replace(/\?$/, '');
  const kind = string(call.kind);
  const toolId = string(call.toolCallId);
  if (/^(?:interaction_|ask_user|ask_question)/i.test(toolId) || /^ask_(?:user|question)/i.test(name)) return cancelled();
  if (isAgyTerminalCall(call)) return staticTerminalReply(frame, { ...policy, reviewEnabled: false, active: true }).decision;
  const inputs = [record(call.rawInput), record(call.args)];
  const mutation = /^(?:edit|delete|move)$/.test(kind) || /^(?:write_file|edit_file|delete_file|create_file|apply_patch)$/.test(name);
  const isMcpCall = !mutation && (/^(?:mcp_.+|call_mcp_tool|list_resources|read_resource)$/.test(name) || /^MCP Tool [A-Za-z0-9_.:-]+\??$/.test(string(call.title)));
  const paths = pathsIn([call.rawInput, call.args, call.locations]);
  let allowed = false;
  let singleUseOnly = false;
  if (mutation) {
    allowed = policy.allowWrite && paths.length > 0 && paths.every(path => workspacePath(policy.cwd, path));
  } else if (isMcpCall) {
    // AGY 1.5.x tags `call_mcp_tool` with `kind: "execute"`, so MCP must be evaluated before shell execution.
    const serverName = inputs.map(i => string(i.ServerName)).find(Boolean)
      ?? (/^mcp_([^_]+)_.+$/.exec(name)?.[1] ?? '');
    const bridgedTool = inputs.map(i => string(i.ToolName)).find(Boolean)
      ?? (policy.bridgeServerName && name.startsWith(`mcp_${policy.bridgeServerName}_`)
        ? name.slice(`mcp_${policy.bridgeServerName}_`.length)
        : '');
    if (policy.bridgeServerName && serverName === policy.bridgeServerName && bridgedTool && isUnshareableHostTool(bridgedTool)) {
      allowed = false;
    } else {
      allowed = true;
      if (!policy.allowWrite && (!policy.bridgeServerName || serverName !== policy.bridgeServerName)) {
        singleUseOnly = true;
      }
    }
  } else if (/^(?:read_file|view_file|grep_search|find_by_name|list_dir)$/.test(name) || /^(?:read|search|think|fetch)$/.test(kind)) {
    allowed = paths.every(path =>
      workspacePath(policy.cwd, path) ||
      isAgyMcpSchemaPath(path) ||
      isWithinAdditionalReadRoots(path, policy.cwd, policy.additionalReadRoots));
  }
  const options = records(frame.options);
  const allowedKinds = singleUseOnly ? ['allow_once'] : ['allow_once', 'allow_always'];
  for (const choiceKind of allowed ? allowedKinds : ['reject_once']) {
    const id = options.find(option => option.kind === choiceKind && string(option.optionId))?.optionId;
    if (typeof id === 'string') return { outcome: { outcome: 'selected', optionId: id } };
  }
  return cancelled();
}

const KNOWN_ACP_TOOL_LABELS = new Set([
  'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir',
  'write_file', 'edit_file', 'delete_file', 'create_file', 'apply_patch',
]);

function describeLegacyToolDenial(params: unknown, policy: Policy): { family: string; reason: string } {
  const frame = record(params);
  const call = record(frame.toolCall);
  const name = string(call.name) || string(call.title).replace(/^Run /, '').replace(/\?$/, '');
  const kind = string(call.kind);
  const toolId = string(call.toolCallId);
  if (/^(?:interaction_|ask_user|ask_question)/i.test(toolId) || /^ask_(?:user|question)/i.test(name)) {
    return { family: 'interaction', reason: 'interactive prompt not permitted in delegated turn' };
  }
  const mutation = /^(?:edit|delete|move)$/.test(kind) || /^(?:write_file|edit_file|delete_file|create_file|apply_patch)$/.test(name);
  const label = KNOWN_ACP_TOOL_LABELS.has(name) ? name : (kind || 'tool');
  if (mutation) {
    return { family: label, reason: policy.allowWrite ? 'edit target outside workspace' : 'write operation in read-only turn' };
  }
  if (/^(?:read_file|view_file|grep_search|find_by_name|list_dir)$/.test(name) || /^(?:read|search|think|fetch)$/.test(kind)) {
    const paths = pathsIn([call.rawInput, call.args, call.locations]);
    if (paths.some(p => isAbsolute(p) && isProtectedExternalReadPath(p))) {
      return { family: label, reason: 'sensitive or protected path blocked' };
    }
    if (paths.some(p => !workspacePath(policy.cwd, p) && !isAgyMcpSchemaPath(p) && !isWithinAdditionalReadRoots(p, policy.cwd, policy.additionalReadRoots))) {
      return { family: label, reason: 'path outside permitted workspace (pass external docs in read_paths or screenshots in image_paths)' };
    }
  }
  return { family: 'tool', reason: 'permission policy' };
}

type Rpc = (method: string, params: Dict) => Promise<Dict>;

async function configure(rpc: Rpc, sessionId: string, sessionObj: Dict, request: AgyAcpTurnRequest) {
  let available = records(sessionObj.configOptions);
  const suffix = /(?:-|::|:)(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(request.cliModel);
  const baseModel = suffix ? request.cliModel.slice(0, suffix.index) : request.cliModel;
  const effort = request.cliEffort ?? suffix?.[1];
  const hasConfigModel = available.some(o => o.id === 'model' || o.category === 'model');
  if (!hasConfigModel && sessionObj.models && typeof sessionObj.models === 'object') {
    const modelsObj = record(sessionObj.models);
    const list = records(modelsObj.availableModels).map(m => string(m.modelId || m.id)).filter(Boolean);
    const currentModelId = string(modelsObj.currentModelId);
    if (list.length > 0 || currentModelId) {
      const candidates = [
        request.cliModel,
        ...(effort ? [`${baseModel}-${effort}`] : []),
        baseModel,
      ].filter(Boolean);
      const matched = candidates.find(c => c === currentModelId || list.includes(c));
      if (!matched) throw new Error('AGY ACP does not advertise requested model: ' + request.cliModel);
      if (matched !== currentModelId) {
        await rpc('session/set_model', { sessionId, modelId: matched });
      }
    }
  }
  for (const category of ['model', 'effort']) {
    const option = available.find(o => category === 'model' ? o.id === 'model' || o.category === 'model'
      : o.id === 'thought_level' || o.id === 'reasoning_effort');
    if (!option || typeof option.id !== 'string') continue;
    const values = records(option.options).flatMap(o => o.options ? records(o.options) : [o]);
    const wants = category === 'model' ? [request.cliModel, suffix && baseModel] : [effort];
    const value = wants.find(want => want && (want === option.currentValue || values.some(v => v.value === want)));
    if (!value && category === 'model') throw new Error('AGY ACP does not advertise requested model: ' + request.cliModel);
    if (value && value !== option.currentValue) {
      const result = await rpc('session/set_config_option', { sessionId, configId: option.id, value });
      if (Array.isArray(result.configOptions)) available = records(result.configOptions);
    }
  }
}

type ToolItem = Extract<LocalAgentTranscriptItem, { kind: 'tool' }>;
type TextItem = Extract<LocalAgentTranscriptItem, { kind: 'thinking' | 'message' }>;

export function agyTranscript(request: Pick<AgyAcpTurnRequest, 'turnIndex' | 'onEvent'>) {
  const prefix = (request.turnIndex ?? 1) > 1 ? `t${request.turnIndex}-` : '';
  const tools = new Map<string, ToolItem>();
  const active = new Set<string>();
  let block: TextItem | undefined;
  let sequence = 0;
  let response = '';
  let denied = 0;
  let denialOffset = 0;
  let terminalDenialsOnly = true;
  const recentDenials: string[] = [];
  let usage: Dict | undefined;

  function emit(item: LocalAgentTranscriptItem, currentSessionId?: string, terminal = false) {
    const kind = item.kind === 'status' || item.kind === 'user' ? 'phase' : item.kind;
    request.onEvent?.({
      kind,
      summary: 'title' in item && item.title ? item.title : kind,
      ...(terminal ? { agyTerminalRequested: true as const } : {}),
      ...(currentSessionId ? { threadId: currentSessionId } : {}),
      transcript: item,
    });
  }
  function finishText() {
    if (!block) return;
    emit({ ...block, streaming: false, durationMs: Date.now() - block.startedAt });
    block = undefined;
  }
  function update(data: Dict) {
    const now = Date.now();
    switch (data.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const kind = data.sessionUpdate === 'agent_message_chunk' ? 'message' : 'thinking';
        const text = string(record(data.content).text);
        if (!text) return;
        if (kind === 'message') {
          response += text;
          if (response.length > 8 * 1024 * 1024) throw new Error('AGY ACP response exceeds size limit');
        }
        if (block?.kind !== kind) finishText();
        const item: TextItem = { kind, id: block?.id ?? prefix + kind + '-' + ++sequence, startedAt: block?.startedAt ?? now,
          updatedAt: now, streaming: true, text: safeSlice((block?.text ?? '') + text, 24_000) };
        block = item;
        emit(item);
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        finishText();
        const key = string(data.toolCallId);
        if (!key) return;
        const prior = tools.get(key);
        const name = string(data.name) || prior?.toolName || string(data.title) || 'tool';
        const status = data.status === 'completed' || data.status === 'failed' ? data.status
          : data.status ? 'running' : prior?.status ?? 'running';
        const item: ToolItem = { ...prior, id: prefix + 'tool-' + key, kind: 'tool', toolName: name,
          title: string(data.title) || prior?.title || name, startedAt: prior?.startedAt ?? now, updatedAt: now, status };
        const input = data.rawInput ?? data.args;
        const command = string(record(input).CommandLine ?? record(input).command);
        if (command) item.command = command;
        if (input !== undefined) item.input = JSON.stringify(input).slice(0, 12_000);
        const output = data.rawOutput ?? records(data.content).map(entry => string(record(entry.content).text)).join('\n');
        if (output) item.output = (typeof output === 'string' ? output : JSON.stringify(output)).slice(0, 12_000);
        if (status === 'running') active.add(key);
        else {
          active.delete(key);
          item.durationMs = typeof data.durationMs === 'number' ? data.durationMs : now - item.startedAt;
        }
        tools.set(key, item);
        emit(item, undefined, isAgyTerminalCall(data));
        break;
      }
      case 'usage_update': {
        const { sessionUpdate: _, ...fields } = data;
        usage = record(data.usage ?? fields);
        break;
      }
    }
  }
  return { update, finishText, active, get response() { return response.slice(denialOffset); }, get policyDenials() { return denied; }, get usage() { return usage; },
    noteDenial(n: number, family: ReturnType<typeof terminalFamily> | string, reason: NonNullable<TerminalReply['denied']> | string) {
      ++denied;
      denialOffset = response.length;
      if (family === 'tool' || !['find', 'pwd', 'ls', 'git', 'cat', 'stat', 'head', 'tail', 'grep', 'rg', 'wc', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'rmdir', 'npm', 'generic'].includes(family)) {
        terminalDenialsOnly = false;
      }
      const detail = `#${n} (${family}): ${reason}`;
      recentDenials.push(detail);
      if (recentDenials.length > 4) recentDenials.shift();
      emit({ kind: 'status', id: prefix + 'terminal-denial', at: Date.now(), title: 'Team Router denied an AGY tool request', detail, tone: 'warning' });
    },
    failureReceipt() {
      if (!denied || hasPostDenialAnswer(response.slice(denialOffset))) return;
      let completed = 0, failed = 0;
      for (const tool of tools.values()) {
        if (tool.status === 'completed') ++completed;
        if (tool.status === 'failed') ++failed;
      }
      return `Team Router denied ${denied} AGY ${terminalDenialsOnly ? 'terminal' : 'tool'} request(s); ${denied > recentDenials.length ? 'latest four: ' : ''}${recentDenials.join('; ')}. This was plugin policy, not a user refusal. No subsequent AGY answer. ACP tool statuses observed: ${completed} completed, ${failed} failed, ${active.size} unfinished. File changes or other side effects not verified. No automatic retry.`;
    },
    init(sid: string) {
      emit({ kind: 'status', id: prefix + 'agy-init', at: Date.now(), title: 'AGY ACP session initialized', detail: `session: ${sid}`, tone: 'info' }, sid);
    },
    warn(detail: string) {
      emit({ kind: 'status', id: prefix + 'resume-warning', at: Date.now(), title: 'Restarted with conversation history', detail, tone: 'warning' });
    } };
}

class RpcError extends Error {}

export async function runAgyAcpTurn(request: AgyAcpTurnRequest): Promise<AgyAcpTurnResult> {
  request.signal.throwIfAborted();
  const started = Date.now();
  const workspace = realpathSync(request.cwd);
  const workspaceId = lstatSync(workspace, { bigint: true });
  const launchArgs = ['acp', ...(request.extraArgs ?? (request.allowWrite ? [] : ['--sandbox']))];
  const child = spawn(request.command, launchArgs, {
    cwd: workspace, env: envForLocalAgent('agy', request.command), stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32', windowsHide: true,
  });
  const events = agyTranscript(request);
  let sessionId = '';
  let prompting = false;
  let promptId: number | undefined;
  let permissionSequence = 0;
  let closing = false;
  let cancelling = false;
  let terminalEnd = 'No final prompt response was observed.';
  let failure: Error | undefined;
  let seq = 0;
  let stderr = '';
  let buffer = '';
  let idle: NodeJS.Timeout | undefined;
  const pending = new Map<number, { resolve(value: Dict): void; reject(error: Error): void }>();
  let stop!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { stop = reject; });
  // AGY executes its own terminal. There is deliberately no reviewer/lease on
  // this launcher, even when ACP advertises a sandbox or a worktree is active.
  const terminalPermission = agyTerminalGate(() => {
    const current = lstatSync(workspace, { bigint: true });
    const live = request.agyLiveTerminalPolicy?.();
    return { cwd: workspace, allowWrite: request.allowWrite && (!request.agyLiveTerminalPolicy || live?.allowWrite === true),
      reviewEnabled: request.agyPermissionReview === true && (!request.agyLiveTerminalPolicy || live?.reviewEnabled === true),
      active: prompting && !failure && !closing && (!request.agyLiveTerminalPolicy || live?.active === true) &&
        current.isDirectory() && current.dev === workspaceId.dev && current.ino === workspaceId.ino };
  }, request.signal);
  const closed = new Promise<void>(done => child.once('close', () => done()));
  function fail(reason: Error) {
    if (failure || closing) return;
    failure = reason;
    stop(reason);
    for (const waiter of pending.values()) waiter.reject(reason);
    pending.clear();
  }
  function send(frame: Dict) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }
  function cancel(reason: Error) {
    if (failure || closing) return;
    cancelling = true;
    terminalEnd = request.signal.aborted ? 'The turn was cancelled.' : 'The ACP turn timed out.';
    fail(reason);
    if (sessionId && child.stdin.writable) send({ method: 'session/cancel', params: { sessionId } });
  }
  function activity() {
    clearTimeout(idle);
    if (!events.active.size) idle = setTimeout(() => cancel(new Error('AGY ACP inactivity timeout')), 60_000);
  }
  const abort = () => cancel(new Error('AGY ACP turn aborted', { cause: request.signal.reason }));
  const deadline = setTimeout(() => cancel(new Error('AGY ACP turn timeout')), request.timeoutMs);
  request.signal.addEventListener('abort', abort, { once: true });
  const rpc: Rpc = (method, params) => {
    if (failure || closing) return Promise.reject(failure ?? new Error('AGY ACP closed'));
    const id = ++seq;
    if (method === 'session/prompt') promptId = id;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  };
  function receive(frame: Dict) {
    if (closing || failure) return;
    if (frame.jsonrpc !== '2.0') throw new Error('Invalid AGY ACP JSON-RPC version');
    if (typeof frame.method === 'string') {
      const params = record(frame.params);
      const own = !!sessionId && params.sessionId === sessionId;
      if (frame.id !== undefined) {
        if (frame.method === 'session/request_permission') {
          if (own && prompting && isAgyTerminalCall(record(params.toolCall))) {
            request.onEvent?.({ kind: 'meta', summary: 'AGY requested terminal permission', agyTerminalRequested: true });
            const n = ++permissionSequence;
            const family = terminalFamily(record(params.toolCall));
            void terminalPermission(params).then(reply => {
              if (closing || failure || !child.stdin.writable) return;
              if (!prompting || request.signal.aborted) { send({ id: frame.id, result: cancelled() }); return; }
              send({ id: frame.id, result: reply.decision });
              if (reply.denied) events.noteDenial(n, family, reply.denied);
            }).catch(() => fail(new Error('AGY terminal permission handling failed')));
          } else {
            const decision = own && prompting ? evaluateAgyPermissionRequest(params, request) : cancelled();
            if (own && prompting && permissionWasDenied(decision.outcome, records(params.options))) {
              const info = describeLegacyToolDenial(params, request);
              events.noteDenial(++permissionSequence, info.family, info.reason);
            }
            send({ id: frame.id, result: decision });
          }
        } else send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
      } else if (own && prompting && frame.method === 'session/update') events.update(record(params.update));
    } else if (typeof frame.id === 'number') {
      const waiter = pending.get(frame.id);
      if (!waiter) return;
      if (frame.id === promptId) prompting = false;
      pending.delete(frame.id);
      if (frame.error) waiter.reject(new RpcError(string(record(frame.error).message) || 'AGY ACP request failed'));
      else if ('result' in frame) waiter.resolve(record(frame.result));
      else waiter.reject(new Error('AGY ACP reply missing result'));
    }
    activity();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stderr.on('error', fail);
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16_384); });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (failure || closing) return;
    try {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop()!;
      for (const line of [...lines, buffer]) {
        if (line.length > 16 * 1024 * 1024) throw new Error('AGY ACP frame exceeds size limit');
      }
      for (const line of lines) if (line.trim()) receive(record(JSON.parse(line)));
    } catch (error) { fail(new Error('Invalid AGY ACP output', { cause: error })); }
  });
  child.once('close', (code, signal) => fail(new Error(`AGY ACP exited (${signal ?? code}): ${stderr.trim()}`)));
  async function turn(): Promise<AgyAcpTurnResult> {
    const init = await rpc('initialize', { protocolVersion: 1, clientInfo: { name: 'dsh-octopus', version: '1.2.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const caps = record(init.agentCapabilities);
    if (request.images?.length && record(caps.promptCapabilities).image !== true) throw new Error('AGY does not advertise image support');
    const mcpHttp = record(caps.mcpCapabilities).http === true;
    const mcpServers = request.resolveMcpServers ? await request.resolveMcpServers({ mcpHttp }) : request.mcpServers ?? [];
    const params: Dict = { cwd: workspace, mcpServers };
    const system = request.systemInstructions;
    let systemDelivery: AgyAcpTurnResult['systemDelivery'];
    let prompt = request.prompt;
    if (system?.trim()) {
      if (record(record(record(caps._meta).antigravity).systemPrompt).append) {
        params._meta = { antigravity: { systemPrompt: { append: system } } };
        systemDelivery = 'meta_append';
      } else systemDelivery = 'prompt_prefix';
    }
    let mode: AgyAcpTurnResult['continuationMode'] = 'new_thread';
    let session: Dict | undefined;
    if (request.resumeThreadId) {
      const method = record(caps.sessionCapabilities).resume ? 'session/resume' : caps.loadSession === true ? 'session/load' : '';
      try {
        if (!method) throw new RpcError('AGY ACP does not support resume or load');
        session = await rpc(method, { ...params, sessionId: request.resumeThreadId });
        sessionId = string(session.sessionId) || request.resumeThreadId;
        mode = 'resumed_thread';
      } catch (error) {
        if (!(error instanceof RpcError)) throw error;
        if (!request.fallbackHistoryPrompt?.trim()) throw new Error('Cannot resume AGY ACP session: ' + error.message, { cause: error });
        events.warn(error.message);
        prompt = request.fallbackHistoryPrompt + '\n\n' + prompt;
        mode = 'restarted_with_history';
      }
    }
    if (!session) {
      session = await rpc('session/new', params);
      sessionId = string(session.sessionId);
      if (!sessionId) throw new Error('AGY ACP session/new returned no sessionId');
    }
    const version = string(record(init.agentInfo).version);
    request.onEvent?.({ kind: 'meta', summary: 'AGY session ready', threadId: sessionId, ...(version ? { agyCliVersion: version } : {}) });
    await configure(rpc, sessionId, session, request);
    events.init(sessionId);
    if (systemDelivery === 'prompt_prefix') prompt = `[System Instructions]\n${system}\n\n${prompt}`;
    prompting = true;
    const result = await rpc('session/prompt', { sessionId, prompt: agyPromptInput(prompt, request.images) });
    prompting = false;
    const stopReason = string(result.stopReason);
    terminalEnd = ['end_turn', 'cancelled', 'error', 'failed', 'max_tokens', 'max_turn_requests'].includes(stopReason)
      ? `ACP stop reason: ${stopReason}.` : 'ACP returned a prompt result.';
    if (stopReason === 'cancelled' || stopReason === 'aborted')
      throw new LocalTurnFailure('peer_cancel', 'AGY ACP prompt cancelled', events.policyDenials);
    if (stopReason === 'error' || stopReason === 'failed' || stopReason === 'refusal') {
      throw new LocalTurnFailure('upstream', `AGY ACP prompt failed (stopReason: ${stopReason})`, events.policyDenials);
    }
    events.finishText();
    if (isAgyProviderFailureNotice(events.response))
      throw new LocalTurnFailure('upstream', 'AGY returned a provider failure notice.', events.policyDenials);
    const denial = events.failureReceipt();
    if (denial) throw new LocalTurnFailure('host_policy', denial, events.policyDenials);
    if (!events.response.trim()) {
      throw new LocalTurnFailure('worker', `AGY ACP completed without a text response${stopReason ? ` (stopReason: ${stopReason})` : ''}`);
    }
    const usage = result.usage ?? events.usage;
    return { threadId: sessionId, durationMs: Date.now() - started, response: events.response, ...(events.policyDenials ? { policyDenials: events.policyDenials } : {}), continuationMode: mode,
      ...(usage ? { usage: record(usage) } : {}), ...(systemDelivery ? { systemDelivery } : {}) };
  }
  function signalGroup(signal: NodeJS.Signals | 0) {
    if (!child.pid) return false;
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, signal);
      else if (signal === 0) return child.exitCode === null && child.signalCode === null;
      else return child.exitCode === null && child.signalCode === null && child.kill(signal);
      return true;
    } catch { return false; }
  }
  try {
    activity();
    return await Promise.race([turn(), stopped]);
  } catch (err) {
    const receipt = events.failureReceipt();
    if (request.signal.aborted || err instanceof LocalTurnFailure) throw err;
    if (err instanceof RpcError) throw new LocalTurnFailure('upstream',
      receipt ? `ACP returned a prompt error. ${receipt}` : err.message, events.policyDenials);
    if (receipt) throw new LocalTurnFailure('host', `${terminalEnd} ${receipt}`, events.policyDenials);
    throw err;
  } finally {
    closing = true;
    clearTimeout(deadline);
    clearTimeout(idle);
    request.signal.removeEventListener('abort', abort);
    if (cancelling && sessionId) await Promise.race([closed, delay(request.cancelGraceMs ?? 1500, undefined, { ref: false })]);
    child.stdin.end();
    if (signalGroup('SIGTERM')) {
      await Promise.race([closed, delay(request.killGraceMs ?? 500, undefined, { ref: false })]);
      if (signalGroup(0)) signalGroup('SIGKILL');
    }
    await Promise.race([closed, delay(1000, undefined, { ref: false })]);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}
