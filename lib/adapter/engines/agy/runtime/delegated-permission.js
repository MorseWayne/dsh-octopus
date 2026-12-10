import { basename, isAbsolute, resolve } from 'node:path';
import { isUnshareableHostTool } from "../../../../core/host-tool-policy.js";
import { hasTerminalOverrides, terminalAction, terminalFrame } from "../../../../core/agy-terminal-action.js";
import { isDelegatedFileRead } from "./delegation-read.js";
import { assessCommandRisk, cancelled, DANGEROUS_ENV_KEYS, extractEditTargets, extractExecuteCommand, hasSecurityWarning, hasSensitiveTargetInRoots, isInteractionQuestion, isSafeAutoWorkspaceRead, isSensitivePathSegment, isWithinRoots, } from "./permission-manager.js";
const MAX_COMMAND_BYTES = 16_384;
const MAX_SUBCOMMAND_DEPTH = 4;
const REDIRECT_SPECS = [
    { text: '&>>', mode: 'output', fdDupCandidate: false },
    { text: '<<<', mode: 'herestring', fdDupCandidate: false },
    { text: '<<-', mode: 'heredoc', fdDupCandidate: false },
    { text: '&>', mode: 'output', fdDupCandidate: false },
    { text: '>>', mode: 'output', fdDupCandidate: false },
    { text: '>|', mode: 'output', fdDupCandidate: false },
    { text: '<>', mode: 'output', fdDupCandidate: false },
    { text: '>&', mode: 'output', fdDupCandidate: true },
    { text: '<<', mode: 'heredoc', fdDupCandidate: false },
    { text: '<&', mode: 'input', fdDupCandidate: true },
    { text: '>', mode: 'output', fdDupCandidate: false },
    { text: '<', mode: 'input', fdDupCandidate: false },
];
const TWO_CHAR_OPS = new Set(['&&', '||', ';;', '|&']);
const ONE_CHAR_OPS = new Set([';', '|', '&', '\n', '(', ')']);
const SHELL_PREFIX_KEYWORDS = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'coproc', 'time']);
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'true', 'false', 'pwd', 'sleep']);
const SAFE_INPUT_DEVICES = new Set(['/dev/null', '/dev/stdin', '/dev/zero', '/dev/urandom', '/dev/random']);
const SAFE_DEVICES = new Set([...SAFE_INPUT_DEVICES, '/dev/stdout', '/dev/stderr']);
const FILE_TARGET_COMMANDS = new Set([
    'cp', 'mv', 'rm', 'rmdir', 'touch', 'mkdir', 'mktemp', 'ln', 'install',
    'chmod', 'chown', 'chgrp', 'truncate', 'tee', 'dd', 'tar', 'unzip', 'zip', 'patch', 'rsync',
    'cat', 'head', 'tail', 'less', 'more', 'view', 'nl', 'tac', 'rev', 'od', 'xxd', 'hexdump',
    'strings', 'base64', 'stat', 'readlink', 'realpath', 'source', '.', 'sed', 'awk', 'gawk', 'mawk', 'nawk',
    'grep', 'egrep', 'fgrep', 'rg', 'ls', 'find', 'wc', 'sort', 'diff', 'cmp',
]);
const GIT_VALUE_GLOBAL_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const GIT_PATH_GLOBAL_FLAGS = new Set(['-C', '--git-dir', '--work-tree']);
const GIT_MUTATING_REMOTE_ACTIONS = new Set(['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'set-branches']);
const GIT_TEXT_FLAGS = new Set(['-m', '--message', '--grep', '--author', '--committer', '--format', '--pretty', '-S', '-G']);
const FIND_PATTERN_FLAGS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-lname', '-ilname', '-regex', '-iregex']);
const GREP_SKIP_VALUE_FLAGS = new Set(['-e', '--regexp', '-g', '--glob', '--iglob', '--include', '--exclude', '--exclude-dir']);
const GREP_OTHER_VALUE_FLAGS = new Set([
    '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context',
    '-t', '--type', '-T', '--type-not', '--color', '--colour', '--label', '-j', '--threads', '--max-depth', '--maxdepth',
]);
const INLINE_CODE_FLAGS = {
    node: new Set(['-e', '--eval', '-p', '--print']),
    deno: new Set(['-e', '--eval']),
    bun: new Set(['-e', '--eval', '-p', '--print']),
    python: new Set(['-c']),
    python3: new Set(['-c']),
    ruby: new Set(['-e']),
    perl: new Set(['-e', '-E']),
    php: new Set(['-r']),
};
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const EXPORT_NAME_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=|$)/;
const HOME_PREFIX_RE = /^(?:~[^/\\]*|\$(?:HOME|\{HOME\}))(?:[\\/]|$)/;
const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const SENSITIVE_GLOB_RE = /^\.(?:env|git|ssh|aws|gnupg|kube|npmrc|netrc|pypirc)(?:$|[*?[\].])/i;
const URL_PREFIX_RE = /^(?:https?|wss?):\/\//i;
function attachedBridgeCall(req, { bridgeServerName: server, bridgeTools }) {
    if (!server)
        return false;
    const { name, rawInput, args } = req.toolCall;
    const prefix = 'mcp_' + server + '_';
    const direct = name?.startsWith(prefix) ? name.slice(prefix.length) : undefined;
    if (!direct && name !== 'call_mcp_tool')
        return false;
    let tool = direct;
    for (const input of [rawInput, args]) {
        if (input === undefined)
            continue;
        if (!input || typeof input !== 'object' || Array.isArray(input))
            return false;
        const { ServerName, ToolName } = input;
        if (ServerName !== undefined && ServerName !== server)
            return false;
        if (!direct && (ServerName !== server || typeof ToolName !== 'string'))
            return false;
        if (ToolName !== undefined) {
            if (typeof ToolName !== 'string' || (tool && tool !== ToolName))
                return false;
            tool = ToolName;
        }
    }
    return !!tool && !isUnshareableHostTool(tool) && (!bridgeTools || bridgeTools.includes(tool));
}
function readRedirect(source, index) {
    for (const spec of REDIRECT_SPECS) {
        if (source.startsWith(spec.text, index))
            return spec;
    }
    return undefined;
}
function decodeAnsiCEscape(source, index) {
    const ch = source[index];
    if (ch === undefined)
        return null;
    const simple = {
        "'": "'", '"': '"', '\\': '\\', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
    };
    if (Object.hasOwn(simple, ch))
        return { text: simple[ch], nextIndex: index + 1 };
    if (ch === 'x' || ch === 'u' || ch === 'U') {
        const maxLen = ch === 'x' ? 2 : ch === 'u' ? 4 : 8;
        const match = /^[0-9a-fA-F]+/.exec(source.slice(index + 1, index + 1 + maxLen));
        if (!match)
            return { text: `\\${ch}`, nextIndex: index + 1 };
        const code = Number.parseInt(match[0], 16);
        if (code === 0 || code > 0x10ffff)
            return null;
        return { text: String.fromCodePoint(code), nextIndex: index + 1 + match[0].length };
    }
    const octal = /^[0-7]{1,3}/.exec(source.slice(index, index + 3));
    if (octal) {
        const code = Number.parseInt(octal[0], 8) & 0xff;
        if (code === 0)
            return null;
        return { text: String.fromCharCode(code), nextIndex: index + octal[0].length };
    }
    return { text: `\\${ch}`, nextIndex: index + 1 };
}
function readCommandSubstitution(source, startIndex) {
    let depth = 1;
    let inSingle = false;
    let inDouble = false;
    let i = startIndex;
    while (i < source.length && depth > 0) {
        const ch = source[i];
        if (inSingle) {
            if (ch === "'")
                inSingle = false;
            i++;
        }
        else if (inDouble) {
            if (ch === '\\' && i + 1 < source.length)
                i += 2;
            else {
                if (ch === '"')
                    inDouble = false;
                i++;
            }
        }
        else if (ch === '\\' && i + 1 < source.length) {
            i += 2;
        }
        else if (ch === "'") {
            inSingle = true;
            i++;
        }
        else if (ch === '"') {
            inDouble = true;
            i++;
        }
        else {
            if (ch === '(')
                depth++;
            else if (ch === ')')
                depth--;
            i++;
        }
    }
    return depth === 0 ? { content: source.slice(startIndex, i - 1), nextIndex: i } : null;
}
function readArithmeticExpansion(source, startIndex, substitutions) {
    let depth = 2;
    let i = startIndex;
    while (i < source.length && depth > 0) {
        const ch = source[i];
        if (ch === '\\' && i + 1 < source.length) {
            i += 2;
        }
        else if (ch === '$' && source[i + 1] === '(' && source[i + 2] !== '(') {
            const sub = readCommandSubstitution(source, i + 2);
            if (!sub)
                return null;
            substitutions.push(sub.content);
            i = sub.nextIndex;
        }
        else {
            if (ch === '(')
                depth++;
            else if (ch === ')')
                depth--;
            i++;
        }
    }
    return depth === 0 ? { text: source.slice(startIndex - 3, i), nextIndex: i } : null;
}
function readBacktickSubstitution(source, startIndex, inDouble) {
    let content = '';
    let i = startIndex;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '\\') {
            const next = source[i + 1];
            if (next === undefined)
                return null;
            if (next === '$' || next === '`' || next === '\\' || (inDouble && next === '"')) {
                content += next;
            }
            else {
                content += ch + next;
            }
            i += 2;
            continue;
        }
        if (ch === '`')
            return { content, nextIndex: i + 1 };
        content += ch;
        i++;
    }
    return null;
}
/** Quote-aware POSIX shell tokenizer; returns null on malformed/unclosed quotes or null bytes. */
function tokenizeShell(command) {
    if (command.includes('\0'))
        return null;
    const tokens = [];
    let i = 0;
    while (i < command.length) {
        const ch = command[i];
        if (ch === ' ' || ch === '\t' || ch === '\r') {
            i++;
            continue;
        }
        if (ch === '#') {
            while (i < command.length && command[i] !== '\n')
                i++;
            continue;
        }
        const redir = readRedirect(command, i);
        if (redir) {
            tokens.push({ kind: 'redir', mode: redir.mode, fdDupCandidate: redir.fdDupCandidate });
            i += redir.text.length;
            continue;
        }
        const two = command.slice(i, i + 2);
        if (TWO_CHAR_OPS.has(two)) {
            tokens.push({ kind: 'op', value: two });
            i += 2;
            continue;
        }
        if (ONE_CHAR_OPS.has(ch)) {
            tokens.push({ kind: 'op', value: ch });
            i++;
            continue;
        }
        let value = '';
        let hasQuoted = false;
        let hasUnquoted = false;
        let hasExpansion = false;
        const substitutions = [];
        let emittedRedirect = false;
        while (i < command.length) {
            const c = command[i];
            if (c === ' ' || c === '\t' || c === '\r' || ONE_CHAR_OPS.has(c))
                break;
            if (c === '<' || c === '>') {
                if (!hasQuoted && /^\d+$/.test(value)) {
                    const fdRedir = readRedirect(command, i);
                    tokens.push({ kind: 'redir', mode: fdRedir.mode, fdDupCandidate: fdRedir.fdDupCandidate });
                    i += fdRedir.text.length;
                    emittedRedirect = true;
                }
                break;
            }
            if (c === "'") {
                hasQuoted = true;
                const close = command.indexOf("'", i + 1);
                if (close === -1)
                    return null;
                value += command.slice(i + 1, close);
                i = close + 1;
                continue;
            }
            if (c === '$' && command[i + 1] === "'") {
                hasQuoted = true;
                i += 2;
                let closed = false;
                while (i < command.length) {
                    const inner = command[i];
                    if (inner === "'") {
                        i++;
                        closed = true;
                        break;
                    }
                    if (inner === '\\') {
                        const decoded = decodeAnsiCEscape(command, i + 1);
                        if (!decoded)
                            return null;
                        value += decoded.text;
                        i = decoded.nextIndex;
                        continue;
                    }
                    value += inner;
                    i++;
                }
                if (!closed)
                    return null;
                continue;
            }
            if (c === '"') {
                hasQuoted = true;
                i++;
                let closed = false;
                while (i < command.length) {
                    const inner = command[i];
                    if (inner === '"') {
                        i++;
                        closed = true;
                        break;
                    }
                    if (inner === '\\') {
                        const next = command[i + 1];
                        if (next === undefined)
                            return null;
                        if (next === '\n') {
                            i += 2;
                            continue;
                        }
                        value += ['$', '`', '"', '\\'].includes(next) ? next : inner + next;
                        i += 2;
                        continue;
                    }
                    if (inner === '$' && command[i + 1] === '(') {
                        hasExpansion = true;
                        if (command[i + 2] === '(') {
                            const arith = readArithmeticExpansion(command, i + 3, substitutions);
                            if (!arith)
                                return null;
                            value += arith.text;
                            i = arith.nextIndex;
                        }
                        else {
                            const sub = readCommandSubstitution(command, i + 2);
                            if (!sub)
                                return null;
                            substitutions.push(sub.content);
                            value += command.slice(i, sub.nextIndex);
                            i = sub.nextIndex;
                        }
                        continue;
                    }
                    if (inner === '`') {
                        hasExpansion = true;
                        const sub = readBacktickSubstitution(command, i + 1, true);
                        if (!sub)
                            return null;
                        substitutions.push(sub.content);
                        value += command.slice(i, sub.nextIndex);
                        i = sub.nextIndex;
                        continue;
                    }
                    if (inner === '$')
                        hasExpansion = true;
                    value += inner;
                    i++;
                }
                if (!closed)
                    return null;
                continue;
            }
            if (c === '\\') {
                const next = command[i + 1];
                if (next === undefined)
                    return null;
                if (next === '\n') {
                    i += 2;
                    continue;
                }
                hasUnquoted = true;
                value += next;
                i += 2;
                continue;
            }
            if (c === '$' && command[i + 1] === '(') {
                hasUnquoted = true;
                hasExpansion = true;
                if (command[i + 2] === '(') {
                    const arith = readArithmeticExpansion(command, i + 3, substitutions);
                    if (!arith)
                        return null;
                    value += arith.text;
                    i = arith.nextIndex;
                }
                else {
                    const sub = readCommandSubstitution(command, i + 2);
                    if (!sub)
                        return null;
                    substitutions.push(sub.content);
                    value += command.slice(i, sub.nextIndex);
                    i = sub.nextIndex;
                }
                continue;
            }
            if (c === '`') {
                hasUnquoted = true;
                hasExpansion = true;
                const sub = readBacktickSubstitution(command, i + 1, false);
                if (!sub)
                    return null;
                substitutions.push(sub.content);
                value += command.slice(i, sub.nextIndex);
                i = sub.nextIndex;
                continue;
            }
            if (c === '$')
                hasExpansion = true;
            hasUnquoted = true;
            value += c;
            i++;
        }
        if (!emittedRedirect) {
            tokens.push({ kind: 'word', value, fullyQuoted: hasQuoted && !hasUnquoted, hasExpansion, substitutions });
        }
    }
    return tokens;
}
const isHomePrefixed = (value) => HOME_PREFIX_RE.test(value);
const hasParentTraversal = (value) => PARENT_TRAVERSAL_RE.test(value);
function hasRawSensitiveSegment(value) {
    for (const seg of value.split(/[\\/]+/)) {
        if (!seg)
            continue;
        if (isSensitivePathSegment(seg) || (/[*?[\]]/.test(seg) && SENSITIVE_GLOB_RE.test(seg)))
            return true;
    }
    return false;
}
function isSafeWorkspaceTarget(candidate, currentDir, root) {
    if (!candidate || candidate.includes('\0') || isHomePrefixed(candidate) || hasRawSensitiveSegment(candidate)) {
        return false;
    }
    // Keep '..' segments uncollapsed so resolveRealPath inspects symlink traversal.
    const target = isAbsolute(candidate) ? candidate : `${currentDir}/${candidate}`;
    return isWithinRoots([target], root) && !hasSensitiveTargetInRoots([target], root);
}
function extractCandidatePath(token, cmdName) {
    if (!token || token === '-' || token === '--')
        return null;
    if (token.startsWith('--')) {
        const eq = token.indexOf('=');
        return eq === -1 ? null : (token.slice(eq + 1) || null);
    }
    if (token.startsWith('-')) {
        const attached = /^-[oOCf](.+)$/.exec(token)?.[1];
        if (attached && (attached.startsWith('/') || isHomePrefixed(attached) || hasParentTraversal(attached) || hasRawSensitiveSegment(attached))) {
            return attached;
        }
        if (FILE_TARGET_COMMANDS.has(cmdName)) {
            const fileAttached = /^-[a-zA-Z]+([/~].*|\.\.(?:[\\/].*)?|\..+)$/.exec(token)?.[1];
            if (fileAttached && (!fileAttached.startsWith('.') || hasParentTraversal(fileAttached) || hasRawSensitiveSegment(fileAttached))) {
                return fileAttached;
            }
        }
        return null;
    }
    const assign = ENV_ASSIGN_RE.exec(token);
    return assign ? (assign[2] || null) : token;
}
function collectNonPathArgIndices(cmdName, args) {
    const skip = new Set();
    if (TEXT_ONLY_COMMANDS.has(cmdName)) {
        for (let i = 0; i < args.length; i++)
            skip.add(i);
        return skip;
    }
    if (cmdName === 'grep' || cmdName === 'egrep' || cmdName === 'fgrep' || cmdName === 'rg') {
        let hasExplicitPattern = false;
        let afterDoubleDash = false;
        for (let i = 0; i < args.length; i++) {
            const v = args[i].value;
            if (!afterDoubleDash && v === '--') {
                afterDoubleDash = true;
                continue;
            }
            if (!afterDoubleDash && v.startsWith('-') && v !== '-') {
                const eq = v.indexOf('=');
                const flag = eq === -1 ? v : v.slice(0, eq);
                if (flag === '-e' || flag === '--regexp' || (v.startsWith('-e') && !v.startsWith('--') && v.length > 2)) {
                    hasExplicitPattern = true;
                    if (eq !== -1 || (v.startsWith('-e') && v.length > 2))
                        skip.add(i);
                    else if (i + 1 < args.length)
                        skip.add(++i);
                }
                else if (flag === '-f' || flag === '--file') {
                    hasExplicitPattern = true;
                    if (eq === -1)
                        i++;
                }
                else if (GREP_SKIP_VALUE_FLAGS.has(flag)) {
                    if (eq !== -1)
                        skip.add(i);
                    else if (i + 1 < args.length)
                        skip.add(++i);
                }
                else if (GREP_OTHER_VALUE_FLAGS.has(flag) && eq === -1) {
                    i++;
                }
                continue;
            }
            if (!hasExplicitPattern) {
                hasExplicitPattern = true;
                skip.add(i);
            }
        }
        return skip;
    }
    if (cmdName === 'sed') {
        let hasScript = false;
        let afterDoubleDash = false;
        for (let i = 0; i < args.length; i++) {
            const v = args[i].value;
            if (!afterDoubleDash && v === '--') {
                afterDoubleDash = true;
                continue;
            }
            if (!afterDoubleDash && v.startsWith('-') && v !== '-') {
                const eq = v.indexOf('=');
                const flag = eq === -1 ? v : v.slice(0, eq);
                if (flag === '-e' || flag === '--expression') {
                    hasScript = true;
                    if (eq !== -1)
                        skip.add(i);
                    else if (i + 1 < args.length)
                        skip.add(++i);
                }
                else if (flag === '-f' || flag === '--file') {
                    hasScript = true;
                    if (eq === -1)
                        i++;
                }
                else if ((flag === '-l' || flag === '--line-length') && eq === -1) {
                    i++;
                }
                continue;
            }
            if (!hasScript) {
                hasScript = true;
                skip.add(i);
            }
        }
        return skip;
    }
    if (cmdName === 'awk' || cmdName === 'gawk' || cmdName === 'mawk' || cmdName === 'nawk') {
        let hasScript = false;
        let afterDoubleDash = false;
        for (let i = 0; i < args.length; i++) {
            const v = args[i].value;
            if (!afterDoubleDash && v === '--') {
                afterDoubleDash = true;
                continue;
            }
            if (!afterDoubleDash && v.startsWith('-') && v !== '-') {
                const eq = v.indexOf('=');
                const flag = eq === -1 ? v : v.slice(0, eq);
                if (flag === '-f' || flag === '--file') {
                    hasScript = true;
                    if (eq === -1)
                        i++;
                }
                else if (flag === '-F' || flag === '--field-separator' || flag === '-v' || flag === '--assign' ||
                    ((v.startsWith('-F') || v.startsWith('-v')) && !v.startsWith('--') && v.length > 2)) {
                    if (eq !== -1 || ((v.startsWith('-F') || v.startsWith('-v')) && v.length > 2))
                        skip.add(i);
                    else if (i + 1 < args.length)
                        skip.add(++i);
                }
                continue;
            }
            if (!hasScript) {
                hasScript = true;
                skip.add(i);
            }
        }
        return skip;
    }
    if (cmdName === 'sort') {
        for (let i = 0; i < args.length; i++) {
            const v = args[i].value;
            if (v === '--')
                break;
            if (v === '-t' || v === '--field-separator') {
                if (i + 1 < args.length)
                    skip.add(++i);
            }
            else if (v.startsWith('--field-separator=') || /^-t.$/.test(v)) {
                skip.add(i);
            }
        }
        return skip;
    }
    if (cmdName === 'find') {
        for (let i = 0; i < args.length; i++) {
            if (FIND_PATTERN_FLAGS.has(args[i].value) && i + 1 < args.length)
                skip.add(++i);
        }
        return skip;
    }
    if (cmdName === 'git') {
        for (let i = 0; i < args.length; i++) {
            const v = args[i].value;
            if (v === '--')
                break;
            const eq = v.indexOf('=');
            const flag = eq === -1 ? v : v.slice(0, eq);
            if (GIT_TEXT_FLAGS.has(flag)) {
                if (eq !== -1)
                    skip.add(i);
                else if (i + 1 < args.length)
                    skip.add(++i);
            }
        }
        return skip;
    }
    const inlineFlags = INLINE_CODE_FLAGS[cmdName];
    if (inlineFlags) {
        for (let i = 0; i < args.length; i++) {
            const v = args[i].value;
            if (v === '--')
                break;
            if (!v.startsWith('-'))
                break;
            const eq = v.indexOf('=');
            const flag = eq === -1 ? v : v.slice(0, eq);
            if (inlineFlags.has(flag)) {
                if (eq !== -1)
                    skip.add(i);
                else if (i + 1 < args.length)
                    skip.add(++i);
            }
        }
    }
    return skip;
}
function checkGitCommand(args, cwd, root) {
    let i = 0;
    while (i < args.length) {
        const v = args[i].value;
        if (v === '--')
            return true;
        if (!v.startsWith('-'))
            break;
        const eq = v.indexOf('=');
        const flag = eq === -1 ? v : v.slice(0, eq);
        if (GIT_VALUE_GLOBAL_FLAGS.has(flag)) {
            const val = eq === -1 ? args[++i]?.value : v.slice(eq + 1);
            if (GIT_PATH_GLOBAL_FLAGS.has(flag) && (!val || !isSafeWorkspaceTarget(val, cwd, root)))
                return false;
        }
        i++;
    }
    const sub = args[i]?.value;
    if (sub === 'push')
        return false;
    if (sub === 'remote') {
        const action = args.slice(i + 1).find(tok => !tok.value.startsWith('-'))?.value;
        if (action && GIT_MUTATING_REMOTE_ACTIONS.has(action))
            return false;
    }
    return true;
}
function findShellInlineScriptIndex(args) {
    let sawDashC = false;
    for (let i = 0; i < args.length; i++) {
        const v = args[i].value;
        if (v === '--')
            return sawDashC && i + 1 < args.length ? i + 1 : -1;
        if (v === '-o' || v === '+o') {
            i++;
            continue;
        }
        if (/^-[a-zA-Z]+$/.test(v) || /^\+[a-zA-Z]+$/.test(v)) {
            if (v.startsWith('-') && v.includes('c'))
                sawDashC = true;
            continue;
        }
        return sawDashC ? i : -1;
    }
    return -1;
}
function validateSubcommand(script, currentDir, root, depth) {
    if (depth > MAX_SUBCOMMAND_DEPTH || script.includes('\0') || assessCommandRisk(script))
        return false;
    if (!script.trim())
        return true;
    return passesCommandTargetRedlines(script, currentDir, root, depth);
}
function inspectSegment(segment, currentDir, root, depth) {
    const words = [];
    for (let i = 0; i < segment.length; i++) {
        const tok = segment[i];
        if (tok.kind === 'redir') {
            const target = segment[++i];
            if (!target || target.kind !== 'word')
                return { ok: false };
            for (const sub of target.substitutions) {
                if (!validateSubcommand(sub, currentDir, root, depth + 1))
                    return { ok: false };
            }
            if (tok.mode === 'heredoc' || tok.mode === 'herestring')
                continue;
            if (tok.fdDupCandidate && /^(?:\d+-?|-)$/.test(target.value))
                continue;
            if (tok.mode === 'output') {
                if (target.hasExpansion)
                    return { ok: false };
                if (target.value === '/dev/null')
                    continue;
                if (!isSafeWorkspaceTarget(target.value, currentDir, root))
                    return { ok: false };
            }
            else {
                if (SAFE_INPUT_DEVICES.has(target.value))
                    continue;
                if (target.hasExpansion) {
                    if (isHomePrefixed(target.value) || hasRawSensitiveSegment(target.value))
                        return { ok: false };
                    continue;
                }
                if (!isSafeWorkspaceTarget(target.value, currentDir, root))
                    return { ok: false };
            }
            continue;
        }
        for (const sub of tok.substitutions) {
            if (!validateSubcommand(sub, currentDir, root, depth + 1))
                return { ok: false };
        }
        words.push(tok);
    }
    if (words.length > 0 && !words.at(-1).fullyQuoted && words.at(-1).value === '}')
        words.pop();
    if (words.length === 0)
        return { ok: true, nextDir: currentDir };
    const normalized = words.map(w => (/[\s;&|()<>`'"]/.test(w.value) ? JSON.stringify(w.value) : w.value)).join(' ');
    if (assessCommandRisk(normalized))
        return { ok: false };
    let idx = 0;
    let segDir = currentDir;
    while (idx < words.length) {
        const w = words[idx];
        if (!w.fullyQuoted && SHELL_PREFIX_KEYWORDS.has(w.value)) {
            idx++;
            continue;
        }
        const assign = ENV_ASSIGN_RE.exec(w.value);
        if (assign) {
            if (DANGEROUS_ENV_KEYS.has(assign[1].toUpperCase()))
                return { ok: false };
            idx++;
            continue;
        }
        const name = basename(w.value);
        if (name === 'env') {
            idx++;
            while (idx < words.length) {
                const arg = words[idx].value;
                if (arg === '--') {
                    idx++;
                    break;
                }
                const envAssign = ENV_ASSIGN_RE.exec(arg);
                if (envAssign) {
                    if (DANGEROUS_ENV_KEYS.has(envAssign[1].toUpperCase()))
                        return { ok: false };
                    idx++;
                    continue;
                }
                if (arg === '-C' || arg === '--chdir') {
                    const dir = words[++idx]?.value;
                    if (!dir || !isSafeWorkspaceTarget(dir, segDir, root))
                        return { ok: false };
                    segDir = resolve(segDir, dir);
                    idx++;
                    continue;
                }
                if (arg.startsWith('--chdir=') || (arg.startsWith('-C') && arg.length > 2)) {
                    const dir = arg.startsWith('--chdir=') ? arg.slice('--chdir='.length) : arg.slice(2);
                    if (!dir || !isSafeWorkspaceTarget(dir, segDir, root))
                        return { ok: false };
                    segDir = resolve(segDir, dir);
                    idx++;
                    continue;
                }
                if (arg === '-S' || arg === '--split-string') {
                    const split = words[++idx]?.value;
                    if (!split || !validateSubcommand(split, segDir, root, depth + 1))
                        return { ok: false };
                    idx++;
                    continue;
                }
                if (arg === '-u' || arg === '--unset') {
                    idx += 2;
                    continue;
                }
                if (arg.startsWith('-')) {
                    idx++;
                    continue;
                }
                break;
            }
            continue;
        }
        if (name === 'command' || name === 'builtin' || name === 'nohup') {
            idx++;
            while (idx < words.length && words[idx].value.startsWith('-')) {
                const stop = words[idx].value === '--';
                idx++;
                if (stop)
                    break;
            }
            continue;
        }
        if (name === 'nice') {
            idx++;
            while (idx < words.length && words[idx].value.startsWith('-')) {
                const flag = words[idx++].value;
                if (flag === '--')
                    break;
                if (flag === '-n' || flag === '--adjustment')
                    idx++;
            }
            continue;
        }
        if (name === 'timeout') {
            idx++;
            while (idx < words.length && words[idx].value.startsWith('-')) {
                const flag = words[idx++].value;
                if (flag === '--')
                    break;
                if (flag === '-k' || flag === '--kill-after' || flag === '-s' || flag === '--signal')
                    idx++;
            }
            if (idx < words.length)
                idx++; // duration argument
            continue;
        }
        if (name === 'stdbuf') {
            idx++;
            while (idx < words.length && words[idx].value.startsWith('-')) {
                const flag = words[idx++].value;
                if (flag === '--')
                    break;
                if (flag === '-i' || flag === '-o' || flag === '-e' || flag === '--input' || flag === '--output' || flag === '--error')
                    idx++;
            }
            continue;
        }
        if (name === 'xargs') {
            idx++;
            while (idx < words.length && words[idx].value.startsWith('-')) {
                const flag = words[idx++].value;
                if (flag === '--')
                    break;
                if (flag === '-a' || flag === '--arg-file') {
                    const argFile = words[idx++]?.value;
                    if (!argFile || !isSafeWorkspaceTarget(argFile, segDir, root))
                        return { ok: false };
                    continue;
                }
                if (flag.startsWith('--arg-file=') || (flag.startsWith('-a') && flag.length > 2)) {
                    const argFile = flag.startsWith('--arg-file=') ? flag.slice('--arg-file='.length) : flag.slice(2);
                    if (!argFile || !isSafeWorkspaceTarget(argFile, segDir, root))
                        return { ok: false };
                    continue;
                }
                if (['-n', '-P', '-I', '-L', '-d', '-s', '-E'].includes(flag))
                    idx++;
            }
            continue;
        }
        break;
    }
    if (idx >= words.length)
        return { ok: true, nextDir: currentDir };
    const cmdWord = words[idx];
    if (isHomePrefixed(cmdWord.value) || hasParentTraversal(cmdWord.value) || hasRawSensitiveSegment(cmdWord.value)) {
        return { ok: false };
    }
    if (!isAbsolute(cmdWord.value) && /[\\/]/.test(cmdWord.value) && !isSafeWorkspaceTarget(cmdWord.value, segDir, root)) {
        return { ok: false };
    }
    const cmdName = basename(cmdWord.value);
    const args = words.slice(idx + 1);
    if (cmdName === 'export' || cmdName === 'declare' || cmdName === 'typeset') {
        for (const arg of args) {
            if (arg.value.startsWith('-'))
                continue;
            const match = EXPORT_NAME_RE.exec(arg.value);
            if (match && DANGEROUS_ENV_KEYS.has(match[1].toUpperCase()))
                return { ok: false };
        }
    }
    if (cmdName === 'cd' || cmdName === 'pushd') {
        let dest;
        let afterDoubleDash = false;
        for (const arg of args) {
            if (!afterDoubleDash && arg.value === '--') {
                afterDoubleDash = true;
                continue;
            }
            if (!afterDoubleDash && arg.value.startsWith('-') && arg.value !== '-')
                continue;
            dest = arg.value;
            break;
        }
        if (!dest || dest === '-' || !isSafeWorkspaceTarget(dest, segDir, root))
            return { ok: false };
        return { ok: true, nextDir: resolve(segDir, dest) };
    }
    if (cmdName === 'git' && !checkGitCommand(args, segDir, root))
        return { ok: false };
    const skipIndices = collectNonPathArgIndices(cmdName, args);
    if (SHELL_INTERPRETERS.has(cmdName)) {
        const scriptIdx = findShellInlineScriptIndex(args);
        if (scriptIdx !== -1) {
            if (!validateSubcommand(args[scriptIdx].value, segDir, root, depth + 1))
                return { ok: false };
            skipIndices.add(scriptIdx);
        }
    }
    for (let i = 0; i < args.length; i++) {
        if (skipIndices.has(i))
            continue;
        const tok = args[i];
        const candidate = extractCandidatePath(tok.value, cmdName);
        if (!candidate || URL_PREFIX_RE.test(candidate) || SAFE_DEVICES.has(candidate))
            continue;
        const strictOutside = !tok.fullyQuoted || FILE_TARGET_COMMANDS.has(cmdName);
        if (strictOutside) {
            if (!isSafeWorkspaceTarget(candidate, segDir, root))
                return { ok: false };
        }
        else {
            if (hasRawSensitiveSegment(candidate))
                return { ok: false };
            if (!/\s/.test(candidate) && (isHomePrefixed(candidate) || hasParentTraversal(candidate)))
                return { ok: false };
        }
    }
    return { ok: true, nextDir: currentDir };
}
/**
 * Redline 4 (plus inline dangerous-env and quote-normalized checks): inspects redirect targets
 * and explicit file-targeting operands relative to cwd while preserving compound shell syntax,
 * pipes, quoting, search patterns, and harmless tool arguments.
 */
function passesCommandTargetRedlines(command, directory, root, depth = 0) {
    const tokens = tokenizeShell(command);
    if (!tokens || tokens.length === 0)
        return false;
    let currentDir = directory;
    const dirStack = [];
    let segment = [];
    for (const tok of tokens) {
        if (tok.kind === 'op') {
            if (segment.length > 0) {
                const result = inspectSegment(segment, currentDir, root, depth);
                if (!result.ok)
                    return false;
                if (tok.value !== '|' && tok.value !== '|&')
                    currentDir = result.nextDir;
                segment = [];
            }
            if (tok.value === '(')
                dirStack.push(currentDir);
            else if (tok.value === ')' && dirStack.length > 0)
                currentDir = dirStack.pop();
            continue;
        }
        segment.push(tok);
    }
    if (segment.length > 0 && !inspectSegment(segment, currentDir, root, depth).ok)
        return false;
    return true;
}
/**
 * Enforces the 4 delegated worktree execute redlines (OS write confinement is enforced by bwrap):
 * 1. CWD and toolCall locations strictly stay inside `root` without sensitive targets.
 * 2. No top-level/sandbox metadata overrides, oversized payloads, dangerous env, or null bytes.
 * 3. No high-risk remote-mutating, destructive, or RCE behavior (`assessCommandRisk`).
 * 4. No out-of-worktree redirect destinations (except `/dev/null`) or sensitive/escaping file targets.
 */
function allowCommand(req, root, options) {
    const approval = options.approvalPolicy ?? 'auto';
    if (req.toolCall.kind !== 'execute' || (approval !== 'auto' && approval !== 'review'))
        return false;
    // Redline 2 (frame overrides & sandbox-escape metadata rejected inside terminalAction).
    if (hasTerminalOverrides({ ...req.toolCall }))
        return false;
    const command = extractExecuteCommand(req);
    const action = terminalAction({ ...req.toolCall }, { allowArgv: true, strictMetadata: false });
    if (!command || !action || command.bytes > MAX_COMMAND_BYTES || command.hasDangerousEnv || command.fullCmd.includes('\0'))
        return false;
    // Redline 3: high-risk command patterns.
    if (assessCommandRisk(command.fullCmd))
        return false;
    // Redline 1: cwd & locations boundary.
    const rawLocations = req.toolCall.locations;
    if (rawLocations !== undefined && (!Array.isArray(rawLocations) || rawLocations.some(l => typeof l?.path !== 'string' || !l.path.trim()))) {
        return false;
    }
    const locations = rawLocations?.map(l => l.path) ?? [];
    const targets = [action.directory, ...locations];
    if (action.directory.split(/[\\/]/).includes('..') || !isWithinRoots(targets, root) || hasSensitiveTargetInRoots(targets, root)) {
        return false;
    }
    // Redline 4: redirect targets, sensitive segments, escaping operands, and inline shell checks.
    if (!passesCommandTargetRedlines(command.fullCmd, resolve(root, action.directory), root))
        return false;
    if (approval === 'auto')
        return true;
    return options.commandReviewer?.(req, root) === true;
}
export function delegatedPermission(req, policy, permissions) {
    const { toolCall: call, options } = req;
    if (!call || !Array.isArray(options) || !options.every(o => typeof o?.optionId === 'string' && o.optionId) ||
        new Set(options.map(o => o.optionId)).size !== options.length || isInteractionQuestion(req) || hasSecurityWarning(req))
        return cancelled();
    const cwd = policy.workspaceRoot;
    const terminal = terminalFrame({ ...call });
    let allowed = false;
    if (call.name === 'call_mcp_tool' || call.name?.startsWith('mcp_') || call.title?.startsWith('MCP Tool ')) {
        allowed = !terminal && attachedBridgeCall(req, permissions);
    }
    else if (policy.mode === 'read-only') {
        allowed = isDelegatedFileRead(req, cwd) || isSafeAutoWorkspaceRead(req, policy);
    }
    else if (policy.mode === 'workspace-write') {
        if (call.kind === 'execute' || terminal) {
            allowed = allowCommand(req, cwd, permissions);
        }
        else if (['edit', 'delete', 'move'].includes(call.kind ?? '')) {
            const targets = extractEditTargets(req);
            allowed = !!targets?.length && isWithinRoots(targets, cwd) && !hasSensitiveTargetInRoots(targets, cwd);
        }
        else {
            allowed = isSafeAutoWorkspaceRead(req, policy);
        }
    }
    const choice = options.filter(o => o.kind === (allowed ? 'allow_once' : 'reject_once'));
    return choice.length === 1 ? { outcome: { outcome: 'selected', optionId: choice[0].optionId } } : cancelled();
}
//# sourceMappingURL=delegated-permission.js.map