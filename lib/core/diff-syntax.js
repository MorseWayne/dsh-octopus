/**
 * Lightweight, zero-dependency, line-oriented syntax tokenizer for the diff reviewer.
 * Preserves the invariant `tokenizeSyntaxLine(line, lang).map(t => t.text).join('') === line`.
 */
const MAX_TOKENIZE_LENGTH = 1500;
const EXT_MAP = {
    ts: 'ts',
    tsx: 'ts',
    mts: 'ts',
    cts: 'ts',
    js: 'js',
    jsx: 'js',
    mjs: 'js',
    cjs: 'js',
    css: 'css',
    scss: 'css',
    sass: 'css',
    less: 'css',
    json: 'json',
    jsonc: 'json',
    json5: 'json',
    html: 'html',
    htm: 'html',
    xml: 'html',
    svg: 'html',
    xhtml: 'html',
    md: 'markdown',
    mdx: 'markdown',
    markdown: 'markdown',
    yml: 'yaml',
    yaml: 'yaml',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    fish: 'shell',
    env: 'shell',
    py: 'python',
    pyi: 'python',
    go: 'go',
    rs: 'rust',
    sql: 'sql',
};
const JS_TS_KEYWORDS = new Set([
    'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'declare', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
    'for', 'from', 'function', 'get', 'if', 'implements', 'import', 'in', 'infer', 'instanceof',
    'interface', 'is', 'keyof', 'let', 'module', 'namespace', 'new', 'null', 'of', 'override',
    'package', 'private', 'protected', 'public', 'readonly', 'return', 'satisfies', 'set', 'static',
    'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void',
    'while', 'with', 'yield',
]);
const JS_TS_TYPES = new Set([
    'any', 'bigint', 'boolean', 'never', 'number', 'object', 'string', 'symbol', 'unknown',
    'Array', 'Boolean', 'Date', 'Error', 'Map', 'Number', 'Object', 'Promise', 'Readonly',
    'ReadonlyArray', 'Record', 'RegExp', 'Set', 'String', 'Partial', 'Pick', 'Omit', 'Required',
]);
const PYTHON_KEYWORDS = new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
    'is', 'lambda', 'match', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True',
    'try', 'while', 'with', 'yield',
]);
const PYTHON_TYPES = new Set([
    'bool', 'bytes', 'dict', 'float', 'int', 'list', 'object', 'set', 'str', 'tuple', 'Any',
    'Dict', 'Iterable', 'List', 'Mapping', 'Optional', 'Sequence', 'Set', 'Tuple', 'Union',
]);
const GO_KEYWORDS = new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
    'false', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'iota', 'map', 'nil',
    'package', 'range', 'return', 'select', 'struct', 'switch', 'true', 'type', 'var',
]);
const GO_TYPES = new Set([
    'any', 'bool', 'byte', 'comparable', 'complex64', 'complex128', 'error', 'float32', 'float64',
    'int', 'int8', 'int16', 'int32', 'int64', 'rune', 'string', 'uint', 'uint8', 'uint16',
    'uint32', 'uint64', 'uintptr',
]);
const RUST_KEYWORDS = new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
    'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub',
    'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe',
    'use', 'where', 'while',
]);
const RUST_TYPES = new Set([
    'bool', 'char', 'f32', 'f64', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'str', 'u8', 'u16',
    'u32', 'u64', 'u128', 'usize', 'Box', 'Option', 'Result', 'String', 'Vec',
]);
const SHELL_KEYWORDS = new Set([
    'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in',
    'local', 'readonly', 'return', 'select', 'set', 'shift', 'then', 'trap', 'unset', 'until',
    'while', 'true', 'false', 'FROM', 'RUN', 'CMD', 'COPY', 'ADD', 'ENV', 'ARG', 'WORKDIR',
    'EXPOSE', 'ENTRYPOINT', 'USER',
]);
const SQL_KEYWORDS = new Set([
    'ADD', 'ALL', 'ALTER', 'AND', 'AS', 'ASC', 'BETWEEN', 'BY', 'CASE', 'CAST', 'CHECK', 'COLUMN',
    'CONSTRAINT', 'CREATE', 'CROSS', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'ELSE', 'END',
    'EXISTS', 'FALSE', 'FOREIGN', 'FROM', 'FULL', 'GROUP', 'HAVING', 'IF', 'IN', 'INDEX', 'INNER',
    'INSERT', 'INTO', 'IS', 'JOIN', 'KEY', 'LEFT', 'LIKE', 'LIMIT', 'NOT', 'NULL', 'OFFSET', 'ON',
    'OR', 'ORDER', 'OUTER', 'PRIMARY', 'REFERENCES', 'RETURNING', 'RIGHT', 'SELECT', 'SET', 'TABLE',
    'THEN', 'TRUE', 'UNION', 'UNIQUE', 'UPDATE', 'VALUES', 'VIEW', 'WHEN', 'WHERE', 'WITH',
]);
const SQL_TYPES = new Set([
    'BIGINT', 'BLOB', 'BOOLEAN', 'CHAR', 'DATE', 'DECIMAL', 'DOUBLE', 'FLOAT', 'INT', 'INTEGER',
    'JSON', 'JSONB', 'NUMERIC', 'REAL', 'SMALLINT', 'TEXT', 'TIMESTAMP', 'UUID', 'VARCHAR',
]);
export function detectDiffLanguage(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    const basename = normalized.slice(normalized.lastIndexOf('/') + 1);
    if (basename === 'Dockerfile' || basename.startsWith('Dockerfile.'))
        return 'shell';
    if (basename === '.bashrc' || basename === '.zshrc' || basename === '.profile')
        return 'shell';
    const dot = basename.lastIndexOf('.');
    if (dot < 0)
        return 'plain';
    const ext = basename.slice(dot + 1).toLowerCase();
    return EXT_MAP[ext] ?? 'plain';
}
function pushToken(out, text, kind) {
    if (!text)
        return;
    const prev = out[out.length - 1];
    if (prev && prev.kind === kind) {
        prev.text += text;
    }
    else {
        out.push({ text, kind });
    }
}
function scanQuoted(line, start, quote) {
    let i = start + 1;
    while (i < line.length) {
        const ch = line[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        if (ch === quote)
            return i + 1;
        i += 1;
    }
    return line.length;
}
function isIdentStart(ch) {
    return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$';
}
function isIdentPart(ch) {
    return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}
function isDigit(ch) {
    return ch >= '0' && ch <= '9';
}
function scanNumber(line, start) {
    let i = start;
    if (line[i] === '0' && (line[i + 1] === 'x' || line[i + 1] === 'X' || line[i + 1] === 'b' || line[i + 1] === 'B' || line[i + 1] === 'o' || line[i + 1] === 'O')) {
        i += 2;
        while (i < line.length && /[0-9a-fA-F_]/.test(line[i]))
            i += 1;
        return i;
    }
    while (i < line.length && (isDigit(line[i]) || line[i] === '_'))
        i += 1;
    if (line[i] === '.' && i + 1 < line.length && isDigit(line[i + 1])) {
        i += 1;
        while (i < line.length && (isDigit(line[i]) || line[i] === '_'))
            i += 1;
    }
    if (line[i] === 'e' || line[i] === 'E') {
        let j = i + 1;
        if (line[j] === '+' || line[j] === '-')
            j += 1;
        if (j < line.length && isDigit(line[j])) {
            i = j;
            while (i < line.length && (isDigit(line[i]) || line[i] === '_'))
                i += 1;
        }
    }
    if (line[i] === 'n')
        i += 1;
    return i;
}
function tokenizeJson(line) {
    const out = [];
    let i = 0;
    while (i < line.length) {
        const ch = line[i];
        if (ch === '/' && line[i + 1] === '/') {
            pushToken(out, line.slice(i), 'comment');
            break;
        }
        if (ch === '"') {
            const end = scanQuoted(line, i, '"');
            let look = end;
            while (look < line.length && (line[look] === ' ' || line[look] === '\t'))
                look += 1;
            pushToken(out, line.slice(i, end), line[look] === ':' ? 'property' : 'string');
            i = end;
            continue;
        }
        if ((ch === '-' && i + 1 < line.length && isDigit(line[i + 1])) || isDigit(ch)) {
            const end = scanNumber(line, ch === '-' ? i + 1 : i);
            pushToken(out, line.slice(i, end), 'number');
            i = end;
            continue;
        }
        if (isIdentStart(ch)) {
            let end = i + 1;
            while (end < line.length && isIdentPart(line[end]))
                end += 1;
            const word = line.slice(i, end);
            pushToken(out, word, word === 'true' || word === 'false' || word === 'null' ? 'keyword' : 'plain');
            i = end;
            continue;
        }
        if ('{}[]:,'.includes(ch)) {
            pushToken(out, ch, 'punctuation');
            i += 1;
            continue;
        }
        pushToken(out, ch, 'plain');
        i += 1;
    }
    return out;
}
function tokenizeCss(line) {
    const out = [];
    const propMatch = /^(\s*)([a-zA-Z_-][a-zA-Z0-9_-]*)(\s*:\s*)(.*)$/.exec(line);
    let i = 0;
    if (propMatch && !propMatch[2].startsWith('@') && !line.trimStart().startsWith('/*') && !line.trimEnd().endsWith('{')) {
        pushToken(out, propMatch[1], 'plain');
        pushToken(out, propMatch[2], propMatch[2].startsWith('--') ? 'variable' : 'property');
        pushToken(out, propMatch[3], 'punctuation');
        i = propMatch[1].length + propMatch[2].length + propMatch[3].length;
    }
    while (i < line.length) {
        const ch = line[i];
        if (ch === '/' && line[i + 1] === '*') {
            const close = line.indexOf('*/', i + 2);
            const end = close >= 0 ? close + 2 : line.length;
            pushToken(out, line.slice(i, end), 'comment');
            i = end;
            continue;
        }
        if (ch === '/' && line[i + 1] === '/') {
            pushToken(out, line.slice(i), 'comment');
            break;
        }
        if (ch === '"' || ch === '\'') {
            const end = scanQuoted(line, i, ch);
            pushToken(out, line.slice(i, end), 'string');
            i = end;
            continue;
        }
        if (ch === '@') {
            let end = i + 1;
            while (end < line.length && /[a-zA-Z0-9_-]/.test(line[end]))
                end += 1;
            pushToken(out, line.slice(i, end), 'keyword');
            i = end;
            continue;
        }
        if (ch === '-' && line[i + 1] === '-') {
            let end = i + 2;
            while (end < line.length && /[a-zA-Z0-9_-]/.test(line[end]))
                end += 1;
            pushToken(out, line.slice(i, end), 'variable');
            i = end;
            continue;
        }
        if (ch === '#' && i + 1 < line.length && /[0-9a-fA-F]/.test(line[i + 1])) {
            let end = i + 1;
            while (end < line.length && /[0-9a-fA-F]/.test(line[end]))
                end += 1;
            pushToken(out, line.slice(i, end), 'number');
            i = end;
            continue;
        }
        if (isDigit(ch) || (ch === '.' && i + 1 < line.length && isDigit(line[i + 1]))) {
            let end = scanNumber(line, ch === '.' ? i + 1 : i);
            while (end < line.length && /[a-zA-Z%]/.test(line[end]))
                end += 1;
            pushToken(out, line.slice(i, end), 'number');
            i = end;
            continue;
        }
        if ((ch === '.' || ch === '#') && i + 1 < line.length && /[a-zA-Z_-]/.test(line[i + 1])) {
            let end = i + 1;
            while (end < line.length && /[a-zA-Z0-9_-]/.test(line[end]))
                end += 1;
            pushToken(out, line.slice(i, end), 'tag');
            i = end;
            continue;
        }
        if (/[a-zA-Z_-]/.test(ch)) {
            let end = i + 1;
            while (end < line.length && /[a-zA-Z0-9_-]/.test(line[end]))
                end += 1;
            const word = line.slice(i, end);
            pushToken(out, word, line[end] === '(' ? 'fn' : word === 'important' ? 'keyword' : 'plain');
            i = end;
            continue;
        }
        if ('{}()[]:;,'.includes(ch)) {
            pushToken(out, ch, 'punctuation');
            i += 1;
            continue;
        }
        pushToken(out, ch, 'plain');
        i += 1;
    }
    return out;
}
function tokenizeHtml(line) {
    const out = [];
    let i = 0;
    while (i < line.length) {
        if (line.startsWith('<!--', i)) {
            const close = line.indexOf('-->', i + 4);
            const end = close >= 0 ? close + 3 : line.length;
            pushToken(out, line.slice(i, end), 'comment');
            i = end;
            continue;
        }
        if (line[i] === '<') {
            let j = i + 1;
            if (line[j] === '/' || line[j] === '!' || line[j] === '?')
                j += 1;
            pushToken(out, line.slice(i, j), 'punctuation');
            let nameEnd = j;
            while (nameEnd < line.length && /[a-zA-Z0-9_:-]/.test(line[nameEnd]))
                nameEnd += 1;
            if (nameEnd > j) {
                pushToken(out, line.slice(j, nameEnd), 'tag');
            }
            i = nameEnd;
            while (i < line.length && line[i] !== '>') {
                const ch = line[i];
                if (ch === '/' && line[i + 1] === '>') {
                    pushToken(out, '/>', 'punctuation');
                    i += 2;
                    break;
                }
                if (ch === '"' || ch === '\'') {
                    const end = scanQuoted(line, i, ch);
                    pushToken(out, line.slice(i, end), 'string');
                    i = end;
                    continue;
                }
                if (/[a-zA-Z_:@-]/.test(ch)) {
                    let end = i + 1;
                    while (end < line.length && /[a-zA-Z0-9_.:@-]/.test(line[end]))
                        end += 1;
                    pushToken(out, line.slice(i, end), 'attr');
                    i = end;
                    continue;
                }
                pushToken(out, ch, ch === '=' ? 'operator' : 'plain');
                i += 1;
            }
            if (line[i] === '>') {
                pushToken(out, '>', 'punctuation');
                i += 1;
            }
            continue;
        }
        const nextTag = line.indexOf('<', i);
        const end = nextTag >= 0 ? nextTag : line.length;
        pushToken(out, line.slice(i, end), 'plain');
        i = end;
    }
    return out;
}
function tokenizeMarkdown(line) {
    const trimmed = line.trimStart();
    if (/^#{1,6}\s/.test(trimmed))
        return [{ text: line, kind: 'heading' }];
    if (/^```/.test(trimmed) || /^~~~/.test(trimmed))
        return [{ text: line, kind: 'comment' }];
    if (/^>\s?/.test(trimmed))
        return [{ text: line, kind: 'comment' }];
    const out = [];
    let i = 0;
    const listMatch = /^(\s*(?:[-*+]|\d+\.)\s+)/.exec(line);
    if (listMatch) {
        pushToken(out, listMatch[1], 'keyword');
        i = listMatch[1].length;
    }
    while (i < line.length) {
        if (line[i] === '`') {
            const end = line.indexOf('`', i + 1);
            const stop = end >= 0 ? end + 1 : line.length;
            pushToken(out, line.slice(i, stop), 'string');
            i = stop;
            continue;
        }
        if (line[i] === '*' && line[i + 1] === '*') {
            const end = line.indexOf('**', i + 2);
            if (end >= 0) {
                pushToken(out, line.slice(i, end + 2), 'heading');
                i = end + 2;
                continue;
            }
        }
        pushToken(out, line[i], 'plain');
        i += 1;
    }
    return out;
}
function tokenizeYaml(line) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#'))
        return [{ text: line, kind: 'comment' }];
    const out = [];
    const kv = /^(\s*(?:-\s+)?)([^:#\n]+?)(:\s*)(.*)$/.exec(line);
    if (!kv) {
        return tokenizeCodeLine(line, 'shell');
    }
    pushToken(out, kv[1], 'punctuation');
    pushToken(out, kv[2], 'property');
    pushToken(out, kv[3], 'punctuation');
    const rest = kv[4];
    if (!rest)
        return out;
    const t = rest.trim();
    if (t.startsWith('#')) {
        pushToken(out, rest, 'comment');
    }
    else if (t === 'true' || t === 'false' || t === 'null' || t === '~') {
        pushToken(out, rest, 'keyword');
    }
    else if (/^-?\d+(?:\.\d+)?$/.test(t)) {
        pushToken(out, rest, 'number');
    }
    else if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('\'') && t.endsWith('\''))) {
        pushToken(out, rest, 'string');
    }
    else {
        const hashIdx = rest.indexOf(' #');
        if (hashIdx >= 0) {
            pushToken(out, rest.slice(0, hashIdx), 'string');
            pushToken(out, rest.slice(hashIdx), 'comment');
        }
        else {
            pushToken(out, rest, 'string');
        }
    }
    return out;
}
function tokenizeCodeLine(line, lang) {
    const out = [];
    const slashComment = lang === 'ts' || lang === 'js' || lang === 'go' || lang === 'rust';
    const hashComment = lang === 'python' || lang === 'shell';
    const dashComment = lang === 'sql';
    const keywords = lang === 'ts' || lang === 'js'
        ? JS_TS_KEYWORDS
        : lang === 'python'
            ? PYTHON_KEYWORDS
            : lang === 'go'
                ? GO_KEYWORDS
                : lang === 'rust'
                    ? RUST_KEYWORDS
                    : lang === 'shell'
                        ? SHELL_KEYWORDS
                        : SQL_KEYWORDS;
    const types = lang === 'ts' || lang === 'js'
        ? JS_TS_TYPES
        : lang === 'python'
            ? PYTHON_TYPES
            : lang === 'go'
                ? GO_TYPES
                : lang === 'rust'
                    ? RUST_TYPES
                    : lang === 'sql'
                        ? SQL_TYPES
                        : null;
    let i = 0;
    let prevSignificant = '';
    while (i < line.length) {
        const ch = line[i];
        if (ch === ' ' || ch === '\t') {
            let end = i + 1;
            while (end < line.length && (line[end] === ' ' || line[end] === '\t'))
                end += 1;
            pushToken(out, line.slice(i, end), 'plain');
            i = end;
            continue;
        }
        if (slashComment && ch === '/' && line[i + 1] === '/') {
            pushToken(out, line.slice(i), 'comment');
            break;
        }
        if (slashComment && ch === '/' && line[i + 1] === '*') {
            const close = line.indexOf('*/', i + 2);
            const end = close >= 0 ? close + 2 : line.length;
            pushToken(out, line.slice(i, end), 'comment');
            i = end;
            continue;
        }
        if (slashComment && i === 0 && /^\s*\*/.test(line)) {
            pushToken(out, line.slice(i), 'comment');
            break;
        }
        if (hashComment && ch === '#') {
            pushToken(out, line.slice(i), 'comment');
            break;
        }
        if (dashComment && ch === '-' && line[i + 1] === '-') {
            pushToken(out, line.slice(i), 'comment');
            break;
        }
        if (ch === '"' || ch === '\'' || (ch === '`' && (lang === 'ts' || lang === 'js' || lang === 'go' || lang === 'shell'))) {
            // Avoid mis-tokenizing Rust lifetimes like `'a` or `'static`.
            if (lang === 'rust' && ch === '\'' && i + 1 < line.length && isIdentStart(line[i + 1]) && line[i + 2] !== '\'') {
                let end = i + 2;
                while (end < line.length && isIdentPart(line[end]))
                    end += 1;
                pushToken(out, line.slice(i, end), 'type');
                i = end;
                prevSignificant = 'type';
                continue;
            }
            const end = scanQuoted(line, i, ch);
            pushToken(out, line.slice(i, end), 'string');
            i = end;
            prevSignificant = 'str';
            continue;
        }
        if (lang === 'shell' && ch === '$') {
            let end = i + 1;
            if (line[end] === '{') {
                const close = line.indexOf('}', end + 1);
                end = close >= 0 ? close + 1 : line.length;
            }
            else {
                while (end < line.length && isIdentPart(line[end]))
                    end += 1;
            }
            pushToken(out, line.slice(i, end), 'variable');
            i = end;
            prevSignificant = 'var';
            continue;
        }
        if ((lang === 'ts' || lang === 'python') && ch === '@' && i + 1 < line.length && isIdentStart(line[i + 1])) {
            let end = i + 2;
            while (end < line.length && (isIdentPart(line[end]) || line[end] === '.'))
                end += 1;
            pushToken(out, line.slice(i, end), 'attr');
            i = end;
            prevSignificant = 'attr';
            continue;
        }
        if (isDigit(ch)) {
            const end = scanNumber(line, i);
            pushToken(out, line.slice(i, end), 'number');
            i = end;
            prevSignificant = 'num';
            continue;
        }
        if (isIdentStart(ch)) {
            let end = i + 1;
            while (end < line.length && isIdentPart(line[end]))
                end += 1;
            const word = line.slice(i, end);
            const lookup = lang === 'sql' ? word.toUpperCase() : word;
            let kind = 'plain';
            if (keywords.has(lookup)) {
                kind = 'keyword';
            }
            else if (types?.has(lookup)) {
                kind = 'type';
            }
            else if (prevSignificant === '.') {
                kind = line[end] === '(' ? 'fn' : 'property';
            }
            else if (line[end] === '(') {
                kind = 'fn';
            }
            else if ((lang === 'ts' || lang === 'js') && line[end] === ':' && (prevSignificant === '' || prevSignificant === '{' || prevSignificant === ',')) {
                kind = 'property';
            }
            else if (word.length > 1 && word[0] >= 'A' && word[0] <= 'Z' && /[a-z]/.test(word) && lang !== 'shell' && lang !== 'sql') {
                kind = 'type';
            }
            else if ((lang === 'ts' || lang === 'js') && prevSignificant === '<') {
                kind = 'tag';
            }
            pushToken(out, word, kind);
            i = end;
            prevSignificant = word;
            continue;
        }
        if ('{}[](),;:.'.includes(ch)) {
            pushToken(out, ch, 'punctuation');
            i += 1;
            prevSignificant = ch;
            continue;
        }
        if ('=+-*/%!&|<>^~?'.includes(ch)) {
            pushToken(out, ch, 'operator');
            i += 1;
            prevSignificant = ch;
            continue;
        }
        pushToken(out, ch, 'plain');
        i += 1;
        prevSignificant = ch;
    }
    return out;
}
export function tokenizeSyntaxLine(line, language) {
    if (!line)
        return [];
    if (language === 'plain' || line.length > MAX_TOKENIZE_LENGTH) {
        return [{ text: line, kind: 'plain' }];
    }
    switch (language) {
        case 'json':
            return tokenizeJson(line);
        case 'css':
            return tokenizeCss(line);
        case 'html':
            return tokenizeHtml(line);
        case 'markdown':
            return tokenizeMarkdown(line);
        case 'yaml':
            return tokenizeYaml(line);
        default:
            return tokenizeCodeLine(line, language);
    }
}
//# sourceMappingURL=diff-syntax.js.map