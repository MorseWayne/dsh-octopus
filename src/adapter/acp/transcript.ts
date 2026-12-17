import { tokenCount } from '../../core/local-agent-telemetry.ts';
import { safeSlice, type LocalAgentStepCategory, type LocalAgentStreamEvent, type LocalAgentTranscriptItem } from '../../core/local-agent-runs.ts';

type Dict = Record<string, unknown>;
type ToolItem = Extract<LocalAgentTranscriptItem, { kind: 'tool' }>;
type TextItem = Extract<LocalAgentTranscriptItem, { kind: 'thinking' | 'message' }>;

function record(value: unknown): Dict {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Dict : {};
}
function records(value: unknown): Dict[] {
  return Array.isArray(value) ? value.map(record) : [];
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function cleanLine(value: string, maxLen = 160): string {
  return safeSlice(value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(), maxLen);
}

/** Extract file locations per ACP ToolCallLocation[]. */
function extractLocations(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    const loc = record(entry);
    const rawPath = str(loc.path).trim();
    if (!rawPath) continue;
    const line = typeof loc.line === 'number' && Number.isInteger(loc.line) && loc.line > 0 ? loc.line : undefined;
    out.push(line !== undefined ? `${rawPath}:${line}` : rawPath);
    if (out.length >= 8) break;
  }
  return out.length ? out : undefined;
}

/** Extract stdout/stderr and exitCode from ACP ToolCallContent[] or rawOutput. */
function extractOutput(data: Dict): { output?: string; exitCode?: number } {
  let exitCode: number | undefined;
  if (typeof data.exitCode === 'number' && Number.isSafeInteger(data.exitCode)) exitCode = data.exitCode;

  const blocks = Array.isArray(data.content) ? records(data.content) : [];
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'content') {
      const inner = record(block.content);
      if (inner.type === 'text' || inner.type === undefined) {
        const text = str(inner.text);
        if (text) parts.push(text);
      }
    } else if (block.type === 'text') {
      const text = str(block.text);
      if (text) parts.push(text);
    } else if (block.type === 'diff') {
      const path = str(block.path).trim();
      if (path) parts.push(`Diff: ${path}`);
    } else if (block.type === 'terminal') {
      const id = str(block.terminalId).trim();
      parts.push(id ? `terminal ${id}` : 'terminal');
    } else if (block.content !== undefined) {
      const text = str(record(block.content).text);
      if (text) parts.push(text);
    }
  }

  let rawText: string | undefined;
  const raw = data.rawOutput;
  if (raw !== undefined && raw !== null) {
    if (typeof raw === 'string') {
      rawText = raw;
    } else {
      const obj = record(raw);
      const code = obj.exitCode ?? obj.exit_code;
      if (exitCode === undefined && typeof code === 'number' && Number.isSafeInteger(code)) exitCode = code;
      const stdout = typeof obj.stdout === 'string' ? obj.stdout : undefined;
      const stderr = typeof obj.stderr === 'string' ? obj.stderr : undefined;
      if (stdout !== undefined || stderr !== undefined) {
        rawText = [stdout, stderr].filter(v => v !== undefined && v.length > 0).join('\n');
      } else {
        rawText = JSON.stringify(raw);
      }
    }
  }

  // Some MCP tools (e.g. octopus_workspace) serialize { exitCode, stdout, stderr } as JSON text.
  const combined = parts.length ? parts.join('\n') : rawText;
  if (combined && combined.startsWith('{') && combined.includes('"exitCode"')) {
    try {
      const parsed = record(JSON.parse(combined));
      const code = parsed.exitCode;
      if (typeof code === 'number' && Number.isSafeInteger(code) &&
          (typeof parsed.stdout === 'string' || typeof parsed.stderr === 'string')) {
        if (exitCode === undefined) exitCode = code;
        const text = [typeof parsed.stdout === 'string' ? parsed.stdout : '', typeof parsed.stderr === 'string' ? parsed.stderr : '']
          .filter(Boolean).join('\n');
        return { ...(text ? { output: text } : {}), exitCode };
      }
    } catch { /* treat as plain text */ }
  }

  return { ...(combined ? { output: combined } : {}), ...(exitCode !== undefined ? { exitCode } : {}) };
}

function toolCategory(kind: string, name: string, command: string, query: string, prior: LocalAgentStepCategory | undefined): LocalAgentStepCategory {
  if (command || kind === 'execute') return 'command';
  if (kind === 'search' || kind === 'read' || kind === 'edit') return kind;
  if (kind === 'delete' || kind === 'move') return 'edit';
  if (query || /^(grep|glob|search|web_search|grep_search)$/i.test(name)) return 'search';
  if (/^(read|read_file|view_file|list_dir)$/i.test(name)) return 'read';
  if (/^(edit|write|write_file|apply_patch|replace_file_content)$/i.test(name)) return 'edit';
  return prior ?? 'tool';
}

// A peer can send e.g. Readsrc/main.ts. Keep the argument in summary
// once, even if the peer already included it in the display label.
function deriveToolTitle(toolName: string, title: string, summary?: string): string {
  const label = cleanLine(title);
  if (!summary || !label.endsWith(summary) || label === toolName) return label || toolName;
  return label.slice(0, -summary.length).trimEnd().replace(/:$/, '') || toolName;
}

