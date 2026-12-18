import path from 'node:path';
import type { DelegatedApprovalPolicy } from '../../core/agent-adapter.ts';
import { hasTerminalOverrides, terminalAction, terminalFrame } from '../../core/agy-terminal-action.ts';
import { isUnshareableHostTool } from '../../core/host-tool-policy.ts';
import type { RequestPermissionParams, RequestPermissionResult } from './protocol.ts';
import { canonicalIfExists } from '../sandbox/paths.ts';
import {
  hasSensitiveTargetInRoots,
  isPluginInternalProtectedPath,
  isProtectedExternalReadPath,
  isSessionContextPath,
  isWithinAdditionalReadRoots,
  isWithinRoots,
  resolveRealPath,
} from '../sandbox/path-policy.ts';
import type { ProtectedRootOptions } from '../sandbox/paths.ts';
import type { ConfinementMode } from '../sandbox/types.ts';

export type DelegatedApprovalMode = 'auto' | 'file-only';

/**
 * Normalizes delegated approval policies to the two active runtime modes:
 * `'auto'` and `'file-only'`. Legacy `'review'` conservatively maps to `'file-only'`.
 */
export function normalizeDelegatedApproval(policy?: DelegatedApprovalPolicy): DelegatedApprovalMode {
  return policy === 'file-only' || policy === 'review' ? 'file-only' : 'auto';
}

export interface DelegatedPolicyContext {
  readonly mode: ConfinementMode;
  readonly approvalPolicy?: DelegatedApprovalPolicy | undefined;
  readonly workspaceRoot: string;
  readonly additionalReadRoots?: readonly string[] | undefined;
  readonly bridgeServerName?: string | undefined;
  readonly bridgeTools?: readonly string[] | undefined;
  readonly stateDir?: string | undefined;
  readonly agyStorageDir?: string | undefined;
  readonly accountHomes?: readonly string[] | undefined;
  readonly hostHome?: string | undefined;
  /** True when the owning DSH session explicitly grants `danger-full-access`. */
  readonly hostFullAccess?: boolean | undefined;
}

export interface DelegatedDecision {
  readonly result: RequestPermissionResult;
  readonly denied?: { readonly tool: string; readonly reason: string } | undefined;
  readonly interaction?: { readonly question: string; readonly options?: readonly string[] } | undefined;
}

const MAX_COMMAND_BYTES = 16_384;

