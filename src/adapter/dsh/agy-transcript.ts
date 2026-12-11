import type { LocalAgentExecutionRequest } from '../agents/types.ts';
import { safeSlice, type LocalAgentTranscriptItem } from '../../core/local-agent-runs.ts';
import { terminalFrame } from '../../core/agy-terminal-action.ts';

export type AgyAcpMcpServerSpec =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> };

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

type ToolItem = Extract<LocalAgentTranscriptItem, { kind: 'tool' }>;
type TextItem = Extract<LocalAgentTranscriptItem, { kind: 'thinking' | 'message' }>;

export function agyTranscript(request: Pick<LocalAgentExecutionRequest, 'turnIndex' | 'onEvent'>) {
  const prefix = (request.turnIndex ?? 1) > 1 ? `t${request.turnIndex}-` : '';
  const tools = new Map<string, ToolItem>();
  let block: TextItem | undefined;
  let sequence = 0;
  let responseLength = 0;

  function emit(item: LocalAgentTranscriptItem, terminal = false) {
    const kind = item.kind === 'status' || item.kind === 'user' ? 'phase' : item.kind;
    request.onEvent?.({
      kind,
      summary: 'title' in item && item.title ? item.title : kind,
      ...(terminal ? { agyTerminalRequested: true as const } : {}),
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
          responseLength += text.length;
          if (responseLength > 8 * 1024 * 1024) throw new Error('AGY ACP response exceeds size limit');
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
        if (status !== 'running') {
          item.durationMs = typeof data.durationMs === 'number' ? data.durationMs : now - item.startedAt;
        }
        tools.set(key, item);
        emit(item, isAgyTerminalCall(data));
        break;
      }
    }
  }
  return { update, finishText, noteDenial(sequence: number, family: string, reason: string) {
    const detail = `#${sequence} (${family}): ${reason}`;
    emit({ kind: 'status', id: prefix + 'terminal-denial', at: Date.now(), title: 'Octopus denied an AGY tool request', detail, tone: 'warning' });
  } };
}
