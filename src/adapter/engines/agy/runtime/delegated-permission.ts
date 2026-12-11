import { basename, isAbsolute, resolve } from 'node:path';
import { isUnshareableHostTool } from '../../../../core/host-tool-policy.ts';
import { hasTerminalOverrides, terminalAction, terminalFrame } from '../../../../core/agy-terminal-action.ts';
import type { RequestPermissionParams, RequestPermissionResult } from '../acp/protocol.ts';
import { isDelegatedFileRead } from './delegation-read.ts';
import {
  assessCommandRisk, cancelled, DANGEROUS_ENV_KEYS, extractEditTargets, extractExecuteCommand, extractReadTargets,
  hasSecurityWarning, hasSensitiveTargetInRoots, isInteractionQuestion, isProtectedExternalReadPath,
  isSafeAutoWorkspaceRead, isWithinRoots, type SessionPolicy,
} from './permission-manager.ts';
import type { DelegatedApprovalPolicy } from '../../../../core/agent-adapter.ts';

type WordToken = {
  kind: 'word';
  value: string;
  fullyQuoted: boolean;
  substitutions: string[];
};
type HeredocToken = {
  kind: 'heredoc';
  stripTabs: boolean;
  body?: string;
  quoted?: boolean;
};
type HerestringToken = { kind: 'herestring' };
type ShellToken = { kind: 'op'; value: string } | HeredocToken | HerestringToken | WordToken;
type SegmentToken = HeredocToken | HerestringToken | WordToken;

const MAX_COMMAND_BYTES = 16_384;
const MAX_SUBCOMMAND_DEPTH = 4;

const TWO_CHAR_OPS = new Set(['&&', '||', ';;', '|&']);
const ONE_CHAR_OPS = new Set([';', '|', '&', '\n', '(', ')']);
const SHELL_PREFIX_KEYWORDS = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'coproc', 'time']);
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const GIT_VALUE_GLOBAL_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const GIT_MUTATING_REMOTE_ACTIONS = new Set(['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'set-branches']);

const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const EXPORT_NAME_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=|$)/;

function attachedBridgeCall(req: RequestPermissionParams, { bridgeServerName: server, bridgeTools }: DelegatedPermissions): boolean {
  if (!server) return false;
  const { name, rawInput, args } = req.toolCall;
  const prefix = 'mcp_' + server + '_';
  const direct = name?.startsWith(prefix) ? name.slice(prefix.length) : undefined;
  if (!direct && name !== 'call_mcp_tool') return false;
  let tool = direct;
  for (const input of [rawInput, args]) {
    if (input === undefined) continue;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    const { ServerName, ToolName } = input as Record<string, unknown>;
    if (ServerName !== undefined && ServerName !== server) return false;
    if (!direct && (ServerName !== server || typeof ToolName !== 'string')) return false;
    if (ToolName !== undefined) {
      if (typeof ToolName !== 'string' || (tool && tool !== ToolName)) return false;
      tool = ToolName;
    }
  }
  return !!tool && !isUnshareableHostTool(tool) && (!bridgeTools || bridgeTools.includes(tool));
}

function decodeAnsiCEscape(source: string, index: number): { text: string; nextIndex: number } {
  const ch = source[index];
  if (ch === undefined) return { text: '\\', nextIndex: index };
  const simple: Record<string, string> = {
    "'": "'", '"': '"', '\\': '\\', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  };
  if (Object.hasOwn(simple, ch)) return { text: simple[ch]!, nextIndex: index + 1 };
  if (ch === 'x' || ch === 'u' || ch === 'U') {
    const maxLen = ch === 'x' ? 2 : ch === 'u' ? 4 : 8;
    const match = /^[0-9a-fA-F]+/.exec(source.slice(index + 1, index + 1 + maxLen));
    if (match) {
      const code = Number.parseInt(match[0], 16);
      if (code > 0 && code <= 0x10ffff) return { text: String.fromCodePoint(code), nextIndex: index + 1 + match[0].length };
    }
  }
  const octal = /^[0-7]{1,3}/.exec(source.slice(index, index + 3));
  if (octal) {
    const code = Number.parseInt(octal[0], 8) & 0xff;
    if (code > 0) return { text: String.fromCharCode(code), nextIndex: index + octal[0].length };
  }
  return { text: `\\${ch}`, nextIndex: index + 1 };
}

function readCommandSubstitution(source: string, startIndex: number): { content: string; nextIndex: number } | null {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let i = startIndex;
  while (i < source.length && depth > 0) {
    const ch = source[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      i++;
    } else if (inDouble) {
      if (ch === '\\' && i + 1 < source.length) i += 2;
      else {
        if (ch === '"') inDouble = false;
        i++;
      }
    } else if (ch === '\\' && i + 1 < source.length) {
      i += 2;
    } else if (ch === "'") {
      inSingle = true;
      i++;
    } else if (ch === '"') {
      inDouble = true;
      i++;
    } else {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
  }
  return depth === 0 ? { content: source.slice(startIndex, i - 1), nextIndex: i } : null;
}

function readBacktickSubstitution(source: string, startIndex: number, inDouble: boolean): { content: string; nextIndex: number } | null {
  let content = '';
  let i = startIndex;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '\\') {
      const next = source[i + 1];
      if (next === undefined) return null;
      content += (next === '$' || next === '`' || next === '\\' || (inDouble && next === '"')) ? next : ch + next;
      i += 2;
      continue;
    }
    if (ch === '`') return { content, nextIndex: i + 1 };
    content += ch;
    i++;
  }
  return null;
}