export interface AcpTranscriptOptions {
  turnIndex?: number;
  onEvent?: (event: LocalAgentStreamEvent) => void;
  /** Maximum cumulative streamed response characters (throws when exceeded). */
  maxResponseLength?: number;
  maxResponseError?: string;
  /** Maximum distinct tool calls tracked per turn (default 256). */
  maxTools?: number;
  /** Custom tool item ID generator. */
  formatToolId?: (toolCallId: string, prefix: string) => string;
  /** Attach adapter-specific metadata to emitted events (e.g. AGY terminal detection). */
  extraEventFields?: (update: Dict, item: LocalAgentTranscriptItem) => Partial<LocalAgentStreamEvent> | undefined;
  /**
   * Optional safety gate for streamed thinking/message text.
   * Return undefined to suppress transcript emission (falls back to a summary-only event).
   */
  filterText?: (kind: 'thinking' | 'message', accumulated: string) => string | undefined;
  /** Optional sanitizer for tool title/summary/command/input/output strings. */
  sanitizeToolText?: (value: string) => string | undefined;
}

interface ToolState {
  item: ToolItem;
  rawInput?: unknown;
  safeCommand?: string;
  safeInput?: string;
  locations?: string[];
  explicitTitle?: string;
}

const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;

/**
 * Standard Agent Client Protocol (ACP) `session/update` translator.
 * Maps `agent_thought_chunk`, `agent_message_chunk`, `tool_call`, and
 * `tool_call_update` notifications into `LocalAgentTranscriptItem` updates.
 */
