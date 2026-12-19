import type { LocalAgentExecutionRequest } from '../agents/types.ts';
import { createAcpTranscript } from '../acp/transcript.ts';
import { terminalFrame } from '../../core/agy-terminal-action.ts';

export type AgyAcpMcpServerSpec =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> };

type Dict = Record<string, unknown>;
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

export function agyTranscript(request: Pick<LocalAgentExecutionRequest, 'turnIndex' | 'onEvent'>) {
  const prefix = (request.turnIndex ?? 1) > 1 ? `t${request.turnIndex}-` : '';
  const acp = createAcpTranscript({
    ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
    maxResponseLength: 8 * 1024 * 1024,
    maxResponseError: 'Embedded AGY response exceeds size limit',
    maxTools: Number.MAX_SAFE_INTEGER,
    extraEventFields: (update, item) =>
      item.kind === 'tool' && isAgyTerminalCall(update) ? { agyTerminalRequested: true as const } : undefined,
  });
  return {
    update: acp.update,
    finishText: acp.finishText,
    noteDenial(sequence: number, family: string, reason: string) {
      const detail = `#${sequence} (${family}): ${reason}`;
      acp.emit({ kind: 'status', id: prefix + 'terminal-denial', at: Date.now(), title: 'Octopus denied an AGY tool request', detail, tone: 'warning' });
    },
  };
}