function extractUnquotedHeredocSubstitutions(body: string): string[] {
  const substitutions: string[] = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '\\') {
      const next = body[i + 1];
      i += (next === '$' || next === '`' || next === '\\' || next === '\n') ? 2 : 1;
      continue;
    }
    if (ch === '$' && body[i + 1] === '(' && body[i + 2] !== '(') {
      const sub = readCommandSubstitution(body, i + 2);
      if (!sub) { i += 2; continue; }
      substitutions.push(sub.content);
      i = sub.nextIndex;
      continue;
    }
    if (ch === '`') {
      const sub = readBacktickSubstitution(body, i + 1, false);
      if (!sub) { i++; continue; }
      substitutions.push(sub.content);
      i = sub.nextIndex;
      continue;
    }
    i++;
  }
  return substitutions;
}

/**
 * Best-effort quote- and heredoc-aware tokenizer used solely to normalize command heads for
 * high-risk command guards (never to simulate a filesystem sandbox, which bwrap enforces).
 */
function tokenizeForRiskScan(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let awaitingHeredoc: HeredocToken | null = null;
  const pendingHeredocs: Array<{ token: HeredocToken; delimiter: string; stripTabs: boolean; quoted: boolean }> = [];
  let i = 0;

  const consumePendingHeredocs = () => {
    while (pendingHeredocs.length > 0 && i < command.length) {
      const hd = pendingHeredocs.shift()!;
      const bodyLines: string[] = [];
      let closed = false;
      while (i < command.length) {
        const nl = command.indexOf('\n', i);
        const lineEnd = nl === -1 ? command.length : nl;
        const line = command.slice(i, lineEnd);
        i = nl === -1 ? command.length : nl + 1;
        const candidate = hd.stripTabs ? line.replace(/^\t+/, '') : line;
        if (candidate === hd.delimiter) {
          closed = true;
          break;
        }
        bodyLines.push(line);
      }
      hd.token.body = bodyLines.join('\n');
      hd.token.quoted = hd.quoted;
      if (!closed) break;
    }
  };

  while (i < command.length) {
    const ch = command[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
    if (ch === '#') {
      while (i < command.length && command[i] !== '\n') i++;
      continue;
    }
    if (command.startsWith('<<<', i)) {
      awaitingHeredoc = null;
      tokens.push({ kind: 'herestring' });
      i += 3;
      continue;
    }
    if (command.startsWith('<<-', i) || command.startsWith('<<', i)) {
      const stripTabs = command.startsWith('<<-', i);
      const token: HeredocToken = { kind: 'heredoc', stripTabs };
      tokens.push(token);
      awaitingHeredoc = token;
      i += stripTabs ? 3 : 2;
      continue;
    }
    if (ch === '<' || ch === '>') {
      awaitingHeredoc = null;
      i += (command[i + 1] === '>' || command[i + 1] === '&' || command[i + 1] === '|') ? 2 : 1;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      awaitingHeredoc = null;
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(ch)) {
      awaitingHeredoc = null;
      tokens.push({ kind: 'op', value: ch });
      i++;
      if (ch === '\n' && pendingHeredocs.length > 0) consumePendingHeredocs();
      continue;
    }

    let value = '';
    let hasQuoted = false;
    let hasEscaped = false;
    let hasUnquoted = false;
    const substitutions: string[] = [];

    while (i < command.length) {
      const c = command[i]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '<' || c === '>' || ONE_CHAR_OPS.has(c)) break;
      if (c === "'") {
        hasQuoted = true;
        const close = command.indexOf("'", i + 1);
        if (close === -1) { value += command.slice(i + 1); i = command.length; break; }
        value += command.slice(i + 1, close);
        i = close + 1;
        continue;
      }
      if (c === '$' && command[i + 1] === "'") {
        hasQuoted = true;
        i += 2;
        while (i < command.length) {
          const inner = command[i]!;
          if (inner === "'") { i++; break; }
          if (inner === '\\') {
            const decoded = decodeAnsiCEscape(command, i + 1);
            value += decoded.text;
            i = decoded.nextIndex;
            continue;
          }
          value += inner;
          i++;
        }
        continue;
      }
      if (c === '"') {
        hasQuoted = true;
        i++;
        while (i < command.length) {
          const inner = command[i]!;
          if (inner === '"') { i++; break; }
          if (inner === '\\' && i + 1 < command.length) {
            const next = command[i + 1]!;
            if (next === '\n') { i += 2; continue; }
            value += ['$', '`', '"', '\\'].includes(next) ? next : inner + next;
            i += 2;
            continue;
          }
          if (inner === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
            const sub = readCommandSubstitution(command, i + 2);
            if (sub) {
              substitutions.push(sub.content);
              value += command.slice(i, sub.nextIndex);
              i = sub.nextIndex;
              continue;
            }
          }
          if (inner === '`') {
            const sub = readBacktickSubstitution(command, i + 1, true);
            if (sub) {
              substitutions.push(sub.content);
              value += command.slice(i, sub.nextIndex);
              i = sub.nextIndex;
              continue;
            }
          }
          value += inner;
          i++;
        }
        continue;
      }
      if (c === '\\' && i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === '\n') { i += 2; continue; }
        hasEscaped = true;
        hasUnquoted = true;
        value += next;
        i += 2;
        continue;
      }
      if (c === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
        const sub = readCommandSubstitution(command, i + 2);
        if (sub) {
          hasUnquoted = true;
          substitutions.push(sub.content);
          value += command.slice(i, sub.nextIndex);
          i = sub.nextIndex;
          continue;
        }
      }
      if (c === '`') {
        const sub = readBacktickSubstitution(command, i + 1, false);
        if (sub) {
          hasUnquoted = true;
          substitutions.push(sub.content);
          value += command.slice(i, sub.nextIndex);
          i = sub.nextIndex;
          continue;
        }
      }
      hasUnquoted = true;
      value += c;
      i++;
    }

    // Drop pure numeric fd prefixes immediately preceding `<` or `>` (e.g. `2>/dev/null`, `0<<'EOF'`).
    if (!hasQuoted && !hasEscaped && /^\d+$/.test(value) && (command[i] === '<' || command[i] === '>')) {
      continue;
    }

    const word: WordToken = { kind: 'word', value, fullyQuoted: hasQuoted && !hasUnquoted, substitutions };
    tokens.push(word);
    if (awaitingHeredoc) {
      pendingHeredocs.push({
        token: awaitingHeredoc,
        delimiter: value,
        stripTabs: awaitingHeredoc.stripTabs,
        quoted: hasQuoted || hasEscaped,
      });
      awaitingHeredoc = null;
    }
  }
  return tokens;
}

