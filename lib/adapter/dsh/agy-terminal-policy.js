import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
// A permission reply selects an ACP option. It does not execute our own argv.
// Recognize a small literal POSIX grammar rather than attempting shell emulation.
// In particular an unquoted glob and a quoted glob are NOT interchangeable.
function segments(command) {
    if (!command || command.length > 4096 || /[^\x20-\x7e]/.test(command))
        return;
    const tokens = / +|\||'([\w./:* ,+-]+)'|"([\w./:* ,+-]+)"|([\w./:+-]+)/gy;
    const result = [[]];
    let end = 0;
    let needSeparator = false;
    while (end < command.length) {
        const m = tokens.exec(command);
        if (!m)
            return;
        end = tokens.lastIndex;
        if (m[0][0] === ' ') {
            needSeparator = false;
            continue;
        }
        if (m[0] === '|') {
            if (result.length !== 1 || !result[0].length)
                return;
            result.push([]);
            needSeparator = false;
            continue;
        }
        if (needSeparator)
            return;
        result.at(-1).push(m[1] ?? m[2] ?? m[3]);
        needSeparator = true;
    }
    return result.every(s => s.length) ? result : undefined;
}
const object = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const commandKeys = ['CommandLine', 'command', 'cmd', 'script'];
const cwdKeys = ['Cwd', 'cwd', 'DirectoryPath', 'WorkingDirectory', 'workingDirectory', 'workdir'];
const metadata = {
    SafeToAutoRun: v => typeof v === 'boolean',
    // Native run_command examples include Blocking (wait behavior) and
    // explanation (display text). Neither is authority; never forward the text.
    Blocking: v => typeof v === 'boolean',
    explanation: v => typeof v === 'string' && v.length <= 1024,
    WaitMsBeforeAsync: v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
    Description: v => typeof v === 'string' && v.length <= 1024,
};
export function terminalFrame(call) {
    return call.name === 'run_command' || /^Run run_command\??$/.test(String(call.title)) ||
        [call.args, call.rawInput].some(v => object(v) && commandKeys.some(k => Object.hasOwn(v, k)));
}
export function terminalAction(call) {
    let action;
    for (const source of [call.rawInput, call.args]) {
        if (source === undefined)
            continue;
        if (!object(source))
            return;
        const commands = new Set(), dirs = new Set();
        for (const [key, value] of Object.entries(source)) {
            const dest = commandKeys.includes(key) ? commands : cwdKeys.includes(key) ? dirs : undefined;
            if (!dest) {
                if (!Object.hasOwn(metadata, key) || !metadata[key](value))
                    return;
                continue;
            }
            if (typeof value !== 'string' || !value.trim())
                return;
            dest.add(value);
        }
        if (!commands.size && !dirs.size)
            continue;
        if (commands.size !== 1 || dirs.size > 1)
            return;
        const command = [...commands][0], directory = [...dirs][0] ?? '.';
        if (action && (action.command !== command || action.directory !== directory))
            return;
        action = { command, directory };
    }
    return action;
}
// Action labels in receipts come from this closed vocabulary, never from a
// peer-supplied title/id or an arbitrary first word.
const families = ['find', 'pwd', 'ls', 'git', 'cat', 'stat', 'head', 'tail', 'grep', 'rg', 'wc', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'rmdir', 'npm'];
export function terminalFamily(call) {
    const first = /^ *([a-z]+)(?= |\||$)/.exec(terminalAction(call)?.command ?? '')?.[1];
    return families.find(f => f === first) ?? 'generic';
}
class OutsideWorkspace extends Error {
}
function local(root, cwd, name) {
    if (!name || name.includes('\0'))
        return;
    if (name.split('/').some(p => p === '..' || p.toLowerCase() === '.git'))
        throw new OutsideWorkspace();
    const path = realpathSync(isAbsolute(name) ? name : `${cwd}/${name}`);
    const rel = relative(root, path);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || rel.split(sep).some(p => p.toLowerCase() === '.git'))
        throw new OutsideWorkspace();
    return path;
}
// The root is a literal path. find's default -P never descends through symlinks.
// Patterns are data only in these predicate positions; no options/actions slip
// through as a side effect of accepting boolean operators.
function find(args, path) {
    const [root, ...terms] = args;
    if (!root || root.startsWith('-') || !path(root))
        return false;
    let needTest = true;
    for (let i = 0; i < terms.length;) {
        const token = terms[i++];
        if (token === '-o' || token === '-a') {
            if (needTest)
                return false;
            needTest = true;
            continue;
        }
        if (token === '-not') {
            needTest = true;
            continue;
        }
        if (token === '-print' || token === '-print0') {
            needTest = false;
            continue;
        }
        const arg = terms[i++];
        if (!arg)
            return false;
        if (token === '-maxdepth' || token === '-mindepth') {
            if (!/^\d{1,2}$/.test(arg))
                return false;
        }
        else if (token === '-type') {
            if (!/^[fdl]$/.test(arg))
                return false;
        }
        else if (!['-name', '-iname', '-path'].includes(token) || !/^[\w./* -]+$/.test(arg))
            return false;
        needTest = false;
    }
    return !terms.length || !needTest;
}
const deny = { kind: 'deny' };
export function classifyAgyTerminal(call, workspace, allowWrite) {
    // This grammar is not a description of cmd.exe or PowerShell.
    if (process.platform === 'win32')
        return deny;
    try {
        if ((call.kind !== undefined && call.kind !== 'execute') ||
            (call.name !== undefined && call.name !== 'run_command') ||
            (call.status !== undefined && !['pending', 'in_progress'].includes(String(call.status))) ||
            Object.keys(call).some(key => [...commandKeys, ...cwdKeys, 'env', 'argv', 'shell'].includes(key)))
            return deny;
        const input = terminalAction(call);
        if (!input)
            return deny;
        const parts = segments(input.command);
        if (!parts)
            return deny;
        const root = realpathSync(workspace);
        const cwd = local(root, root, input.directory);
        if (!cwd || !statSync(cwd).isDirectory())
            return deny;
        const path = (s) => local(root, cwd, s);
        if (call.locations !== undefined && (!Array.isArray(call.locations) || !call.locations.every(v => object(v) && typeof v.path === 'string' && path(v.path))))
            return deny;
        const [program, ...args] = parts[0];
        // Only find | sort, with no sort parameters (stdin filter, no output file).
        if (parts.length > 1 && (program !== 'find' || parts[1].length !== 1 || parts[1][0] !== 'sort'))
            return deny;
        if (program === 'find')
            return { kind: find(args, path) ? 'allow' : 'deny' };
        if (program === 'git' && args.length === 1 && ['--version', 'version'].includes(args[0]))
            return { kind: 'allow' };
        if (program === 'pwd')
            return { kind: args.length ? 'deny' : 'allow' };
        if (program === 'ls')
            return { kind: args.every(s => /^-[alhd]+$/.test(s) || (!s.startsWith('-') && !!path(s))) ? 'allow' : 'deny' };
        // Bound data inputs to ordinary local files; no implicit stdin, recursive
        // dereference, alternate option files, command execution or output files.
        const file = (s) => {
            const target = !s.startsWith('-') && path(s);
            return !!target && statSync(target).isFile();
        };
        // Unlike normal repository diff, --no-index compares two explicit ordinary
        // files. No optional index refresh, pager, external helper or textconv.
        const diff = ['--no-pager', '--no-optional-locks', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--'];
        if (program === 'git' && args.length === diff.length + 2 && diff.every((s, i) => args[i] === s) && args.slice(-2).every(file))
            return { kind: 'allow' };
        if (program === 'cat' || program === 'stat')
            return { kind: args.length && args.every(file) ? 'allow' : 'deny' };
        if (program === 'head' || program === 'tail') {
            if (args[0] === '-n' && /^\d{1,5}$/.test(args[1] ?? ''))
                args.splice(0, 2);
            return { kind: args.length && args.every(file) ? 'allow' : 'deny' };
        }
        if (program === 'grep' || program === 'rg') {
            // Respect explicit rg containment instead of trusting ambient ripgrep
            // configuration, parent ignore files or a directory symlink policy.
            if (program === 'rg' && (args.shift() !== '--no-config' || args.shift() !== '--no-ignore'))
                return deny;
            while (args[0] && /^-[inwlFchv]+$/.test(args[0]))
                args.shift();
            const pattern = args.shift();
            return { kind: pattern && !pattern.startsWith('-') && args.length && args.every(file) ? 'allow' : 'deny' };
        }
        if (program === 'wc') {
            if (args[0] && /^-[lwc]+$/.test(args[0]))
                args.shift();
            if (args.length && args.every(file))
                return { kind: 'allow' };
        }
        // Preserve simple workspace writes without granting a directory sink,
        // recursive operation, link, shared inode, ambiguous option or root target.
        if (['mkdir', 'touch', 'cp', 'mv', 'rm', 'rmdir'].includes(program)) {
            if (!allowWrite)
                return { kind: 'deny', reason: 'write operation in read-only turn' };
            const inspect = (s) => {
                if (!s || s.startsWith('-') || s.endsWith('/') || s.includes('*') || ['.', '..', '.git'].includes(basename(s).toLowerCase()))
                    return;
                const parent = path(dirname(s));
                if (!parent || !statSync(parent).isDirectory())
                    return;
                const absolute = `${parent}/${basename(s)}`;
                const st = lstatSync(absolute, { throwIfNoEntry: false });
                if (!st)
                    return 'absent';
                if (!path(s) || absolute === root || st.isSymbolicLink())
                    return;
                return st.isDirectory() ? 'directory' : st.isFile() && st.nlink === 1 ? 'file' : undefined;
            };
            const [a, b] = args.map(inspect);
            if (args.length === 2 && (program === 'cp' || program === 'mv') && a === 'file' && b === 'absent')
                return { kind: 'allow' };
            if (args.length === 1 && (program === 'mkdir' && a === 'absent' || program === 'touch' && (a === 'absent' || a === 'file') ||
                program === 'rm' && a === 'file' || program === 'rmdir' && a === 'directory'))
                return { kind: 'allow' };
            return deny;
        }
        // Unknown programs, interpreters and repository scripts cannot be scoped
        // from their path. Only known local validation jobs merit *possible* review.
        // The fixed vocabulary contains no arbitrary arguments or secret-bearing text.
        if (/^npm (?:run )?(?:test|build|lint|typecheck|check)$/.test(input.command) && cwd === root) {
            const manifest = path('package.json');
            if (!manifest || !statSync(manifest).isFile())
                return deny;
            const id = (p) => { const s = lstatSync(p, { bigint: true }); return [s.dev, s.ino, s.ctimeNs].join(':'); };
            return { kind: 'review', command: input.command, directory: '.', binding: JSON.stringify([root, id(root), manifest, id(manifest)]) };
        }
    }
    catch (err) {
        return { kind: 'deny', reason: err instanceof OutsideWorkspace ? 'path outside permitted workspace boundary' : 'workspace path could not be verified' };
    }
    return deny;
}
//# sourceMappingURL=agy-terminal-policy.js.map