const DANGEROUS_ENV_RE =
  /(?:^|[\s;|&(])(?:export\s+|declare\s+(?:-[a-zA-Z]+\s+)*|typeset\s+(?:-[a-zA-Z]+\s+)*|env\s+(?:-[a-zA-Z]+\s+)*)?(?:LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|BASH_ENV|ENV|PROMPT_COMMAND|GIT_SSH_COMMAND|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_ASKPASS)\s*=/i;

const GIT_GLOBAL_FLAGS = String.raw`(?:\s+(?:(?:-[Cc]|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)(?:=\S+|\s+\S+)|--[a-z][a-z0-9-]*(?:=\S+)?))*`;

const EXTERNAL_REDLINE_RULES: ReadonlyArray<{ readonly category: string; readonly pattern: RegExp }> = [
  // Remote git mutations that an OS filesystem sandbox cannot prevent when network is shared.
  { category: 'git', pattern: new RegExp(`(?:^|[\\s;|&(\`])git${GIT_GLOBAL_FLAGS}\\s+push\\b`, 'i') },
  {
    category: 'git',
    pattern: new RegExp(
      `(?:^|[\\s;|&(\`])git${GIT_GLOBAL_FLAGS}\\s+remote\\s+(?:add|remove|rm|rename|set-url|set-head|set-branches)\\b`,
      'i',
    ),
  },
  {
    category: 'git',
    pattern: new RegExp(`(?:^|[\\s;|&(\`])git${GIT_GLOBAL_FLAGS}\\s+config\\s+.*(?:--global|--system)\\b`, 'i'),
  },
  {
    category: 'git',
    pattern: new RegExp(`(?:^|[\\s;|&(\`])git${GIT_GLOBAL_FLAGS}\\s+reset\\s+[^\\n;|&]*--hard\\b`, 'i'),
  },
  // Privilege escalation & remote-code pipe patterns.
  { category: 'privilege', pattern: /(?:^|[\s;|&(`])(?:sudo|su|doas|pkexec)\b/i },
  { category: 'rce', pattern: /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:ba|z|da|k)?sh\b/i },
  // Destructive system/root/parent/.git deletion patterns.
  {
    category: 'delete',
    pattern: /(?:^|[\s;|&(`])rm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME\b|\.\.(?:\/|\s|$)|(?:[^\s;|&]*\/)?\.git(?:\/|\s|$))/i,
  },
  { category: 'system', pattern: /(?:^|[\s;|&(`])(?:mkfs(?:\.[a-z0-9]+)?|shutdown|reboot|poweroff|dd\s+.*\bof=\/dev\/)/i },
  // External HTTP data exfiltration via curl write flags (allow loopback localhost/127.0.0.1).
  {
    category: 'network',
    pattern:
      /\bcurl\b(?=[^\n;|&]*(?:\s(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form|-T|--upload-file)\b|\s-X\s*(?:POST|PUT|PATCH|DELETE)\b))(?![^\n;|&]*https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|\s|$))/i,
  },
];

const PATH_FIELDS = [
  'Path',
  'TargetFile',
  'AbsolutePath',
  'file_path',
  'filePath',
  'path',
  'File',
  'file',
  'DestinationPath',
  'destinationPath',
  'destination',
  'to',
  'newPath',
  'new_path',
  'dest',
  'SourcePath',
  'sourcePath',
  'source',
  'from',
  'oldPath',
  'old_path',
  'src',
] as const;

const READ_DIR_FIELDS = ['DirectoryPath', 'SearchPath', 'SearchDirectory', 'directory', 'dir'] as const;

const CANCELLED: RequestPermissionResult = { outcome: { outcome: 'cancelled' } };

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function selectOption(req: RequestPermissionParams, kind: 'allow_once' | 'reject_once'): RequestPermissionResult {
  if (!Array.isArray(req.options)) return CANCELLED;
  const matches = req.options.filter(o => o && typeof o.optionId === 'string' && o.optionId && o.kind === kind);
  return matches.length === 1 ? { outcome: { outcome: 'selected', optionId: matches[0]!.optionId } } : CANCELLED;
}

function hasSecurityWarning(req: RequestPermissionParams): boolean {
  return (req.options ?? []).some(o => {
    const meta = asRecord(o?._meta);
    return meta !== null && asRecord(meta['agy.security.warning']) !== null;
  });
}

function isInteractionQuestion(req: RequestPermissionParams): boolean {
  const id = req.toolCall?.toolCallId;
  if (typeof id === 'string' && id.startsWith('interaction_')) return true;
  const name = req.toolCall?.name?.trim() ?? '';
  return /^(?:ask_question|ask_user|ask_user_question)$/i.test(name);
}

export function extractInteractionQuestion(
  req: RequestPermissionParams,
): { question: string; options?: string[] } {
  const call = req.toolCall;
  let question = typeof call?.title === 'string' ? call.title.trim() : '';
  const optionLabels: string[] = [];

  for (const raw of [asRecord(call?.rawInput), asRecord(call?.args)]) {
    if (!raw) continue;
    if (!question && typeof raw.question === 'string' && raw.question.trim()) {
      question = raw.question.trim();
    }
    if (Array.isArray(raw.options)) {
      for (const opt of raw.options) {
        const label = typeof opt === 'string'
          ? opt.trim()
          : (asRecord(opt)?.label ?? asRecord(opt)?.title ?? asRecord(opt)?.name);
        if (typeof label === 'string' && label.trim() && !optionLabels.includes(label.trim())) {
          optionLabels.push(label.trim().slice(0, 240));
        }
      }
    }
    if (Array.isArray(raw.questions) && raw.questions.length > 0) {
      const first = asRecord(raw.questions[0]);
      if (first) {
        if (!question && typeof first.question === 'string' && first.question.trim()) {
          question = first.question.trim();
        }
        if (Array.isArray(first.options)) {
          for (const opt of first.options) {
            const label = typeof opt === 'string'
              ? opt.trim()
              : (asRecord(opt)?.label ?? asRecord(opt)?.title ?? asRecord(opt)?.name);
            if (typeof label === 'string' && label.trim() && !optionLabels.includes(label.trim())) {
              optionLabels.push(label.trim().slice(0, 240));
            }
          }
        }
      }
    }
  }

  if (optionLabels.length === 0 && Array.isArray(req.options)) {
    const genericPermissionKinds = new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always']);
    const genericLabels = new Set(['allow', 'deny', 'reject', 'cancel', 'always allow']);
    for (const opt of req.options) {
      const rec = asRecord(opt);
      if (!rec) continue;
      const kind = typeof rec.kind === 'string' ? rec.kind : '';
      const rawLabel = typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : typeof rec.label === 'string' && rec.label.trim()
          ? rec.label.trim()
          : typeof rec.optionId === 'string'
            ? rec.optionId.trim()
            : '';
      if (!rawLabel) continue;
      if (genericPermissionKinds.has(kind) && genericLabels.has(rawLabel.toLowerCase())) continue;
      if (!optionLabels.includes(rawLabel)) optionLabels.push(rawLabel.slice(0, 240));
    }
  }

  const boundedQuestion = (question || 'Subagent paused with a clarifying question for the coordinator.').slice(0, 2_000);
  return optionLabels.length > 0
    ? { question: boundedQuestion, options: optionLabels.slice(0, 8) }
    : { question: boundedQuestion };
}

function extractValidatedArgvSuffix(req: RequestPermissionParams): { ok: true; suffix: string } | { ok: false } {
  let seen: string | undefined;
  for (const raw of [req.toolCall.rawInput, req.toolCall.args]) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const rawArgs = rec.args ?? rec.argv ?? rec.Args;
    if (rawArgs === undefined) continue;
    let formatted: string;
    if (Array.isArray(rawArgs)) {
      const parts: string[] = [];
      for (const item of rawArgs) {
        if (typeof item !== 'string' || item.includes('\0')) return { ok: false };
        parts.push(item);
      }
      formatted = parts.join(' ');
    } else if (typeof rawArgs === 'string') {
      if (rawArgs.includes('\0')) return { ok: false };
      formatted = rawArgs;
    } else {
      return { ok: false };
    }
    if (seen !== undefined && seen !== formatted) return { ok: false };
    seen = formatted;
  }
  return { ok: true, suffix: seen ?? '' };
}

const STRUCTURED_EDIT_ARRAYS = ['Edits', 'edits', 'ReplacementChunks', 'chunks'] as const;
const REPLACEMENT_KEYS = ['Replacement', 'ReplacementContent', 'new_string', 'newString', 'newText'] as const;
const SUSPICIOUS_ITEM_PATH_KEY_RE = /(?:path|file|dir|root|dest|source|src|from|to)/i;

/** Returns null when a structured edit payload is malformed (fail-closed). */
function extractTargets(req: RequestPermissionParams, includeDirs: boolean): string[] | null {
  const out: string[] = [];
  const push = (val: unknown) => {
    if (typeof val === 'string' && val.trim() && !val.includes('\0')) out.push(val.trim());
  };
  for (const loc of req.toolCall.locations ?? []) push(loc?.path);
  for (const container of [asRecord(req.toolCall.rawInput), asRecord(req.toolCall.args)]) {
    if (!container) continue;
    for (const key of PATH_FIELDS) push(container[key]);
    if (includeDirs) {
      for (const key of READ_DIR_FIELDS) push(container[key]);
    }
    for (const multiKey of ['files', 'paths', 'targets', 'file_paths', 'filePaths']) {
      const list = container[multiKey];
      if (Array.isArray(list)) list.forEach(push);
    }
    for (const arrKey of STRUCTURED_EDIT_ARRAYS) {
      if (container[arrKey] === undefined) continue;
      if (includeDirs) return null; // Structured edit payloads are never valid on read requests.
      const arr = container[arrKey];
      if (!Array.isArray(arr) || arr.length === 0) return null;
      for (const item of arr) {
        const rec = asRecord(item);
        if (!rec) return null;
        if ('Target' in rec || 'TargetContent' in rec) {
          const hasValidReplacement = REPLACEMENT_KEYS.some(rk => typeof rec[rk] === 'string');
          if (!hasValidReplacement) return null;
        }
        for (const [k, v] of Object.entries(rec)) {
          if ((PATH_FIELDS as readonly string[]).includes(k) || SUSPICIOUS_ITEM_PATH_KEY_RE.test(k)) {
            if (typeof v !== 'string' || !v.trim()) return null;
            push(v);
          } else if (v !== null && typeof v === 'object') {
            return null;
          }
        }
      }
    }
  }
  return [...new Set(out)];
}

function isMcpCall(req: RequestPermissionParams, ctx?: DelegatedPolicyContext): boolean {
  const name = req.toolCall.name?.trim() ?? '';
  const title = req.toolCall.title?.trim() ?? '';
  const server = ctx?.bridgeServerName;
  return (
    name === 'call_mcp_tool' ||
    name.startsWith('mcp_') ||
    title.startsWith('MCP Tool ') ||
    (Boolean(server) && (name.startsWith(`${server}_`) || name.startsWith(`${server}.`)))
  );
}

function allowsBridgeMcp(req: RequestPermissionParams, ctx: DelegatedPolicyContext): boolean {
  const server = ctx.bridgeServerName;
  if (!server) return false;
  const { name, rawInput, args } = req.toolCall;
  const prefixes = [`mcp_${server}_`, `${server}_`, `${server}.`];
  const matchedPrefix = prefixes.find(p => name?.startsWith(p));
  const direct = matchedPrefix && name ? name.slice(matchedPrefix.length) : undefined;
  if (!direct && name !== 'call_mcp_tool') return false;
  let tool = direct;
  for (const input of [rawInput, args]) {
    if (input === undefined) continue;
    const rec = asRecord(input);
    if (!rec) return false;
    const { ServerName, ToolName } = rec;
    if (ServerName !== undefined && ServerName !== server) return false;
    if (!direct && (ServerName !== server || typeof ToolName !== 'string')) return false;
    if (ToolName !== undefined) {
      if (typeof ToolName !== 'string' || (tool && tool !== ToolName)) return false;
      tool = ToolName;
    }
  }
  return Boolean(tool) && !isUnshareableHostTool(tool!) && (!ctx.bridgeTools || ctx.bridgeTools.includes(tool!));
}

/**
 * Produces normalized views of a command for redline matching:
 * - Drops `-m "..."` / `-m '...'` commit message literals so commit messages mentioning
 *   "git push" do not false-positive.
 * - Unwraps single-token shell quoting (`git 'push'`, `git $'push'`, `rm '-rf' '..'`) and
 *   heredoc/subshell bodies so obfuscated redlines still match cleanly without a 550-line parser.
 */
function commandsToScan(raw: string): string[] {
  // Mask out git commit message arguments (`-m "..."` / `-m '...'` / `--message=...`).
  const withoutCommitMsg = raw.replace(
    /(\bgit\b[^|;\n]*?\s(?:-m|--message)(?:\s+|=))(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*")/gi,
    '$1_',
  );
  // Normalize shell token quoting (`'push'`, `$'push'`, `"push"`) into plain words for redline checks.
  const dequoted = withoutCommitMsg
    .replace(/\$'([^']*)'/g, '$1')
    .replace(/'([^']*)'/g, '$1')
    .replace(/"([^"]*)"/g, '$1');
  return [withoutCommitMsg, dequoted];
}

function isAllowedDelegatedReadTarget(
  rawPath: string,
  canonicalWorkspace: string,
  additionalReadRoots: readonly string[] | undefined,
  protectedOpts: ProtectedRootOptions,
): boolean {
  const resolved = resolveRealPath(rawPath, canonicalWorkspace);
  if (!resolved) return false;
  if (isPluginInternalProtectedPath(resolved, protectedOpts, false)) return false;
  if (
    isSessionContextPath(resolved, protectedOpts.stateDir) &&
    !isWithinAdditionalReadRoots(rawPath, canonicalWorkspace, additionalReadRoots, protectedOpts)
  ) {
    return false;
  }
  if (protectedOpts.hostFullAccess) return true;
  if (isWithinRoots([rawPath], canonicalWorkspace)) {
    return !hasSensitiveTargetInRoots([rawPath], canonicalWorkspace, undefined, {
      allowWorkspaceEnvRead: true,
    });
  }
  return !isProtectedExternalReadPath(resolved, protectedOpts);
}

function checkCommandRedlines(
  req: RequestPermissionParams,
  canonicalWorkspace: string,
  approval: DelegatedApprovalMode,
  protectedOpts: ProtectedRootOptions,
  additionalReadRoots?: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (approval === 'file-only') {
    return { ok: false, reason: 'terminal execution not permitted under file-only approval policy' };
  }
  if (hasTerminalOverrides({ ...req.toolCall })) {
    return { ok: false, reason: 'terminal override metadata blocked' };
  }
  const action = terminalAction({ ...req.toolCall }, { allowArgv: true, strictMetadata: false });
  if (!action) {
    return { ok: false, reason: 'unverified command or disallowed terminal metadata' };
  }
  const argvPart = extractValidatedArgvSuffix(req);
  if (!argvPart.ok) {
    return { ok: false, reason: 'unverified command arguments' };
  }
  const fullCommand = argvPart.suffix ? `${action.command} ${argvPart.suffix}` : action.command;
  if (Buffer.byteLength(fullCommand, 'utf8') > MAX_COMMAND_BYTES) {
    return { ok: false, reason: 'command exceeds maximum allowed size' };
  }
  if (fullCommand.includes('\0')) {
    return { ok: false, reason: 'invalid null byte in command' };
  }
  const scanList = commandsToScan(fullCommand);
  if (scanList.some(cmd => DANGEROUS_ENV_RE.test(cmd))) {
    return { ok: false, reason: 'dangerous environment variable override blocked' };
  }
  // Check explicit env/environment maps passed alongside CommandLine/argv.
  for (const container of [asRecord(req.toolCall.rawInput), asRecord(req.toolCall.args)]) {
    if (!container) continue;
    for (const [key, value] of Object.entries(container)) {
      if (!/^(?:env|environment)$/i.test(key) || value === undefined) continue;
      const envObj = asRecord(value);
      if (!envObj) {
        return { ok: false, reason: 'dangerous environment variable override blocked' };
      }
      for (const [envKey, envVal] of Object.entries(envObj)) {
        if (typeof envVal !== 'string' || envVal.includes('\0') || DANGEROUS_ENV_RE.test(`${envKey}=1`)) {
          return { ok: false, reason: 'dangerous environment variable override blocked' };
        }
      }
    }
  }
  if (!isAllowedDelegatedReadTarget(action.directory, canonicalWorkspace, additionalReadRoots, protectedOpts)) {
    return { ok: false, reason: 'command cwd or location targets sensitive path' };
  }
  for (const loc of req.toolCall.locations ?? []) {
    if (typeof loc?.path !== 'string' || !loc.path.trim()) {
      return { ok: false, reason: 'unverified command location' };
    }
    if (!isAllowedDelegatedReadTarget(loc.path, canonicalWorkspace, additionalReadRoots, protectedOpts)) {
      return { ok: false, reason: 'command cwd or location targets sensitive path' };
    }
  }
  for (const cmd of scanList) {
    for (const rule of EXTERNAL_REDLINE_RULES) {
      if (rule.pattern.test(cmd)) {
        return { ok: false, reason: `high-risk command blocked (${rule.category})` };
      }
    }
  }
  return { ok: true };
}

/**
 * Unified, minimal ACP permission policy for all OS-confined delegated turns (AGY, OpenCode, etc.).
 *
 * Filesystem write boundaries and credential masking are enforced by Layer 1 (`AgentConfinement`).
 * This policy only enforces what an OS filesystem sandbox cannot:
 * 1. MCP reverse-bridge allowlisting (host-executed tools).
 * 2. Read-only vs workspace-write mutation gating.
 * 3. External/irreversible command redlines (`git push`, mutating `git remote`, privilege escalation, RCE).
 * 4. No interactive prompts or security-warning escalations.
 *
 * A denied request always replies with `reject_once` (never aborting the entire turn).
 */
export function decideDelegatedPermission(
  req: RequestPermissionParams,
  ctx: DelegatedPolicyContext,
): DelegatedDecision {
  const call = req.toolCall;
  if (
    !call ||
    !Array.isArray(req.options) ||
    !req.options.every(o => typeof o?.optionId === 'string' && o.optionId) ||
    new Set(req.options.map(o => o.optionId)).size !== req.options.length
  ) {
    return { result: CANCELLED, denied: { tool: 'tool', reason: 'invalid permission request' } };
  }

  const toolName = call.name?.trim() || call.kind || 'tool';
  if (isInteractionQuestion(req)) {
    const interaction = extractInteractionQuestion(req);
    return {
      result: selectOption(req, 'reject_once'),
      interaction,
      denied: { tool: 'interaction', reason: 'interactive prompt routed to coordinator' },
    };
  }
  if (hasSecurityWarning(req)) {
    return {
      result: CANCELLED,
      denied: { tool: toolName, reason: 'upstream security warning rejected' },
    };
  }

  const deny = (tool: string, reason: string): DelegatedDecision => ({
    result: selectOption(req, 'reject_once'),
    denied: { tool, reason },
  });
  const allow = (): DelegatedDecision => ({ result: selectOption(req, 'allow_once') });

  const terminal = terminalFrame({ ...call });
  if (isMcpCall(req, ctx)) {
    if (!terminal && allowsBridgeMcp(req, ctx)) return allow();
    return deny('mcp', 'unapproved MCP server or unshareable host tool');
  }

  const canonicalWorkspace = canonicalIfExists(ctx.workspaceRoot) ?? path.resolve(ctx.workspaceRoot);
  const protectedOpts: ProtectedRootOptions = {
    ...(ctx.stateDir ? { stateDir: ctx.stateDir } : {}),
    ...(ctx.agyStorageDir ? { agyStorageDir: ctx.agyStorageDir } : {}),
    ...(ctx.accountHomes?.length ? { accountHomes: ctx.accountHomes } : {}),
    ...(ctx.hostHome ? { hostHome: ctx.hostHome } : {}),
    ...(ctx.hostFullAccess ? { hostFullAccess: true } : {}),
  };

  // 1. Terminal execution
  if (call.kind === 'execute' || terminal) {
    const approval = normalizeDelegatedApproval(ctx.approvalPolicy);
    const checked = checkCommandRedlines(req, canonicalWorkspace, approval, protectedOpts, ctx.additionalReadRoots);
    return checked.ok ? allow() : deny('run_command', checked.reason);
  }

  // 2. File mutations
  const isMutation =
    ['edit', 'delete', 'move'].includes(call.kind ?? '') ||
    /^(?:write_file|edit_file|delete_file|create_file|apply_patch|write|edit|patch|multiedit)$/i.test(toolName);
  if (isMutation) {
    if (ctx.mode === 'read-only') {
      return deny(toolName, 'write operation in read-only turn');
    }
    const targets = extractTargets(req, false);
    if (!targets || !targets.length) {
      return deny(toolName, 'unverified edit target');
    }
    for (const raw of targets) {
      if (!isWithinRoots([raw], canonicalWorkspace)) {
        return deny(toolName, 'edit target outside workspace');
      }
      if (hasSensitiveTargetInRoots([raw], canonicalWorkspace)) {
        return deny(toolName, 'sensitive or protected path blocked');
      }
    }
    return allow();
  }

  // 3. Reads, searches, thinking
  const isRead =
    ['read', 'search', 'think'].includes(call.kind ?? '') ||
    /^(?:read_file|view_file|grep_search|find_by_name|list_dir|read|grep|glob|list|ls)$/i.test(toolName);
  if (isRead) {
    const targets = extractTargets(req, true);
    if (targets === null) return deny(toolName, 'unverified read target');
    for (const raw of targets) {
      const resolved = resolveRealPath(raw, canonicalWorkspace);
      if (!resolved) return deny(toolName, 'unverified read target');
      if (!isAllowedDelegatedReadTarget(raw, canonicalWorkspace, ctx.additionalReadRoots, protectedOpts)) {
        return deny(toolName, 'sensitive or protected path blocked');
      }
    }
    return allow();
  }

  return deny(toolName, 'permission policy');
}