function findShellInlineScriptIndex(args: readonly WordToken[]): number {
  let sawDashC = false;
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.value;
    if (v === '--') return sawDashC && i + 1 < args.length ? i + 1 : -1;
    if (v === '-o' || v === '+o') { i++; continue; }
    if (/^[+-][a-zA-Z]+$/.test(v)) {
      if (v.startsWith('-') && v.includes('c')) sawDashC = true;
      continue;
    }
    return sawDashC ? i : -1;
  }
  return -1;
}

function hasRestrictedGitSubcommand(args: readonly WordToken[]): boolean {
  let i = 0;
  while (i < args.length) {
    const v = args[i]!.value;
    if (v === '--') return false;
    if (!v.startsWith('-')) break;
    const eq = v.indexOf('=');
    const flag = eq === -1 ? v : v.slice(0, eq);
    if (GIT_VALUE_GLOBAL_FLAGS.has(flag) && eq === -1) i++;
    i++;
  }
  const sub = args[i]?.value;
  if (sub === 'push') return true;
  if (sub === 'remote') {
    const action = args.slice(i + 1).find(tok => !tok.value.startsWith('-'))?.value;
    return Boolean(action && GIT_MUTATING_REMOTE_ACTIONS.has(action));
  }
  return false;
}

function inspectSegmentRisk(segment: readonly SegmentToken[], depth: number): string | null {
  const words: WordToken[] = [];
  const stdinScripts: string[] = [];

  for (let i = 0; i < segment.length; i++) {
    const tok = segment[i]!;
    if (tok.kind === 'heredoc') {
      i++; // delimiter word
      if (tok.body !== undefined) {
        if (!tok.quoted) {
          for (const sub of extractUnquotedHeredocSubstitutions(tok.body)) {
            const hit = scanRestrictedShellCommand(sub, depth + 1);
            if (hit) return hit;
          }
        }
        stdinScripts.push(tok.body);
      }
      continue;
    }
    if (tok.kind === 'herestring') {
      const target = segment[++i];
      if (target?.kind === 'word') {
        for (const sub of target.substitutions) {
          const hit = scanRestrictedShellCommand(sub, depth + 1);
          if (hit) return hit;
        }
        stdinScripts.push(target.value);
      }
      continue;
    }
    for (const sub of tok.substitutions) {
      const hit = scanRestrictedShellCommand(sub, depth + 1);
      if (hit) return hit;
    }
    words.push(tok);
  }

  if (words.length > 0 && !words.at(-1)!.fullyQuoted && words.at(-1)!.value === '}') words.pop();
  if (words.length === 0) return null;

  const normalized = words.map(w => (/[\s;&|()<>`'"]/.test(w.value) ? JSON.stringify(w.value) : w.value)).join(' ');
  const normalizedRisk = assessCommandRisk(normalized);
  if (normalizedRisk) return `high-risk command blocked (${normalizedRisk.category})`;

  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (!w.fullyQuoted && SHELL_PREFIX_KEYWORDS.has(w.value)) { idx++; continue; }
    const assign = ENV_ASSIGN_RE.exec(w.value);
    if (assign) {
      if (DANGEROUS_ENV_KEYS.has(assign[1]!.toUpperCase())) return 'dangerous environment variable override blocked';
      idx++;
      continue;
    }
    const name = basename(w.value);
    if (name === 'env') {
      idx++;
      while (idx < words.length) {
        const arg = words[idx]!.value;
        if (arg === '--') { idx++; break; }
        const envAssign = ENV_ASSIGN_RE.exec(arg);
        if (envAssign) {
          if (DANGEROUS_ENV_KEYS.has(envAssign[1]!.toUpperCase())) return 'dangerous environment variable override blocked';
          idx++;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          const split = words[++idx]?.value;
          if (split) {
            const hit = scanRestrictedShellCommand(split, depth + 1);
            if (hit) return hit;
          }
          idx++;
          continue;
        }
        if (arg === '-C' || arg === '--chdir' || arg === '-u' || arg === '--unset') { idx += 2; continue; }
        if (arg.startsWith('-')) { idx++; continue; }
        break;
      }
      continue;
    }
    if (name === 'command' || name === 'builtin' || name === 'nohup') {
      idx++;
      while (idx < words.length && words[idx]!.value.startsWith('-')) {
        if (words[idx++]!.value === '--') break;
      }
      continue;
    }
    if (name === 'nice' || name === 'timeout' || name === 'stdbuf' || name === 'xargs') {
      idx++;
      while (idx < words.length && words[idx]!.value.startsWith('-')) {
        const flag = words[idx++]!.value;
        if (flag === '--') break;
        if (
          (name === 'nice' && (flag === '-n' || flag === '--adjustment')) ||
          (name === 'timeout' && (flag === '-k' || flag === '--kill-after' || flag === '-s' || flag === '--signal')) ||
          (name === 'stdbuf' && ['-i', '-o', '-e', '--input', '--output', '--error'].includes(flag)) ||
          (name === 'xargs' && ['-a', '--arg-file', '-n', '-P', '-I', '-L', '-d', '-s', '-E'].includes(flag))
        ) {
          idx++;
        }
      }
      if (name === 'timeout' && idx < words.length) idx++; // duration argument
      continue;
    }
    break;
  }

  if (idx >= words.length) return null;
  const cmdName = basename(words[idx]!.value);
  const args = words.slice(idx + 1);

  if (cmdName === 'export' || cmdName === 'declare' || cmdName === 'typeset') {
    for (const arg of args) {
      if (arg.value.startsWith('-')) continue;
      const match = EXPORT_NAME_RE.exec(arg.value);
      if (match && DANGEROUS_ENV_KEYS.has(match[1]!.toUpperCase())) {
        return 'dangerous environment variable override blocked';
      }
    }
  }

  if (cmdName === 'git' && hasRestrictedGitSubcommand(args)) {
    return 'high-risk command blocked (git)';
  }

  if (SHELL_INTERPRETERS.has(cmdName)) {
    const scriptIdx = findShellInlineScriptIndex(args);
    if (scriptIdx !== -1) {
      const hit = scanRestrictedShellCommand(args[scriptIdx]!.value, depth + 1);
      if (hit) return hit;
    }
  }
  if (SHELL_INTERPRETERS.has(cmdName) || cmdName === 'source' || cmdName === '.') {
    for (const script of stdinScripts) {
      const hit = scanRestrictedShellCommand(script, depth + 1);
      if (hit) return hit;
    }
  }

  return null;
}

function scanRestrictedShellCommand(command: string, depth = 0): string | null {
  if (!command.trim() || depth > MAX_SUBCOMMAND_DEPTH) return null;
  const rawRisk = assessCommandRisk(command);
  if (rawRisk) return `high-risk command blocked (${rawRisk.category})`;

  let segment: SegmentToken[] = [];
  for (const tok of tokenizeForRiskScan(command)) {
    if (tok.kind === 'op') {
      if (segment.length > 0) {
        const hit = inspectSegmentRisk(segment, depth);
        if (hit) return hit;
        segment = [];
      }
      continue;
    }
    segment.push(tok);
  }
  return segment.length > 0 ? inspectSegmentRisk(segment, depth) : null;
}

export interface DelegatedPermissions {
  approvalPolicy?: DelegatedApprovalPolicy;
  bridgeServerName?: string;
  bridgeTools?: readonly string[] | undefined;
  /** Additional canonical read-only files/directories permitted outside `cwd` (never grants write/execute). */
  additionalReadRoots?: readonly string[] | undefined;
  commandReviewer?: (req: RequestPermissionParams, cwd: string) => boolean;
}

/**
 * Enforces deterministic ACP-layer command redlines for confined delegated read-only and workspace-write runs.
 * Filesystem write boundaries, private `/tmp`, read-only `.git`, and sensitive-file masking are
 * enforced by the OS process sandbox (Linux `bwrap` with mount masks) rather than heuristic path parsing:
 * 1. CWD and toolCall locations strictly stay inside `root` without sensitive targets.
 * 2. No top-level/sandbox metadata overrides, oversized payloads, dangerous env, or null bytes.
 * 3. No high-risk remote-mutating (`git push`, mutating `git remote`), destructive, or RCE commands.
 */
function checkCommandRedlines(
  req: RequestPermissionParams,
  root: string,
  options: DelegatedPermissions,
): { ok: true; approval: 'auto' | 'review' } | { ok: false; reason: string } {
  const approval = options.approvalPolicy ?? 'auto';
  if (approval === 'file-only') {
    return { ok: false, reason: 'terminal execution not permitted under file-only approval policy' };
  }
  if (req.toolCall.kind !== 'execute' || (approval !== 'auto' && approval !== 'review')) {
    return { ok: false, reason: 'command blocked by delegated worktree policy' };
  }
  if (hasTerminalOverrides({ ...req.toolCall })) {
    return { ok: false, reason: 'terminal override metadata blocked' };
  }
  const command = extractExecuteCommand(req);
  const action = terminalAction({ ...req.toolCall }, { allowArgv: true, strictMetadata: false });
  if (!command || !action) {
    return { ok: false, reason: 'unverified command or disallowed terminal metadata' };
  }
  if (command.bytes > MAX_COMMAND_BYTES) {
    return { ok: false, reason: 'command exceeds maximum allowed size' };
  }
  if (command.hasDangerousEnv) {
    return { ok: false, reason: 'dangerous environment variable override blocked' };
  }
  if (command.fullCmd.includes('\0')) {
    return { ok: false, reason: 'invalid null byte in command' };
  }
  const rawLocations = req.toolCall.locations;
  if (rawLocations !== undefined && (!Array.isArray(rawLocations) || rawLocations.some(l => typeof l?.path !== 'string' || !l.path.trim()))) {
    return { ok: false, reason: 'unverified command location' };
  }
  const locations = rawLocations?.map(l => l.path) ?? [];
  const targets = [action.directory, ...locations];
  if (action.directory.split(/[\\/]/).includes('..') || !isWithinRoots(targets, root)) {
    return { ok: false, reason: 'command cwd or location outside workspace' };
  }
  if (hasSensitiveTargetInRoots(targets, root)) {
    return { ok: false, reason: 'command cwd or location targets sensitive path' };
  }
  const restricted = scanRestrictedShellCommand(command.fullCmd);
  if (restricted) {
    return { ok: false, reason: restricted };
  }
  return { ok: true, approval };
}

function allowCommand(req: RequestPermissionParams, root: string, options: DelegatedPermissions): boolean {
  const checked = checkCommandRedlines(req, root, options);
  if (!checked.ok) return false;
  if (checked.approval === 'auto') return true;
  return options.commandReviewer?.(req, root) === true;
}

export function delegatedPermission(req: RequestPermissionParams, policy: SessionPolicy,
  permissions: DelegatedPermissions): RequestPermissionResult {
  const { toolCall: call, options } = req;
  if (!call || !Array.isArray(options) || !options.every(o => typeof o?.optionId === 'string' && o.optionId) ||
      new Set(options.map(o => o.optionId)).size !== options.length || isInteractionQuestion(req) || hasSecurityWarning(req)) return cancelled();
  const cwd = policy.workspaceRoot;
  const terminal = terminalFrame({ ...call });
  let allowed = false;
  if (call.name === 'call_mcp_tool' || call.name?.startsWith('mcp_') || call.title?.startsWith('MCP Tool ')) {
    allowed = !terminal && attachedBridgeCall(req, permissions);
  } else if (policy.mode === 'read-only') {
    if (call.kind === 'execute' || terminal) {
      allowed = allowCommand(req, cwd, permissions);
    } else {
      allowed = isDelegatedFileRead(req, cwd, permissions.additionalReadRoots) || isSafeAutoWorkspaceRead(req, policy, permissions.additionalReadRoots);
    }
  } else if (policy.mode === 'workspace-write') {
    if (call.kind === 'execute' || terminal) {
      allowed = allowCommand(req, cwd, permissions);
    } else if (['edit', 'delete', 'move'].includes(call.kind ?? '')) {
      const targets = extractEditTargets(req);
      allowed = !!targets?.length && isWithinRoots(targets, cwd) && !hasSensitiveTargetInRoots(targets, cwd);
    } else {
      allowed = isSafeAutoWorkspaceRead(req, policy, permissions.additionalReadRoots);
    }
  }
  const choice = options.filter(o => o.kind === (allowed ? 'allow_once' : 'reject_once'));
  return choice.length === 1 ? { outcome: { outcome: 'selected', optionId: choice[0]!.optionId } } : cancelled();
}

const KNOWN_DENIAL_TOOL_LABELS = new Set([
  'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir',
  'write_file', 'edit_file', 'delete_file', 'create_file', 'apply_patch', 'run_command',
]);

/** Safe, non-leaking summary of why a delegated AGY permission request was denied. */
export function describeDelegatedDenial(
  req: RequestPermissionParams,
  policy: SessionPolicy,
  permissions: DelegatedPermissions = {},
): { tool: string; reason: string } {
  const call = req.toolCall;
  if (!call) return { tool: 'tool', reason: 'invalid permission request' };
  const rawName = call.name?.trim() ?? '';
  const isMcp = rawName === 'call_mcp_tool' || rawName.startsWith('mcp_') || Boolean(call.title?.startsWith('MCP Tool '));
  const terminal = terminalFrame({ ...call });
  const tool = isMcp ? 'mcp' : terminal ? 'run_command' : KNOWN_DENIAL_TOOL_LABELS.has(rawName) ? rawName : (call.kind ?? 'tool');

  if (isInteractionQuestion(req)) return { tool: 'interaction', reason: 'interactive prompt not permitted in delegated turn' };
  if (hasSecurityWarning(req)) return { tool, reason: 'upstream security warning rejected' };
  if (isMcp) return { tool: 'mcp', reason: 'unapproved MCP server or unshareable host tool' };

  const isMutation = ['edit', 'delete', 'move'].includes(call.kind ?? '') ||
    /^(?:write_file|edit_file|delete_file|create_file|apply_patch)$/.test(rawName);
  if (isMutation) {
    if (policy.mode === 'read-only') return { tool, reason: 'write operation in read-only turn' };
    const targets = extractEditTargets(req);
    if (!targets?.length) return { tool, reason: 'unverified edit target' };
    if (!isWithinRoots(targets, policy.workspaceRoot)) return { tool, reason: 'edit target outside workspace' };
    if (hasSensitiveTargetInRoots(targets, policy.workspaceRoot)) return { tool, reason: 'sensitive or protected path blocked' };
    return { tool, reason: 'edit not permitted' };
  }

  if (call.kind === 'execute' || terminal) {
    const checked = checkCommandRedlines(req, policy.workspaceRoot, permissions);
    if (!checked.ok) return { tool: 'run_command', reason: checked.reason };
    if (checked.approval === 'review') return { tool: 'run_command', reason: 'command rejected by command reviewer' };
    return { tool: 'run_command', reason: 'command blocked by delegated worktree policy' };
  }

  if (call.kind === 'read' || call.kind === 'search' || /^(?:read_file|view_file|grep_search|find_by_name|list_dir)$/.test(rawName)) {
    const targets = extractReadTargets(req);
    if (targets === null) return { tool, reason: 'unverified read target' };
    if (targets.length > 0) {
      const hitsSensitive = targets.some((target) => {
        if (isWithinRoots([target], policy.workspaceRoot, policy.additionalWritableRoots)) {
          return hasSensitiveTargetInRoots([target], policy.workspaceRoot, policy.additionalWritableRoots);
        }
        const resolved = isAbsolute(target) ? target : resolve(policy.workspaceRoot, target);
        return isProtectedExternalReadPath(resolved);
      });
      if (hitsSensitive) return { tool, reason: 'sensitive or protected path blocked' };
      const allInsideWorkspace = isWithinRoots(targets, policy.workspaceRoot, policy.additionalWritableRoots);
      if (!allInsideWorkspace) {
        return {
          tool,
          reason: permissions.additionalReadRoots?.length
            ? 'path outside workspace and permitted read_paths (pass external docs in read_paths or screenshots in image_paths)'
            : 'path outside permitted workspace (pass external docs in read_paths or screenshots in image_paths)',
        };
      }
    }
  }

  return { tool, reason: 'permission policy' };
}