export function createAcpTranscript(options: AcpTranscriptOptions) {
  const prefix = (options.turnIndex ?? 1) > 1 ? `t${options.turnIndex}-` : '';
  const maxTools = options.maxTools ?? 256;
  const tools = new Map<string, ToolState>();
  let block: TextItem | undefined;
  let blockKind: TextItem['kind'] | undefined;
  let blockMessageId: string | undefined;
  let blockSuppressed = false;
  let sequence = 0;
  let responseLength = 0;

  function emit(item: LocalAgentTranscriptItem, update?: Dict) {
    const kind = item.kind === 'status' || item.kind === 'user' ? 'phase' : item.kind;
    const extra = update ? options.extraEventFields?.(update, item) : undefined;
    options.onEvent?.({
      kind,
      summary: item.kind === 'tool' ? [item.title, item.summary].filter(Boolean).join(' · ')
        : 'title' in item && item.title ? item.title : kind,
      ...extra,
      transcript: item,
    });
  }

  function finishText() {
    if (block && !blockSuppressed) {
      emit({ ...block, streaming: false, durationMs: Date.now() - block.startedAt });
    }
    block = undefined;
    blockKind = undefined;
    blockMessageId = undefined;
    blockSuppressed = false;
  }

  function sanitize(value: string | undefined, maxLen: number): string | undefined {
    if (value === undefined) return undefined;
    const clipped = safeSlice(value, maxLen);
    return options.sanitizeToolText ? options.sanitizeToolText(clipped) : clipped;
  }

  function update(data: Dict) {
    const now = Date.now();
    switch (data.sessionUpdate) {
      case 'usage_update': {
        const used = tokenCount(data.used);
        const size = tokenCount(data.size);
        if (used !== undefined || size) options.onEvent?.({
          kind: 'meta', summary: 'Context usage', usageOnly: true,
          usage: { ...(used !== undefined && { contextTokens: used }), ...(size && { contextWindow: size }) },
        });
        break;
      }
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const kind = data.sessionUpdate === 'agent_message_chunk' ? 'message' : 'thinking';
        const text = str(record(data.content).text);
        if (!text) return;
        if (kind === 'message') {
          responseLength += text.length;
          if (options.maxResponseLength !== undefined && responseLength > options.maxResponseLength) {
            throw new Error(options.maxResponseError ?? 'ACP response exceeds size limit');
          }
        }
        const messageId = str(data.messageId) || undefined;
        if (blockKind !== undefined && (blockKind !== kind || (messageId && blockMessageId && messageId !== blockMessageId))) {
          finishText();
        }
        blockKind = kind;
        blockMessageId = messageId ?? blockMessageId;
        if (blockSuppressed) {
          options.onEvent?.({ kind, summary: kind === 'message' ? 'Responding' : 'Thinking' });
          return;
        }
        const accumulated = safeSlice((block?.text ?? '') + text, 24_000);
        const filtered = options.filterText ? options.filterText(kind, accumulated) : accumulated;
        if (filtered === undefined) {
          // Lock the current block in suppressed state so subsequent safe chunks
          // cannot stitch around a withheld span or finalize a partial prefix.
          block = undefined;
          blockSuppressed = true;
          options.onEvent?.({ kind, summary: kind === 'message' ? 'Responding' : 'Thinking' });
          return;
        }
        const item: TextItem = {
          kind,
          id: block?.id ?? prefix + kind + '-' + ++sequence,
          startedAt: block?.startedAt ?? now,
          updatedAt: now,
          streaming: true,
          text: filtered,
        };
        block = item;
        emit(item, data);
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        finishText();
        const key = str(data.toolCallId);
        if (!key || key.length > 256) return;
        const priorState = tools.get(key);
        const kindName = typeof data.kind === 'string' && /^[a-z_]{1,32}$/.test(data.kind) ? data.kind : '';
        const explicitName = cleanLine(str(data.name), 160);
        const safeExplicitName = explicitName
          ? (SAFE_TOOL_NAME_RE.test(explicitName) ? explicitName : sanitize(explicitName, 160))
          : undefined;
        const toolName = safeExplicitName || priorState?.item.toolName || kindName || 'tool';
        if (!priorState && tools.size >= maxTools) {
          // Still forward adapter-specific metadata (e.g. AGY terminal detection)
          // even when per-turn tool tracking hits its cap.
          if (options.extraEventFields) {
            const overflowItem: ToolItem = {
              id: options.formatToolId ? options.formatToolId(key, prefix) : prefix + 'tool-' + key,
              kind: 'tool',
              toolName,
              title: toolName,
              startedAt: now,
              updatedAt: now,
              status: 'running',
            };
            const extra = options.extraEventFields(data, overflowItem);
            if (extra && Object.keys(extra).length) {
              options.onEvent?.({ kind: 'tool', summary: toolName, ...extra });
            }
          }
          return;
        }
        const prior = priorState?.item;

        // Per ACP spec, omitted or null rawInput on tool_call_update preserves prior value.
        const hasNewInput = (data.rawInput !== undefined && data.rawInput !== null) ||
          (data.args !== undefined && data.args !== null);
        const nextRawInput = data.rawInput !== undefined && data.rawInput !== null
          ? data.rawInput
          : data.args !== undefined && data.args !== null
            ? data.args
            : priorState?.rawInput;
        const nextLocations = extractLocations(data.locations) ?? priorState?.locations;
        const explicitTitle = str(data.title).trim() || priorState?.explicitTitle || '';

        const inputObj = record(nextRawInput);
        const rawCommand = str(inputObj.CommandLine ?? inputObj.command ?? inputObj.cmd).trim();
        const command = hasNewInput || !priorState
          ? sanitize(rawCommand || undefined, 4_000)
          : priorState.safeCommand;
        const query = str(inputObj.query || inputObj.pattern || inputObj.Query || inputObj.SearchTerm).trim();
        const path = str(inputObj.path || inputObj.filePath || inputObj.file_path || inputObj.AbsolutePath ||
          inputObj.TargetFile).trim() || nextLocations?.[0];
        const category = toolCategory(kindName, toolName, rawCommand, query, prior?.category);
        const argument = command || sanitize(query || path || undefined, 160);
        const summary = argument && cleanLine(argument);
        const title = deriveToolTitle(toolName, sanitize(explicitTitle, 160) ?? '', summary);

        const status: ToolItem['status'] =
          data.status === 'completed' || data.status === 'failed'
            ? data.status
            : typeof data.status === 'string' && data.status
              ? 'running'
              : prior?.status ?? 'running';

        const item: ToolItem = {
          ...(prior ?? {}),
          id: prior?.id ?? (options.formatToolId ? options.formatToolId(key, prefix) : prefix + 'tool-' + key),
          kind: 'tool',
          toolName,
          category,
          title,
          ...(summary && { summary }),
          startedAt: prior?.startedAt ?? now,
          updatedAt: now,
          status,
        };

        if (command) item.command = command;
        else if (hasNewInput) delete item.command;

        let safeInput = priorState?.safeInput;
        if (hasNewInput || (!priorState && nextRawInput !== undefined)) {
          const serialized = typeof nextRawInput === 'string' ? nextRawInput : JSON.stringify(nextRawInput);
          safeInput = sanitize(serialized, 12_000);
        }
        if (safeInput !== undefined) item.input = safeInput;
        else if (hasNewInput) delete item.input;

        const { output: rawOutput, exitCode } = extractOutput(data);
        if (rawOutput !== undefined) {
          const safeOutput = sanitize(rawOutput, 12_000);
          if (safeOutput !== undefined) item.output = safeOutput;
          else delete item.output;
        }
        if (exitCode !== undefined) item.exitCode = exitCode;
        if (item.exitCode && status === 'completed') item.status = 'failed';
        if (status !== 'running') {
          const duration = tokenCount(data.durationMs) ?? tokenCount(record(data.rawOutput).durationMs);
          if (duration !== undefined) item.durationMs = duration;
          else if (prior) item.durationMs ??= Math.max(0, now - item.startedAt);
        }

        tools.set(key, {
          item,
          ...(nextRawInput !== undefined ? { rawInput: nextRawInput } : {}),
          ...(command !== undefined ? { safeCommand: command } : {}),
          ...(safeInput !== undefined ? { safeInput } : {}),
          ...(nextLocations ? { locations: nextLocations } : {}),
          ...(explicitTitle ? { explicitTitle } : {}),
        });
        emit(item, data);
        break;
      }
    }
  }

  return { update, finishText, emit };
}
