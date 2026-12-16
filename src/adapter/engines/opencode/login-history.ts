import { createHash } from 'node:crypto';
import { OpenCodeFailure } from '../../../core/opencode.ts';
import { projectionToolNames, shellToolName } from '../../dsh/opencode-projection.ts';

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const empty = (v: unknown) => v === undefined || (Array.isArray(v) && !v.length);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const replayTool = (write: boolean, name: string) => write ? name === 'octopus_workspace'
  : name === 'read' || name === shellToolName || projectionToolNames.includes(name) || name.startsWith('dsh_octopus_');
function verify(ok: unknown): asserts ok {
  if (!ok) throw new OpenCodeFailure('opencode_session_mismatch');
}

export type LoginHistory = { digest: string; count: number; replay: string; output: string };
export type SteerReceipt = { id: string; digest: string };
export function steerReceipt(id: string, text: string): SteerReceipt { return { id, digest: hash(text) }; }
export type LoginResult = { prompt: string; messageId: string; answer: string; output: string; visible: string; steers?: SteerReceipt[] };

function sameModel(value: unknown, model: string, effort?: string) {
  return row(value) && value.providerID === model.slice(0, model.indexOf('/')) &&
    value.id === model.slice(model.indexOf('/') + 1) && (effort ? value.variant === effort : value.variant === undefined || value.variant === 'default');
}

export function loginHeader(thread: string, mode: string, model: string, info: unknown, effort?: string) {
  verify(row(info) && row(info.data));
  const s = info.data;
  verify(s.id === thread && s.parentID === undefined && s.fork === undefined && s.revert === undefined && empty(s.permissions) &&
    (s.metadata === undefined || (row(s.metadata) && !Object.keys(s.metadata).length)) &&
    row(s.location) && s.location.directory === '/workspace' && Object.keys(s.location).length === 1 &&
    row(s.time) && Number.isSafeInteger(s.time.created) && s.time.archived === undefined && s.outcome === 'succeeded' &&
    (s.time.busy === undefined || (typeof s.time.busy === 'number' && typeof s.time.idle === 'number' && s.time.busy <= s.time.idle)) &&
    s.agent === mode && sameModel(s.model, model, effort));
  return hash([thread, mode, model, s.projectID, s.time.created, s.agent, s.model]);
}

// The native server stores more than ACP replays (including non-visible
// messages and provider data). Seal the complete bounded page, and separately
// verify the ACP text, read inputs and read results that actually replay.
export function loginHistory(identity: string, mode: string, model: string, page: unknown,
  inbox: unknown, instructions: unknown, previous?: LoginHistory, result?: LoginResult, effort?: string): LoginHistory {
  verify(row(inbox) && Array.isArray(inbox.data) && !inbox.data.length &&
    row(instructions) && Array.isArray(instructions.data) && !instructions.data.length);
  // 2.5.1 returns a next cursor even on the last non-empty page. Never
  // authorize from a possibly truncated page or follow a peer-supplied URL.
  verify(row(page) && !page.truncated && Array.isArray(page.data) && page.data.length > 0 && page.data.length <= 2000);
  const messages: unknown[] = page.data;
  const seal = (count: number) => hash([identity, messages.slice(0, count)]);
  const digest = seal(messages.length);
  if (previous) verify(previous.count <= messages.length && seal(previous.count) === previous.digest);
  if (!result) {
    verify(previous && digest === previous.digest);
    return previous;
  }
  const write = mode.startsWith('octopus-edit-');
  const replay: string[] = [];
  const ids = new Set<string>();
  const visible = new Map<string, string>();
  let user = false;
  let steerIndex = 0;
  let last = '';
  let assistant: string | undefined;
  for (const [index, msg] of messages.entries()) {
    verify(row(msg) && typeof msg.id === 'string' && !!msg.id && !ids.has(msg.id));
    ids.add(msg.id);
    const current = index >= (previous?.count ?? 0);
    if (msg.type === 'idle') {
      verify(msg.outcome === 'succeeded' && !msg.error && (!current || index === messages.length - 1));
      continue;
    }
    if (msg.type === 'model-switched' || msg.type === 'agent-switched') {
      verify(!user && (!previous || !current));
      verify(msg.type === 'model-switched' ? (sameModel(msg.model, model) || sameModel(msg.model, model, effort)) : msg.agent === mode);
      continue;
    }
    if (msg.type === 'user') {
      verify(index < messages.length - 1 && typeof msg.text === 'string' && empty(msg.files) && empty(msg.skills) && empty(msg.agents));
      if (current) {
        if (!user) verify(hash(msg.text) === result.prompt);
        else {
          const receipt = result.steers?.[steerIndex++];
          verify(receipt && receipt.id === msg.id && receipt.digest === hash(msg.text));
        }
        user = true;
      }
      replay.push(hash(['user_message_chunk', msg.id, msg.text]));
      continue;
    }
    verify(msg.type === 'assistant' && msg.agent === mode && sameModel(msg.model, model, effort) && !msg.error &&
      Array.isArray(msg.content) && (!current || user));
    let reasoning = 0;
    last = '';
    for (const part of msg.content) {
      verify(row(part));
      if (part.type === 'tool') {
        const name = typeof part.name === 'string' ? part.name.toLowerCase() : '';
        verify(replayTool(write, name) && row(part.state) &&
          part.state.status === 'completed' && row(part.state.input));
        replay.push(hash([name, part.id, part.state.input]));
        if (current) visible.set(name + ':' + part.id, hash(part.state.input));
        last = '';
      } else {
        verify(typeof part.text === 'string' && (part.type === 'text' || part.type === 'reasoning'));
        const thought = part.type === 'reasoning';
        if (current && !thought && part.text) visible.set(msg.id, (visible.get(msg.id) ?? '') + part.text);
        replay.push(hash([thought ? 'agent_thought_chunk' : 'agent_message_chunk',
          thought ? msg.id + ':reasoning:' + reasoning++ : msg.id, part.text]));
        last = thought ? '' : last + part.text;
      }
    }
    if (current) assistant = msg.id;
  }
  verify(user && steerIndex === (result.steers?.length ?? 0) && assistant === result.messageId &&
    last.trim() === result.answer.trim() && hash([...visible].sort()) === result.visible);
  return { count: messages.length, digest, replay: hash(replay), output: result.output };
}

// Do not retain any transcript, skill, tool argument or file content between
// turns. A load is a verification window, never an active tool invocation.
export function loginReplay(previous?: LoginHistory, write = false) {
  const replay: string[] = [];
  let output = '';
  let prompt = '';
  let size = 0;
  const oldTools = new Set<string>();
  const currentTools = new Map<string,string>();
  const visible = new Map<string, string>();
  const completed = (update: Row) => {
    output = hash([output, update.toolCallId, update.locations, update.content, update.rawOutput]);
  };
  return {
    load(update: Row) {
      verify(previous && replay.length < 32768);
      if (update.sessionUpdate === 'tool_call') {
        const name = typeof update.name === 'string' ? update.name.toLowerCase() : '';
        verify(typeof update.toolCallId === 'string' && !!update.toolCallId && !oldTools.has(update.toolCallId) &&
          update.kind === (name === 'read' ? 'read' : 'other') && replayTool(write, name) &&
          update.status === 'pending' && row(update.rawInput));
        oldTools.add(update.toolCallId);
        replay.push(hash([name, update.toolCallId, update.rawInput]));
      } else if (update.sessionUpdate === 'tool_call_update') {
        verify(update.status === 'completed');
        completed(update);
      } else {
        verify(row(update.content) && update.content.type === 'text' && typeof update.content.text === 'string');
        replay.push(hash([update.sessionUpdate, update.messageId, update.content.text]));
      }
    },
    confirm() {
      verify(previous && previous.replay === hash(replay) && previous.output === output);
    },
    submitted(text: string) { prompt = hash(text); },
    chunk(id: string, text: string) {
      verify((size += text.length) <= 8 * 1024 * 1024 && visible.size < 32768);
      if (text) visible.set(id, (visible.get(id) ?? '') + text);
    },
    tool(update: Row) {
      verify(!oldTools.has(String(update.toolCallId)) && visible.size < 32768);
      const id = String(update.toolCallId);
      if (update.sessionUpdate === 'tool_call') currentTools.set(id, String(update.name).toLowerCase());
      if (update.status === 'in_progress' && row(update.rawInput)) visible.set(currentTools.get(id) + ':' + id, hash(update.rawInput));
      if (update.status === 'completed') completed(update);
    },
    result(messageId: string, answer: string): LoginResult { return { prompt, messageId, answer, output, visible: hash([...visible].sort()) }; },
  };
}
